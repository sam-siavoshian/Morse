// JSON-RPC 2.0, newline-delimited, over any duplex byte stream.
//
// One peer type for both ends. The service makes a peer per connection with a
// `methods` table; the client makes a peer with no methods and only calls out.
// Notifications (no id) never get a reply; server-pushed notifications reach
// the client through `onNotify`.
//
// The socket is injected as `send(line)` plus `feed(chunk)`, so the framing is
// tested without a real socket. Bad input gets the error the spec names (parse
// error, invalid request, unknown method, invalid params); a line longer than
// `maxLine` is a protocol error and the caller should drop the connection.

import { StringDecoder } from "node:string_decoder";
import { RpcError, RPC } from "./errors.js";

export const MAX_LINE = 8 * 1024 * 1024;

export function createPeer({ send, methods = {}, onNotify = () => {}, onError = () => {}, onProtocolError = onError, maxLine = MAX_LINE } = {}) {
  let nextId = 1;
  const pending = new Map();
  let buffer = "";
  let scanned = 0; // buffer[0, scanned) holds no newline: a chunk is searched once, not again with every later one
  let closed = false;
  // A character whose bytes arrive in two chunks is kept whole.
  const decoder = new StringDecoder("utf8");

  const post = (obj) => { try { send(JSON.stringify(obj) + "\n"); } catch (e) { onError(e); } };
  const fail = (id, code, message) => post({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
  const hasId = (msg) => msg.id !== undefined && msg.id !== null;
  // Only the table's own functions are methods: never "constructor", "toString"…
  const methodFor = (name) => (typeof name === "string" && Object.hasOwn(methods, name) && typeof methods[name] === "function" ? methods[name] : null);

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

  async function handleRequest(msg, fn) {
    const { id, params } = msg;
    if (params !== undefined && (params === null || typeof params !== "object")) {
      if (hasId(msg)) fail(id, RPC.invalidParams, "params must be an object");
      return;
    }
    try {
      const result = await fn(params ?? {}, msg);
      if (hasId(msg) && !closed) post({ jsonrpc: "2.0", id, result: result === undefined ? null : result });
    } catch (e) {
      if (!hasId(msg)) { onError(e); return; }
      if (closed) return;
      const err = e instanceof RpcError ? e.toJSON() : { code: RPC.internal, message: e?.message || String(e) };
      post({ jsonrpc: "2.0", id, error: err });
    }
  }

  function handle(msg) {
    if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0") {
      // Batches are not supported; anything else is not a request.
      fail(msg && typeof msg === "object" && !Array.isArray(msg) ? msg.id : null, RPC.invalidRequest, Array.isArray(msg) ? "batches are not supported" : "not a JSON-RPC 2.0 message");
      return;
    }
    if (msg.method !== undefined) {
      if (typeof msg.method !== "string") { if (hasId(msg)) fail(msg.id, RPC.invalidRequest, "method must be a string"); return; }
      const fn = methodFor(msg.method);
      if (fn) { handleRequest(msg, fn); return; }
      if (hasId(msg)) fail(msg.id, RPC.methodNotFound, `Unknown method: ${msg.method}`);
      else onNotify(msg.method, msg.params);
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
    if (closed) return;
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
    let start = 0, nl;
    while ((nl = buffer.indexOf("\n", Math.max(start, scanned))) >= 0) {
      const line = buffer.slice(start, nl).trim();
      start = nl + 1;
      scanned = 0;
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { fail(null, RPC.parse, "Parse error"); continue; }
      handle(msg);
    }
    if (start) buffer = buffer.slice(start);
    scanned = buffer.length;
    if (buffer.length > maxLine) {
      buffer = "";
      scanned = 0;
      onProtocolError(new RpcError("message too large", RPC.invalidRequest));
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
