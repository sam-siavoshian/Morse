// What a feature's code is given. This runs INSIDE the feature's worker.
// Everything shared (kv, blob, jobs, push, the network, secrets, transcribe)
// is an RPC to the parent, which scopes it to this feature and enforces the
// manifest. ctx.db is the feature's own SQLite database, opened in the worker.

// The request handed to a route handler.
export function buildReq({ method, path, query, headers, params, body }) {
  const buf = body ? Buffer.from(body) : Buffer.alloc(0);
  return {
    method, path, params: params || {}, query: query || {}, headers: headers || {},
    get length() { return buf.length; },
    bytes() { return buf; },
    text() { return buf.toString("utf8"); },
    json() { return buf.length ? JSON.parse(buf.toString("utf8")) : null; },
  };
}

// The response helper. `emit(msg, transfer)` posts to the parent.
export function buildRes(rid, emit) {
  let statusCode = 200;
  const extra = {};
  let started = false, done = false;

  function head(status, headers) {
    if (started || done) throw new Error("response already started");
    started = true;
    emit({ type: "res-head", rid, status: status ?? statusCode, headers: { ...extra, ...lower(headers) } });
  }
  function finish(status, headers, body, contentType) {
    if (started || done) throw new Error("response already sent");
    done = true;
    const h = { ...extra, ...lower(headers) };
    if (contentType && !h["content-type"]) h["content-type"] = contentType;
    const ab = body ? toAb(body) : null;
    emit({ type: "res-full", rid, status: status ?? statusCode, headers: h, body: ab }, ab ? [ab] : []);
  }
  const chunk = (c) => { if (done) return; const ab = toAb(c); emit({ type: "res-chunk", rid, chunk: ab }, [ab]); };
  const end = () => { if (!done) { done = true; emit({ type: "res-end", rid }); } };

  const res = {
    status(code) { statusCode = code; return res; },
    header(k, v) { extra[String(k).toLowerCase()] = String(v); return res; },
    json(obj, status, headers) { finish(status, headers, JSON.stringify(obj ?? null), "application/json; charset=utf-8"); },
    text(str, status, headers) { finish(status, headers, String(str), "text/plain; charset=utf-8"); },
    binary(buf, contentType = "application/octet-stream", status, headers) { finish(status, headers, buf, contentType); },
    empty(status = 204, headers) { finish(status, headers, null); },
    // Server-sent events on this one response. For pushes that outlive a
    // request, use ctx.push and the /_morse/events feed instead.
    sse(headers) {
      head(200, { "content-type": "text/event-stream", "cache-control": "no-cache", ...headers });
      return {
        send(data, { event, id } = {}) {
          let s = "";
          if (id != null) s += `id: ${id}\n`;
          if (event) s += `event: ${event}\n`;
          for (const line of (typeof data === "string" ? data : JSON.stringify(data)).split("\n")) s += `data: ${line}\n`;
          chunk(s + "\n");
        },
        comment(text) { chunk(`: ${text}\n\n`); },
        close: end,
      };
    },
    stream(contentType = "application/octet-stream", headers) {
      head(200, { "content-type": contentType, ...headers });
      return { write: chunk, end };
    },
    get started() { return started || done; },
  };
  return res;
}

