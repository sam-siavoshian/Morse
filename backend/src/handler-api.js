// The API a feature handler is given: (req, res, ctx). This runs INSIDE the
// feature's worker. Anything that touches shared resources (kv, blob, the
// network, secrets, the transcribe capability) is an RPC to the parent, which
// is the trusted side that enforces scoping and the manifest's allowlists —
// so a feature cannot name another feature's data or reach an undeclared host
// even if it tries. Jobs run locally in the worker.

import crypto from "node:crypto";

// Build the request object handed to a handler.
export function buildReq({ method, path, query, headers, params, body }) {
  const buf = body ? Buffer.from(body) : Buffer.alloc(0);
  return {
    method, path, params: params || {},
    query: query || {},
    headers: headers || {},
    get length() { return buf.length; },
    bytes() { return buf; },
    text() { return buf.toString("utf8"); },
    json() { return buf.length ? JSON.parse(buf.toString("utf8")) : null; },
    // The body was buffered (to the feature's bodyBytes limit) before the
    // handler ran; stream() replays it as an async iterator.
    async *stream(chunk = 64 * 1024) { for (let i = 0; i < buf.length; i += chunk) yield buf.subarray(i, i + chunk); },
  };
}

// Build the response helper. `emit` posts a message to the parent; `transfer`
// lists ArrayBuffers to move.
export function buildRes(rid, emit) {
  let statusCode = 200;
  const extraHeaders = {};
  let sentHead = false;
  let done = false;

  function head(status, headers) {
    if (sentHead) throw new Error("response already started");
    sentHead = true;
    emit({ type: "res-head", rid, status: status ?? statusCode, headers: { ...extraHeaders, ...headers } });
  }
  function finish(status, headers, body, contentType) {
    if (done) throw new Error("response already sent");
    done = true;
    const h = { ...extraHeaders, ...headers };
    if (contentType && !hasHeader(h, "content-type")) h["content-type"] = contentType;
    const ab = body ? toArrayBuffer(body) : null;
    emit({ type: "res-full", rid, status: status ?? statusCode, headers: h, body: ab }, ab ? [ab] : []);
  }

  const res = {
    status(code) { statusCode = code; return res; },
    header(k, v) { extraHeaders[String(k).toLowerCase()] = String(v); return res; },
    json(obj, status, headers) { finish(status, headers, Buffer.from(JSON.stringify(obj ?? null)), "application/json; charset=utf-8"); },
    text(str, status, headers) { finish(status, headers, Buffer.from(String(str)), "text/plain; charset=utf-8"); },
    binary(buf, contentType = "application/octet-stream", status, headers) { finish(status, headers, Buffer.isBuffer(buf) ? buf : Buffer.from(buf), contentType); },
    empty(status = 204, headers) { finish(status, headers, null); },
    // Server-sent events. Returns a writer; call close() when finished.
    sse(headers) {
      head(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", ...headers });
      return {
        send(data, { event, id, retry } = {}) {
          if (done) return;
          let s = "";
          if (id != null) s += `id: ${id}\n`;
          if (event) s += `event: ${event}\n`;
          if (retry != null) s += `retry: ${retry}\n`;
          const payload = typeof data === "string" ? data : JSON.stringify(data);
          for (const line of payload.split("\n")) s += `data: ${line}\n`;
          s += "\n";
          const ab = toArrayBuffer(Buffer.from(s));
          emit({ type: "res-chunk", rid, chunk: ab }, [ab]);
        },
        comment(text) { const ab = toArrayBuffer(Buffer.from(`: ${text}\n\n`)); emit({ type: "res-chunk", rid, chunk: ab }, [ab]); },
        close() { if (!done) { done = true; emit({ type: "res-end", rid }); } },
      };
    },
    // A raw binary/text stream. Returns { write, end }.
    stream(contentType = "application/octet-stream", headers) {
      head(200, { "content-type": contentType, ...headers });
      return {
        write(chunk) { if (done) return; const ab = toArrayBuffer(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); emit({ type: "res-chunk", rid, chunk: ab }, [ab]); },
        end() { if (!done) { done = true; emit({ type: "res-end", rid }); } },
      };
    },
    get _done() { return done; },
    get _started() { return sentHead || done; },
  };
  return res;
}

// Build ctx. `call(op, args, transfer?)` is the RPC to the parent; `emitLog`
// ships a log line; `limits`/`id` describe the feature.
export function buildCtx({ id, limits, call, emitLog, signal, jobs }) {
  jobs = jobs || new Map();

  return {
    id,
    limits,
    signal,
    log: (...args) => emitLog("info", args),
    kv: {
      get: (k) => call("kv.get", { k }),
      set: (k, v) => call("kv.set", { k, v }),
      delete: (k) => call("kv.delete", { k }),
      list: (prefix) => call("kv.list", { prefix }),
    },
    blob: {
      put: (k, buf) => { const ab = toArrayBuffer(Buffer.isBuffer(buf) ? buf : Buffer.from(buf)); return call("blob.put", { k, buf: ab }, [ab]); },
      get: async (k) => { const r = await call("blob.get", { k }); return r ? Buffer.from(r) : null; },
      delete: (k) => call("blob.delete", { k }),
      list: (prefix) => call("blob.list", { prefix }),
    },
    secrets: {
      get: (name) => call("secrets.get", { name }),
    },
    async fetch(url, init = {}) {
      let bodyAb = null;
      const transfer = [];
      if (init.body != null) {
        const b = Buffer.isBuffer(init.body) ? init.body : Buffer.from(typeof init.body === "string" ? init.body : JSON.stringify(init.body));
        bodyAb = toArrayBuffer(b); transfer.push(bodyAb);
      }
      const r = await call("fetch", { url, method: init.method || "GET", headers: init.headers || {}, body: bodyAb }, transfer);
      const body = r.body ? Buffer.from(r.body) : Buffer.alloc(0);
      return {
        status: r.status, ok: r.ok, headers: r.headers,
        arrayBuffer: async () => toArrayBuffer(body),
        bytes: async () => body,
        text: async () => body.toString("utf8"),
        json: async () => JSON.parse(body.toString("utf8")),
      };
    },
    capabilities: {
      transcribe: async (audio, opts = {}) => {
        const b = Buffer.isBuffer(audio) ? audio : Buffer.from(audio);
        const ab = toArrayBuffer(b);
        return call("transcribe", { audio: ab, opts }, [ab]);
      },
    },
    jobs: {
      start(fn, meta) {
        const jobId = crypto.randomUUID();
        const job = { id: jobId, state: "running", startedAt: Date.now(), meta: meta || null, result: null, error: null, endedAt: null };
        jobs.set(jobId, job);
        Promise.resolve().then(() => fn({ id: jobId, signal }))
          .then((result) => { job.state = "done"; job.result = result ?? null; job.endedAt = Date.now(); })
          .catch((e) => { job.state = "error"; job.error = String(e?.message || e); job.endedAt = Date.now(); });
        return jobId;
      },
      status(jobId) { const j = jobs.get(jobId); return j ? { ...j } : null; },
      list() { return [...jobs.values()].map((j) => ({ ...j })); },
    },
  };
}

function hasHeader(h, name) { return Object.keys(h).some((k) => k.toLowerCase() === name); }
function toArrayBuffer(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
}
