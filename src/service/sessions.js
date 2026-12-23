// Sessions: one per app the person opens Morse over.
//
// The overlay's sessions (opened with `reuse`) outlive the bar: closing it,
// or showing another app's, leaves the session working. Opening Morse over the
// same app again picks it up where it is, and `view()` gives the overlay what
// it needs to draw it again. A session ends when the person keeps its change,
// ends it, quits Morse, or leaves it idle (idleMs, nothing running or waiting).
//
// A session holds the target, its dossier (loaded or built in the background
// from the moment the overlay opens), the adapter sessions it attached (lazily,
// the first time the agent needs one), the agent run for the request being
// worked on, and at most ONE live preview. Each request is one runAgent run in
// the session's workspace; src/agent carries the conversation across them. It turns the agent's raw event
// stream into the events the overlay draws, and it owns keep / undo / cancel.
//
// Invariants:
//   - At most one preview is applied per session. A new preview replaces the
//     old one; it never stacks on it.
//   - After cancel, close or keep, nothing the old agent run does can change
//     the app: every capability handed to the agent checks its generation.
//   - Closing a session (or the service) reverts its unsaved preview and every
//     exploratory hook, and lets go of its adapter attachments (shared with
//     the watcher; the last one out detaches).
//   - A kept mod is handed to the watcher, which owns it from then on, so it
//     outlives this session and is not applied twice.
//
// Usage reports (src/telemetry): overlay_opened, request_sent, and one
// run_finished per request once its outcome is known: kept, undone, failed,
// cancelled, no_change (finished without a change), revised (the person asked
// for a change to it) or abandoned (closed without Keep or Undo). Only coarse
// facts go: never the request, the app's name, its window or anything in it.

import path from "node:path";
import { promises as fs } from "node:fs";
import { paths } from "../shared/paths.js";
import { RpcError, RPC } from "./errors.js";
import { self } from "./compose.js";
import { noopTelemetry, appFacts, runCost, errorCategory } from "../telemetry/index.js";
import { requestKind, requestLength } from "../telemetry/request-kind.js";
import { normalisePlan } from "../agent/tools.js";
import { partIndexOf } from "../mods/apply.js";
import { adapterForPart } from "../mods/schema.js";
import { amendOverlayPart } from "../adapters/ui/overlay.js";
import { grants, vault, redactKeys } from "../keys/index.js";
import { keyLabel } from "../keys/providers.js";
import { audioGrants, appKey } from "../audio/index.js";
import { isShadowEligible, prepareShadowClone } from "../targets/shadow.js";
import { synthesizeSignature } from "../adapters/native/sigscan.js";
import { ptyAsk, ptyWatch } from "../adapters/pty/index.js";
import { routeAdapter } from "../mods/schema.js";
import { osAsks } from "../adapters/os/schema.js";
import { isSensitive, sensitiveRoots, isAutorun } from "../../backend/src/sensitive.js";
import { overlayIdsOf, showMod } from "./find.js";

// ---------------------------------------------------------------- feature permissions
// What a Morse Backend feature asks for in feature.json permissions: the sites
// it connects to and the secrets it uses. The first deploy that asks for any
// asks the person first, with the overlay's permission prompt; what they
// allowed is kept per feature (~/.morse/backend/granted.json, 0600), so a
// later deploy that asks for nothing new goes ahead, and one that asks for
// more asks again, for the new ones only.
// (src/keys/index.js grants; the Morse Backend checks them on every key read.)
/** The id, title, hosts and secrets a feature folder's feature.json asks for (the backend checks the rest). */
export async function featureAsks(dir) {
  let m = {};
  try { m = JSON.parse(await fs.readFile(path.join(String(dir), "feature.json"), "utf8")) || {}; } catch {}
  const list = (v, f) => [...new Set((Array.isArray(v) ? v : []).filter((x) => typeof x === "string" && x.trim()).map(f))].slice(0, 32);
  return {
    id: typeof m.id === "string" && m.id ? m.id : path.basename(String(dir)),
    title: typeof m.title === "string" && m.title.trim() ? oneLine(m.title, 80) : null,
    hosts: list(m.permissions?.hosts, (h) => h.trim().toLowerCase()),
    secrets: list(m.permissions?.secrets, (s) => s.trim().toLowerCase()),
    capabilities: list(m.permissions?.capabilities, (c) => c.trim()),
    // What it runs and where it reads and writes on this computer: on the card too.
    // A helper the feature keeps running (capability "daemon") is a command too.
    commands: list([
      ...(m.permissions?.capabilities?.includes?.("host_exec") && Array.isArray(m.permissions?.commands) ? m.permissions.commands : []),
      ...(m.permissions?.capabilities?.includes?.("daemon") && Array.isArray(m.daemons) ? m.daemons.map((d) => d?.command) : []),
    ], (c) => c.trim()),
    // A folder is used by fs_local, and is where host_exec may run: shown for either.
    paths: list(["fs_local", "host_exec"].some((c) => m.permissions?.capabilities?.includes?.(c)) ? m.permissions?.paths : [], (p) => p.trim()),
    // Its own npm packages, from its package.json (install scripts never run).
    packages: m.permissions?.capabilities?.includes?.("packages") === true,
  };
}

// How long a reopened app gets to open its debugging port before a port that
// still doesn't answer counts as turned off by the app itself.
const SHADOW_AFTER_MS = 5000;

const ADAPTER_FOR = { web: "web", native: "native", ui: "ui", os: "os", audio: "audio" };
const MAX_REQUEST = 4000;

// Plain words for the overlay, by tool. null: the tool shows itself another way
// (report posts its own line; ask_user becomes a question).
const TOOL_LABELS = {
  target_info: "Looking at the app",
  dossier: "Reading what Morse learned about this app",
  web_inspect: "Looking at the page",
  web_modules: "Reading the app's code",
  web_endpoints: "Listening to the app's requests",
  web_theme: "Reading the app's look",
  web_eval: "Trying something in the page",
  native_inspect: "Looking inside the app",
  native_hook: "Watching what the app does",
  ui_tree: "Reading the app's controls",
  ui_act: "Using the app's controls",
  os_act: "Using an outside app surface",
  host_run: "Running a command",
  host_read: "Reading a file",
  host_write: "Writing a file",
  screenshot: "Looking at the screen",
  backend_deploy_feature: "Setting up the Morse Backend",
  backend_call: "Testing the Morse Backend",
  backend_logs: "Reading the Morse Backend's log",
  backend_db: "Looking in the feature's database",
  backend_backups: "Checking the feature's backups",
  mod_preview: "Showing you the change",
  mod_revert: "Taking the change back",
  mod_save: "Naming the change",
  code_check: "Checking the code",
  workspace_write: "Writing code",
  workspace_edit: "Writing code",
  workspace_read: "Reading its notes",
  workspace_search: "Reading its notes",
  report: null,
  plan: null,
  ask_user: null,
  Read: "Reading its notes",
  Write: "Writing code",
  Edit: "Writing code",
};
export function toolLabel(name) {
  const n = String(name || "");
  if (n.startsWith("mcp__rea__")) return "Studying how the app works";
  const bare = n.replace(/^mcp__morse__/, "");
  return bare in TOOL_LABELS ? TOOL_LABELS[bare] : "Working";
}

