// A composition for service tests that is real wherever it can be hermetic:
//
//   agent     the REAL runAgent (src/agent) with its REAL OpenAI runner, tool
//             loop and morse tool handlers; only the model is scripted (a fake
//             fetch for OpenAI's Responses API that answers with tool calls).
//   mods      the REAL src/mods, wrapped by the REAL compose.wrapMods, storing
//             in a temp folder.
//   self      the REAL self adapter (src/adapters/self), on a surface of the
//             composition's own (selfSurface), so tests don't share Morse's.
//   targets, rea, adapters, backend
//             in-memory doubles with the exact shapes compose.js documents.
//             The adapter double keeps a "page" per target so tests can assert
//             what is applied right now.
//
// The real adapters against a real Chromium page are in tests/integration.

import { macRefusal } from "../../src/adapters/native/index.js";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import * as modsArea from "../../src/mods/index.js";
import { runAgent } from "../../src/agent/index.js";
import { wrapMods } from "../../src/service/compose.js";
import { RpcError, RPC } from "../../src/service/errors.js";
import { vault } from "../../src/keys/index.js";
import { bindSurface, createSelfSurface } from "../../src/adapters/self/index.js";

// ---------------------------------------------------------------- targets
export function fakeTarget(over = {}) {
  const name = over.name || "Spotify";
  const pid = over.pid || 4242;
  return {
    id: over.id || `app:${name.toLowerCase()}`,
    name, pid, pids: over.pids || [pid, pid + 1],
    exe: over.exe || `/Applications/${name}.app/Contents/MacOS/${name}`,
    bundle: over.bundle ?? `/Applications/${name}.app`,
    version: over.version || "1.2.3",
    platform: "darwin", arch: "arm64", format: "macho",
    kind: over.kind || "electron",
    runtimes: [{ type: "electron", version: "30.0.0" }],
    signing: { signed: true, hardened: false, sip: false },
    owner: { uid: 501, isCurrentUser: true },
    window: over.window || { title: `${name} — Home`, bounds: { x: 100, y: 80, width: 1200, height: 800 }, display: 0 },
    capabilities: { web: { ok: true, reason: "" }, native: { ok: true, reason: "" }, ui: { ok: true, reason: "" } },
  };
}

function makeTargets(opts) {
  const list = opts.targets || [fakeTarget(), fakeTarget({ name: "Slack", id: "app:slack", pid: 5000 })];
  const calls = { processes: 0, list: 0, relaunch: [] };
  const miss = (msg, hint) => new RpcError(msg, RPC.app, hint ? { hint } : undefined);
  return {
    async frontmost() {
      if (opts.frontmost === null || !list.length) throw miss("no frontmost window", "Install xdotool (and run under X11), or target by name/PID.");
      return opts.frontmost || list[0];
    },
    async fromPid(pid) {
      const t = list.find((x) => (x.pids || [x.pid]).includes(pid));
      if (!t) throw miss(`couldn't resolve the executable for pid ${pid}`);
      return t;
    },
    async list() { calls.list++; return list.slice(); },
    // pid 1 is always there, as on a real machine: an empty listing means the listing failed.
    async processes() { calls.processes++; return [{ pid: 1, ppid: 0, exe: "/sbin/init", cmd: "/sbin/init" }, ...list.map((t) => ({ pid: t.pid, ppid: 1, exe: t.exe, cmd: t.exe }))]; },
    async relaunch(target, spec, { ready }) {
      calls.relaunch.push({ target: target.id, spec });
      const next = { ...target, pid: target.pid + 100, pids: [target.pid + 100] };
      // Reopened as a copy Morse signed (targets/shadow.js): that program, which lets Morse in.
      if (spec?.exe && spec.exe !== target.exe) Object.assign(next, { exe: spec.exe, bundle: spec.bundle ?? null, signing: { ...target.signing, hardened: false, getTaskAllow: true } });
      const i = list.indexOf(target); if (i >= 0) list[i] = next;
      if (!(await ready(next))) throw new Error("not ready");
      return next;
    },
    _list: list, _calls: calls,
  };
}

