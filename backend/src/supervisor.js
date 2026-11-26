// One supervisor per feature, on the parent (trusted) side. It owns the
// feature's worker thread, restarts it with backoff when it crashes, disables
// it after repeated faults (keeping the error for GET /features), enforces the
// per-request timeout by terminating a worker that will not return, and serves
// the worker's host-calls (kv/blob/fetch/secrets/transcribe) against the
// scoped, allowlisted resources the registry hands it. A fault in one feature
// never reaches another: separate worker, separate supervisor.

import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import path from "node:path";

const WORKER = fileURLToPath(new URL("./worker.js", import.meta.url));
const FAULT_WINDOW_MS = 60_000;
const MAX_FAULTS = 5; // within the window → disabled
const BACKOFF = [250, 500, 1000, 2000, 5000];

export class Supervisor {
  constructor(manifest, dir, deps) {
    this.manifest = manifest;
    this.id = manifest.id;
    this.dir = dir;
    this.deps = deps; // { kv, blob, secrets, transcribe, fetch, log(line) }
    this.state = "idle"; // idle | starting | running | restarting | disabled
    this.worker = null;
    this.lastError = null;
    this.faults = [];
    this.restarts = 0;
    this.startedAt = null;
    this.ridSeq = 0;
    this.inflight = new Map(); // rid -> { sink, timer, started }
    this.readyWaiters = [];
    this.logs = []; // ring buffer of recent log lines
  }

  info() {
    return {
      id: this.id,
      title: this.manifest.title,
      description: this.manifest.description,
      state: this.state,
      routes: this.manifest.routes,
      permissions: this.manifest.permissions,
      limits: this.manifest.limits,
      restarts: this.restarts,
      lastError: this.lastError,
      startedAt: this.startedAt,
    };
  }

  log(level, text) {
    const line = { t: Date.now(), level, text: String(text).slice(0, 2000) };
    this.logs.push(line);
    if (this.logs.length > 500) this.logs.shift();
    this.deps.log?.(`[${this.id}] ${text}`);
  }

