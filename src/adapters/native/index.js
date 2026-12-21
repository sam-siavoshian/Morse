// The native adapter: a write path into a process the user owns, through Frida.
//
//   probe(target)        -> { ok, reason, needsShadowRelaunch?, shadowWarning?, relaunch? }
//   attach(target, opts) -> session
//   session: inspect(query), apply(part) -> { handle }, revert(handle),
//            grantBackend(feature, endpoint) -> release, detach(), on(event, fn)
//            events: detached, error, mod, tap, output, ui (overlay text from
//            injected code: { id, key, text }; src/mods/apply.js routes it)
//
// grantBackend lets this mod's injected code reach one Morse Backend feature
// through morse.backend() (backend-bridge.js); the token stays in the Node host.
//
// inspect: query.what = modules | module | exports | imports | ranges | read |
//          scan | objc-classes | objc-methods (see agent.js), and events: what
//          the hooks and calls reported (their emit/log/results), kept here in
//          a bounded buffer: { since?, id?, limit? } → { events, next };
//          and hooks: every installed hook with how often it ran and its
//          last error ({ hooks:[{ id, kind, hits, errors, lastError }] }).
//          No screenshots here.
// apply:   one native part (observe | replace | advanced | call on export |
//          signature | offset). Each hook is try/caught in the target and
//          revertible. A call's immediate result comes back as `result`.
// input:   write to the stdin of a process this adapter spawned (tests).
// detach:  reverts every hook and leaves the process running, as found.

import { EventEmitter } from "node:events";
import { isMorseItself, isMorseProcess, isSelfTarget } from "../../targets/self.js";
import { NativeFridaSession, loadFrida, fridaMissingMessage } from "./session.js";
import { fridaStatus } from "./frida.js";
import { validateNativePart } from "./schema.js";
import { toFridaPattern } from "./sigscan.js";
import { compileWebViewPayload } from "./webview.js";
import { connectClrAgent, clrRelaunchEnv } from "./clr.js";

// Signatures go to Frida in its own syntax.
const fridaTarget = t => (t && t.kind === "signature" ? { ...t, pattern: toFridaPattern(t.pattern) } : t || null);

export const name = "native";

// Which executables are Morse's own lives with Morse's TargetContext (src/targets/self.js).
export { isMorseItself as _isMorseItselfForTests };

// Never one of Morse's own processes (this service, the host, or anything
// running Morse's executables): they hold the keys, the backend's token and
// the grants, and they ask for and answer every OK. Morse itself is changed
// through self parts instead (src/adapters/self). probe() says so; attach()
// refuses, since some callers attach without probing first (a mod's extra targets).
const ITSELF = "Morse doesn't look inside itself: its own processes keep your keys and your OKs. Change Morse with self parts";
function isMorse(target) {
  return isSelfTarget(target) || isMorseProcess({ pid: target?.pid, exe: target?.exe });
}

// What macOS lets in, from the app's code signature (src/targets/signing.js),
// said before Frida tries: a refused attach only says it failed.
//   - An app in a place System Integrity Protection guards (Messages, Safari,
//     anything under /System): no program gets in, and no copy can be made.
//   - An app signed with the hardened runtime and no get-task-allow (most apps
//     from a developer, Google Chrome among them): no program gets in as it is
//     installed. A copy of it Morse signs itself can be got into
//     (targets/shadow.js); the service offers to reopen the app as that copy.
// Seen for real: asked to make Chrome see-through, the agent's native attach
// was refused, it was never offered the copy, and it ended with nothing built.
export function macRefusal(target) {
  const s = target?.signing;
  // With System Integrity Protection off, macOS lets a program into any app.
  if ((target?.platform || process.platform) !== "darwin" || !s || s.sipEnabled === false) return null;
  const app = target.name || "This app";
  if (s.sip) {
    return {
      ok: false,
      reason: `macOS protects ${app} as part of the system, so no program can get into it, Morse included. ` +
        "Change it from outside instead: its window and controls (ui), its scripting (os), its sound, or a page of Morse's own beside it.",
    };
  }
  if (s.hardened === true && s.getTaskAllow !== true) {
    const browser = target.kind === "browser" || (target.runtimes || []).some((r) => r?.type === "chromium");
    return {
      ok: false,
      reason: `macOS doesn't let other programs into ${app} as it's installed.`,
      needsShadowRelaunch: true,
      shadowWarning: `Morse can reopen ${app} as a copy it can get into: ${app} closes and the copy opens with the same data` +
        `${browser ? " and your tabs" : ""}. The app on your computer isn't changed. ` +
        `macOS may ask once whether the copy can use ${app}'s saved passwords: allow it, or the copy can't read your sign-ins.`,
      // A browser opens its last tabs again.
      relaunch: { args: browser ? ["--restore-last-session"] : [] },
    };
  }
  return null;
}