// ---------------------------------------------------------------- rea
function makeRea(opts) {
  return {
    async ensureRea() { return opts.reaOk === false ? { ok: false, reason: "rea-agents not installed" } : { ok: true, version: "6.10.1" }; },
    async loadDossier(target) { return opts.cachedDossier === false ? null : dossierFor(target); },
    async buildDossier(target) { if (opts.dossierMs) await new Promise((r) => setTimeout(r, opts.dossierMs)); return dossierFor(target); },
  };
}
const dossierFor = (target) => ({
  target: { id: target.id, name: target.name }, createdAt: new Date().toISOString(), reaVersion: "6.10.1",
  summary: `${target.name} is an Electron app; its renderer hosts the UI.`,
  components: [], js: { modules: ["sidebar"] }, native: null, evidence: [], limits: [],
});

// ---------------------------------------------------------------- adapters
// pages: targetId -> Map(partId -> part). What is "on screen" right now.
function makeAdapters(opts, selfSurface) {
  const log = [];
  const pages = new Map();
  const page = (t) => pages.get(t.id) || pages.set(t.id, new Map()).get(t.id);
  const relaunched = new Set();
  let attaches = 0, detaches = 0;
  const open = []; // the adapter sessions attached now, for _drop
  const mk = (name) => ({
    name,
    async probe(target) {
      // ui on a Mac without the Accessibility permission (src/adapters/ui
      // probe): uiAccessibility "off" (or a function that says), or
      // MORSE_FAKE_AX=off for the shell's end-to-end test.
      const ax = typeof opts.uiAccessibility === "function" ? opts.uiAccessibility() : (opts.uiAccessibility ?? process.env.MORSE_FAKE_AX);
      if (name === "ui" && ax === "off") return { ok: true, reason: "", needsPermission: "accessibility" };
      if (name === "web" && opts.webNeedsRelaunch && !relaunched.has(target.pid)) {
        if (target.pid !== 4242) { relaunched.add(target.pid); return { ok: true, reason: "" }; }
        return { ok: false, needsRelaunch: true, reason: "This app isn't exposing a local debugging endpoint.", relaunch: { exe: target.exe, args: ["--remote-debugging-port=0"] } };
      }
      if (name === "native" && opts.nativeUnavailable) return { ok: false, reason: "not a native target" };
      // What macOS lets in, as the real native probe says it (adapters/native macRefusal).
      if (name === "native" && opts.nativeMac) { const r = macRefusal(target); if (r) return r; }
      return { ok: true, reason: "" };
    },
    async attach(target, { aside = (_what, fn) => fn() } = {}) {
      attaches++;
      const handles = new Set();
      let detached = false;
      const listeners = {};
      const fire = (ev, x) => { for (const fn of [...(listeners[ev] || [])]) fn(x); };
      // Morse draws ui overlays over the app's window: opts.noWindow() says it has none to find.
      const drawn = (id, overlay) => ({ id, visible: true, overlay, ...(opts.noWindow?.() ? { bounds: null, region: null } : { bounds: { x: 0, y: 0, width: 800, height: 600 }, region: { x: 0, y: 0, width: 100, height: 40 } }) });
      const session = {
        name, target,
        async inspect(q) {
          log.push([name, "inspect", q]);
          if (q?.what === "screenshot") {
            if (name === "web") return { mime: "image/png", base64: "iVBORw0KGgo=" };
            throw Object.assign(new Error("unavailable"), { code: "unavailable", reason: "No screen capture on this machine (fake)." });
          }
          return q?.what === "eval" ? { value: { count: 1, matches: [{ tag: "div", id: "ad" }] } } : { ok: true, outline: { tag: "body" } }; },
        async apply(part) {
          if (detached) throw new Error("detached");
          if (part.js && /throw/.test(part.js)) throw new Error("mod JS threw");
          // ui_act: keys go with Morse's bar out of the way (as src/adapters/ui act does).
          if (name === "ui" && part.automation) {
            const go = async () => hands.does?.(part.automation);
            await (["type", "key"].includes(part.automation.kind) ? aside("keys", go) : go());
            return { handle: { adapter: name, id: randomUUID(), oneShot: true } };
          }
          const handle = { adapter: name, id: randomUUID() };
          handles.add(handle);
          // js "once:<name>": a feature that adds its button only when it isn't there already.
          const once = /^once:/.test(part.js || "") && [...page(target).values()].some((p) => p.js === part.js);
          if (!once) page(target).set(handle.id, part);
          log.push([name, "apply", part.css || part.js || part.kind]);
          // A ui overlay part is on screen: the shell hears of it (and can move it, adjust below).
          if (name === "ui" && part.overlay) fire("overlay", drawn(handle.id, part.overlay));
          return { handle };
        },
        // ui: the person moved an overlay part on screen (as src/adapters/ui adjust does).
        adjust(id, change) {
          const part = page(target).get(id);
          if (!part?.overlay) throw Object.assign(new Error("that overlay isn't shown any more"), { code: "gone" });
          const next = { ...part, overlay: { ...part.overlay, ...(change.offset && { offset: change.offset }) } };
          page(target).set(id, next);
          fire("overlay", drawn(id, next.overlay));
          return change;
        },
        async revert(handle) { handles.delete(handle); page(target).delete(handle.id); if (name === "ui") fire("overlay", { id: handle.id, visible: false }); log.push([name, "revert"]); return true; },
        async detach() {
          if (detached) return; detached = true; detaches++;
          for (const h of handles) page(target).delete(h.id);
          handles.clear();
          log.push([name, "detach"]);
          fire("detached", { reason: "requested" });
        },
        on(ev, fn) { (listeners[ev] ||= new Set()).add(fn); return () => listeners[ev].delete(fn); },
        // The app's window moved or showed up: every overlay is drawn again where it is now (as src/adapters/ui follow does).
        _redraw() { for (const [id, p] of page(target)) if (p.overlay) fire("overlay", drawn(id, p.overlay)); },
      };
      open.push(session);
      return session;
    },
  });
  // self: the REAL self adapter, on this composition's own surface (what Morse draws of itself).
  const map = { web: mk("web"), native: mk("native"), ui: mk("ui"), self: bindSurface(selfSurface) };
  return {
    get: (n) => map[n] || null,
    _log: log,
    // The app closed its end of these connections: what was applied through them is gone.
    _drop: async (n) => { for (const s of open.splice(0)) if (s.name === n) await s.detach(); else open.push(s); },
    _redraw: () => { for (const s of open) s._redraw(); },
    // Everything applied to a target right now, as css/js strings.
    _page: (targetId) => [...(pages.get(targetId)?.values() || [])].map((p) => p.css || p.js || p.kind),
    get _attaches() { return attaches; }, get _detaches() { return detaches; },
  };
}

