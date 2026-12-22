// Product analytics, cost tracking and crash reports, sent to PostHog.
//
//   const t = createTelemetry({ source: "service" | "shell", enabled, config?, transport?, ... })
//   t.capture(event, props)      queue one event (src/telemetry/schema.js says which, and what it may carry)
//   t.exception(err, context)    queue a crash or error report, its message and stack scrubbed
//   t.setPlan(plan)              the account's plan ("free", "starter", ...; null when signed out)
//   t.setSession(id | null)      the recording's session (src/telemetry/replay.js), on each event while it runs
//   t.identify(userId | null)    the signed-in account, once there are accounts; null on sign-out
//   t.setEnabled(on)             the "Share usage and crash reports" switch
//   await t.flush()              send what is queued now
//   await t.shutdown(ms?)        send what is queued, waiting at most ms, and stop
//
// It never blocks the person: capture only queues, the SDK sends in batches
// (every 20 events or 10 seconds), and a send that fails (offline, PostHog
// down) is dropped without a retry or a word. With no project key, or with the
// switch off, it sends nothing: every call is a no-op and nothing is written.
//
// Where the key comes from (telemetryConfig): POSTHOG_KEY and POSTHOG_HOST,
// else config/telemetry.json at the root of the Morse tree ({ "posthogKey",
// "posthogHost" }), which a release build writes. A PostHog project key is
// public by design (it can only send events), but it is not kept in the code.
// MORSE_TELEMETRY=off or DO_NOT_TRACK=1 turns it off on one computer.
//
// Who the events are from: an anonymous install id, a random UUID kept in
// ~/.morse/install-id (made the first time, which also sends app_installed),
// until identify(accountId) is called; then the account id, with the install
// id aliased to it so the history before sign-in joins the account.

import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync } from "node:fs";
import os from "node:os";
import { createRequire } from "node:module";
import path from "node:path";
import crypto from "node:crypto";
import { paths } from "../shared/paths.js";
import { VERSION as APP_VERSION } from "../service/version.js";
import { COMMON, PLATFORMS, PLAN_FACTS, sanitize } from "./schema.js";
import { exceptionList, fingerprint, errorCategory, ROOT } from "./scrub.js";

export { appFacts, appHash, appKind, modelFact, EVENTS, COMMON } from "./schema.js";
export { scrubText, parseStack, exceptionList, errorCategory } from "./scrub.js";
export { runCost } from "./cost.js";