// One line of text for the overlay: no control characters, bounded.
export function oneLine(s, max = 200) {
  const t = String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1).trimEnd() + "…" : t;
}
// The agent's final words for a turn, as a summary: the last paragraph.
export function summaryOf(text) {
  const paras = String(text || "").split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  return oneLine(plainWords(paras.pop() || ""), 280);
}
// The bar shows plain text, and a model writes Markdown: the words without its
// marks. Only marks that wrap words go, so 2 * 3, a_b and *.js stay as they are.
function plainWords(s) {
  return s
    .replace(/^\s{0,3}(?:#{1,6}|[-*+]|>)\s+/gm, "")
    .replace(/!?\[([^\]\n]+)\]\([^)\s]*\)/g, "$1")
    .replace(/(\*\*|__)(?=\S)([^\n]*?\S)\1/g, "$2")
    .replace(/(^|[\s(])([*_])(?=[^\s*_])([^*_\n]*[^\s*_])\2(?=$|[\s).,;:!?])/gm, "$1$3")
    .replace(/`([^`\n]+)`/g, "$1");
}
export const STOPPED_WITH_A_CHANGE = "What it built so far is showing in the app: try it, then keep it or undo it. Ask again to carry on.";
// A mod title from the request it came from.
export function titleFrom(request) {
  const t = oneLine(request, 60);
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : "Change";
}

let counter = 0;
const newId = () => `s${Date.now().toString(36)}${(counter++).toString(36)}`;

export function createSessionManager({
  comp, settings, credits = null, account = null, emit, notify = () => {}, log = () => {}, workRoot = paths.work, watcher = null, attachments,
  idleMs = 30 * 60_000, dossierWaitMs = 20_000, telemetry = noopTelemetry(),
}) {
  const sessions = new Map();
  const reopenedApps = new Set(); // apps ("<adapter>:<target id>") a session reopened, known to every later one

  // reuse: the overlay's open. A session already open on this app (one the
  // overlay opened) is picked up instead of starting another, with what the
  // overlay needs to draw it (`resumed`, `view`).
  async function open({ pid, reuse = false } = {}) {
    if (pid != null && (!Number.isInteger(pid) || pid <= 0)) throw new RpcError("pid must be a positive integer", RPC.invalidParams);
    let target;
    try {
      // Morse itself (picked from the list, or its own window in front) opens as
      // Morse, the app Morse can change (src/targets/self.js), never as a process.
      if (pid != null && self.owns({ pid })) target = self.target();
      else {
        target = pid != null ? await comp.targets.fromPid(pid) : await comp.targets.frontmost();
        if (self.owns(target)) target = self.target();
      }
    } catch (e) {
      telemetry.capture("overlay_opened", { ok: false, error_category: errorCategory(e) });
      throw e;
    }
    const found = reuse ? [...sessions.values()].find((s) => s.reusable && s.sameApp(target)) : null;
    const session = found || new Session({ target, comp, settings, credits, account, emit, notify, log, workRoot, watcher, attachments, dossierWaitMs, telemetry, reopenedApps });
    if (found) found.lastUsed = Date.now();
    else {
      session.reusable = reuse === true;
      sessions.set(session.id, session);
      session.beginDossier();
    }
    const mods = await comp.mods.forTarget(session.target).catch(() => []);
    const caps = session.target.capabilities || {};
    telemetry.capture("overlay_opened", { ...appFacts(session.target), ok: true, resumed: !!found, web_ok: !!caps.web?.ok, native_ok: !!caps.native?.ok, ui_ok: !!caps.ui?.ok, saved_changes: mods.length });
    return { sessionId: session.id, target: session.target, capabilities: session.target.capabilities, mods, ...(reuse && { resumed: !!found, view: session.view() }) };
  }

  // An open session, to draw again (the overlay's list of sessions).
  async function resume(id) {
    // Only the overlay's own sessions: one the command line opened is not the overlay's to take over.
    if (!sessions.get(id)?.reusable) throw new RpcError(`No session ${id}`, RPC.noSession);
    const s = get(id);
    const mods = await comp.mods.forTarget(s.target).catch(() => []);
    return { sessionId: s.id, target: s.target, capabilities: s.target.capabilities, mods, resumed: true, view: s.view() };
  }

  function get(id) {
    const s = sessions.get(id);
    if (!s) throw new RpcError(`No session ${id}`, RPC.noSession);
    s.lastUsed = Date.now();
    return s;
  }

  async function close(id) {
    const s = sessions.get(id);
    if (!s) return { ok: true };
    sessions.delete(id);
    await s.dispose();
    notify("session.closed", { sessionId: id });
    return { ok: true };
  }

  // Sessions the person walked away from: closed after idleMs with no turn
  // running and nothing waiting on them.
  async function sweep(now = Date.now()) {
    for (const [id, s] of sessions) if (!s.busy && now - s.lastUsed > idleMs) await close(id).catch((e) => log("sweep", e?.message || e));
  }

  async function closeAll() {
    const all = [...sessions.keys()];
    await Promise.all(all.map((id) => close(id).catch((e) => log("close", id, e?.message || e))));
  }

  return {
    open, resume, get, close, sweep, closeAll,
    has: (id) => sessions.has(id),
    // Most recently used first.
    list: () => [...sessions.values()].sort((a, b) => b.lastUsed - a.lastUsed).map((s) => s.info()),
    count: () => sessions.size,
    // In the middle of something: a turn running, a prompt waiting on the
    // person, or a change on the app that is neither kept nor undone.
    working: () => [...sessions.values()].filter((s) => s.busy || s.preview).length,
    // A part on screen moved or changed: whichever session's change it is takes it.
    async amendOverlay(overlayId, change) {
      for (const s of sessions.values()) if (await s.amendOverlay(overlayId, change)) return true;
      return false;
    },
  };
}

class Session {
  constructor({ target, comp, settings, credits = null, account = null, emit, notify, log, workRoot, watcher, attachments, dossierWaitMs, telemetry = noopTelemetry(), reopenedApps = new Set() }) {
    this.attachments = attachments;
    this.reopenedApps = reopenedApps;
    this.telemetry = telemetry;
    this.run = null;                // the request being worked on, for run_finished (see track*)
    this.id = newId();
    this.target = target;
    this.comp = comp;
    this.settings = settings;
    this.credits = credits;          // Morse's models charge their runs here (run locally)
    this.account = account;          // the Morse account: Morse's models run through Morse's server
    this._emit = (event) => emit(this.id, event);
    this.notify = notify;
    this.log = log;
    this.watcher = watcher;
    this.dossierWaitMs = dossierWaitMs;
    this.workspace = path.join(workRoot, this.id);
    this.state = "idle";
    this.lastUsed = Date.now();
    this.reusable = false;          // the overlay's: picked up again when Morse opens over this app
    this._view = null;              // what the overlay shows for the request on the go (see view())

    this.dossier = null;
    this._dossierP = null;
    this._life = new AbortController();  // aborted when the session closes
    this._adapters = new Map();     // name -> Promise<{ session, release }>
    this._probes = [];              // exploratory hooks outside the preview: { sess, handle }
    this._prompts = new Map();      // id -> { kind: "permission"|"question", resolve, withSecrets? }
    this.preview = null;            // { id, mod, tx, sessions }
    this._previews = 0;
    this._kept = [];                // kept previews the watcher couldn't take over yet; reverted on close
    this._features = new Set();     // Morse Backend features this session's agent deployed new; removed unless kept

    this.agent = null;              // the runAgent run working on the current request
    this._abort = null;
    this.gen = 0;                   // bumped on cancel / keep / close: stale agent calls are refused
    this._puts = new Map();         // server feature -> the last time it was put on the server
    this.turn = false;              // a request is being worked on
    this.history = [];              // { text, at }
    this._notes = [];               // what the person did since the agent last heard from us
    this._lastLabel = "";
    this._promptSeq = 0;
    this._turns = 0;
    this._refused = new Set();      // adapters whose permission the person refused
    this._alsoAllowed = new Set();  // other apps the person let this session's features change ("pid:name")
    this._reopened = new Set();     // adapters the person let Morse reopen the app for
    this._stuck = new Map();        // adapter -> why reopening the app didn't help, for this request
    this._closed = false;
  }

  get busy() { return this.turn || this._prompts.size > 0; }

  info() {
    const last = this.history.at(-1);
    return { id: this.id, target: { id: this.target.id, name: this.target.name, pid: this.target.pid, exe: this.target.exe }, state: this.state,
      requests: this.history.length, hasPreview: !!this.preview, preview: this.preview ? { title: this.preview.mod.title } : null,
      reusable: this.reusable, request: last ? oneLine(last.text, 120) : "", lastUsed: this.lastUsed };
  }

  // The same app as `target`: the same process, or, once this session's app
  // has exited, the same app opened again (the session follows it, followApp).
  sameApp(target) {
    if (!target || this._closed) return false;
    if (Number.isInteger(target.pid) && target.pid === this.target.pid) return true;
    return !this.appAlive() && ((!!target.exe && target.exe === this.target.exe) || (!!target.id && target.id === this.target.id));
  }

  emit(event) {
    // A prompt waiting on the person stays the session's state while the agent
    // keeps reporting work (it calls tools in parallel).
    const waiting = this._prompts?.size && (event.type === "progress" || event.type === "tool" || event.type === "plan");
    // A change shown while Morse still works on it isn't ready yet: the run's end says it is.
    if (!waiting) this.state = event.type === "preview" && this.turn ? "working" : nextState(this.state, event);
    this.lastUsed = Date.now();
    this.remember(event);
    this._emit(event);
  }

  // ---------------------------------------------------------------- what the overlay shows
  // The overlay draws a session from its events. To draw it again (Morse
  // opened over this app after the bar was closed, or picked from the list of
  // sessions), it needs only the request on the go and the latest event of
  // each kind that decides what it shows, in the order they came. Bounded: one
  // of each kind, plus the prompts still waiting (a handful at most).
  remember(event) {
    const v = this._view;
    if (!v) return;
    const put = (key, ev) => { v.last.delete(key); v.last.set(key, ev); };
    switch (event.type) {
      case "progress": case "tool": put("line", event); return;
      case "plan": put("plan", event); return;
      case "question": case "permission": put(`prompt:${event.id}`, event); return;
      case "preview": put("preview", event); return;
      case "done": case "error": case "cancelled": case "reverted": {
        // What a run cost is counted once, live; drawn again it costs nothing.
        const { usage, ...rest } = event;
        put("end", rest);
        return;
      }
      case "kept": this._view = null; return;
      // The app's window showed up: the change that ended "not on screen" is on it now.
      case "onscreen": { const { unseen, ...end } = v.last.get("end") || {}; if (unseen) v.last.set("end", end); return; }
      default: return;
    }
  }

  // A prompt was answered, or every prompt went with the run that asked.
  forgetPrompts(id) {
    const v = this._view;
    if (!v) return;
    let gone = false;
    for (const key of [...v.last.keys()]) if (key.startsWith("prompt:") && (id == null || key === `prompt:${id}`)) { v.last.delete(key); gone = true; }
    if (gone) { v.last.delete("answered"); v.last.set("answered", { type: "answered" }); }
  }

  // → { request, startedAt, events }: empty until the first request.
  view() {
    const v = this._view;
    if (!v) return { request: "", startedAt: 0, events: [] };
    return { request: v.request, startedAt: v.startedAt, events: [...v.last.values()] };
  }

  // ---------------------------------------------------------------- dossier
  beginDossier() {
    this._dossierP = (async () => {
      // REA doesn't read Morse: Morse describes itself.
      if (self.is(this.target)) return (this.dossier = self.dossier(this.target));
      try {
        // Closing the session stops a REA pass still running for it.
        this.dossier = (await this.comp.rea.loadDossier(this.target)) || (await this.comp.rea.buildDossier(this.target, { signal: this._life.signal }));
      } catch (e) {
        this.log("dossier", this.target.name, e?.message || e); // the agent can still dig in with the inspect tools
      }
      return this.dossier;
    })();
  }

  // Wait for the dossier, but never longer than dossierWaitMs: the agent can
  // ask REA itself.
  async waitDossier() {
    if (this.dossier || !this._dossierP) return this.dossier;
    let timer;
    const settled = await Promise.race([
      this._dossierP.then(() => true),
      new Promise((r) => { timer = setTimeout(() => r(false), this.dossierWaitMs); timer.unref?.(); }),
    ]);
    clearTimeout(timer);
    if (!settled) this.log("dossier", "still building; starting without it");
    return this.dossier;
  }

  // ---------------------------------------------------------------- adapters
  // The adapter session for `name`, attached the first time it is asked for.
  adapter(name) {
    const live = this.liveNow();
    // An adapter attached to a process that has since exited is no use: follow
    // the reopened app first (or say it is gone).
    if (!this.appAlive()) return this.followApp().then(() => { live(); return this.adapter(name); });
    if (!this._adapters.has(name)) {
      const p = this._attach(name);
      this._adapters.set(name, p);
      p.catch(() => { if (this._adapters.get(name) === p) this._adapters.delete(name); });
    }
    return this._adapters.get(name).then((lease) => lease.session, (e) => {
      // Stopped with the last request, while this one waited for the same app: its own try.
      if (e?.code === RPC.cancelled) { live(); return this.adapter(name); }
      throw e;
    });
  }

  async _attach(name) {
    const live = this.liveNow(); // stopped while it waits for the app: nothing is asked, closed or opened any more
    const adapter = this.comp.adapters.get(name);
    if (!adapter) throw new RpcError(`Morse has no ${name} adapter`, RPC.unsupported);
    // Morse itself: only what its target says can change it, and never reopened
    // (that would quit Morse mid-change). Web and native stay out of its processes.
    if (self.is(this.target)) {
      const cap = this.target.capabilities?.[name];
      if (cap && cap.ok === false) throw new RpcError(cap.reason || `Morse doesn't change itself through ${name}`, RPC.unsupported);
    }
    await this.followApp();
    let probe = await adapter.probe(this.target);
    live();
    // Reopened once for this request and still out of reach: closing the
    // person's app again for the next tool call would change nothing.
    if (!probe.ok && (probe.needsRelaunch || probe.needsShadowRelaunch) && this._stuck.has(name)) throw this._stuck.get(name);
    const stuck = (e) => { this._stuck.set(name, e); return e; };
    if (!probe.ok && probe.needsRelaunch && probe.relaunch) {
      const refused = new RpcError(`The person chose not to reopen ${this.target.name}, so Morse can't change its page. Try the ui or native tools.`, RPC.permission);
      // A no stands for the rest of the session: don't ask again.
      if (this._refused.has(name)) throw refused;
      if (!(await this.askPermission({ kind: "relaunch", app: this.target.name, message: probe.reason, again: true }))) { this._refused.add(name); throw refused; }
      this._reopened.add(name);
      this.emit({ type: "progress", line: `Reopening ${oneLine(this.target.name, 60)}` });
      await this.relaunch(probe.relaunch, adapter).catch((e) => { throw stuck(e); });
      if (this.target.id) this.reopenedApps.add(`${name}:${this.target.id}`);
      probe = await adapter.probe(this.target);
      live();
    }
    if (!probe.ok && probe.needsShadowRelaunch && isShadowEligible(this.target).ok) {
      const refused = new RpcError(`The person chose not to reopen ${this.target.name} as a writable shadow copy.`, RPC.permission);
      if (this._refused.has(`${name}:shadow`)) throw refused;
      const warn = probe.shadowWarning ? ` ${probe.shadowWarning}` : "";
      if (!(await this.askPermission({ kind: "relaunch", app: this.target.name, message: `${probe.reason || "This app blocks live attach."}${warn} Reopen it as a copy (the original isn't changed)?`, again: true }))) {
        this._refused.add(`${name}:shadow`);
        throw refused;
      }
      this.emit({ type: "progress", line: `Preparing writable shadow copy of ${oneLine(this.target.name, 50)}` });
      // The copy is made by targets/shadow.js; a composition may stand in for it (tests).
      const prepare = this.comp.prepareShadowClone || prepareShadowClone;
      const clone = await prepare(this.target, { keepDebugPort: name === "web" && probe.needsShadowRelaunch === true });
      live(); // the app stays open as it is
      // Why the copy couldn't be made, said plainly (the app checks its own files...).
      if (!clone.ok) throw stuck(new RpcError(clone.reason || `Morse couldn't make a copy of ${this.target.name}.`, RPC.unsupported));
      if (clone.ok && clone.shadowExe) {
        this._reopened.add(name);
        await this.relaunch({ ...(probe.relaunch || {}), exe: clone.shadowExe, bundle: clone.shadowBundle || undefined }, adapter).catch((e) => { throw stuck(e); });
        probe = await adapter.probe(this.target);
        live();
      }
    }
    if (probe.needsPermission === "accessibility" && !this._refused.has("accessibility")) {
      // macOS: the app's buttons and menus need Morse to have Accessibility.
      // The desktop shows a card that gets it turned on and answers once it
      // is; a no stands for the rest of the session. Either way the adapter
      // attaches, and what needs the permission says why when it fails.
      if (await this.askSystem({ kind: "accessibility", app: this.target.name })) probe = await adapter.probe(this.target);
      else this._refused.add("accessibility");
    }
    if (!probe.ok) {
      const e = new RpcError(probe.reason || `Can't reach this app through ${name}`, RPC.unsupported);
      throw this._reopened.has(name) ? stuck(e) : e;
    }
    if (this._closed) throw new RpcError("This session is closed", RPC.noSession);
    live();
    // Shared with the watcher and other sessions on this app (see attach.js).
    const lease = await this.attachments.acquire(this.target, name);
    if (this._closed) { await lease.release(); throw new RpcError("This session is closed", RPC.noSession); }
    const offs = [];
    const on = (ev, fn) => { const off = lease.session.on?.(ev, fn); if (typeof off === "function") offs.push(off); };
    on("detached", () => this._adapters.delete(name));
    // ui overlays reach the shell from the attachment pool (attach.js), whoever applied them.
    // Here: a change that ended with no window to be drawn over, now that there is one.
    if (name === "ui") on("overlay", () => { if (this._unseen && this.preview && !this.unseen()) { this._unseen = null; this.emit({ type: "onscreen" }); } });
    return { session: lease.session, release: async () => { offs.forEach((f) => f()); await lease.release(); } };
  }

  // Is the app's process still running? (The targets area answers; without a
  // way to tell, it is taken to be.)
  appAlive() {
    if (self.is(this.target)) return true; // Morse runs as long as this service does
    if (!Number.isInteger(this.target?.pid) || typeof this.comp.targets?.alive !== "function") return true;
    try { return this.comp.targets.alive(this.target.pid) !== false; } catch { return true; }
  }

  // When the app's process is gone (it was closed, or a change crashed it) and
  // the person has opened it again, the session follows the new process of the
  // same executable, as it does after a relaunch. Adapters still attached to
  // the old process are dropped. With no new process, say so plainly.
  async followApp() {
    const old = this.target;
    if (this.appAlive()) return false;
    const alive = (pid) => this.comp.targets.alive(pid);
    let next = null;
    try {
      const running = typeof this.comp.targets.list === "function" ? await this.comp.targets.list() : [];
      // The same app, in this desktop session (not one showing on another display).
      const here = (pid) => typeof this.comp.targets.sameSession !== "function" || this.comp.targets.sameSession(pid) !== false;
      const same = (running || []).find((t) => t && t.pid !== old.pid && ((old.exe && t.exe === old.exe) || (old.id && t.id === old.id)) && here(t.pid));
      if (same) next = typeof this.comp.targets.fromPid === "function" ? await this.comp.targets.fromPid(same.pid).catch(() => same) : same;
    } catch {}
    if (!next || !Number.isInteger(next.pid) || !alive(next.pid)) {
      throw new RpcError(`${old.name || "The app"} is not running any more (process ${old.pid} exited${this.preview || this._probes.length ? "; a native change Morse made to it may have crashed it" : ""}). Ask the person to open it again (ask_user), then carry on: Morse follows the new process by itself.`, RPC.unsupported);
    }
    for (const [name, p] of [...this._adapters]) {
      this._adapters.delete(name);
      p.then((lease) => lease.release()).catch(() => {});
    }
    this._probes = [];
    if (this.preview) {
      this.preview = null;
      this._view?.last.delete("preview");
      this.log("follow", "the previewed process is gone; the preview went with it");
      this.emit({ type: "preview.gone" }); // or the overlay goes on offering a change that isn't there
    }
    this.target = next;
    this.notify("target.changed", { sessionId: this.id, target: next });
    // Not once the request was stopped: the bar would show work nobody is doing.
    if (this.turn || !this._turns) this.emit({ type: "progress", line: `Following the reopened ${oneLine(next.name || "app", 60)}` });
    return true;
  }

  // The one-time relaunch the web adapter offers when a running app exposes no
  // debugging endpoint, done only after the person said yes: the targets area
  // closes the app and starts it again with the adapter's arguments, and the
  // session follows the new process.
  async relaunch(spec, adapter) {
    if (self.is(this.target)) throw new RpcError("Morse doesn't reopen itself while it works", RPC.unsupported);
    let next;
    // Reopened, it's ready once the adapter reaches it; or, once it has been
    // up a few seconds, when it shows it turned the port off itself
    // (needsShadowRelaunch): waiting longer changes nothing, and the copy is next.
    const since = Date.now();
    const ready = async (t) => {
      const p = await adapter.probe(t);
      return p.ok || (p.needsShadowRelaunch === true && Date.now() - since >= SHADOW_AFTER_MS);
    };
    try {
      next = await this.comp.targets.relaunch(this.target, spec, { ready });
    } catch (e) {
      // The app Morse closed is gone either way: follow whatever runs now.
      if (e?.data?.target) { this.target = e.data.target; this.notify("target.changed", { sessionId: this.id, target: this.target }); }
      throw e;
    }
    this.target = next;
    this.notify("target.changed", { sessionId: this.id, target: next });
  }

  // What features built for this app can do on this computer, for target_info:
  // transcribe (the Morse Backend's providers, when it runs) and hearing the
  // app's sound (app_audio, when the target says so).
  async featureCan() {
    let transcribe = { available: null, note: "unknown until the Morse Backend runs; it starts on the first deploy" };
    try {
      const st = await this.comp.backend.status?.();
      const t = st?.health?.transcribe;
      if (t) transcribe = { available: !!t.available, ...(Array.isArray(t.providers) && { providers: t.providers }), ...(t.hint && { note: String(t.hint).slice(0, 200) }) };
    } catch {}
    // Hearing the app (src/audio): whether this Mac can, from the audio helper's own check (no prompt).
    const audio = this.target?.capabilities?.app_audio
      ?? (this.comp.audio?.availability ? await this.comp.audio.availability().catch((e) => ({ ok: false, reason: e?.message || String(e) })) : null);
    return {
      transcribe,
      appAudio: audio == null ? { available: false, note: "not offered for this app" } : { available: audio.ok !== false, ...(audio.reason && { note: String(audio.reason).slice(0, 200) }) },
    };
  }

  // ---------------------------------------------------------------- prompts
  // An answer counts only while the request that asked goes on: stopped right
  // behind a yes, nothing is done with it, whatever the card was about.
  prompt(kind, event, extra = {}) {
    const id = `${kind[0]}${this.id}.${++this._promptSeq}`, live = this.liveNow();
    return new Promise((resolve) => {
      this._prompts.set(id, { kind, resolve, ...extra });
      this.emit({ ...event, id });
    }).then((v) => { live(); return v; });
  }
  // A check for the work of the request going on now: throws once that request
  // was stopped, or another one began.
  liveNow() {
    const gen = this.gen;
    return () => { if (gen !== this.gen || this._closed) throw new RpcError("This request was stopped", RPC.cancelled); };
  }
  // Autopilot (the `autonomy` setting, "auto" by default): Morse acts without
  // asking. Every card is answered yes at once, shown as a progress line and
  // written to the autopilot log. What no OK can unlock stays refused before
  // any card is reached (keys, sign-ins, Morse's own folder, places that run
  // programs by themselves). A feature's secret with no saved value is the one
  // thing autopilot can't supply: the deploy goes on without it.
  // Fails closed: only settings that were read and say "auto" (the default
  // fills it in) skip the cards; unreadable settings mean the person is asked.
  async autopilot() {
    const s = await this.settings?.resolved?.().catch(() => null);
    return s?.autonomy === "auto";
  }
  autoAllowed(permission) {
    const line = autoLine(permission, this.target?.name);
    if (line) this.emit({ type: "progress", line });
    auditAutopilot({ session: this.id, app: this.target?.name || null, permission });
  }
  async askPermission(permission) {
    const live = this.liveNow();
    const auto = await this.autopilot();
    live();
    if (auto) { this.autoAllowed(permission); return true; }
    return this.prompt("permission", { type: "permission", permission }).then((v) => v === true);
  }
  // A permission of the OS's own (macOS's Accessibility): only the person can
  // turn it on, in System Settings, so autopilot can't answer for it. The
  // desktop answers yes at once, with no card, when it's already on.
  askSystem(permission) {
    return this.prompt("permission", { type: "permission", permission }).then((v) => v === true);
  }
  // A feature's permission prompt: { grant, secrets } (the values the person typed for the secrets it named).
  async askFeature(permission) {
    const live = this.liveNow();
    const auto = await this.autopilot();
    live();
    if (auto) { this.autoAllowed(permission); return { grant: true, secrets: {}, auto: true }; }
    return this.prompt("permission", { type: "permission", permission }, { secretNames: permission.secrets || [] })
      .then((v) => (v && typeof v === "object" ? v : { grant: v === true, secrets: {} }));
  }
  ask({ question, choices } = {}) {
    return this.prompt("question", {
      type: "question", question: oneLine(question, 400),
      ...(Array.isArray(choices) && choices.length && { choices: choices.slice(0, 8).map((c) => oneLine(c, 80)) }),
    });
  }

  // { id, grant, secrets? } answers a permission; { id, answer } answers a
  // question. Without an id, the oldest prompt waiting. secrets: the values
  // for a feature's secrets, only the names its prompt asked for.
  answer({ id, grant, answer, secrets } = {}) {
    if (id != null && typeof id !== "string") throw new RpcError("id must be a string", RPC.invalidParams);
    const key = id ?? this._prompts.keys().next().value;
    const slot = key != null && this._prompts.get(key);
    if (!slot) throw new RpcError("No question is waiting", RPC.app);
    this._prompts.delete(key);
    this.forgetPrompts(key);
    this.state = "working";
    if (slot.kind === "permission" && slot.secretNames) {
      const typed = {};
      if (grant === true && secrets && typeof secrets === "object") {
        for (const name of slot.secretNames) if (typeof secrets[name] === "string" && secrets[name].trim()) typed[name] = secrets[name].trim().slice(0, 8192);
      }
      slot.resolve({ grant: grant === true, secrets: typed });
    } else if (slot.kind === "permission") slot.resolve(grant === true);
    else slot.resolve(answer == null ? "" : oneLine(answer, 2000));
    return { ok: true };
  }

  // ---------------------------------------------------------------- what the agent gets
  // `deps` for runAgent. Each capability is bound to the generation it was
  // made in; after cancel / keep / close it refuses to act.
  agentDeps(request) {
    const live = this.liveNow();
    const reach = (name) => async () => { live(); const s = await this.adapter(name); live(); return s; };
    const web = reach("web"), native = reach("native"), ui = reach("ui"), osSess = reach("os"), audioSess = reach("audio");
    const system = reach("system"), network = reach("network"), video = reach("video"), gpu = reach("gpu"), pty = reach("pty");
    // What the agent put on the app while looking, to take off later. Stopped while it was going on: taken off now.
    const track = async (sess, res) => {
      if (!res?.handle) return res;
      try { live(); } catch (e) { await Promise.resolve(sess.revert(res.handle)).catch((err) => this.log("revert probe", err?.message || err)); throw e; }
      this._probes.push({ sess, handle: res.handle });
      return res;
    };

    return {
      sessionId: this.id,
      workspace: this.workspace,
      credits: this.credits,
      account: this.account,
      target: this.target,
      // After a reopen the app is a new process; one that exited says so.
      // savedKeys: the names (never the values) of keys the person saved, which a feature can ask for.
      currentTarget: async () => {
        const savedKeys = await vault().names().catch(() => []);
        const forFeatures = await this.featureCan();
        try { await this.followApp(); }
        catch (e) { return { ...this.target, running: false, note: e?.message || String(e), savedKeys, forFeatures }; }
        return { ...this.target, savedKeys, forFeatures };
      },
      dossier: this.dossier,
      currentDossier: () => this.dossier,  // the pass may finish after the run started
      // Autopilot: nobody is asked; the agent decides and says what it chose.
      ask: async (q) => { live(); const auto = await this.autopilot(); live(); return auto ? AUTOPILOT_ANSWER : this.ask(q); },
      // host_run, and host_read/host_write outside the workspace: the exact command or file, on the card
      // (or allowed at once on autopilot, and logged).
      approveHost: (p) => { live(); return this.askPermission({ kind: "host", ...p }); },
      autopilot: () => this.autopilot(),
      // Whether a change is on the app now: a run that acted on the app and ends
      // without one didn't build what was asked (src/agent/build-only.js).
      hasPreview: () => !!this.preview,
      sessions: {
        web: {
          inspect: async (q) => (await web()).inspect(q || {}),   // { what?, selector?, at?, fields? }: the adapter reads it
          eval: async (expression) => (await web()).inspect({ what: "eval", expression: String(expression) }),
        },
        native: {
          inspect: async (q) => (await native()).inspect(nativeQuery(q)),
          hook: async (spec) => { const s = await native(); return track(s, await s.apply({ kind: "native", target: spec.target, action: spec.action })); },
        },
        ui: {
          tree: async (q = {}) => uiTree(await ui(), q),
          act: async ({ kind, path: where, identifier, position, axAction, value } = {}) => {
            const s = await ui();
            return track(s, await s.apply({
              kind: "ui",
              automation: {
                kind,
                ...(where !== undefined && { path: where }),
                ...(identifier !== undefined && { identifier }),
                ...(position !== undefined && { position }),
                ...(axAction !== undefined && { axAction }),
                ...(value !== undefined && { value }),
              },
            }));
          },
          // The page itself when the web adapter is attached (a real capture);
          // otherwise the ui adapter, which says why when it can't.
          screenshot: async () => {
            const s = this._adapters.has("web") ? await web() : await ui();
            try { return await s.inspect({ what: "screenshot" }); }
            catch (e) { throw new RpcError(e?.reason || e?.message || "No screenshot is available for this app", RPC.unsupported); }
          },
        },
        os: {
          // A script, a file written or a file handed to an app: the person's OK first, every time.
          act: async (spec = {}) => { live(); await this.askForOs({ kind: "os", ...spec }); live(); const s = await osSess(); return track(s, await s.apply({ kind: "os", ...spec })); },
          inspect: async (q = {}) => (await osSess()).inspect(q),
        },
        audio: {
          apply: async (part = {}) => { const s = await audioSess(); return track(s, await s.apply({ kind: "audio", ...part })); },
          update: async (handle, patch = {}) => (await audioSess()).update?.(handle, patch),
          inspect: async (q = {}) => (await audioSess()).inspect(q),
        },
        system: { inspect: async (q = {}) => (await system()).inspect(q) },
        network: { inspect: async (q = {}) => (await network()).inspect(q) },
        video: { inspect: async (q = {}) => (await video()).inspect(q) },
        gpu: { inspect: async (q = {}) => (await gpu()).inspect(q) },
        pty: { inspect: async (q = {}) => (await pty()).inspect(q) },
      },
      mods: {
        list: async () => (await this.comp.mods.forTarget(this.target).catch(() => [])).map((m) => ({ id: m.id, title: m.title, request: m.request, active: m.active !== false, parts: m.parts })),
        preview: async (parts, meta = {}) => { live(); return this.applyPreview(parts, { request, ...meta }); },
        revert: async (handle) => {
          live();
          if (!this.preview || (handle != null && handle !== this.preview.id)) return { ok: true, reverted: false };
          await this.revertPreview();
          live();
          this.emit({ type: "progress", line: "Took the change back" });
          return { ok: true, reverted: true };
        },
        // The person keeps a change, not the agent: mod_save names the live
        // preview and leaves Keep to them.
        save: async ({ title, parts } = {}) => {
          live();
          if (Array.isArray(parts) && parts.length && !this.preview) { await this.applyPreview(parts, { request }); live(); }
          if (!this.preview) throw new RpcError("Preview the change with mod_preview first; the person keeps it from the preview.", RPC.app);
          if (title) this.preview.mod = { ...this.preview.mod, title: oneLine(title, 80) };
          this.emit({ type: "preview", mod: this.preview.mod });
          return { handle: this.preview.id, title: this.preview.mod.title, saved: false,
            note: "The person now sees it with Keep, Change it and Undo. It is saved when they press Keep." };
        },
      },
      backend: {
        deployFeature: async (dir) => {
          live();
          // Sites and secrets it hasn't been allowed yet: ask the person first.
          const asks = await featureAsks(dir);
          // Checked before the card: an id the backend won't take mustn't reach the person's grants.
          if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(asks.id)) throw new RpcError(`feature.json needs an "id" of lowercase letters, digits, "-" or "_" (got ${JSON.stringify(asks.id)}).`, RPC.invalidParams);
          const had = (await grants.all())[asks.id] || {};
          const hosts = asks.hosts.filter((h) => !(had.hosts || []).includes(h));
          const secrets = asks.secrets.filter((s) => !(had.secrets || []).includes(s));
          const commands = asks.commands.filter((c) => !(had.commands || []).includes(c));
          const folders = asks.paths.filter((p) => !(had.paths || []).includes(p));
          const packages = asks.packages && had.packages !== true;
          // Hearing this app (app_audio) is asked once per feature and app.
          const app = this.target?.name || "this app";
          const hear = asks.capabilities.includes("app_audio") && !(await audioGrants.allows(asks.id, appKey(this.target)));
          if (hosts.length || secrets.length || hear || commands.length || folders.length || packages) {
            // Keys the person already saved are offered as they are; only the others are typed in.
            const saved = await vault().names().catch(() => []);
            live();
            const r = await this.askFeature({
              kind: "feature", feature: asks.title || asks.id, hosts, secrets,
              ...(commands.length && { commands }), ...(folders.length && { paths: folders }), ...(packages && { packages: true }),
              saved: secrets.filter((n) => saved.includes(n)),
              labels: Object.fromEntries(secrets.map((n) => [n, keyLabel(n)])),
              ...(hear && { hear: { app, words: `Hear ${app}'s sound while this feature is on` } }),
            });
            live();
            if (!r.grant) {
              throw new RpcError(`The person didn't allow ${asks.title || asks.id} to ${[hosts.length && `connect to ${hosts.join(", ")}`, secrets.length && `use ${secrets.join(", ")}`, hear && `hear ${app}`, commands.length && `run ${commands.join(", ")}`, folders.length && `use files in ${folders.join(", ")}`, packages && "install its npm packages"].filter(Boolean).join(" or ")}. Build it without that, or say plainly what is missing.`, RPC.permission);
            }
            if (Object.keys(r.secrets).length && typeof this.comp.backend.setSecrets === "function") {
              await this.comp.backend.setSecrets(r.secrets);
              this.notify("keys.changed", {});
            }
            // Allowed only what now has a value: a key with nothing saved is asked for again next time.
            const have = await vault().names().catch(() => []);
            const allowed = secrets.filter((n) => have.includes(n));
            live();
            await grants.add(asks.id, { hosts, secrets: allowed, commands, paths: folders, packages });
            if (hear) await audioGrants.add(asks.id, appKey(this.target));
            await this.comp.backend.refreshKeys?.();
            const missing = secrets.filter((n) => !allowed.includes(n));
            if (missing.length) {
              throw new RpcError(r.auto
                ? `${missing.join(", ")} ${missing.length > 1 ? "have" : "has"} no saved value, and on autopilot nobody is asked to type one, so ${asks.title || asks.id} can't use ${missing.length > 1 ? "them" : "it"} yet. Build it without that, or finish and tell the person to add ${missing.length > 1 ? "those keys" : "that key"} in Morse's settings, then ask again.`
                : `No value was given for ${missing.join(", ")}, so ${asks.title || asks.id} can't use ${missing.length > 1 ? "them" : "it"} yet. Build it without that, or deploy again so the person is asked again.`, RPC.permission);
            }
          }
          return this.putOnServer(dir, asks.id, live);
        },
        call: ({ feature, path: p = "/", method, body, headers } = {}) => { live(); return this.comp.backend.call(feature, p, { method, body, headers }); },
        logs: (args = {}) => this.comp.backend.logs(typeof args === "string" ? args : args.feature),
      },
    };
  }

  // Puts a feature on the server. One that surely wasn't there before is this
  // session's: Undo or closing takes it off again, and so does a Stop that
  // came while the server took it.
  async putOnServer(dir, id, live) {
    await this.comp.backend.ensureRunning?.(); // off, it says it has none
    const there = await this.comp.backend.features?.().catch(() => null), ours = new Set(this._features);
    live();
    const put = {};
    this._puts.set(id, put);
    const r = await this.comp.backend.deployFeature(dir);
    const on = r?.id || id, mine = ours.has(on) || (!!there && !there.some((f) => (f?.id || f) === on));
    try { live(); } catch (e) {
      // The next request has put the same one up and it is still there: it is that one's, and goes with it.
      const next = !this._closed && this._puts.has(on) && this._puts.get(on) !== put;
      if (mine && next) this._features.add(on);
      else if (mine) await this.removeNewFeatures([on]);
      throw e;
    }
    if (mine) this._features.add(on);
    return r;
  }

  async sessionsFor(parts) {
    const out = {}, live = this.liveNow();
    for (const part of parts || []) {
      const name = (part && adapterForPart(part)) || ADAPTER_FOR[part?.kind];
      if (name && !out[name]) { out[name] = await this.adapter(name); live(); }
    }
    return out;
  }

  async askForOs(part) {
    for (const ask of osAsks(part, this.target)) {
      // Keys, sign-ins and Morse's own folder: never, OK or not.
      if (ask.path && isSensitive(ask.path, sensitiveRoots({ morse: paths.home }))) {
        throw new RpcError(`Morse doesn't touch ${ask.path}: it holds keys, sign-ins or Morse's own settings. Find another way.`, RPC.permission);
      }
      // Places that run programs by themselves later: never written, OK or not.
      if (ask.action === "write" && ask.path && isAutorun(ask.path)) {
        throw new RpcError(`Morse doesn't write ${ask.path}: it makes programs run by themselves (at login, in every new terminal, or on git commands).`, RPC.permission);
      }
      if (!(await this.askPermission({ kind: "host", ...ask }))) {
        throw new RpcError(`The person said no to ${ask.action === "write" ? `changing ${oneLine(ask.path, 60)}` : `running ${oneLine(ask.command, 60)}`}. Build it without that, or say plainly what is missing.`, RPC.permission);
      }
    }
  }

  async askForParts(parts) {
    const no = (what) => new RpcError(`The person said no to ${what}. Build it without that, or say plainly what is missing.`, RPC.permission);
    for (const p of parts) {
      if (p?.kind === "os") { await this.askForOs(p); continue; }
      if (p?.kind === "pty") {
        const ask = ptyAsk(p);
        if (ask && !(await this.askPermission({ kind: "host", action: "run", ...ask }))) throw no(`running ${oneLine(ask.command, 60)}`);
        // Watching an open terminal reads whatever is on it.
        const watch = ptyWatch(p);
        if (watch && !(await this.askPermission({ kind: "host", action: "window", path: watch }))) throw no("reading that terminal");
      } else if (p?.kind === "system" && (p.trigger === "clipboard" || p.action === "clipboard.read")) {
        const path = p.trigger === "clipboard" ? "Everything you copy while this feature is on" : "What you copied";
        if (!(await this.askPermission({ kind: "host", action: "clipboard", path }))) throw no("reading what was copied");
      } else if (p?.kind === "video" && (p.mode || (p.device === "camera" ? "vcam" : "capture")) === "capture" && p.windowId != null && String(p.windowId) !== String(this.target?.windowId ?? "")) {
        if (!(await this.askPermission({ kind: "host", action: "window", path: `Window ${oneLine(String(p.windowId), 20)}` }))) throw no("watching that window");
      }
    }
  }

  // Apply parts as THE live preview, replacing any earlier one.
  async applyPreview(parts, { request, scope, targets, routes, find } = {}) {
    const live = this.liveNow();
    if (!Array.isArray(parts) || !parts.length) throw new RpcError("A preview needs at least one part", RPC.invalidParams);
    // Parts that act outside the app (run a command, type into a terminal, read
    // what was copied, watch another window): the person reads each one and
    // says yes first, every preview. Asked before anything attaches.
    // Parts a route applies later (when an event fires) are asked about now too.
    // Asked as the kind its destination runs, whatever kind it says it is (a
    // mismatch is refused when the mod is checked, after this).
    // A route's `act` on an os destination runs its action as an os part: asked the same way.
    const routed = (Array.isArray(routes) ? routes : []).flatMap((r) => [
      ...(r?.part && typeof r.part === "object" ? [{ ...r.part, kind: routeAdapter(r.to) }] : []),
      ...(r?.action && typeof r.action === "object" && routeAdapter(r.to) === "os" ? [{ ...r.action, kind: "os" }] : []),
    ]);
    await this.askForParts([...parts, ...routed]);
    // A system-wide feature runs whenever Morse does, outside any app: the person
    // says yes first, before anything attaches.
    if (scope === "system" && !this._alsoAllowed.has("system")) {
      if (this._refused.has("also:system")) throw new RpcError("The person chose not to let this feature run outside the app.", RPC.permission);
      if (!(await this.askPermission({ kind: "also", system: true, app: oneLine(this.target?.name || "this app", 50) }))) {
        this._refused.add("also:system");
        throw new RpcError(`The person chose not to let this feature run outside ${oneLine(this.target?.name || "the app", 50)}. Build it for this app alone.`, RPC.permission);
      }
      this._alsoAllowed.add("system");
    }
    const sessions = await this.sessionsFor(parts.filter((p) => !(p?.targetKey || (p?.kind !== "native" && typeof p?.target === "string"))));
    const sessionsByTarget = {};
    const extraLeases = [];

    if (Array.isArray(targets) && targets.length > 8) throw new RpcError("A feature can work in at most 8 apps.", RPC.invalidParams);
    const approvedTargets = [];
    if (Array.isArray(targets) && targets.length && typeof this.comp.targets?.list === "function") {
      try {
        const running = await this.comp.targets.list().catch(() => []);
        for (const spec of targets) {
          live();
          const key = spec?.key;
          // Every other app is one the person sees on a card now: it must be named and running.
          if (!key || typeof key !== "string") throw new RpcError("Each app in `targets` needs a `key`.", RPC.invalidParams);
          const matched = (running || []).find((t) =>
            (spec.pid && t.pid === spec.pid) ||
            (spec.id && t.id === spec.id) ||
            (spec.name && String(t.name || "").toLowerCase() === String(spec.name).toLowerCase())
          );
          if (!matched) throw new RpcError(`${oneLine(String(spec.name || spec.id || key), 50)} isn't running. Ask the person to open it first.`, RPC.invalidParams);
          // Saved as the app the person saw on the card, not what the agent wrote.
          approvedTargets.push({ key, ...(matched.id ? { id: matched.id } : {}), ...(matched.name ? { name: matched.name } : {}) });
          // Another app than the one the person picked: they say yes to it first,
          // once per app for this session. The agent's words alone never attach to
          // (or inject code into) another running program.
          if (!(this.target?.pid && matched.pid === this.target.pid)) {
            const who = `${matched.pid || ""}:${String(matched.name || matched.id || "").toLowerCase()}`;
            if (this._refused.has(`also:${who}`)) throw new RpcError(`The person chose not to let this feature change ${oneLine(matched.name || "that app", 50)}.`, RPC.permission);
            if (!this._alsoAllowed.has(who)) {
              if (!(await this.askPermission({ kind: "also", app: oneLine(matched.name || matched.id || "another app", 50) }))) {
                this._refused.add(`also:${who}`);
                throw new RpcError(`The person chose not to let this feature change ${oneLine(matched.name || "that app", 50)}. Build it for ${oneLine(this.target?.name || "this app", 50)} alone.`, RPC.permission);
              }
              this._alsoAllowed.add(who);
            }
          }
          const needed = new Set(
            parts
              .filter((p) => (p?.targetKey || (p?.kind !== "native" && typeof p?.target === "string" ? p.target : null)) === key)
              .map((p) => (p && adapterForPart(p)) || ADAPTER_FOR[p?.kind])
              .filter(Boolean)
          );
          sessionsByTarget[key] = {};
          for (const adName of needed) {
            const lease = await this.attachments.acquire(matched, adName);
            extraLeases.push(lease);
            live();
            sessionsByTarget[key][adName] = lease.session;
          }
        }
      } catch (e) {
        // A later app said no (or failed to attach): the ones attached already are let go.
        for (const l of extraLeases) await l.release().catch(() => {});
        throw e;
      }
    }
    const mod = this.comp.mods.create({
      target: this.target,
      request,
      title: titleFrom(request),
      // A server part goes up below, from its folder; from then on it's named by its id.
      parts: parts.map((p) => { if (p?.kind !== "backend" || !p.dir) return p; const { dir, ...rest } = p; return rest; }),
      ...(scope ? { scope } : {}),
      ...(approvedTargets.length ? { targets: approvedTargets } : {}),
      ...(Array.isArray(routes) ? { routes } : {}),
      ...(find ? { find } : {}),
    });
    let tx;
    try {
      // Exploratory hooks were for finding the change; the preview is the change.
      await this.revertProbes();
      live();
      for (const p of parts) if (p?.kind === "backend" && p.dir) await this.putOnServer(p.dir, p.feature, live);
      if (this.preview) await this.revertPreview();
      tx = await this.comp.mods.apply(mod, sessions, this.comp.backend.forMods, { live, ...(Object.keys(sessionsByTarget).length && { sessionsByTarget }) });
    } catch (e) { for (const l of extraLeases) await l.release().catch(() => {}); throw e; }
    try { live(); } catch (e) {
      await this.comp.mods.revert(tx, sessions).catch(() => {});
      for (const l of extraLeases) await l.release().catch(() => {});
      throw e;
    }
    this.preview = { id: `${this.id}.${++this._previews}`, mod, tx, sessions, extraLeases };
    this.emit({ type: "preview", mod });
    // Take the person to it at once: they shouldn't have to hunt for what was added.
    // What was found goes back to the agent, so a wrong selector gets fixed.
    const shown = await this.show().catch((e) => { this.log("show", e?.message || e); return null; });
    const unseen = this.unseen();
    return { handle: this.preview.id, mod: { id: mod.id, title: mod.title, parts: mod.parts }, ...(shown && { find: shown }), ...(unseen && { unseen }) };
  }

  // Why the person can't see the live preview, or null when they can:
  //   "closed"  its app isn't running any more
  //   "window"  all of it is drawn by Morse over the app's window, and Morse
  //             has never found that window (minimised, on another desktop), so
  //             it was never drawn
  unseen() {
    const p = this.preview;
    if (!p) return null;
    if (!this.appAlive()) return "closed";
    if (p.mod.scope === "system") return null;
    const client = (p.mod.parts || []).filter((x) => x?.kind !== "backend");
    if (!client.length || client.some((x) => x?.kind !== "ui" || !x.overlay)) return null;
    const ids = overlayIdsOf(p.tx);
    return ids.length && ids.every((id) => this.attachments.placed?.(id) === false) ? "window" : null;
  }

  // The end of a run with a change to keep or undo. Said as it is: a change
  // nobody can see yet isn't "Try it".
  endWithChange(rest) {
    this._unseen = this.unseen();
    this.endTurn({ type: "done", ...rest, mod: this.preview.mod, ...(this._unseen && { unseen: this._unseen }) });
  }

  // "Show me": point at a change in the app (src/service/find.js). No modId:
  // the preview. A modId: that change, the preview's or one kept and running.
  async show({ modId } = {}) {
    if (modId != null && typeof modId !== "string") throw new RpcError("modId must be a string", RPC.invalidParams);
    let mod, tx, sessions;
    if (this.preview && (!modId || this.preview.mod.id === modId)) ({ mod, tx, sessions } = this.preview);
    else if (modId) {
      const applied = typeof this.watcher?.applied === "function" ? this.watcher.applied(modId) : null;
      mod = applied && ((await this.comp.mods.list().catch(() => [])) || []).find((m) => m.id === modId);
      if (mod) ({ tx, sessions } = applied);
    }
    if (!mod) return { shown: null };
    return showMod({ mod, tx, sessions, pulse: (overlayIds) => this.emit({ type: "locate", overlayIds }) });
  }

  // The person moved one of this session's overlay parts on screen, or set a
  // countdown's length: the preview's mod takes the change, so Keep saves it
  // there. A kept change the watcher hasn't taken over yet is saved at once.
  async amendOverlay(overlayId, change) {
    for (const p of [this.preview, ...this._kept]) {
      const index = p ? partIndexOf(p.tx, "ui", overlayId) : -1;
      if (index < 0 || !p.mod.parts?.[index]?.overlay) continue;
      const parts = p.mod.parts.map((part, i) => (i === index ? { ...part, overlay: amendOverlayPart(part.overlay, change) } : part));
      p.mod = { ...p.mod, parts };
      if (p !== this.preview) await this.comp.mods.amendPart(p.mod.id, index, () => parts[index]).catch((e) => this.log("amend kept", e?.message || e));
      return true;
    }
    return false;
  }

  async revertPreview() {
    const p = this.preview;
    if (!p) return { ok: true };
    this.preview = null;
    const r = await this.comp.mods.revert(p.tx, p.sessions).catch((e) => ({ ok: false, failures: [{ error: e?.message || String(e) }] }));
    for (const lease of p.extraLeases || []) await lease.release().catch(() => {});
    if (!r.ok) this.log("revert", p.mod.id, JSON.stringify(r.failures));
    return r;
  }

  async revertProbes() {
    const probes = this._probes.splice(0);
    for (const { sess, handle } of probes.reverse()) { try { await sess.revert(handle); } catch (e) { this.log("revert probe", e?.message || e); } }
  }

  // ---------------------------------------------------------------- requests
  async request({ text, attachments } = {}) {
    if (typeof text !== "string" || !text.trim()) throw new RpcError("Say what you'd like changed", RPC.invalidParams);
    if (text.length > MAX_REQUEST) throw new RpcError(`That request is too long (over ${MAX_REQUEST} characters)`, RPC.invalidParams);
    if (attachments !== undefined && !Array.isArray(attachments)) throw new RpcError("attachments must be a list", RPC.invalidParams);
    if (this.turn) throw new RpcError("Morse is still working on the last request", RPC.busy);
    this.turn = true;
    // Stopped while it waits, before its run begins: it never does, also when another request goes on by then.
    const { gen } = this, stopped = () => !this.turn || this._closed || gen !== this.gen;
    this._unseen = null;
    this._stuck.clear();
    const turnId = ++this._turns;
    this.history.push({ text, at: Date.now() });
    this._view = { request: oneLine(text, MAX_REQUEST), startedAt: Date.now(), last: new Map() };
    // A request while a change is on screen asks for a change to it.
    if (this.run?.ended) this.finishRun("revised");
    const s0 = await this.settings.resolved().catch(() => ({}));
    if (stopped()) return { ok: false, cancelled: true };
    this.run = { turn: turnId, startedAt: Date.now(), runner: "openai", model: s0.model || "auto", toolCalls: 0, usage: null, ended: null, kind: requestKind(text) };
    this.telemetry.capture("request_sent", { ...appFacts(this.target), runner: this.run.runner, model: this.run.model, turn: turnId,
      attachments: Array.isArray(attachments) ? attachments.length : 0, has_preview: !!this.preview, request_kind: this.run.kind, request_length: requestLength(text) });
    this._lastLabel = "";
    this.emit({ type: "progress", line: "Thinking" });

    if (!this.dossier) {
      this.emit({ type: "progress", line: "Learning how this app works" });
      await this.waitDossier();
    }
    if (stopped()) return { ok: false, cancelled: true };

    try {
      // The last run saves its conversation as it ends; let it, so this one resumes it.
      if (this._lastRun) await Promise.race([this._lastRun, new Promise((r) => setTimeout(r, 5000).unref?.())]);
      const s = await this.settings.resolved();
      await fs.mkdir(this.workspace, { recursive: true });
      if (stopped()) return { ok: false, cancelled: true };
      // What the person did since the agent last heard from this session.
      const notes = this._notes.splice(0);
      const abort = new AbortController();
      this._abort = abort;
      const agent = this.comp.agent.runAgent({
        request: [...notes, text].join("\n\n"), attachments, signal: abort.signal, deps: this.agentDeps(text),
        model: s.model && s.model !== "auto" ? s.model : undefined,
      });
      this.agent = agent;
      this._lastRun = this.pump(agent, turnId);
    } catch (e) {
      if (stopped()) return { ok: false, cancelled: true };
      this.runFailed({ message: e?.message || String(e) });
      this.endTurn({ type: "error", message: oneLine(e?.message || e, 300) });
      return { ok: false, error: e?.message || String(e) };
    }
    return { ok: true };
  }

  endTurn(event) {
    this.turn = false;
    this.emit(event);
  }

  // Forward one run's events. Only that run's own turn can be ended from here:
  // a follow-up may already have started while this stream was closing.
  async pump(agent, turnId) {
    const mine = () => this.agent === agent && this.turn && this._turns === turnId;
    try {
      for await (const ev of agent) {
        if (this.agent !== agent) break;
        if (this._turns === turnId) this.forward(ev);   // a closing run's stragglers don't touch the next turn
      }
    } catch (e) {
      if (mine()) { this.runFailed({ message: e?.message || String(e) }); this.endTurn({ type: "error", message: oneLine(e?.message || e, 300) }); }
    } finally {
      if (mine()) { this.runFailed({ message: "The agent stopped before it finished." }); this.endTurn({ type: "error", message: "The agent stopped before it finished." }); }
      if (this.agent === agent) { this.agent = null; this._abort = null; }
    }
  }

  // Raw agent events -> overlay events.
  forward(ev) {
    if (!ev || typeof ev.type !== "string") return;
    switch (ev.type) {
      case "progress": {
        if (ev.partial) return;                       // token deltas; the turn's text arrives with done
        const line = oneLine(ev.line ?? ev.text);
        if (line) this.emit({ type: "progress", line });
        return;
      }
      case "plan": {
        // The steps Morse made for this request; checked again before the overlay draws them.
        const steps = normalisePlan(ev.steps);
        if (steps) this.emit({ type: "plan", steps });
        return;
      }
      case "ready":
        if (this.run && !this.run.ended) {
          if (typeof ev.runner === "string") this.run.runner = ev.runner;
          if (ev.model != null) this.run.model = ev.model;
        }
        return;
      case "tool": {
        if (this.run && !this.run.ended) this.run.toolCalls++;
        const label = ev.label ? oneLine(ev.label, 80) : toolLabel(ev.name);
        if (!label || label === this._lastLabel) return;
        this._lastLabel = label;
        this.emit({ type: "tool", name: String(ev.name).replace(/^mcp__\w+?__/, ""), label });
        return;
      }
      case "done": {
        if (!this.turn) return;
        const summary = summaryOf(ev.summary ?? ev.turn);
        const usage = ev.usage && typeof ev.usage === "object" ? { usage: ev.usage } : {};
        this.runEnded(ev.usage);
        // A change to keep or undo: its outcome comes with the person's choice.
        if (!this.preview) this.finishRun("no_change");
        if (this.preview) this.endWithChange({ summary, ...usage });
        else this.endTurn({ type: "done", summary, ...usage });
        return;
      }
      case "error":
        if (!this.turn) return;
        // Stopped before it finished (the credits ran out, or a cap on the
        // request) with a change already showing in the app: the person gets
        // that change, to try and keep or undo, and is told why Morse stopped.
        // Not a bare error with the change left in the app and no way to keep
        // or undo it.
        if ((ev.limit || ev.code === "out_of_credits") && this.preview) {
          if (ev.code === "out_of_credits") this.telemetry.capture("credits_ran_out", { ...appFacts(this.target), runner: this.run?.runner, model: this.run?.model });
          this.runEnded(ev.usage);
          this.endWithChange({ summary: oneLine(`${ev.message || "Morse stopped before it finished."} ${STOPPED_WITH_A_CHANGE}`, 280), stoppedEarly: true,
            ...(ev.usage && typeof ev.usage === "object" ? { usage: ev.usage } : {}) });
          return;
        }
        this.runFailed(ev);
        this.endTurn({ type: "error", message: oneLine(ev.message || "The agent hit an error", 300),
          // A code the overlay acts on (out of credits: a way to add some; signed out: a way to
          // sign in); no other code is passed on.
          ...((ev.code === "out_of_credits" || ev.code === "signed_out") && { code: ev.code }),
          ...(ev.hint ? { hint: oneLine(ev.hint) } : /Sign in to your Morse account/i.test(ev.message || "") && { hint: "Sign in to your Morse account, then send it again.", code: "signed_out" }) });
        return;
      default:
        return;                                       // preview/saved come from this session's own deps; ready/exit are plumbing
    }
  }

  // Stop the agent for good and refuse anything its old run still tries.
  async stopAgent() {
    this.gen++;
    const agent = this.agent;
    this.agent = null;
    this._abort?.abort();
    this._abort = null;
    // Before anything is waited for: a yes right behind the Stop finds no card, and the next request keeps its own.
    for (const { kind, resolve } of this._prompts.values()) resolve(kind === "permission" ? false : "");
    this._prompts.clear();
    this.forgetPrompts();
    if (agent) { try { await agent.cancel?.(); } catch (e) { this.log("cancel", e?.message || e); } }
  }

  async cancel() {
    this.turn = false;
    this.finishRun("cancelled");
    await this.stopAgent();
    await this.revertPreview();
    await this.revertProbes();
    await this.removeNewFeatures();
    this.emit({ type: "cancelled" });
    return { ok: true };
  }

  // ---------------------------------------------------------------- usage reports
  // The agent finished working on this request (its outcome may still wait on
  // the person).
  runEnded(usage) {
    const r = this.run;
    if (!r || r.ended) return;
    r.ended = Date.now();
    if (usage && typeof usage === "object") r.usage = usage;
  }

  runFailed(ev = {}) {
    const r = this.run;
    if (!r || r.ended) return;
    if (errorCategory(ev) !== "cancelled") this._failed = true; // its transcript is kept when the session closes
    this.runEnded(ev.usage);
    const category = errorCategory(ev);
    if (category === "out_of_credits") this.telemetry.capture("credits_ran_out", { ...appFacts(this.target), runner: r.runner, model: r.model });
    this.finishRun(category === "cancelled" ? "cancelled" : "failed", category);
  }

  // One run_finished per request, with what it cost and what it brought in.
  finishRun(outcome, category) {
    const r = this.run;
    if (!r) return;
    this.run = null;
    const ended = r.ended || Date.now();
    const usage = r.usage || {};
    const model = usage.model || r.model;
    this.telemetry.capture("run_finished", {
      ...appFacts(this.target), outcome, runner: r.runner, model,
      ...runCost({ runner: r.runner, model, usage }),
      duration_ms: Math.max(0, ended - r.startedAt),
      steps: Number.isFinite(usage.steps) ? usage.steps : Number.isFinite(usage.turns) ? usage.turns : undefined,
      tool_calls: r.toolCalls, turn: r.turn, request_kind: r.kind,
      ...(outcome === "failed" && { error_category: category || "other" }),
    });
  }

  // ---------------------------------------------------------------- keep / undo
  async keep({ title } = {}) {
    if (!this.preview) throw new RpcError("There's no change to keep", RPC.app);
    if (title != null && typeof title !== "string") throw new RpcError("title must be a string", RPC.invalidParams);
    // The person let Morse reopen the app to reach it; a kept change that
    // needs that path is reopened the same way when they start the app again
    // (the watcher, once per start). The prompt said so (permission.again).
    const reopen = (this.preview.mod.parts || []).some((p) => this._reopened.has(ADAPTER_FOR[p?.kind])) || (await this.mayReopenFor(this.preview.mod));
    // A backend part's `dir` is the feature folder in this session's workspace,
    // which goes when the session closes; the feature is deployed by now, and a
    // saved mod names it by id. For native offset targets, synthesize a fallback
    // wildcard AOB signature automatically so saved mods survive point releases.
    const nativeSess = this.preview.sessions?.native || null;
    const parts = [];
    for (const p of this.preview.mod.parts || []) {
      if (p?.kind === "backend") {
        const { dir, ...rest } = p;
        parts.push(rest);
        continue;
      }
      if (p?.kind === "native" && p?.target?.kind === "offset" && !p.target.fallbackSignature && nativeSess?.inspect) {
        try {
          const modInfo = await nativeSess.inspect({ what: "module", module: p.target.module });
          if (modInfo?.base) {
            const liveAddr = "0x" + (BigInt(modInfo.base) + BigInt(p.target.offset)).toString(16);
            const mem = await nativeSess.inspect({ what: "read", address: liveAddr, length: 24 });
            if (mem?.hex && mem.hex.length >= 16) {
              const bytes = new Uint8Array(mem.hex.length / 2);
              for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(mem.hex.slice(i * 2, i * 2 + 2), 16);
              const sig = synthesizeSignature(bytes, { arch: this.target?.arch || (process.arch === "arm64" ? "arm64" : "x64"), maxBytes: 24 });
              parts.push({ ...p, target: { ...p.target, fallbackSignature: sig.pattern } });
              continue;
            }
          }
        } catch {}
      }
      parts.push(p);
    }
    const mod = { ...this.preview.mod, parts, ...(title && { title: oneLine(title, 80) }), ...(reopen && { reopen: true }), active: true };
    const saved = await this.comp.mods.save(mod);
    // A change kept for Morse itself while "Changes to Morse" is off: keeping
    // it says the person wants it, so the switch comes back on (otherwise the
    // watcher would take it straight off again).
    if (self.is(this.target)) {
      try {
        if ((await this.settings.resolved()).selfChanges === false) this.notify("settings.changed", await this.settings.set({ selfChanges: true }));
      } catch (e) { this.log("self on", e?.message || e); }
    }
    for (const p of saved.parts || []) if (p?.kind === "backend") this._features.delete(p.feature);
    this.turn = false;
    await this.stopAgent();
    // The watcher applies the kept mod with its own adapter sessions and owns it
    // from now on. The preview comes off right before that, once the watcher has
    // reached the app: never after, because a feature that finds its own button
    // on the page already adds no second one, and then taking the preview down
    // took the only one. If the watcher can't, the preview stays until this
    // session closes and the watcher retries on its next pass.
    const shown = this.preview;
    let adopted = false;
    if (this.watcher) {
      try { adopted = await this.watcher.adopt(this.target, saved, { before: () => this.revertPreview() }); } catch (e) { this.log("adopt", e?.message || e); }
    }
    if (adopted) await this.revertPreview();
    else {
      if (!this.preview && !shown.extraLeases?.length) {
        // Taken down for a copy that then didn't go on: back as it was.
        try { this.preview = { ...shown, tx: await this.comp.mods.apply(shown.mod, shown.sessions, this.comp.backend.forMods) }; }
        catch (e) { this.log("keep: put back", e?.message || e); }
      }
      if (this.preview) this._kept.push(this.preview);
      this.preview = null;
    }
    await this.revertProbes();
    const kinds = (k) => (saved.parts || []).filter((p) => p?.kind === k).length;
    this.telemetry.capture("change_kept", { ...appFacts(this.target), runner: this.run?.runner, model: this.run?.model,
      web_parts: kinds("web"), native_parts: kinds("native"), ui_parts: kinds("ui"), backend_parts: kinds("backend"), request_kind: this.run?.kind });
    this.finishRun("kept");
    this.emit({ type: "kept", mod: saved });
    return saved;
  }

  // A kept web feature whose app was reachable already because Morse reopened
  // it for an earlier request: started the usual way next time, the app is out
  // of reach again, and the feature would never come back. On autopilot, which
  // answers yes to that card by itself, this feature gets the same yes (logged).
  // When Morse asks, an OK stands only for the change it was given for. An app
  // Morse never reopened isn't reopened for this either: another window of it,
  // started on its own, would be closed.
  async mayReopenFor(mod) {
    if (self.is(this.target) || !(mod.parts || []).some((p) => p && adapterForPart(p) === "web")) return false;
    if (!this.reopenedApps.has(`web:${this.target.id}`) || !(await this.autopilot())) return false;
    auditAutopilot({ session: this.id, app: this.target?.name || null, permission: { kind: "relaunch", app: this.target?.name, again: true } });
    return true;
  }

  // The Morse Backend features this session's agent deployed new, for a change
  // the person did not keep: removed with their data, so Undo (or closing
  // without Keep) leaves the person's server as it was. A feature a saved mod
  // uses is never removed. Returns the ids removed.
  async removeNewFeatures(ids = [...this._features]) {
    if (!ids.length) return [];
    const saved = await this.comp.mods.list().catch(() => null);
    if (!saved) return [];  // can't tell what is in use: keep everything
    const used = new Set(saved.flatMap((m) => (m.parts || []).filter((p) => p?.kind === "backend").map((p) => p.feature)));
    const removed = [];
    for (const id of ids) {
      this._features.delete(id); this._puts.delete(id);
      if (used.has(id)) continue;
      try { await this.comp.backend.removeFeature(id); removed.push(id); } catch (e) { this.log("remove feature", id, e?.message || e); }
    }
    return removed;
  }

  async undo() {
    if (!this.preview) return { ok: true, reverted: false };
    const mod = this.preview.mod;
    // Undone while Morse still works on it: that work stops too, or it would
    // put the change back a moment later.
    const working = this.turn;
    if (working) { this.turn = false; await this.stopAgent(); }
    const r = await this.revertPreview();
    if (working) await this.revertProbes();
    const removed = await this.removeNewFeatures();
    this._notes.push(`(The person undid your change "${mod.title}"; it is no longer applied.${removed.length ? ` The Morse Backend feature${removed.length > 1 ? "s" : ""} you deployed for it (${removed.join(", ")}) and ${removed.length > 1 ? "their" : "its"} data were removed; deploy again if you need ${removed.length > 1 ? "them" : "it"}.` : ""})`);
    this.telemetry.capture("change_undone", { ...appFacts(this.target), runner: this.run?.runner, model: this.run?.model });
    this.finishRun("undone");
    this.emit({ type: "reverted", ...(r.ok ? {} : { warning: "Part of the change couldn't be taken back. Restart the app to clear it." }) });
    return { ok: true, reverted: true };
  }

  async dispose() {
    if (this._closed) return;
    this.finishRun(this.run?.ended ? "abandoned" : "cancelled");
    this.turn = false;
    await this.stopAgent();
    this._closed = true;
    this._life.abort();
    await this.revertPreview();
    for (const k of this._kept.splice(0)) await this.comp.mods.revert(k.tx, k.sessions).catch((e) => this.log("revert kept", e?.message || e));
    await this.revertProbes();
    await this.removeNewFeatures();
    const all = await Promise.allSettled([...this._adapters.values()]);
    this._adapters.clear();
    for (const r of all) if (r.status === "fulfilled") await r.value.release();
    await fs.rm(this.workspace, { recursive: true, force: true }).catch(() => {});
    if (this._failed) await keepTranscript(`${this.workspace}.agent.json`, this.id).catch((e) => this.log("keep transcript", e?.message || e));
    await fs.rm(`${this.workspace}.agent.json`, { force: true }).catch(() => {}); // src/agent's conversation state
  }
}

