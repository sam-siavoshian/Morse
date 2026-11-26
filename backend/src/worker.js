// One feature, isolated in its own worker thread. It loads the feature's
// handler module once, then serves requests the parent forwards. Everything
// shared (kv/blob/fetch/secrets/transcribe) is an RPC back to the parent; this
// side only runs the feature's own code. A crash, an unhandled rejection, or a
// runaway loop is contained here: the parent sees the worker die (or kills it
// on timeout) and restarts it without touching any other feature.

import { parentPort, workerData } from "node:worker_threads";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { buildReq, buildRes, buildCtx } from "./handler-api.js";
import { compileRoutes } from "./manifest.js";

const { id, dir, manifest } = workerData;
const routes = compileRoutes(manifest.routes);
let mod = null;
// Jobs live for the life of the worker (the feature), not a single request.
const jobs = new Map();

// Pending RPCs to the parent, keyed by correlation id.
const pending = new Map();
let cidSeq = 0;
function call(op, args, transfer = []) {
  const cid = `${id}:${cidSeq++}`;
  return new Promise((resolve, reject) => {
    pending.set(cid, { resolve, reject });
    parentPort.postMessage({ type: "host-call", cid, op, args }, transfer);
  });
}
function emitLog(level, args) {
  const text = args.map((a) => (typeof a === "string" ? a : safeStr(a))).join(" ");
  parentPort.postMessage({ type: "log", level, text });
}

// A buggy feature must not take the whole server down: turn thrown errors and
// unhandled rejections into a clean exit the parent can restart from.
process.on("unhandledRejection", (e) => fatal("unhandledRejection", e));
process.on("uncaughtException", (e) => fatal("uncaughtException", e));
function fatal(kind, e) {
  try { parentPort.postMessage({ type: "fatal", kind, error: String(e?.stack || e?.message || e) }); } catch {}
  process.exit(1);
}

async function load() {
  try {
    const file = path.join(dir, manifest.handler);
    mod = await import(pathToFileURL(file).href + `?v=${Date.now()}`);
    parentPort.postMessage({ type: "ready" });
  } catch (e) {
    parentPort.postMessage({ type: "load-error", error: String(e?.stack || e?.message || e) });
    process.exit(1);
  }
}

parentPort.on("message", (msg) => {
  if (msg.type === "host-reply") {
    const p = pending.get(msg.cid);
    if (!p) return;
    pending.delete(msg.cid);
    if (msg.ok) p.resolve(msg.value);
    else p.reject(new Error(msg.error || "host call failed"));
    return;
  }
  if (msg.type === "request") handleRequest(msg).catch((e) => fatal("handler", e));
});

async function handleRequest({ rid, req }) {
  const emit = (m, transfer = []) => parentPort.postMessage(m, transfer);
  // Route match within this feature's own subpath.
  let match = null, params = null;
  for (const r of routes) {
    if (r.method !== "ALL" && r.method !== req.method) continue;
    const p = r.test(req.path);
    if (p) { match = r; params = p; break; }
  }
  if (!match) { emit({ type: "res-full", rid, status: 404, headers: { "content-type": "application/json" }, body: toAb(JSON.stringify({ error: "no route in feature", path: req.path })) }); return; }

  const fn = mod[match.handler] || (match.handler === "default" ? mod.default : null);
  if (typeof fn !== "function") { emit({ type: "res-full", rid, status: 500, headers: { "content-type": "application/json" }, body: toAb(JSON.stringify({ error: `handler export "${match.handler}" is not a function` })) }); return; }

  const ac = new AbortController();
  const reqObj = buildReq({ ...req, params });
  const resObj = buildRes(rid, emit);
  const ctx = buildCtx({ id, limits: manifest.limits, call, emitLog, signal: ac.signal, jobs });

  try {
    const ret = await fn(reqObj, resObj, ctx);
    // A streaming/SSE handler returns before it closes its stream; leave it be.
    if (resObj._started) { /* stream owns the response lifecycle */ }
    // Convenience: a handler may just return a JSON-able value.
    else if (ret !== undefined) resObj.json(ret);
    else resObj.empty(204);
  } catch (e) {
    if (!resObj._done) emit({ type: "res-full", rid, status: 500, headers: { "content-type": "application/json" }, body: toAb(JSON.stringify({ error: String(e?.message || e) })) });
    else emit({ type: "res-error", rid, error: String(e?.message || e) });
  }
}

function toAb(s) { const b = Buffer.from(s); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); }
function safeStr(a) { try { return JSON.stringify(a); } catch { return String(a); } }

load();
