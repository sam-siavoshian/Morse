// One supervisor per feature, on the parent (trusted) side. It owns the
// feature's worker thread and:
//   - forwards HTTP requests and jobs to it, and serves its host calls through
//     deps.hostOp (the registry scopes those to this feature);
//   - enforces the per-request/per-job timeout by terminating the worker;
//   - fails every request the dead worker held, restarts it with backoff, and
//     disables it after MAX_FAULTS faults in FAULT_WINDOW_MS;
//   - treats a load error (bad module, failed migration) as "failed": it is not
//     retried until the feature is deployed again.
// Messages from the worker are feature-controlled and are checked as such.

import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";

const WORKER = fileURLToPath(new URL("./worker.js", import.meta.url));
const FAULT_WINDOW_MS = 60_000;
const MAX_FAULTS = 5;
const BACKOFF = [250, 500, 1000, 2000, 5000];
const READY_TIMEOUT_MS = 15_000;
const MAX_LOG_LINES = 500;
const SPARE_IDLE_MS = 60_000;

// A booted, blank worker thread kept ready for the next start. Booting a
// thread is most of what a deploy waits for (~30 ms); with a spare, a deploy
// only sends it the feature. One spare per shape (memory limits and env),
// made whenever a start takes one, unreffed so it never keeps the process up, and
// ended after SPARE_IDLE_MS unused so an idle server holds no extra thread.
const spares = new Map(); // shape key -> { worker, timer }

function workerOptions(manifest, workerEnv) {
  return {
    env: workerEnv || {},
    execArgv: [], // not the parent's flags (--inspect, --input-type...)
    resourceLimits: { maxOldGenerationSizeMb: manifest.limits.memoryMb, maxYoungGenerationSizeMb: Math.min(32, manifest.limits.memoryMb) },
    stdout: true, stderr: true,
  };
}
const shapeKey = (opts) => JSON.stringify([opts.resourceLimits, opts.env]);

function takeSpare(key) {
  const s = spares.get(key);
  if (!s) return null;
  spares.delete(key);
  clearTimeout(s.timer);
  s.worker.off("exit", s.onExit);
  s.worker.off("error", s.onExit);
  s.worker.ref();
  return s.worker;
}

function makeSpare(key, opts) {
  if (spares.has(key)) return;
  let w;
  try { w = new Worker(WORKER, { ...opts, workerData: { spare: true } }); } catch { return; }
  w.unref();
  const entry = { worker: w, timer: null, onExit: null };
  entry.onExit = () => { if (spares.get(key) === entry) { spares.delete(key); clearTimeout(entry.timer); } };
  entry.timer = setTimeout(() => { if (spares.get(key) === entry) { spares.delete(key); w.terminate().catch(() => {}); } }, SPARE_IDLE_MS);
  entry.timer.unref();
  w.on("exit", entry.onExit);
  w.on("error", entry.onExit);
  spares.set(key, entry);
}

// Ends every spare (on server close, so no thread outlives it).
export function dropSpares() {
  const all = [...spares.values()];
  spares.clear();
  return Promise.all(all.map((s) => { clearTimeout(s.timer); return s.worker.terminate().catch(() => {}); }));
}

export class Supervisor {
  constructor(manifest, dir, deps) {
    this.manifest = manifest;
    this.id = manifest.id;
    this.dir = dir;
    this.deps = deps; // { hostOp(op, args), log(line), dbFile, workerEnv, backoffMs? }
    this.state = "idle"; // idle | starting | running | backoff | failed | disabled | stopped
    this.worker = null;
    this.lastError = null;
    this.faults = [];
    this.restarts = 0;
    this.startedAt = null;
    this.logs = [];
    this.inflight = new Map(); // rid -> entry
    this.queue = []; // entries waiting for a worker
    this.ridSeq = 0;
    this.starting = null;
    this.restartTimer = null;
  }

  info() {
    const m = this.manifest;
    return {
      id: this.id, title: m.title, description: m.description, state: this.state,
      routes: m.routes, jobs: m.jobs, schedules: m.schedules, database: !!m.database,
      permissions: m.permissions, limits: m.limits, ...(m.audio && { audio: m.audio }),
      restarts: this.restarts, lastError: this.lastError, startedAt: this.startedAt,
    };
  }

  log(level, text) {
    // A feature that prints a key doesn't put it in its logs (which Morse's models can read).
    text = this.deps.redact ? this.deps.redact(String(text)) : String(text);
    for (const line of String(text).split("\n")) {
      if (!line) continue;
      this.logs.push({ t: Date.now(), level, text: line.slice(0, 2000) });
      if (this.logs.length > MAX_LOG_LINES) this.logs.shift();
    }
    this.deps.log?.(`[${this.id}] ${text}`);
  }

  // ---- lifecycle ------------------------------------------------------------