export async function probe(target) {
  if (!target || typeof target !== "object") return { ok: false, reason: "no target" };
  if (isMorse(target)) return { ok: false, reason: ITSELF };
  const refused = macRefusal(target);
  if (refused) return refused;
  // Not downloaded yet: attach() downloads it, so a probe never starts a 50 MB download.
  const status = fridaStatus();
  if (status.unavailable) return { ok: false, reason: status.unavailable };
  if (status === "downloadable") return { ok: true, reason: "Frida is downloaded the first time Morse uses it" };
  if (!(await loadFrida({ install: false }))) return { ok: false, reason: fridaMissingMessage(status) };
  return { ok: true, reason: "Frida can attach to this process" };
}

// opts.spawn ({ program, argv? }): start that program under Frida instead of
// attaching to target.pid (tests; containers that refuse attach-to-running).
// A spawned process is Morse's own child, and detach() ends it.
// opts.progress(line): told when Frida has to be downloaded first.
export async function attach(target, opts = {}) {
  // Spawning starts a new program under Frida; attaching joins one already running.
  if (!opts.spawn && isMorse(target)) throw new Error(ITSELF);
  const fsess = new NativeFridaSession(target, { ...(opts.fetchImpl && { fetchImpl: opts.fetchImpl }), fridaOpts: { ...(opts.progress && { progress: opts.progress }), ...opts.frida } });
  const emitter = new EventEmitter();
  for (const ev of ["mod", "tap", "output", "error", "ui"]) fsess.on(ev, e => { if (ev !== "error" || emitter.listenerCount("error")) emitter.emit(ev, e); });
  fsess.on("detached", e => { emitter.emit("detached", e); emitter.removeAllListeners(); });

  // What hooks and calls report, for the agent to read back (native_events).
  const events = [];
  let eventSeq = 0;
  const EVENTS_MAX = 1000;
  const record = (type, e) => {
    events.push({ seq: ++eventSeq, time: Date.now(), type, id: e.id ?? null, ...(type === "tap" ? { data: e.data } : { level: e.level, message: e.message }) });
    if (events.length > EVENTS_MAX) events.splice(0, events.length - EVENTS_MAX);
  };
  fsess.on("tap", e => record("tap", e));
  fsess.on("mod", e => record("log", e));

  const res = await fsess.attach({ spawn: opts.spawn || null });
  if (!res.ok) throw new Error(res.diagnostics || res.reason || "attach failed");

  const clrEndpoint = opts.clrEndpoint || target?.clrEndpoint || null;
  let clrClient = null;
  const clrHooks = new Map();
  async function ensureClr() {
    if (!clrEndpoint) throw new Error("CoreCLR agent not connected: relaunch this .NET app with clrRelaunchEnv() (DOTNET_STARTUP_HOOKS)");
    if (!clrClient) clrClient = await connectClrAgent(clrEndpoint);
    return clrClient;
  }

  let seq = 0;
  return {
    name,
    target,
    get pid() { return fsess.pid; },

    async inspect(query = {}) {
      if (query.what === "clr-assemblies") return { assemblies: await (await ensureClr()).listAssemblies() };
      if (query.what === "clr-types") return { types: await (await ensureClr()).listTypes(query.filter || "", query.limit || 200) };
      if (query.what === "clr-methods") return { methods: await (await ensureClr()).listMethods(query.class || query.type) };
      if (query.what === "events") {
        const since = Number(query.since) || 0, limit = Math.max(1, Math.min(Number(query.limit) || 100, 500));
        const sel = events.filter(e => e.seq > since && (!query.id || e.id === query.id));
        const out = sel.slice(0, limit);
        return { events: out, next: out.length ? out[out.length - 1].seq : since, more: sel.length > out.length, dropped: eventSeq > events.length && since < events[0]?.seq - 1 };
      }
      if (query.what === "hooks") return { hooks: await fsess.status() };
      if ((query.what || "") === "screenshot") throw Object.assign(new Error("the native adapter can't take screenshots; use the web or ui adapter"), { code: "unavailable" });
      return fsess.inspect(query.what === "scan" && query.pattern ? { ...query, pattern: toFridaPattern(query.pattern) } : query);
    },

    async apply(part) {
      const id = typeof part?.id === "string" && part.id ? part.id : `native-${++seq}-${Date.now().toString(36)}`;
      // System WebView web part routed here via `{ kind:"web", via:"webview", css?, js?, deep?, engine? }`.
      if (part?.kind === "web" && part.via === "webview") {
        if (!part.css && !part.js) throw new Error("invalid webview part: needs css and/or js");
        const payload = compileWebViewPayload(id, part);
        const [r] = await fsess.apply([{
          id,
          target: null,
          action: { kind: "webview", engine: part.engine || "auto", runSource: payload.runSource, offSource: payload.offSource },
        }]);
        if (!r || r.status !== "applied") throw new Error(r?.error || "the process wouldn't inject into that web view");
        return { handle: { adapter: name, id } };
      }
      const v = validateNativePart(part);
      if (!v.ok) throw new Error(`invalid native part: ${v.errors.join("; ")}`);
      if (part.target?.kind === "method" && part.target.runtime === "clr" && clrEndpoint) {
        const clr = await ensureClr();
        const hooked = await clr.hookMethod(part.target.class, part.target.method, part.action?.kind || "observe");
        clrHooks.set(id, hooked.hookId);
        return { handle: { adapter: name, id, clr: true }, clr: hooked };
      }
      let action = part.action;
      if (action.kind === "webview") {
        const payload = compileWebViewPayload(id, action);
        action = { ...action, runSource: payload.runSource, offSource: payload.offSource };
      }
      const [r] = await fsess.apply([{ id, target: fridaTarget(part.target), action }]);
      if (!r || r.status !== "applied") throw new Error(r?.error || "the process wouldn't take that hook");
      return { handle: { adapter: name, id }, ...(r.result && { result: r.result }), ...(r.pending && { pending: true }) };
    },

    async revert(handle) {
      if (!handle?.id) return false;
      if (handle.clr && clrHooks.has(handle.id)) {
        const hookId = clrHooks.get(handle.id);
        clrHooks.delete(handle.id);
        try { await (await ensureClr()).unhook(hookId); return true; } catch { return false; }
      }
      return fsess.revert(handle.id);
    },

    // stdin of a process this adapter spawned.
    input: data => fsess.input(data),

    // Let this mod's injected code reach one Morse Backend feature (a backend
    // part). src/mods/apply.js calls this for a native part's granted feature,
    // exactly as it does sessions.web.grantBackend; the release is stored on the
    // mod's transaction so revert takes the channel back. The token never leaves
    // Node; the injected script reaches only features granted here.
    grantBackend: (feature, endpoint) => fsess.grantBackend(feature, endpoint),

    detach: async () => {
      if (clrClient) { try { clrClient.close(); } catch {} clrClient = null; }
      clrHooks.clear();
      return fsess.detach();
    },

    on(event, fn) { emitter.on(event, fn); return () => emitter.off(event, fn); },
  };
}

export { clrRelaunchEnv };
export default { name, probe, attach, clrRelaunchEnv };
