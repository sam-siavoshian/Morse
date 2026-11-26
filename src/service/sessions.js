// Sessions: one per overlay request flow. A session resolves a target, loads or
// builds its dossier in the background (never blocking the overlay's
// appearance), attaches adapters lazily the first time the agent needs them,
// runs the agent for each request, streams events to subscribers, supports
// follow-ups, cancellation, answers to the agent's questions, permission
// prompts, and the keep / change / undo decision on a live preview.

import path from "node:path";
import { promises as fs } from "node:fs";
import { randomUUID, randomBytes } from "node:crypto";
import { paths } from "../shared/paths.js";
import { RpcError, RPC } from "./errors.js";

const ADAPTER_FOR = { web: "web", native: "native", ui: "ui" };

let counter = 0;
const newId = () => `s${Date.now().toString(36)}${(counter++).toString(36)}`;

export function createSessionManager({ comp, settings, bridge, emit, log = () => {}, workRoot = paths.work }) {
  // comp: resolved composition areas { targets, rea, adapters, mods, agent, backend }
  // emit(sessionId, event): push a session.event notification.
  const sessions = new Map();

  async function open({ pid } = {}) {
    const target = pid != null
      ? await comp.targets.fromPid(pid)
      : await comp.targets.frontmost();
    if (!target) throw new RpcError(pid != null ? `No app for pid ${pid}` : "No frontmost app", RPC.app);
    const session = new Session({ target, comp, settings, bridge, emit, log, workRoot });
    sessions.set(session.id, session);
    session.beginDossier(); // background; does not block
    return { sessionId: session.id, target, capabilities: target.capabilities };
  }

  function get(id) {
    const s = sessions.get(id);
    if (!s) throw new RpcError(`No session ${id}`, RPC.noSession);
    return s;
  }

  async function closeAll() {
    await Promise.all([...sessions.values()].map((s) => s.dispose().catch(() => {})));
    sessions.clear();
  }

  return {
    open,
    get,
    has: (id) => sessions.has(id),
    list: () => [...sessions.values()].map((s) => s.info()),
    request: (id, p) => get(id).request(p),
    cancel: (id) => get(id).cancel(),
    answer: (id, p) => get(id).answer(p),
    keep: (id, p) => get(id).keep(p),
    undo: (id) => get(id).undo(),
    closeAll,
    count: () => sessions.size,
  };
}

class Session {
  constructor({ target, comp, settings, bridge, emit, log, workRoot = paths.work }) {
    this.id = newId();
    this.target = target;
    this.comp = comp;
    this.settings = settings;
    this.bridge = bridge;
    this._emit = (event) => emit(this.id, event);
    this.log = log;
    this.state = "idle";
    this.workspace = path.join(workRoot, this.id);
    this._dossier = null;
    this._dossierReady = null;
    this._adapters = new Map();    // name -> adapter session
    this._pending = new Map();     // id -> resolve (questions + permissions)
    this._preview = null;          // { mod, handles }
    this._abort = null;            // current run's AbortController
    this._unregisterBridge = null;
    this._history = [];            // past requests (for follow-ups)
  }

  info() {
    return { id: this.id, target: this.target, state: this.state, requests: this._history.length,
      hasPreview: !!this._preview };
  }

  emit(event) { this.state = nextState(this.state, event); this._emit(event); }

  // ---- dossier (background) ----
  beginDossier() {
    this._dossierReady = (async () => {
      try {
        let d = await this.comp.rea.loadDossier(this.target);
        if (!d) {
          this.emit({ type: "progress", line: "Learning how this app works" });
          d = await this.comp.rea.buildDossier(this.target, { depth: "quick" });
        }
        this._dossier = d;
        return d;
      } catch (e) {
        this.log("dossier", e?.message || e);
        return null; // the agent can still dig in itself via the rea MCP server
      }
    })();
  }
  dossier() { return this._dossierReady || Promise.resolve(this._dossier); }

  // ---- adapters (lazy, with permission prompts) ----
  async adapter(name) {
    if (this._adapters.has(name)) return this._adapters.get(name);
    const adapter = this.comp.adapters.get?.(name);
    if (!adapter) throw new RpcError(`No ${name} adapter`, RPC.unsupported);
    let probe = await adapter.probe(this.target);
    if (!probe.ok && probe.permission) {
      const granted = await this.requestPermission(probe.permission);
      if (!granted) throw new RpcError(probe.reason || `${name} needs permission`, RPC.permission);
      probe = await adapter.probe(this.target, { afterPermission: probe.permission });
    }
    if (!probe.ok) throw new RpcError(probe.reason || `Can't reach this app through ${name}`, RPC.unsupported);
    const sess = await adapter.attach(this.target);
    this._adapters.set(name, sess);
    sess.on?.("detached", () => this._adapters.delete(name));
    return sess;
  }

  // ---- permission + question prompts ----
  requestPermission(permission) {
    const id = randomUUID();
    this.emit({ type: "permission", id, permission });
    return new Promise((resolve) => this._pending.set(id, (value) => resolve(!!value?.grant)));
  }
  ask(question) {
    const id = randomUUID();
    const payload = typeof question === "string" ? { question } : question;
    this.emit({ type: "question", id, ...payload });
    return new Promise((resolve) => this._pending.set(id, (value) => resolve(value?.answer ?? value)));
  }
  answer({ id, ...value } = {}) {
    const slot = id ? this._pending.get(id) : [...this._pending.values()][0];
    if (!slot) throw new RpcError("No question is waiting", RPC.app);
    this._pending.delete(id ?? [...this._pending.keys()][0]);
    slot(value);
    return { ok: true };
  }