  // Resolves once the worker is ready; rejects with the load error.
  start() {
    if (this.state === "running") return Promise.resolve();
    if (this.starting) return this.starting;
    if (this.state === "stopped" || this.state === "disabled") return Promise.reject(new Error(`feature "${this.id}" is ${this.state}`));
    this.state = "starting";
    const opts = workerOptions(this.manifest, this.deps.workerEnv);
    const key = shapeKey(opts);
    const w = takeSpare(key) || new Worker(WORKER, { ...opts, workerData: { spare: true } });
    w.postMessage({ type: "init", data: { id: this.id, dir: this.dir, manifest: this.manifest, dbFile: this.deps.dbFile } });
    // Boot the next spare alongside this one (another thread, so another core),
    // ready for the next deploy or restart.
    if (this.deps.spares !== false) makeSpare(key, opts);
    this.worker = w;
    this.starting = new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.#loadFailed(w, "the feature did not become ready within 15s"), READY_TIMEOUT_MS);
      w.ready = { resolve, reject, timer };
    });
    this.starting.catch(() => {});
    w.on("message", (m) => { try { this.#onMessage(w, m); } catch (e) { this.log("error", `bad message from worker: ${e.message}`); } });
    w.on("error", (e) => this.#crash(w, String(e?.message || e)));
    w.on("exit", (code) => this.#crash(w, `worker exited with code ${code}`));
    w.stdout.on("data", (d) => this.log("stdout", d.toString().trimEnd()));
    w.stderr.on("data", (d) => this.log("stderr", d.toString().trimEnd()));
    return this.starting;
  }

  #ready(w) {
    if (w !== this.worker || !w.ready) return;
    clearTimeout(w.ready.timer);
    this.state = "running";
    this.startedAt = Date.now();
    this.starting = null;
    w.ready.resolve(); w.ready = null;
    const q = this.queue; this.queue = [];
    for (const e of q) this.#send(e);
  }

  #loadFailed(w, error) {
    if (w !== this.worker) return;
    this.worker = null;
    w.terminate().catch(() => {});
    if (w.ready) { clearTimeout(w.ready.timer); w.ready.reject(new Error(error)); w.ready = null; }
    this.starting = null;
    this.state = "failed";
    this.lastError = `load: ${error}`;
    this.log("error", this.lastError);
    this.#failAll(503, `feature "${this.id}" failed to load: ${error}`);
  }

  // A running (or starting) worker died or was killed. Everything it held fails.
  #crash(w, reason, timedOut = null) {
    if (w !== this.worker) return;
    if (w.ready) return this.#loadFailed(w, reason);
    this.worker = null;
    w.terminate().catch(() => {});
    this.lastError = reason;
    this.log("error", reason);
    for (const [rid, e] of [...this.inflight]) {
      if (e.worker !== w) continue;
      this.#finish(rid, rid === timedOut ? httpError(504, `feature "${this.id}" timed out after ${this.manifest.limits.timeoutMs}ms`) : httpError(503, `feature "${this.id}" crashed: ${reason}`));
    }
    const now = Date.now();
    this.faults = this.faults.filter((t) => now - t < FAULT_WINDOW_MS);
    this.faults.push(now);
    if (this.faults.length >= MAX_FAULTS) {
      this.state = "disabled";
      this.lastError = `disabled after ${this.faults.length} faults in ${FAULT_WINDOW_MS / 1000}s; last: ${reason}`;
      this.log("error", this.lastError);
      this.#failAll(503, `feature "${this.id}" is disabled: ${reason}`);
      return;
    }
    this.state = "backoff";
    this.restarts++;
    const backoff = this.deps.backoffMs || BACKOFF;
    const delay = backoff[Math.min(this.faults.length - 1, backoff.length - 1)];
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.state === "backoff") { this.state = "idle"; this.start().catch(() => {}); }
    }, delay);
  }

  async stop() {
    this.state = "stopped";
    clearTimeout(this.restartTimer);
    const w = this.worker;
    this.worker = null;
    this.starting = null;
    if (w?.ready) { clearTimeout(w.ready.timer); w.ready.reject(new Error("feature stopped")); w.ready = null; }
    this.#failAll(503, `feature "${this.id}" stopped`);
    if (w) await w.terminate().catch(() => {});
  }

  // ---- requests and jobs -----------------------------------------------------

  // Forward one HTTP request. `sink` gets head/chunk/end/full/error calls.
  // Resolves when the response is complete; rejects with an httpStatus error.
  dispatch(req, sink) {
    return this.#enqueue({ kind: "request", req, sink });
  }

  // Run one job. Resolves { ok, result } or { ok:false, error } from the
  // handler; rejects when the feature is unavailable, crashed or timed out.
  runJob(job) {
    return this.#enqueue({ kind: "job", job });
  }

  // The client went away: stop forwarding and abort ctx.signal in the worker.
  cancel(rid) {
    const e = this.inflight.get(rid);
    if (!e) return;
    try { e.worker?.postMessage({ type: "cancel", rid }); } catch {}
    this.#finish(rid, null);
  }

  #enqueue(fields) {
    if (["failed", "disabled", "stopped"].includes(this.state)) {
      return { rid: null, done: Promise.reject(httpError(503, `feature "${this.id}" is ${this.state}: ${this.lastError || "not running"}`)) };
    }
    const rid = this.ridSeq++;
    let resolve, reject;
    const done = new Promise((a, b) => { resolve = a; reject = b; });
    const entry = { rid, ...fields, resolve, reject, worker: null, timer: null };
    entry.timer = setTimeout(() => this.#timeout(rid), this.manifest.limits.timeoutMs);
    this.inflight.set(rid, entry);
    if (this.state === "running") this.#send(entry);
    else { this.queue.push(entry); if (this.state === "idle") this.start().catch(() => {}); }
    return { rid, done };
  }

  #send(e) {
    if (!this.inflight.has(e.rid)) return;
    e.worker = this.worker;
    try {
      if (e.kind === "request") this.worker.postMessage({ type: "request", rid: e.rid, req: e.req }, e.req.body ? [e.req.body] : []);
      else this.worker.postMessage({ type: "job", rid: e.rid, job: e.job });
    } catch (err) { this.#finish(e.rid, httpError(503, `feature "${this.id}" not reachable: ${err.message}`)); }
  }

  #timeout(rid) {
    const e = this.inflight.get(rid);
    if (!e) return;
    // Terminating the worker is the only way to stop a synchronous loop.
    if (e.worker && e.worker === this.worker) this.#crash(e.worker, `a ${e.kind} ran past timeoutMs (${this.manifest.limits.timeoutMs}ms); worker terminated`, rid);
    else this.#finish(rid, httpError(504, `feature "${this.id}" did not answer within ${this.manifest.limits.timeoutMs}ms`));
  }

  #finish(rid, err, value) {
    const e = this.inflight.get(rid);
    if (!e) return;
    clearTimeout(e.timer);
    this.inflight.delete(rid);
    this.queue = this.queue.filter((q) => q.rid !== rid);
    if (err) {
      if (e.kind === "request" && e.sink.sent) e.sink.abort();
      e.reject(err);
    } else e.resolve(value);
  }

  #failAll(status, message) {
    for (const rid of [...this.inflight.keys()]) this.#finish(rid, httpError(status, message));
    this.queue = [];
  }

  #onMessage(w, m) {
    if (w !== this.worker || !m || typeof m !== "object") return;
    const e = m.rid != null ? this.inflight.get(m.rid) : null;
    const sinkOp = (fn) => {
      if (!e || e.kind !== "request") return;
      try { fn(e.sink); }
      catch (err) { this.log("error", `bad response: ${err.message}`); if (!e.sink.sent) e.sink.full(500, {}, Buffer.from(JSON.stringify({ error: `feature sent a bad response: ${err.message}` }))); this.#finish(m.rid, null); }
    };
    switch (m.type) {
      case "ready": return this.#ready(w);
      case "load-error": return this.#loadFailed(w, String(m.error));
      case "fatal": this.lastError = `${m.kind}: ${m.error}`; this.log("error", this.lastError); return;
      case "log": this.log(String(m.level || "info"), m.text); return;
      case "host-call": this.#hostCall(w, m); return;
      case "res-head": return sinkOp((s) => s.head(m.status, m.headers));
      case "res-chunk": return sinkOp((s) => s.chunk(Buffer.from(m.chunk)));
      case "res-end": sinkOp((s) => s.end()); return this.#finish(m.rid, null);
      case "res-full": sinkOp((s) => s.full(m.status, m.headers, m.body ? Buffer.from(m.body) : null)); return this.#finish(m.rid, null);
      case "res-error": sinkOp((s) => s.abort()); return this.#finish(m.rid, null);
      case "job-done": if (e?.kind === "job") this.#finish(m.rid, null, { ok: !!m.ok, result: m.result ?? null, error: m.error ?? null }); return;
    }
  }

  async #hostCall(w, { cid, op, args }) {
    let msg, transfer = [];
    try {
      const value = await this.deps.hostOp(String(op), args && typeof args === "object" ? args : {});
      msg = { type: "host-reply", cid, ok: true, value };
      if (value instanceof ArrayBuffer) transfer = [value];
    } catch (e) {
      msg = { type: "host-reply", cid, ok: false, error: String(e?.message || e) };
    }
    try { w.postMessage(msg, transfer); } catch {}
  }
}

export function httpError(status, message) { const e = new Error(message); e.httpStatus = status; return e; }