// A run that failed keeps its transcript (the last KEEP_FAILED of them, in
// ~/.morse/work/kept/, 0600, every saved key wiped), so why it failed can be
// read after its session is gone. Runs that worked or were stopped keep nothing.
const KEEP_FAILED = 5;
export async function keepTranscript(file, sessionId, { dir = path.join(paths.home, "work", "kept"), keep = KEEP_FAILED } = {}) {
  let raw;
  try { raw = JSON.parse(await fs.readFile(file, "utf8")); } catch { return null; }
  const clean = await redactKeys(raw);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const out = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${String(sessionId).replace(/[^\w.-]/g, "")}.json`);
  await fs.writeFile(out, JSON.stringify(clean), { mode: 0o600 });
  const all = (await fs.readdir(dir)).filter((f) => f.endsWith(".json")).sort();
  for (const old of all.slice(0, Math.max(0, all.length - keep))) await fs.rm(path.join(dir, old), { force: true });
  return out;
}

// The overlay cares about the latest state; this keeps `session.state` honest.
function nextState(prev, event) {
  switch (event.type) {
    case "progress": case "tool": case "plan": return "working";
    case "question": return "question";
    case "permission": return "permission";
    case "preview": return "preview";
    case "done": return event.mod ? "preview" : "done";
    case "error": return "error";
    case "cancelled": case "reverted": case "kept": return "idle";
    default: return prev;
  }
}

// ---------------------------------------------------------------- tool → adapter queries
// native_inspect { symbol, module, address, read } -> the native adapter's query.
export function nativeQuery(q = {}) {
  if (q.what) return q;
  if (q.read === "memory" || (q.address && !q.read)) return { what: "read", address: q.address, length: q.length };
  if (q.read === "exports" || q.module) return { what: "exports", module: q.module, ...(q.symbol && { filter: q.symbol }) };
  return { what: "modules" };
}

// ui_tree { role, query, depth } -> the ui adapter's tree or find.
export async function uiTree(sess, q = {}) {
  if (q.what) return sess.inspect(q);
  if (q.query || q.role) return sess.inspect({ what: "find", text: q.query || q.role });
  const r = await sess.inspect({ what: "tree" });
  const depth = Number.isInteger(q.depth) && q.depth > 0 ? q.depth : 6;
  const trim = (n, d) => (n && typeof n === "object" ? { ...n, children: d >= depth ? undefined : (n.children || []).map((c) => trim(c, d + 1)) } : n);
  return r?.tree ? { ...r, tree: trim(r.tree, 0) } : r;
}

// ---------------------------------------------------------------- autopilot

// What ask_user gets back on autopilot.
export const AUTOPILOT_ANSWER = "(Autopilot is on: the person isn't asked anything while Morse works. Choose what best fits their request and go on; say what you chose in your summary.)";

// The progress line the overlay shows for something allowed on autopilot.
export function autoLine(p = {}, app) {
  const one = (v, n = 80) => oneLine(String(v ?? ""), n);
  if (p.kind === "host") {
    if (p.action === "run") return `Running ${one(p.command)}`;
    if (p.action === "read") return `Reading ${one(p.path)}`;
    if (p.action === "write") return `Changing ${one(p.path)}`;
    if (p.action === "clipboard") return "Reading what you copied";
    if (p.action === "window") return `Looking at ${one(p.path)}`;
    return `Using ${one(p.path || p.command || "this computer")}`;
  }
  if (p.kind === "relaunch") return `Reopening ${one(p.app || app || "the app", 50)} so Morse can reach it`;
  if (p.kind === "also") return p.system ? "Letting this feature run outside the app" : `Letting this feature change ${one(p.app, 50)}`;
  if (p.kind === "feature") {
    const what = [p.hosts?.length && `connect to ${p.hosts.join(", ")}`, p.secrets?.length && `use ${p.secrets.join(", ")}`,
      p.commands?.length && `run ${p.commands.join(", ")}`, p.paths?.length && `use files in ${p.paths.join(", ")}`,
      p.packages && "install its packages", p.hear && "hear the app"].filter(Boolean).join(", ");
    return `Letting ${one(p.feature, 40)} ${one(what || "run", 120)}`;
  }
  return null;
}

// Every action autopilot allowed, one JSON line each, in ~/.morse/logs/autopilot.log
// (0600, kept to about AUDIT_MAX, the older half in autopilot.log.1): what ran
// and what was touched, readable after the fact without a debugger.
const AUDIT_MAX = 5 << 20;
let auditing = Promise.resolve();
export function auditAutopilot(entry, { dir = paths.logs } = {}) {
  const line = JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n";
  auditing = auditing.then(async () => {
    const file = path.join(dir, "autopilot.log");
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const st = await fs.stat(file).catch(() => null);
    if (st && st.size > AUDIT_MAX) await fs.rename(file, `${file}.1`).catch(() => {});
    await fs.appendFile(file, line, { mode: 0o600 });
  }).catch(() => {});
  return auditing;
}