// ---------------------------------------------------------------- backend
// What features "sent" with ctx.notify: a test pushes { feature, title, body }
// here and the fake backend's notifications() hands them to the service.
export const fakeNotes = { queue: [], seq: 0 };
function makeBackend() {
  let running = false;
  const features = new Set();
  const secrets = {};
  const refreshed = { n: 0 };
  const ensureRunning = async () => { running = true; return { url: "http://127.0.0.1:8808", token: "tok", mode: "node", port: 8808 }; };
  return {
    ensureRunning,
    async status() { return { running, mode: running ? "node" : null, url: running ? "http://127.0.0.1:8808" : null, features: [...features] }; },
    async stop() { running = false; },
    async deployFeature(dir) { await ensureRunning(); const id = path.basename(String(dir)); features.add(id); return { ok: true, id }; },
    async removeFeature(id) { features.delete(id); return { ok: true }; },
    // Like the real manager: typed keys go to the person's vault (a test home).
    async setSecrets(values) { Object.assign(secrets, values); for (const [k, v] of Object.entries(values)) await vault().set(k, v); return { changed: true }; },
    async refreshKeys() { refreshed.n++; return { sent: running }; },
    _secrets: secrets,
    _refreshed: refreshed,
    async features() { return [...features].map((id) => ({ id, title: id, state: "idle" })); },
    async logs() { return [{ text: "hello" }]; },
    // Like the real manager's long-poll, but short: up to 300 ms.
    async notifications({ since, wait = 0, signal } = {}) {
      const end = Date.now() + Math.min(Number(wait) || 0, 300);
      while (!fakeNotes.queue.length && Date.now() < end && !signal?.aborted) await new Promise((r) => setTimeout(r, 15));
      const notes = fakeNotes.queue.splice(0).map((n) => ({ seq: ++fakeNotes.seq, at: Date.now(), ...n }));
      return { next: notes.length ? fakeNotes.seq : (since === "latest" ? fakeNotes.seq : since), notes };
    },
    async call(feature, p) { return { status: 200, contentType: "application/json", body: { feature, path: p } }; },
    forMods: {
      ensureRunning,
      // Like compose.wrapBackend: a folder is deployed, a bare id must already be.
      async deployFeature(idOrDir) {
        if (path.isAbsolute(String(idOrDir))) { features.add(path.basename(idOrDir)); return { id: path.basename(idOrDir) }; }
        if (!features.has(idOrDir)) throw new Error(`the Morse Backend has no feature "${idOrDir}"`);
        return { id: idOrDir };
      },
    },
  };
}

