// The Morse service: one daemon per user. JSON-RPC 2.0 over the local socket,
// newline-delimited, with notifications pushed to subscribers. It owns the
// session manager, the process watcher, settings, the bridge for the agent's
// `morse` MCP server, and the doctor. The CLI and the desktop shell are both
// thin clients of the methods here.

import { paths } from "../shared/paths.js";
import { listen, removeSocket } from "./transport.js";
import { createPeer } from "./jsonrpc.js";
import { resolveComposition } from "./compose.js";
import { createSettings } from "./settings.js";
import { createBridge } from "./bridge.js";
import { createSessionManager } from "./sessions.js";
import { createWatcher } from "./watcher.js";
import { doctor as runDoctor } from "./doctor.js";
import { RpcError, RPC } from "./errors.js";

export const VERSION = "2.0.0";

export async function createService({
  composition,
  socketPath = paths.socket,
  bridgeSocketPath,
  workRoot = paths.work,
  settings = createSettings(),
  log = () => {},
  watchInterval = 4000,
  startedAt = Date.now(),
} = {}) {
  const comp = await resolveAreas(composition);
  const subscribers = new Set();     // peers that asked for notifications
  const connections = new Set();
  let server = null;

  const bridge = createBridge({ log, ...(bridgeSocketPath && { socketPath: bridgeSocketPath }) });

  // Broadcast a notification to every subscriber.
  function broadcast(method, params) {
    for (const peer of subscribers) { try { peer.notify(method, params); } catch {} }
  }

  const sessions = createSessionManager({
    comp, settings, bridge, log, workRoot,
    emit: (sessionId, event) => broadcast("session.event", { sessionId, event }),
  });

  const watcher = createWatcher({
    comp, log, interval: watchInterval,
    emit: (event) => broadcast("mods.changed", event),
  });

  // ---- method table ----
  const methods = {
    async status() {
      const s = await settings.resolved();
      return {
        version: VERSION, pid: process.pid,
        uptimeMs: Date.now() - startedAt,
        sessions: sessions.count(),
        hotkey: s.effectiveHotkey,
        agent: s.agent, model: s.model,
        watching: watcher.tracked,
        memoryMb: Math.round(process.memoryUsage().rss / 1e6),
      };
    },

    "targets.frontmost": () => comp.targets.frontmost(),
    "targets.list": () => comp.targets.list(),

    "session.open": (p) => sessions.open(p || {}),
    "session.request": (p) => need(p, "sessionId") && sessions.request(p.sessionId, p),
    "session.cancel": (p) => need(p, "sessionId") && sessions.cancel(p.sessionId),
    "session.answer": (p) => need(p, "sessionId") && sessions.answer(p.sessionId, p),
    "session.keep": (p) => need(p, "sessionId") && sessions.keep(p.sessionId, p),
    "session.undo": (p) => need(p, "sessionId") && sessions.undo(p.sessionId),
    "session.list": () => sessions.list(),

    "mods.list": () => comp.mods.list(),
    async "mods.save"(p) { const m = await comp.mods.save(p?.mod || p); broadcast("mods.changed", { type: "saved", modId: m.id }); return m; },
    async "mods.toggle"(p) { const m = await comp.mods.toggle(p.id, p.active); broadcast("mods.changed", { type: "toggled", modId: p.id }); return m; },
    async "mods.remove"(p) { await comp.mods.remove(p.id); broadcast("mods.changed", { type: "removed", modId: p.id }); return { ok: true }; },
    "mods.export": (p) => comp.mods.export(p.id),
    async "mods.import"(p) { const m = await comp.mods.import(p?.payload ?? p); broadcast("mods.changed", { type: "imported", modId: m.id }); return m; },

    async "backend.status"() { return comp.backend.status(); },
    async "backend.start"() { return comp.backend.ensureRunning(); },
    async "backend.stop"() { await comp.backend.stop(); return { ok: true }; },

    "settings.get": () => settings.resolved(),
    async "settings.set"(p) { const next = await settings.set(p || {}); broadcast("settings.changed", next); return { ...next, effectiveHotkey: next.hotkey || settings.defaultHotkey() }; },

    doctor: () => runDoctor({ comp, settings }),

    // Subscription control for notifications.
    subscribe(_p, _msg, ctx) { if (ctx) { ctx.subscribed = true; subscribers.add(ctx.peer); } return { ok: true }; },
    unsubscribe(_p, _msg, ctx) { if (ctx) { ctx.subscribed = false; subscribers.delete(ctx.peer); } return { ok: true }; },
  };

  function need(p, key) {
    if (!p || p[key] == null) throw new RpcError(`Missing ${key}`, RPC.invalidParams);
    return true;
  }

  function onConnection(sock) {
    connections.add(sock);
    const ctx = { subscribed: false, peer: null };
    const peer = createPeer({
      send: (line) => { try { sock.write(line); } catch {} },
      methods: new Proxy(methods, { get: (t, k) => (typeof t[k] === "function" ? (params, msg) => t[k](params, msg, ctx) : t[k]) }),
      onError: (e) => log("conn", e?.message || e),
    });
    ctx.peer = peer;
    sock.on("data", (d) => peer.feed(d));
    sock.on("close", () => { connections.delete(sock); subscribers.delete(peer); peer.close(); });
    sock.on("error", () => {});
  }

  async function start() {
    await bridge.start();
    server = await listen(socketPath, onConnection, { log });
    watcher.start();
    log("service up", socketPath);
    return { socketPath, bridgeSocket: bridge.socketPath };
  }

  // Clean shutdown: detach every adapter session and revert unsaved previews,
  // stop watching, close the sockets.
  async function stop() {
    try { watcher.stop(); } catch {}
    try { await sessions.closeAll(); } catch (e) { log("shutdown sessions", e?.message || e); }
    for (const s of connections) { try { s.destroy(); } catch {} }
    connections.clear(); subscribers.clear();
    if (server) { await new Promise((r) => server.close(r)); server = null; }
    await bridge.stop().catch(() => {});
    await removeSocket(socketPath).catch(() => {});
    log("service down");
  }

  return {
    start, stop,
    methods,               // exposed for in-process tests
    get sessions() { return sessions; },
    get watcher() { return watcher; },
    get bridge() { return bridge; },
    settings, comp,
    broadcast,
    socketPath,
    call: (method, params, ctx) => {
      const fn = methods[method];
      if (typeof fn !== "function") throw new RpcError(`Unknown method: ${method}`, RPC.methodNotFound);
      return fn(params || {}, { method }, ctx);
    },
  };
}

async function resolveAreas(composition) {
  const r = resolveComposition(composition);
  const [targets, rea, adapters, mods, agent, backend] = await Promise.all([
    r.targets(), r.rea(), r.adapters(), r.mods(), r.agent(), r.backend(),
  ]);
  return { targets, rea, adapters, mods, agent, backend };
}
