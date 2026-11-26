// JSON-RPC 2.0, newline-delimited, over any duplex byte stream.
//
// One peer type for both ends. The service makes a peer per connection with a
// `methods` table; the client makes a peer with no methods and only calls out.
// Notifications (no id) never get a reply. Subscribers receive server-pushed
// notifications through `onNotify`.
//
// Pure wire logic: the socket is injected as `send(line)` plus `feed(chunk)`,
// so the framing is tested without a real socket.

import { RpcError, RPC } from "./errors.js";

export function createPeer({ send, methods = {}, onNotify = () => {}, onError = () => {} } = {}) {
  let nextId = 1;
  const pending = new Map();
  let buffer = "";
  let closed = false;

  function post(obj) {
    try { send(JSON.stringify(obj) + "\n"); }
    catch (e) { onError(e); }
  }

  function request(method, params) {
    if (closed) return Promise.reject(new RpcError("connection closed", RPC.internal));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      post({ jsonrpc: "2.0", id, method, ...(params !== undefined && { params }) });
    });
  }

  function notify(method, params) {
    if (closed) return;
    post({ jsonrpc: "2.0", method, ...(params !== undefined && { params }) });
  }

  async function handleRequest(msg) {
    const { id, method, params } = msg;
    const fn = methods[method];
    if (typeof fn !== "function") {
      if (id !== undefined && id !== null) post({ jsonrpc: "2.0", id, error: { code: RPC.methodNotFound, message: `Unknown method: ${method}` } });
      return;
    }
    try {
      const result = await fn(params ?? {}, msg);
      if (id !== undefined && id !== null) post({ jsonrpc: "2.0", id, result: result === undefined ? null : result });
    } catch (e) {
      if (id === undefined || id === null) { onError(e); return; } // notification handler threw
      const err = e instanceof RpcError ? e.toJSON() : { code: RPC.internal, message: e?.message || String(e) };
      post({ jsonrpc: "2.0", id, error: err });
    }
  }

  function handle(msg) {
    if (!msg || msg.jsonrpc !== "2.0") return; // tolerate junk
    if (msg.method !== undefined) {
      if (msg.id === undefined || msg.id === null) {
        // Server-to-client notification, or client-to-server fire-and-forget.
        if (methods[msg.method]) handleRequest(msg); else onNotify(msg.method, msg.params);
      } else {
        handleRequest(msg);
      }
      return;
    }
    // A response to one of our requests.
    const slot = pending.get(msg.id);
    if (!slot) return;
    pending.delete(msg.id);
    if (msg.error) slot.reject(Object.assign(new RpcError(msg.error.message, msg.error.code, msg.error.data), { remote: true }));
    else slot.resolve(msg.result);
  }

  function feed(chunk) {
    buffer += chunk.toString("utf8");
    let nl;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { onError(new RpcError("bad JSON line", RPC.parse)); continue; }
      handle(msg);
    }
  }

  function close(reason = "closed") {
    if (closed) return;
    closed = true;
    const err = new RpcError(reason, RPC.internal);
    for (const { reject } of pending.values()) reject(err);
    pending.clear();
  }

  return { request, notify, feed, handle, close, get closed() { return closed; } };
}