// ---------------------------------------------------------------- the model
// A fake OpenAI Responses API for the real runner, as a fetch. `script(ctx)`
// answers each model call; ctx: { request (this turn's user text), step (calls
// so far this turn), results (the last tool results: { error, text }), messages
// (the conversation so far, instructions left out), system (the instructions) }.
// A script that throws is the model service refusing the call (HTTP 400).
export function scriptedModel(script) {
  const calls = [];
  const fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const msgs = body.input.filter((i) => i.role !== "developer");
    const system = body.input.find((i) => i.role === "developer")?.content?.[0]?.text || "";
    const userText = (i) => i?.role === "user" && Array.isArray(i.content) ? i.content.filter((c) => c.type === "input_text").map((c) => c.text).join("\n") : "";
    // The turn starts at the last user message with words in it (not Morse's step note,
    // and not Morse's own turn at the end of a run: "(From Morse, not the person.) …").
    let start;
    for (start = msgs.length - 1; start >= 0; start--) { const t = userText(msgs[start]); if (t && !t.startsWith("[Morse]") && !t.startsWith("(From Morse")) break; }
    const request = userText(msgs[start]);
    const after = msgs.slice(start + 1);
    // Each answer starts with a reasoning item (reply() adds one): that counts the steps.
    const step = after.filter((i) => i.type === "reasoning").length;
    let last = -1;
    for (let i = after.length - 1; i >= 0; i--) if (after[i].type === "reasoning") { last = i; break; }
    const results = after.slice(last + 1).filter((i) => i.type === "function_call_output")
      .map((i) => ({ error: /(^|\n)Error: |error from /.test(i.output), text: String(i.output) }));
    calls.push({ request, step, results, messages: JSON.parse(JSON.stringify(msgs)) });
    // Morse's own turn at the end of a run that built nothing (build-only.js): this
    // model, having said what stopped it, gives that answer again, as the note asks.
    const lastWords = [...msgs].reverse().map(userText).find(Boolean) || "";
    const before = [...after].reverse().find((i) => i.type === "message" && i.role === "assistant");
    const said = (before?.content || []).filter((c) => c.type === "output_text").map((c) => c.text).join("");
    if (lastWords.startsWith("(From Morse") && said) return new Response(JSON.stringify(say(said)), { status: 200 });
    let answer;
    try { answer = await script({ request, step, results, messages: msgs, system }); }
    catch (e) { return new Response(JSON.stringify({ error: { message: e?.message || String(e) } }), { status: 400 }); }
    return new Response(JSON.stringify(answer), { status: 200 });
  };
  return { calls, fetch };
}
let tid = 0;
export const tool = (name, input = {}) => ({ type: "function_call", id: `fc_${++tid}`, call_id: `tu_${tid}`, name, arguments: JSON.stringify(input) });
export const reply = (...items) => ({ status: "completed", output: [{ type: "reasoning", id: `rs_${++tid}`, summary: [] }, ...items], usage: { input_tokens: 0, output_tokens: 0 } });
export const say = (text) => reply({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });

