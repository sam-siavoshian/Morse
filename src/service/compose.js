// compose.js — the ONE place src/service talks to the other build areas.
//
// Every cross-module call the daemon makes goes through the object this module
// returns. Nothing else in src/service imports src/targets, src/rea,
// src/adapters, src/mods, src/agent or src/backend directly. That keeps the
// real modules behind a single, lazily-imported seam that tests swap for fakes
// (tests/service/fakes.js) and the integrator reconciles against real
// signatures without touching the rest of the daemon.
//
// ─────────────────────────────────────────────────────────────────────────
// The shape each area must provide (the contract the integrator reconciles):
//
//   targets:  {
//     frontmost(): Promise<TargetContext|null>
//     fromPid(pid): Promise<TargetContext|null>
//     find(nameOrPath): Promise<TargetContext|null>
//     list(): Promise<TargetContext[]>
//     classify(exe): Promise<Partial<TargetContext>>
//   }
//
//   rea: {
//     ensureRea(): Promise<{ ok, version?, reason? }>
//     buildDossier(target, { depth } ): Promise<Dossier>
//     loadDossier(target): Promise<Dossier|null>
//     reaMcpConfig(): object            // MCP server entry handed to the agent
//   }
//
//   adapters: {
//     // one object per adapter name; the service attaches lazily.
//     get(name): Adapter                // name: "web" | "native" | "ui"
//     names(): string[]
//     // Adapter: { name, probe(target)->{ok,reason,permission?},
//     //            attach(target)->Promise<AdapterSession> }
//     // AdapterSession: { inspect(q), apply(part)->{handle}, revert(handle),
//     //                   detach(), on(event, fn) }
//   }
//
//   mods: createStore() -> {
//     list(): Promise<Mod[]>
//     get(id): Promise<Mod|null>
//     forApp(targetId): Promise<Mod[]>  // saved mods whose match fits a target
//     save(mod): Promise<Mod>
//     toggle(id, active): Promise<Mod>
//     remove(id): Promise<void>
//     export(id): Promise<{ json, share? }>
//     import(payload): Promise<Mod>
//     // apply/revert run a mod's parts through adapter sessions (keyed by name):
//     applyMod(mod, { sessions }): Promise<{ handles }>
//     revertMod(mod, { sessions, handles }): Promise<void>
//   }
//
//   agent: {
//     // The coding agent, run as a subprocess in real life; returns an async
//     // event stream. deps carries everything it needs (below).
//     runAgent({ request, attachments, deps, signal }): AsyncIterable<AgentEvent>
//     // The `morse` MCP server's handler table, built from the per-session
//     // capability object the service provides. The service serves it over the
//     // bridge socket; the real agent subprocess calls back into it.
//     createToolHandlers(caps): Record<string, (args)=>Promise<any>>
//   }
//
//   backend: createManager() -> {
//     ensureRunning(): Promise<{ url, token }>
//     status(): Promise<{ running, mode, url?, features? }>
//     stop(): Promise<void>
//     deployFeature(dir): Promise<{ id }>
//     removeFeature(id): Promise<void>
//     call(featureId, req): Promise<any>
//     logs(featureId, opts?): Promise<string[]>
//     url(): string|null
//     token(): string|null
//   }
//
// AgentEvent: { type: "progress"|"tool"|"preview"|"question"|"done"|"error", ... }
//   progress  { line }
//   tool      { name, label }           // label: plain words for the overlay
//   preview   { mod }                   // a live, unsaved mod is applied
//   question  { id, question, kind?, choices? }
//   done      { summary, mod? }
//   error     { message, hint? }
//
// caps (what createToolHandlers closes over, and what deps.caps carries):
//   { target, dossier()->Promise<Dossier|null>, adapter(name)->Promise<Session>,
//     backend, mods: { preview(mod), revert(), save(mod) },
//     screenshot()->Promise<{png}>, report(line), ask(question)->Promise<answer>,
//     signal }
// ─────────────────────────────────────────────────────────────────────────

// Lazily import each real area the first time it's needed. If an area isn't
// built yet, the import throws and the daemon surfaces a clear diagnostic
// rather than crashing at startup.
async function lazy(spec, pick) {
  const mod = await import(spec);
  return pick(mod);
}

