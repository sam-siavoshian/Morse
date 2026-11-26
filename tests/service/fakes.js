// A full set of in-memory fakes for the five areas src/service composes,
// matching the contracts in ARCHITECTURE.md and documented in
// src/service/compose.js. Everything in src/service is built and tested
// against these; the integrator swaps them for the real modules.
//
// fakeComposition(opts) returns an object shaped exactly like what
// resolveComposition expects: each area is a value (not a lazy import).

import { randomUUID } from "node:crypto";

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
    platform: over.platform || "darwin",
    arch: over.arch || "arm64",
    format: over.format || "macho",
    kind: over.kind || "electron",
    runtimes: over.runtimes || [{ type: "electron", version: "30.0.0" }],
    signing: over.signing || { signed: true, hardened: true, sip: false },
    owner: over.owner || { uid: 501, isCurrentUser: true },
    window: over.window || { title: `${name} — Home`, bounds: { x: 100, y: 80, width: 1200, height: 800 }, display: 0 },
    capabilities: over.capabilities || {
      web: { ok: true, reason: "" },
      native: { ok: true, reason: "" },
      ui: { ok: true, reason: "" },
    },
  };
}

function makeTargets(opts) {
  const list = opts.targets || [fakeTarget(), fakeTarget({ name: "Slack", id: "app:slack", pid: 5000 })];
  return {
    async frontmost() { return opts.frontmost ?? list[0] ?? null; },
    async fromPid(pid) { return list.find((t) => (t.pids || [t.pid]).includes(Number(pid))) || null; },
    async find(q) { return list.find((t) => t.name.toLowerCase() === String(q).toLowerCase() || t.exe === q) || null; },
    async list() { return list; },
    async classify(exe) { return { exe, kind: "electron", format: "macho" }; },
  };
}

// ---------------------------------------------------------------- rea
function makeRea(opts) {
  const built = [];
  return {
    async ensureRea() { return opts.reaOk === false ? { ok: false, reason: "rea-agents not installed" } : { ok: true, version: "0.9.0" }; },
    async loadDossier(target) { return opts.cachedDossier ? dossierFor(target) : null; },
    async buildDossier(target, { depth } = {}) { built.push({ target: target.id, depth }); return dossierFor(target); },
    reaMcpConfig() { return { command: "npx", args: ["rea-agents", "mcp"], env: {} }; },
    _built: built,
  };
}
function dossierFor(target) {
  return {
    target, createdAt: Date.now(), reaVersion: "0.9.0",
    summary: `${target.name} is an Electron app; its renderer hosts the UI.`,
    components: [{ type: "electron", version: "30" }],
    js: { modules: ["player", "sidebar"], ipc: ["play", "pause"], bridges: [], routes: ["/home"], commands: [] },
    native: null, evidence: [{ id: "e1", kind: "module", note: "sidebar.js" }], limits: [],
  };
}

// ---------------------------------------------------------------- adapters
function makeAdapterSession(name, events) {
  const handlers = {};
  let detached = false;
  return {
    name,
    async inspect(q) { events.push([name, "inspect", q]); return { ok: true, screenshot: q?.screenshot ? { png: Buffer.from("png") } : undefined, name }; },
    async apply(part) { events.push([name, "apply", part?.kind]); return { handle: { name, id: randomUUID(), part } }; },
    async revert(handle) { events.push([name, "revert", handle?.id]); },
    async detach() { detached = true; events.push([name, "detach"]); handlers.detached?.(); },
    on(event, fn) { handlers[event] = fn; },
    get detached() { return detached; },
  };
}
function makeAdapters(opts) {
  const events = [];
  const granted = new Set();          // targets that already relaunched
  const mk = (name, cfg = {}) => ({
    name,
    async probe(target, ctx = {}) {
      if (cfg.needsPermission && !granted.has(target.id) && !ctx.afterPermission) {
        return { ok: false, reason: cfg.reason || "needs permission", permission: cfg.permission };
      }
      if (cfg.needsPermission && ctx.afterPermission) granted.add(target.id);
      if (cfg.unavailable) return { ok: false, reason: cfg.reason || `${name} can't attach` };
      return { ok: true, reason: "" };
    },
    async attach(target) { return makeAdapterSession(name, events); },
  });
  const web = mk("web", opts.webNeedsRelaunch ? { needsPermission: true, reason: "needs a one-time reopen", permission: { kind: "relaunch", app: "the app" } } : {});
  const native = mk("native", opts.nativeUnavailable ? { unavailable: true, reason: "not a native target" } : {});
  const ui = mk("ui");
  const map = { web, native, ui };
  return { get: (n) => map[n], names: () => Object.keys(map), _events: events, _granted: granted };
}