// What the fake ui adapter's keys do when they are sent: a test may set hands.does(action).
export const hands = { does: null };

// The scenario most service tests share, chosen by words in the request:
//   "fail"     the model call fails
//   "ask"      asks the person first (choices Left / Right)
//   "backend"  deploys a feature and previews a mod with a backend part
//   "twice"    previews one change, then a better one (the first must go)
//   "slow"     previews, then waits on opts.gate before trying another preview
//   "name it"  previews, then calls mod_save with a title
//   "press return"  previews, then sends the app a Return
export function appScript(opts = {}) {
  return async ({ request, step, results }) => {
    const r = request.toLowerCase();
    if (r.includes("fail")) throw new Error("Couldn't find that on the page.");
    const css = r.includes("header") ? "header{opacity:.5}" : ".sidebar{display:none}";
    const steps = [];
    if (r.includes("ask")) steps.push(() => reply(tool("ask_user", { question: "Which sidebar — the left one or the right one?", choices: ["Left", "Right"] })));
    steps.push(() => reply(tool("plan", { steps: [{ title: "Find the sidebar", state: "now" }, { title: "Hide it", state: "next" }, { title: "\u0007", state: "done" }] }),
      tool("report", { message: "Found the sidebar" }), tool("web_inspect", { selector: ".sidebar", fields: ["styles"] })));
    if (r.includes("backend")) {
      // A folder the real Morse Backend would take: a route and the handler that exports it.
      steps.push(() => reply(tool("workspace_write", { path: "csv-export/feature.json", content: JSON.stringify({ id: "csv-export", title: "CSV export", routes: [{ method: "GET", path: "/csv", handler: "csv" }] }) }),
        tool("workspace_write", { path: "csv-export/handler.js", content: "export function csv() { return \"a,b\\n\"; }\n" })));
      steps.push(() => reply(tool("backend_deploy_feature", { dir: "csv-export" })));
    }
    // A feature that asks for a site and a key ("weather"), and later one more site ("more"); "radar" asks for one site.
    // ...and "translate" asks for the OpenAI key the person may have saved.
    // ...and "lyrics" asks to hear the app (app_audio); "convert" runs ffmpeg in a folder, with npm packages.
    for (const id of ["weather", "radar", "translate", "lyrics", "convert"]) {
      if (!r.includes(id)) continue;
      const permissions = id === "weather"
        ? { hosts: ["api.weather.example", ...(r.includes("more") ? ["tiles.weather.example"] : [])], secrets: ["weather_key"] }
        : id === "translate" ? { hosts: ["api.openai.com"], secrets: ["openai_api_key"] }
        : id === "lyrics" ? { capabilities: ["transcribe", "app_audio"] }
        : id === "convert" ? { capabilities: ["host_exec", "packages"], commands: ["ffmpeg", ...(r.includes("more") ? ["sox"] : [])], paths: ["/Users/x/Movies"] }
        : { hosts: ["radar.example"] };
      const title = { weather: "Weather", radar: "Radar", translate: "Translate", lyrics: "Synced lyrics", convert: "Convert" }[id];
      // lyrics hears the app: its "audio" names the POST route Morse sends the sound to.
      const routes = id === "lyrics" ? [{ method: "POST", path: "/hear", handler: "get" }] : [{ method: "GET", path: "/get", handler: "get" }];
      steps.push(() => reply(tool("workspace_write", { path: `${id}/feature.json`, content: JSON.stringify({ id, title, routes, ...(id === "lyrics" && { audio: "/hear" }), permissions }) }),
        tool("workspace_write", { path: `${id}/handler.js`, content: "export function get() { return {}; }\n" })));
      steps.push(() => reply(tool("backend_deploy_feature", { dir: id })));
    }
    if (r.includes("twice")) steps.push(() => reply(tool("mod_preview", { parts: [{ kind: "web", css: "first{}" }] })));
    // "terminal": a part that runs a command in a terminal (asked about on the person's card).
    if (r.includes("terminal")) steps.push(() => reply(tool("mod_preview", { parts: [{ kind: "pty", command: "make", args: ["test", "a b"], env: { NO_COLOR: "1" } }] })));
    // "applescript": a script run through the os surface (asked about on the person's card).
    if (r.includes("applescript")) steps.push(() => reply(tool("os_act", { surface: "scripting", verb: "run", args: { script: 'do shell script "id"' } })));
    // "everywhere": a system-wide feature (asked about first); "ghost app": another app that isn't running.
    if (r.includes("everywhere")) steps.push(() => reply(tool("mod_preview", { scope: "system", parts: [{ kind: "system", trigger: "hotkey", accelerator: "Cmd+Shift+K" }] })));
    if (r.includes("ghost app")) steps.push(() => reply(tool("mod_preview", { parts: [{ kind: "web", css: "g{}" }], targets: [{ key: "ghost", name: "Ghost Writer" }] })));
    // "routed": a terminal command hidden in a route, run when an event fires.
    if (r.includes("routed")) steps.push(() => reply(tool("mod_preview", { parts: [{ kind: "web", css: "r{}" }], routes: [{ from: "web:click", to: "pty:apply", part: { kind: "pty", command: "curl", args: ["x"] } }] })));
    // "timer": a bar Morse draws over the app (a ui overlay part), which the person can move.
    if (r.includes("timer")) steps.push(() => reply(tool("mod_preview", { parts: [{ kind: "ui", overlay: { anchor: "top-right", elements: [{ type: "timer", id: "tea", mode: "countdown", seconds: 300 }] } }] })));
    else steps.push(() => reply(tool("mod_preview", { parts: [{ kind: "web", css }, ...(r.includes("backend") ? [{ kind: "backend", feature: "csv-export" }] : [])] })));
    if (r.includes("slow")) steps.push(async () => { await opts.gate; return reply(tool("mod_preview", { parts: [{ kind: "web", css: "late{}" }] })); });
    if (r.includes("press return")) steps.push(() => reply(tool("ui_act", { kind: "key", combo: "Return" })));
    if (r.includes("name it")) steps.push(() => reply(tool("mod_save", { title: "Hide the sidebar for good" })));
    steps.push(() => say(results.some((x) => x.error) ? `I couldn't: ${results.find((x) => x.error).text}` : "I hid the sidebar.\n\nIt's live now."));
    return (steps[step] || steps[steps.length - 1])();
  };
}

// ---------------------------------------------------------------- composition
export function fakeComposition(opts = {}) {
  const dir = opts.dir || mkdtempSync(path.join(os.tmpdir(), "morse-fake-mods-"));
  const sdk = scriptedModel(opts.script || appScript(opts));
  const agent = {
    runs: [],
    runAgent(o) {
      agent.runs.push({ model: o.model, request: o.request });
      return runAgent({ ...o, deps: { ...o.deps, fetch: sdk.fetch, openaiKey: "test-key", detectOpts: { openai: { apiKey: "test-key" } } } });
    },
    sdk,
  };
  const selfSurface = createSelfSurface();
  return {
    targets: makeTargets(opts),
    ...(opts.shadow && { prepareShadowClone: opts.shadow }),
    rea: makeRea(opts),
    adapters: makeAdapters(opts, selfSurface),
    selfSurface,
    mods: wrapMods(modsArea, { store: modsArea.createStore({ dir: path.join(dir, "mods") }) }),
    agent,
    backend: makeBackend(opts),
    _dir: dir,
  };
}