export const DEFAULT_HOST = "https://us.i.posthog.com";
const VERSION = (() => { try { return JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")).version; } catch { return "0.0.0"; } })();

export function telemetryConfig({ env = process.env, file = path.join(ROOT, "config", "telemetry.json") } = {}) {
  if (/^(0|off|false|no)$/i.test(env.MORSE_TELEMETRY || "") || /^(1|true)$/i.test(env.DO_NOT_TRACK || "")) return { key: null, host: null };
  let fromFile = {};
  try { fromFile = JSON.parse(readFileSync(file, "utf8")) || {}; } catch {}
  const key = env.POSTHOG_KEY || fromFile.posthogKey || null;
  const host = env.POSTHOG_HOST || fromFile.posthogHost || DEFAULT_HOST;
  return { key: typeof key === "string" && key.trim() ? key.trim() : null, host: String(host).replace(/\/+$/, "") };
}

// The anonymous install id: read, or made once (0600). { id, created }.
export function installId(file = paths.installId) {
  const read = () => { try { const v = readFileSync(file, "utf8").trim(); return /^[0-9a-f-]{36}$/i.test(v) ? v : null; } catch { return null; } };
  const have = read();
  if (have) return { id: have, created: false };
  const id = crypto.randomUUID();
  try {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, id + "\n", { mode: 0o600, flag: "wx" });
    return { id, created: true };
  } catch (e) {
    // Another Morse process made it first: use theirs. Can't write at all: an
    // id for this run only.
    if (e?.code === "EEXIST") { const v = read(); if (v) return { id: v, created: false }; }
    return { id, created: false };
  }
}

// Was Morse used on this computer before now? Its folder then holds something
// older than this start. Reports came later than Morse did, so the first
// report from an older install must not count as a new person.
const NEW_FOR_MS = 15 * 60_000;
export function usedBefore(home = paths.home, now = Date.now()) {
  try {
    return readdirSync(home).some((f) => {
      try { const s = statSync(path.join(home, f)); return now - Math.min(s.birthtimeMs || s.mtimeMs, s.mtimeMs) > NEW_FOR_MS; } catch { return false; }
    });
  } catch { return false; }
}

export function noopTelemetry() {
  return {
    active: false, enabled: false,
    capture() {}, exception() {}, identify() {}, setPlan() {}, setSession() {}, setEnabled() {},
    flush: async () => {}, shutdown: async () => {},
    get distinctId() { return null; },
  };
}

// A fetch for the SDK that never throws and never waits on a dead network:
// a send that fails is dropped (reported to the SDK as accepted, so it doesn't
// retry or log), and nothing goes out while the switch is off.
function gatedFetch(transport, isOn, timeoutMs, stats) {
  const accepted = { status: 200, text: async () => "{}", json: async () => ({}), headers: { get: () => null } };
  return async (url, options = {}) => {
    if (!isOn()) { stats.blocked++; return accepted; }
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    timer.unref?.();
    try {
      const res = await transport(url, { ...options, signal: ac.signal });
      if (res && res.status >= 200 && res.status < 300) { stats.sent++; return res; }
      stats.dropped++;
      return accepted;
    } catch {
      stats.dropped++;
      return accepted;
    } finally { clearTimeout(timer); }
  };
}

export function createTelemetry({
  source,
  enabled = true,
  config = telemetryConfig(),
  transport = globalThis.fetch,
  idFile = paths.installId,
  PostHog = null,               // the SDK class; tests may pass another
  flushAt = 20,
  flushInterval = 10_000,
  requestTimeout = 8000,
  log = () => {},
} = {}) {
  if (!config?.key || typeof transport !== "function") return noopTelemetry();
  let on = enabled !== false;
  let client = null;
  let ids = null;               // { id, created }: read on the first event, not before
  let account = null;
  let plan = null;              // the account's plan, once known
  let session = null;           // the recording's session id
  let closed = false;
  const stats = { sent: 0, dropped: 0, blocked: 0 };
  const pending = [];

  function sdk() {
    if (client || closed) return client;
    try {
      const Ctor = PostHog || loadSdk();
      if (!Ctor) return null;
      // One gate per client: turning the switch off closes it for good, so
      // whatever that client still has queued can never go out.
      const gate = { open: true };
      client = new Ctor(config.key, {
        host: config.host,
        flushAt, flushInterval,
        fetchRetryCount: 0,          // offline: drop, don't retry
        requestTimeout,
        disableGeoip: true,          // no location from the IP address
        enableExceptionAutocapture: false,   // crashes go through exception(), scrubbed
        fetch: gatedFetch(transport, () => gate.open && on && !closed, requestTimeout, stats),
      });
      client.__morseGate = gate;
      client.on?.("error", (e) => log("telemetry", e?.message || e));
    } catch (e) { log("telemetry", e?.message || e); client = null; }
    return client;
  }

  function who() {
    if (!ids) {
      ids = installId(idFile);
      if (ids.created) pending.push(["app_installed", { already_installed: usedBefore(path.dirname(idFile)) }]);
    }
    return account || ids.id;
  }

  // The service signs people in, so it knows. The shell is only told
  // (setPlan): until then it says nothing, rather than "signed out".
  const accountFacts = () => (source === "shell"
    ? { signed_in: plan ? plan !== "signed_out" : undefined, plan: plan || undefined }
    : { signed_in: !!account, plan: account ? plan || undefined : "signed_out" });

  const common = () => ({
    surface: "app", source, morse_version: VERSION, app_version: APP_VERSION,
    platform: PLATFORMS[process.platform] || "other", os: process.platform, os_version: os.release().slice(0, 40), arch: process.arch,
    install_id: ids?.id, ...accountFacts(),
    $session_id: session || undefined,
  });

  // The person, as PostHog's people list shows them: which computer, version
  // and plan last, and what they began with. No name or email, ever.
  const person = () => {
    const c = common();
    return {
      $set: pickPerson({ platform: c.platform, app_version: c.app_version, arch: c.arch, signed_in: c.signed_in, plan: c.plan }),
      $set_once: { first_platform: c.platform, first_app_version: c.app_version },
    };
  };

  // extra: { uuid, timestamp } for something that happened earlier (a payment).
  function send(event, props, extra = {}) {
    const c = sdk();
    if (!c) return;
    const distinctId = who();
    for (const [e, p] of pending.splice(0)) c.capture({ distinctId, event: e, properties: { ...p, ...pick(common()), ...person() } });
    const past = extra.timestamp instanceof Date;
    const facts = pick(common());
    // It didn't happen in this recording, nor does it say how the person is set up now.
    if (past) delete facts.$session_id;
    c.capture({ distinctId, event, properties: { ...props, ...facts, ...(past ? {} : person()) }, ...(extra.uuid && { uuid: extra.uuid }), ...(past && { timestamp: extra.timestamp }) });
  }

  const api = {
    active: true,
    get enabled() { return on; },
    get distinctId() { return on ? who() : null; },
    get stats() { return { ...stats }; },

    capture(event, props = {}, extra = {}) {
      if (!on || closed) return;
      try {
        const clean = sanitize(event, props);
        if (!clean) { log("telemetry", `not an event Morse sends: ${event}`); return; }
        send(event, clean, extra);
      } catch (e) { log("telemetry", e?.message || e); }
    },

    // context: { handled?, crash_kind?, process_type?, reason?, exit_code?, fatal? }
    exception(err, context = {}) {
      if (!on || closed) return;
      try {
        const list = exceptionList(err, { handled: context.handled === true });
        const props = sanitize("$exception", {
          ...context,
          $exception_list: list,
          $exception_level: context.fatal ? "fatal" : "error",
          $exception_fingerprint: fingerprint(list),
          error_category: context.error_category || (context.crash_kind ? "crash" : errorCategory(err)),
        });
        send("$exception", props);
      } catch (e) { log("telemetry", e?.message || e); }
    },

    identify(userId) {
      if (userId == null || userId === "") { account = null; plan = null; return; }
      const id = String(userId);
      if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(id) || id === account) return;
      if (account) plan = null;
      account = id;
      if (!on || closed) return;
      try {
        const c = sdk();
        who();
        c?.alias?.({ distinctId: id, alias: ids.id });
      } catch (e) { log("telemetry", e?.message || e); }
    },

    setPlan(next) { plan = PLAN_FACTS.includes(next) ? next : null; },
    setSession(id) { session = typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id) ? id : null; },

    // Off stops sending at once: nothing more is queued, and the client with
    // what is already queued is closed behind a shut gate (gatedFetch) and
    // dropped. On again starts a fresh one.
    setEnabled(next) {
      const was = on;
      on = next !== false;
      if (was && !on && client) {
        const old = client;
        client = null;
        old.__morseGate.open = false;
        Promise.resolve().then(() => old.shutdown(1000)).catch(() => {});
      }
    },

    async flush() {
      if (!client) return;
      // The SDK queues a capture a moment later (it prepares each event
      // asynchronously): let those land, then send.
      await new Promise((r) => setImmediate(r));
      try { await client.flush(); } catch {}
    },

    async shutdown(ms = 3000) {
      if (closed) return;
      const c = client;
      if (!c) { closed = true; return; }
      try {
        await Promise.race([c.shutdown(ms), new Promise((r) => { const t = setTimeout(r, ms + 200); t.unref?.(); })]);
      } catch {}
      closed = true;
    },
  };
  return api;
}

const pickPerson = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
const pick = (o) => Object.fromEntries(Object.entries(o).filter(([k, v]) => COMMON.includes(k) && v !== undefined));

let sdkClass;
function loadSdk() {
  if (sdkClass !== undefined) return sdkClass;
  sdkClass = null;
  try {
    // posthog-node is a regular dependency; loading it lazily keeps a no-op
    // install from paying for it.
    sdkClass = createRequire(import.meta.url)("posthog-node").PostHog;
  } catch {}
  return sdkClass;
}