  async start() {
    if (this.state === "disabled") return;
    this.state = "starting";
    const ready = new Promise((resolve, reject) => this.readyWaiters.push({ resolve, reject }));
    const w = new Worker(WORKER, {
      workerData: { id: this.id, dir: this.dir, manifest: this.manifest },
      resourceLimits: { maxOldGenerationSizeMb: this.manifest.limits.memoryMb, maxYoungGenerationSizeMb: Math.min(64, this.manifest.limits.memoryMb) },
      stderr: true, stdout: true,
    });
    this.worker = w;
    w.on("message", (m) => this.#onMessage(m));
    w.on("error", (e) => this.#onDown("error", String(e?.stack || e?.message || e)));
    w.on("exit", (code) => { if (code !== 0 && this.state !== "restarting") this.#onDown("exit", `worker exited with code ${code}`); });
    w.stderr?.on("data", (d) => this.log("stderr", d.toString().trimEnd()));
    try { await withTimeout(ready, 15_000, "feature did not become ready"); }
    catch (e) { this.lastError = String(e?.message || e); this.#fault(); throw e; }
  }

  #onMessage(m) {
    switch (m.type) {
      case "ready": this.state = "running"; this.startedAt = Date.now(); this.#flushReady(null); return;
      case "load-error": this.lastError = m.error; this.#flushReady(new Error(m.error)); this.#onDown("load-error", m.error); return;
      case "fatal": this.lastError = `${m.kind}: ${m.error}`; this.log("error", this.lastError); return; // worker will exit → #onDown
      case "log": this.log(m.level, m.text); return;
      case "host-call": this.#onHostCall(m); return;
      case "res-head": { const r = this.inflight.get(m.rid); if (r) { r.started = true; r.sink.head(m.status, m.headers); } return; }
      case "res-chunk": { const r = this.inflight.get(m.rid); if (r) r.sink.chunk(Buffer.from(m.chunk)); return; }
      case "res-end": { const r = this.inflight.get(m.rid); if (r) { r.sink.end(); this.#finish(m.rid); } return; }
      case "res-error": { const r = this.inflight.get(m.rid); if (r) { r.sink.error?.(new Error(m.error)); this.#finish(m.rid); } return; }
      case "res-full": { const r = this.inflight.get(m.rid); if (r) { r.sink.full(m.status, m.headers, m.body ? Buffer.from(m.body) : null); this.#finish(m.rid); } return; }
    }
  }

  async #onHostCall(m) {
    const { cid, op, args } = m;
    const reply = (ok, value, transfer = []) => { try { this.worker?.postMessage({ type: "host-reply", cid, ok, value, error: ok ? undefined : String(value) }, transfer); } catch {} };
    try {
      const v = await this.#hostOp(op, args);
      // Transfer binary results back without copying where possible.
      if (v && v.__ab) reply(true, v.__ab, [v.__ab]);
      else reply(true, v);
    } catch (e) {
      try { this.worker?.postMessage({ type: "host-reply", cid, ok: false, error: String(e?.message || e) }); } catch {}
    }
  }

  async #hostOp(op, a) {
    const d = this.deps;
    switch (op) {
      case "kv.get": return d.kv.get(a.k);
      case "kv.set": return d.kv.set(a.k, a.v);
      case "kv.delete": return d.kv.delete(a.k);
      case "kv.list": return d.kv.list(a.prefix || "");
      case "blob.put": return d.blob.put(a.k, Buffer.from(a.buf));
      case "blob.get": { const b = await d.blob.get(a.k); return b ? { __ab: b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) } : null; }
      case "blob.delete": return d.blob.delete(a.k);
      case "blob.list": return d.blob.list(a.prefix || "");
      case "secrets.get": return d.secrets(a.name); // registry enforces declared names
      case "fetch": return d.fetch(a); // registry enforces host allowlist
      case "transcribe": return d.transcribe(Buffer.from(a.audio), a.opts || {}); // registry enforces capability
      default: throw new Error(`unknown host op ${op}`);
    }
  }

  // Send a request to the worker. `sink` is { head, chunk, end, full, error? }.
  // Resolves when the response completes; rejects on timeout/crash.
  dispatch(req, sink) {
    if (this.state === "disabled") return Promise.reject(httpError(503, `feature "${this.id}" is disabled: ${this.lastError || "unknown error"}`));
    const rid = `${this.id}:${this.ridSeq++}`;
    return new Promise((resolve, reject) => {
      const entry = { sink: wrapSink(sink, resolve, reject), started: false, resolve, reject, timer: null };
      entry.timer = setTimeout(() => this.#timeout(rid), this.manifest.limits.timeoutMs);
      this.inflight.set(rid, entry);
      const send = () => {
        if (this.state === "disabled") { this.#finish(rid); return reject(httpError(503, `feature "${this.id}" is disabled`)); }
        try { this.worker.postMessage({ type: "request", rid, req: { ...req, body: req.body || null } }, req.body ? [req.body] : []); }
        catch (e) { this.#finish(rid); reject(httpError(503, `feature "${this.id}" not reachable: ${e.message}`)); }
      };
      if (this.state === "running") send();
      else if (this.state === "starting" || this.state === "restarting") this.readyWaiters.push({ resolve: () => send(), reject: (e) => { this.#finish(rid); reject(httpError(503, e.message)); } });
      else { this.start().then(send, (e) => { this.#finish(rid); reject(httpError(503, e.message)); }); }
    });
  }

  #timeout(rid) {
    const r = this.inflight.get(rid);
    if (!r) return;
    this.log("error", `request timed out after ${this.manifest.limits.timeoutMs}ms; terminating worker`);
    this.lastError = `timeout after ${this.manifest.limits.timeoutMs}ms`;
    // Terminating a worker stops even a tight synchronous loop — this is how a
    // runaway feature is contained without affecting the rest of the server.
    this.#finish(rid, httpError(504, `feature "${this.id}" timed out`));
    this.#restartHard("timeout");
  }

  #finish(rid, err) {
    const r = this.inflight.get(rid);
    if (!r) return;
    clearTimeout(r.timer);
    this.inflight.delete(rid);
    if (err) r.reject(err); else r.resolve();
  }

  #flushReady(err) {
    const waiters = this.readyWaiters; this.readyWaiters = [];
    for (const w of waiters) err ? w.reject(err) : w.resolve();
  }

  #onDown(kind, error) {
    if (this.state === "restarting" || this.state === "disabled") return;
    this.lastError = `${kind}: ${error}`;
    this.log("error", this.lastError);
    // Fail every in-flight request.
    for (const [rid, r] of [...this.inflight]) { clearTimeout(r.timer); this.inflight.delete(rid); r.reject(httpError(503, `feature "${this.id}" crashed: ${error}`)); }
    this.#flushReady(new Error(error));
    this.#fault();
  }

  #fault() {
    const now = Date.now();
    this.faults = this.faults.filter((t) => now - t < FAULT_WINDOW_MS);
    this.faults.push(now);
    if (this.faults.length >= MAX_FAULTS) {
      this.state = "disabled";
      this.log("error", `disabled after ${this.faults.length} faults in ${FAULT_WINDOW_MS / 1000}s`);
      return;
    }
    const delay = BACKOFF[Math.min(this.faults.length - 1, BACKOFF.length - 1)];
    this.state = "restarting";
    this.restarts++;
    setTimeout(() => { if (this.state === "restarting") this.start().catch(() => {}); }, delay);
  }

  async #restartHard(_reason) {
    const w = this.worker;
    this.worker = null;
    if (this.state !== "disabled") this.state = "restarting";
    try { await w?.terminate(); } catch {}
    this.#fault();
  }

  async stop() {
    this.state = "disabled";
    for (const [rid, r] of [...this.inflight]) { clearTimeout(r.timer); this.inflight.delete(rid); r.reject(httpError(503, "feature stopped")); }
    try { await this.worker?.terminate(); } catch {}
    this.worker = null;
  }
}

function wrapSink(sink, resolve, reject) {
  return {
    head: (s, h) => sink.head?.(s, h),
    chunk: (c) => sink.chunk?.(c),
    end: () => { sink.end?.(); },
    full: (s, h, b) => { sink.full?.(s, h, b); },
    error: (e) => { sink.error?.(e); },
  };
}

function httpError(status, message) { const e = new Error(message); e.httpStatus = status; return e; }
function withTimeout(p, ms, msg) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(msg)), ms))]);
}