  // ---- the capability object handed to the agent / tool handlers ----
  caps() {
    const self = this;
    return {
      target: this.target,
      dossier: () => self.dossier(),
      adapter: (name) => self.adapter(name),
      backend: this.comp.backend,
      mods: {
        preview: (mod) => self.preview(mod),
        revert: () => self.undo(),
        save: (mod) => self.comp.mods.save(mod),
      },
      screenshot: async () => {
        const ui = await self.adapter("ui");
        return ui.inspect({ screenshot: true });
      },
      report: (line) => self.emit({ type: "progress", line }),
      ask: (q) => self.ask(q),
      get signal() { return self._abort?.signal; },
    };
  }

  // ---- live preview (apply a mod, unsaved) ----
  async preview(mod) {
    const sessions = {};
    for (const part of mod.parts || []) {
      const name = ADAPTER_FOR[part.kind];
      if (name && !sessions[name]) sessions[name] = await this.adapter(name);
    }
    const { handles } = await this.comp.mods.applyMod(mod, { sessions, backend: this.comp.backend });
    this._preview = { mod, handles };
    this.emit({ type: "preview", mod });
    return { ok: true };
  }

  // ---- run a request ----
  async request({ text, attachments } = {}) {
    if (!text || !String(text).trim()) throw new RpcError("Say what you'd like changed", RPC.invalidParams);
    if (this._abort) throw new RpcError("A request is already running in this session", RPC.busy);
    this._history.push({ text, at: Date.now() });
    await fs.mkdir(this.workspace, { recursive: true }).catch(() => {});

    const caps = this.caps();
    const handlers = this.comp.agent.createToolHandlers(caps);
    const token = randomBytes(16).toString("hex");
    this._unregisterBridge = this.bridge.register(token, handlers);

    const abort = new AbortController();
    this._abort = abort;
    const s = await this.settings.resolved();
    const deps = {
      handlers,
      caps,
      target: this.target,
      dossier: () => this.dossier(),
      reaMcpConfig: this.comp.rea.reaMcpConfig,
      bridge: { socketPath: this.bridge.socketPath, token },
      workspace: this.workspace,
      agent: { name: s.agent, model: s.model },
      history: this._history.slice(0, -1),
    };

    this.emit({ type: "progress", line: "Thinking" });
    try {
      for await (const event of this.comp.agent.runAgent({ request: text, attachments, deps, signal: abort.signal })) {
        if (abort.signal.aborted) break;
        this.forward(event);
      }
      if (!abort.signal.aborted && this.state !== "error") {
        // Terminal "done" may already have been forwarded by the stream; if not, synthesize.
        if (this.state !== "preview" && this.state !== "done") this.emit({ type: "done", summary: "Done" });
      }
    } catch (e) {
      if (!abort.signal.aborted) this.emit({ type: "error", message: e?.message || String(e) });
    } finally {
      this._abort = null;
      this._unregisterBridge?.(); this._unregisterBridge = null;
    }
    return { ok: true };
  }

  forward(event) {
    if (!event || !event.type) return;
    if (event.type === "preview" && event.mod) this._preview = { mod: event.mod, handles: event.handles || this._preview?.handles };
    if (event.type === "done" && event.mod) this._preview = this._preview || { mod: event.mod, handles: [] };
    this.emit(event);
  }

  async cancel() {
    if (this._abort) this._abort.abort();
    await this.undo().catch(() => {}); // revert any unsaved preview
    this.emit({ type: "cancelled" });
    return { ok: true };
  }

  // ---- keep / change / undo ----
  async keep({ title } = {}) {
    if (!this._preview?.mod) throw new RpcError("Nothing to keep", RPC.app);
    const mod = { ...this._preview.mod, ...(title && { title }), active: true };
    const saved = await this.comp.mods.save(mod);
    this._preview = null;
    this.emit({ type: "kept", mod: saved });
    return saved;
  }

  async undo() {
    if (!this._preview) return { ok: true };
    const { mod, handles } = this._preview;
    this._preview = null;
    try {
      await this.comp.mods.revertMod(mod, { sessions: Object.fromEntries(this._adapters), handles, backend: this.comp.backend });
    } catch (e) { this.log("undo", e?.message || e); }
    this.emit({ type: "reverted" });
    return { ok: true };
  }

  async dispose() {
    if (this._abort) this._abort.abort();
    await this.undo().catch(() => {});
    for (const sess of this._adapters.values()) { try { await sess.detach?.(); } catch {} }
    this._adapters.clear();
    this._unregisterBridge?.();
  }
}

// The overlay cares about the *latest* state; this keeps `session.state` honest
// for status queries. Events that don't change the lane leave it as is.
function nextState(prev, event) {
  switch (event.type) {
    case "progress": case "tool": return "working";
    case "question": return "question";
    case "permission": return "permission";
    case "preview": return "preview";
    case "done": return "done";
    case "error": return "error";
    case "cancelled": case "reverted": return "idle";
    case "kept": return "idle";
    default: return prev;
  }
}
