// The bridge socket. The agent runs as a subprocess with a `morse` MCP server;
// that server connects here and calls the per-session tool handler table over
// JSON-RPC (method = tool name, params = args). A connection first sends
// { token } to bind to its session; the service hands each agent run a unique
// token, so one agent can only reach its own session's capabilities.
//
// Separate from the main service socket: the MCP server is a different speaker
// with a different (tool-shaped) protocol, and the token keeps it scoped.

import path from "node:path";
import { paths } from "../shared/paths.js";
import { listen, connect, removeSocket } from "./transport.js";
import { createPeer } from "./jsonrpc.js";
import { RpcError, RPC } from "./errors.js";

export function bridgeSocketPath() {
  return process.platform === "win32" ? "\\\\.\\pipe\\morse-bridge" : path.join(paths.home, "bridge.sock");
}

export function createBridge({ socketPath = bridgeSocketPath(), log = () => {} } = {}) {
  const tables = new Map(); // token -> handler table
  let server = null;
  const conns = new Set();

  async function start() {
    if (server) return;
    server = await listen(socketPath, onConnection, { log });
  }

  function onConnection(sock) {
    conns.add(sock);
    let token = null;
    const peer = createPeer({
      send: (line) => { try { sock.write(line); } catch {} },
      methods: {
        // The MCP server binds first; afterwards every method is a tool name.
        hello(params) { token = params?.token || null; return { ok: tables.has(token) }; },
        async call(params) {
          const table = tables.get(token);
          if (!table) throw new RpcError("not bound to a session", RPC.noSession);
          const fn = table[params?.tool];
          if (typeof fn !== "function") throw new RpcError(`unknown tool: ${params?.tool}`, RPC.methodNotFound);
          return fn(params?.args ?? {});
        },
      },
      onError: (e) => log("bridge peer error", e?.message || e),
    });
    sock.on("data", (d) => peer.feed(d));
    sock.on("close", () => { conns.delete(sock); peer.close(); });
    sock.on("error", () => {});
  }

  function register(token, table) {
    tables.set(token, table);
    return () => tables.delete(token);
  }

  async function stop() {
    for (const s of conns) { try { s.destroy(); } catch {} }
    conns.clear();
    tables.clear();
    if (server) { await new Promise((r) => server.close(r)); server = null; }
    await removeSocket(socketPath).catch(() => {});
  }

  return { start, stop, register, socketPath, get size() { return tables.size; } };
}

// A tiny bridge client, used by the (real) morse MCP server and by tests to
// prove the round-trip. Binds with the token, then calls tools.
export function connectBridge({ socketPath, token }) {
  const sock = connect(socketPath);
  const peer = createPeer({ send: (line) => sock.write(line) });
  sock.on("data", (d) => peer.feed(d));
  const ready = new Promise((resolve, reject) => {
    sock.once("connect", () => resolve());
    sock.once("error", reject);
  });
  return {
    async hello() { await ready; return peer.request("hello", { token }); },
    async call(tool, args) { await ready; return peer.request("call", { tool, args }); },
    close() { try { sock.end(); } catch {} peer.close(); },
  };
}