// ctx. `call(op, args, transfer?)` is the RPC to the parent. Reads answer
// with JSON text (or null), parsed here, in the feature's own thread.
import { vectorStore } from "./vectors.js";
const parsed = (p) => p.then((s) => (s == null ? null : JSON.parse(s)));
export function buildCtx({ id, limits, call, emitLog, signal, db }) {
  const collections = new Map();
  const ctx = {
    id, limits, signal,
    log: (...args) => emitLog("info", args),
    get db() {
      if (!db) throw new Error(`feature "${id}" has no database: add "database": { "migrations": "migrations" } (or true) to feature.json`);
      return db;
    },
    kv: {
      get: (k) => parsed(call("kv.get", { k })),
      set: (k, v) => call("kv.set", { k, v }),
      delete: (k) => call("kv.delete", { k }),
      list: (prefix) => parsed(call("kv.list", { prefix })),
    },
    blob: {
      put: (k, buf) => { const ab = toAb(buf); return call("blob.put", { k, buf: ab }, [ab]); },
      get: async (k) => { const r = await call("blob.get", { k }); return r ? Buffer.from(r) : null; },
      delete: (k) => call("blob.delete", { k }),
      list: (prefix) => parsed(call("blob.list", { prefix })),
    },
    jobs: {
      // Run a declared job later (or now). opts: { at (Date | ms epoch | ISO), delayMs, key, attempts }.
      schedule: (job, payload, opts = {}) => call("jobs.schedule", { job, payload, opts: { ...opts, at: opts.at instanceof Date ? opts.at.getTime() : opts.at } }),
      cancel: (idOrKey) => call("jobs.cancel", { id: idOrKey }),
      get: (idOrKey) => parsed(call("jobs.get", { id: idOrKey })),
      list: (filter) => parsed(call("jobs.list", { filter: filter || {} })),
    },
    // Deliver an event to this feature's clients (GET /f/<id>/_morse/events).
    push: (channel, data) => call("push", { channel, data }),
    // A system notification for the person, even with the app closed (needs
    // the "notify" capability). ctx.notify("Title", "Body") or ({ title, body, tag }).
    notify: (title, body) => {
      const n = title && typeof title === "object" ? title : { title, body };
      return call("notify", { title: n.title == null ? "" : String(n.title), body: n.body == null ? "" : String(n.body), ...(n.tag != null && { tag: String(n.tag) }) });
    },
    secrets: { get: (name) => call("secrets.get", { name }) },
    async fetch(url, init = {}) {
      let body = null;
      if (init.body != null) body = toAb(typeof init.body === "string" || Buffer.isBuffer(init.body) || init.body instanceof Uint8Array || init.body instanceof ArrayBuffer ? init.body : JSON.stringify(init.body));
      const r = await call("fetch", { url: String(url), method: init.method || "GET", headers: init.headers || {}, body }, body ? [body] : []);
      const buf = r.body ? Buffer.from(r.body) : Buffer.alloc(0);
      return {
        status: r.status, ok: r.ok, headers: r.headers,
        arrayBuffer: async () => toAb(buf), bytes: async () => buf,
        text: async () => buf.toString("utf8"), json: async () => JSON.parse(buf.toString("utf8")),
      };
    },
    capabilities: {
      transcribe: (audio, opts = {}) => { const ab = toAb(audio); return call("transcribe", { audio: ab, opts }, [ab]); },
    },
    // Manifest-declared local power (only works when declared in feature.json permissions.capabilities).
    exec: (command, args = [], opts = {}) => call("exec", { command: String(command), args: Array.isArray(args) ? args.map(String) : [], opts }),
    localFs: {
      read: (filePath, encoding = "utf8") => call("fs.read", { path: String(filePath), encoding }),
      write: (filePath, data) => call("fs.write", { path: String(filePath), data: typeof data === "string" ? data : Buffer.from(data).toString("base64"), encoding: typeof data === "string" ? "utf8" : "base64" }),
      list: (dirPath) => parsed(call("fs.list", { path: String(dirPath) })),
    },
    ws: {
      open: (url, opts = {}) => call("ws.open", { url: String(url), opts }),
      send: (socketId, data) => call("ws.send", { id: String(socketId), data: typeof data === "string" ? data : JSON.stringify(data) }),
      recv: (socketId, opts = {}) => parsed(call("ws.recv", { id: String(socketId), timeoutMs: opts.timeoutMs })),
      close: (socketId) => call("ws.close", { id: String(socketId) }),
    },
    daemon: {
      ensure: (name) => call("daemon.ensure", { name: String(name) }),
      status: (name) => call("daemon.status", { name: String(name) }),
      stop: (name) => call("daemon.stop", { name: String(name) }),
    },
    ai: {
      models: () => call("ai.models", {}),
      chat: (opts = {}) => call("ai.chat", opts),
      embed: (opts = {}) => call("ai.embed", opts),
    },
    // Search by meaning over vectors kept in ctx.db (vectors.js). embed:
    // texts -> vectors, for putText/searchText; by default the local model.
    vectors: (name, opts = {}) => {
      const embed = typeof opts.embed === "function" ? opts.embed : (texts) => ctx.ai.embed({ input: texts, ...(opts.model && { model: opts.model }) });
      const k = `${name}\u0000${typeof opts.embed === "function" ? "own" : opts.model || ""}`;
      if (typeof opts.embed === "function") return vectorStore(ctx.db, name, { embed });
      if (!collections.has(k)) collections.set(k, vectorStore(ctx.db, name, { embed }));
      return collections.get(k);
    },
  };
  return ctx;
}

function lower(h) { const o = {}; for (const [k, v] of Object.entries(h && typeof h === "object" ? h : {})) o[String(k).toLowerCase()] = String(v); return o; }
// A fresh ArrayBuffer holding exactly these bytes (safe to transfer).
export function toAb(x) {
  const b = typeof x === "string" ? Buffer.from(x) : x instanceof ArrayBuffer ? Buffer.from(new Uint8Array(x)) : Buffer.from(x.buffer ? new Uint8Array(x.buffer, x.byteOffset, x.byteLength) : x);
  const ab = new ArrayBuffer(b.length);
  new Uint8Array(ab).set(b);
  return ab;
}