export function realComposition() {
  let _targets, _rea, _adapters, _agent;
  return {
    get targets() {
      // frontmost/fromPid/find return { error, hint } on a miss; the service
      // wants TargetContext | null.
      const nz = (fn) => async (...a) => { const r = await fn(...a); return r && r.error ? null : r; };
      return (_targets ??= lazy("../targets/index.js", (m) => ({
        frontmost: nz(m.frontmost), fromPid: nz(m.fromPid), find: nz(m.find), list: m.list, classify: m.classify,
      })));
    },
    get rea() {
      // ensureRea returns { available, version, diagnostics, … }; map to { ok, version?, reason? }.
      return (_rea ??= lazy("../rea/index.js", (m) => ({
        ensureRea: async (o) => {
          const r = await m.ensureRea(o);
          return { ok: !!r.available, version: r.version || undefined, reason: r.available ? undefined : (r.diagnostics?.[0] || "REA is not available") };
        },
        buildDossier: m.buildDossier, loadDossier: m.loadDossier, reaMcpConfig: m.reaMcpConfig,
      })));
    },
    get adapters() {
      // The module exports { adapters:{web,native,ui}, ORDER, … }; the service
      // wants { get(name), names() }.
      return (_adapters ??= lazy("../adapters/index.js", (m) => ({
        get: (name) => m.adapters[name],
        names: () => m.ORDER || Object.keys(m.adapters),
      })));
    },
    async mods() {
      // Lift the module-level helpers onto the store and normalise the
      // transactional apply/revert to the service-facing contract.
      const m = await import("../mods/index.js");
      const store = m.createStore();
      const listAll = async () => { const r = await store.list(); return Array.isArray(r) ? r : (r?.mods || []); };
      return {
        createMod: m.createMod,
        matchFor: m.matchFor,
        list: listAll,
        get: (id) => store.get(id),
        forApp: async (target) => m.modsForTarget(await listAll(), target),
        save: (mod) => store.save(mod),
        toggle: async (id, active) => { const mod = await store.get(id); if (!mod) throw new Error(`no mod ${id}`); mod.active = active; return store.save(mod); },
        remove: (id) => store.remove(id),
        export: async (id) => { const mod = await store.get(id); if (!mod) throw new Error(`no mod ${id}`); return m.exportMod(mod); },
        import: async (payload) => { const mod = m.importMod(payload); return store.save(mod.mod || mod); },
        async applyMod(mod, { sessions = {}, backend } = {}) {
          const tx = await m.applyMod(mod, sessions, { backend });
          if (tx && tx.ok === false) { const e = new Error(tx.error || "couldn't apply the change"); e.failed = tx; throw e; }
          return { handles: (tx.parts || []).map((p) => p.handle), revert: tx.revert, tx, parts: tx.parts, backend: tx.backend };
        },
        async revertMod(txOrMod, { sessions = {} } = {}) { return m.revertMod(txOrMod?.tx || txOrMod, sessions); },
      };
    },
    get agent() {
      return (_agent ??= lazy("../agent/index.js", (m) => ({
        runAgent: m.runAgent, createToolHandlers: m.createToolHandlers,
      })));
    },
    async backend() {
      const m = await import("../backend/index.js");
      if (m.createManager) return m.createManager();
      // The backend exports module-level functions; present them as a manager.
      return {
        ensureRunning: m.ensureRunning, status: m.status, stop: m.stop,
        deployFeature: m.deployFeature, removeFeature: m.removeFeature, listFeatures: m.listFeatures,
        logs: m.logs, call: m.call, url: m.url, token: m.token,
      };
    },
  };
}

// The daemon takes a composition that resolves each area to a concrete value.
// Real areas are promises (lazy import); fakes are supplied directly. This
// normaliser lets the service `await` every area uniformly.
export function resolveComposition(src = realComposition()) {
  const val = (x) => (typeof x === "function" ? x() : x);
  return {
    targets: () => Promise.resolve(val(src.targets)),
    rea: () => Promise.resolve(val(src.rea)),
    adapters: () => Promise.resolve(val(src.adapters)),
    mods: () => Promise.resolve(val(src.mods)),
    agent: () => Promise.resolve(val(src.agent)),
    backend: () => Promise.resolve(val(src.backend)),
  };
}