// ---------------------------------------------------------------- mods
export function makeModStore(opts = {}) {
  const mods = new Map((opts.initial || []).map((m) => [m.id, m]));
  const applied = [];
  return {
    async list() { return [...mods.values()]; },
    async get(id) { return mods.get(id) || null; },
    async forApp(target) { const id = typeof target === "string" ? target : target?.id; const name = typeof target === "string" ? target : target?.name; return [...mods.values()].filter((m) => (id && m.match?.id === id) || (name && m.match?.name === name)); },
    async save(mod) {
      const m = { morse: 2, id: mod.id || `mod_${randomUUID().slice(0, 8)}`, createdAt: mod.createdAt || Date.now(), active: mod.active !== false, ...mod };
      m.id = m.id; mods.set(m.id, m); return m;
    },
    async toggle(id, active) { const m = mods.get(id); if (!m) throw new Error(`no mod ${id}`); m.active = active; return m; },
    async remove(id) { mods.delete(id); },
    async export(id) { const m = mods.get(id); return { json: JSON.stringify(m), share: `morse://mod/${id}` }; },
    async import(payload) { const m = { ...payload, id: payload.id || `mod_${randomUUID().slice(0, 8)}` }; mods.set(m.id, m); return m; },
    async applyMod(mod, { sessions = {}, backend } = {}) {
      const handles = [];
      for (const part of mod.parts || []) {
        if (part.kind === "backend") { const r = await backend.deployFeature(part.feature || part); handles.push({ kind: "backend", id: r.id }); continue; }
        const sess = sessions[part.kind];
        if (!sess) throw new Error(`no ${part.kind} session to apply mod`);
        const { handle } = await sess.apply(part);
        handles.push(handle);
      }
      applied.push(mod.id);
      return { handles };
    },
    async revertMod(mod, { sessions = {}, handles = [], backend } = {}) {
      for (const h of handles) {
        if (h?.kind === "backend") { await backend?.removeFeature?.(h.id); continue; }
        const sess = sessions[h?.name];
        if (sess) await sess.revert(h);
      }
    },
    _applied: applied,
  };
}

// ---------------------------------------------------------------- backend
function makeBackend(opts) {
  let running = false;
  const features = new Map();
  const logs = [];
  return {
    async ensureRunning() { running = true; return { url: "http://127.0.0.1:8808", token: "tok" }; },
    async status() { return { running, mode: opts.backendMode || (opts.docker ? "docker" : "node"), url: running ? "http://127.0.0.1:8808" : undefined, features: [...features.keys()] }; },
    async stop() { running = false; },
    async deployFeature(dir) { const id = typeof dir === "string" ? dir.split("/").pop() : (dir.id || `feat_${randomUUID().slice(0, 6)}`); features.set(id, dir); logs.push(`deploy ${id}`); return { id }; },
    async removeFeature(id) { features.delete(id); },
    async call(id, req) { return { ok: true, id, echo: req }; },
    async logs() { return logs; },
    url() { return running ? "http://127.0.0.1:8808" : null; },
    token() { return running ? "tok" : null; },
  };
}

// ---------------------------------------------------------------- agent
// The real runAgent is self-contained: it owns the bridge and the `morse` tool
// handlers, and drives the person's coding agent. The service hands it a `deps`
// object exposing the target, the dossier, per-kind adapter sessions
// (deps.sessions.{web,native,ui}), mod preview/save/revert (deps.mods) and the
// Morse Backend (deps.backend). This fake drives a representative scenario over
// those very deps — exercising lazy adapter attach, the permission prompt, a
// question, a backend part and the live preview — and yields the stream events
// the runner would emit.
function makeAgent(opts) {
  // A minimal handler table, for API parity / direct-call tests. The real one
  // lives in src/agent/bridge.js and is what runAgent actually uses.
  function createToolHandlers(deps) {
    const s = deps.sessions || {};
    return {
      async target_info() { return deps.target; },
      async dossier() { return deps.dossier; },
      async web_inspect(a) { return s.web.inspect(a); },
      async web_eval(a) { return s.web.eval(a?.expression ?? a?.expr, a); },
      async native_inspect(a) { return s.native.inspect(a); },
      async native_hook(a) { return s.native.hook(a); },
      async ui_tree(a) { return s.ui.tree(a); },
      async ui_act(a) { return s.ui.act(a); },
      async screenshot() { return s.ui.screenshot(); },
      async backend_deploy_feature(a) { return deps.backend.deployFeature(a?.dir || a); },
      async backend_call(a) { return deps.backend.call(a); },
      async backend_logs(a) { return deps.backend.logs(a); },
      async mod_preview(a) { return deps.mods.preview(a?.parts || a); },
      async mod_revert(a) { return deps.mods.revert(a?.handle); },
      async mod_save(a) { return deps.mods.save(a); },
      async report(a) { deps.emit?.({ type: "progress", text: a?.message ?? a }); return { ok: true }; },
      async ask_user(a) { return { answer: await deps.ask(a?.question ? a : { question: a }) }; },
    };
  }

  async function* runAgent({ request, attachments, deps, signal }) {
    const say = String(request || "");
    if (say.includes("fail")) { yield { type: "error", message: "Couldn't find that on the page.", hint: "Point at the exact part and say it another way." }; return; }

    yield { type: "tool", name: "dossier", label: "Reading how this app works" };

    if (say.includes("ask")) {
      const answer = await deps.ask({ question: "Which sidebar — the left one or the right one?", kind: "choice", choices: ["Left", "Right"] });
      yield { type: "progress", line: `Using the ${answer} sidebar` };
    }

    // Touch an adapter the way the real agent would (exercises lazy attach +
    // any permission prompt), then build and preview a mod.
    yield { type: "tool", name: "web_eval", label: "Looking at the current layout" };
    await deps.sessions.web.eval("document.querySelector('.sidebar')");

    const parts = [{ kind: "web", css: ".sidebar{display:none}", where: "renderer" }];
    if (say.includes("backend")) parts.push({ kind: "backend", feature: "csv-export" });
    const { mod } = await deps.mods.preview(parts);
    yield { type: "preview", mod };
    // The preview is terminal: the overlay now shows Keep / Change it / Undo.
    if (opts.autoDone) yield { type: "done", summary: "Previewed the change", mod };
  }

  return { runAgent, createToolHandlers };
}

// ---------------------------------------------------------------- composition
export function fakeComposition(opts = {}) {
  return {
    targets: makeTargets(opts),
    rea: makeRea(opts),
    adapters: makeAdapters(opts),
    mods: opts.mods || makeModStore(opts),
    agent: makeAgent(opts),
    backend: makeBackend(opts),
  };
}
