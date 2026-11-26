// The server's own state, owned by the parent (trusted) side and reached by a
// feature only through ctx RPCs, every call scoped by the feature id:
//   <data>/server.sqlite   kv, the blob index, jobs, and the push event feed
//   <data>/blob/<id>/      blob bytes, one file per key (named by its hash)
// A feature's own SQL database is separate (<data>/db/<id>.sqlite, see
// worker.js) because the feature opens it itself.

import { DatabaseSync } from "node:sqlite";
import { promises as fs, mkdirSync } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const MAX_KEY = 512;
const MAX_VALUE_BYTES = 1024 * 1024; // one kv value
const MAX_KV_BYTES = 64 * 1024 * 1024; // all kv values of one feature
const MAX_BLOB_BYTES = 64 * 1024 * 1024; // one blob
const MAX_EVENT_BYTES = 256 * 1024; // one pushed event
export const EVENT_RETENTION = 1000; // newest events kept per feature
const EVENT_MAX_AGE_MS = 7 * 86_400_000;
const FINISHED_JOB_MAX_AGE_MS = 7 * 86_400_000;

function key(k) {
  if (typeof k !== "string" || !k.length || k.length > MAX_KEY || k.includes("\0")) throw new Error("invalid key (a non-empty string of at most 512 characters)");
  return k;
}
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");

export class ServerDb {
  constructor(dataDir) {
    this.dataDir = dataDir;
    mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(path.join(dataDir, "server.sqlite"));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS kv (feature TEXT NOT NULL, k TEXT NOT NULL, v TEXT NOT NULL, PRIMARY KEY (feature, k));
      CREATE TABLE IF NOT EXISTS blobs (feature TEXT NOT NULL, k TEXT NOT NULL, size INTEGER NOT NULL, PRIMARY KEY (feature, k));
      CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, feature TEXT NOT NULL, channel TEXT NOT NULL, data TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS events_feature ON events (feature, seq);
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, feature TEXT NOT NULL, job TEXT NOT NULL, payload TEXT NOT NULL,
        key TEXT, state TEXT NOT NULL, run_at INTEGER NOT NULL, attempt INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL, every_ms INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        last_error TEXT, result TEXT);
      CREATE INDEX IF NOT EXISTS jobs_due ON jobs (state, run_at);
      CREATE INDEX IF NOT EXISTS jobs_feature ON jobs (feature, state);
    `);
  }

  close() { try { this.db.close(); } catch {} }

  // ---- kv ------------------------------------------------------------------
  kvGet(f, k) { const r = this.db.prepare("SELECT v FROM kv WHERE feature=? AND k=?").get(f, key(k)); return r ? JSON.parse(r.v) : null; }
  kvSet(f, k, v) {
    key(k);
    const s = JSON.stringify(v ?? null);
    if (Buffer.byteLength(s) > MAX_VALUE_BYTES) throw new Error("kv value too large (max 1 MiB)");
    const used = this.db.prepare("SELECT coalesce(sum(length(v)),0) AS n FROM kv WHERE feature=? AND k<>?").get(f, k).n;
    if (used + s.length > MAX_KV_BYTES) throw new Error("kv store full for this feature (64 MiB); use ctx.db or ctx.blob");
    this.db.prepare("INSERT INTO kv (feature,k,v) VALUES (?,?,?) ON CONFLICT(feature,k) DO UPDATE SET v=excluded.v").run(f, k, s);
    return true;
  }
  kvDelete(f, k) { return this.db.prepare("DELETE FROM kv WHERE feature=? AND k=?").run(f, key(k)).changes > 0; }
  kvList(f, prefix = "") {
    return this.db.prepare("SELECT k FROM kv WHERE feature=? ORDER BY k").all(f).map((r) => r.k).filter((k) => k.startsWith(String(prefix)));
  }

  // ---- blob ----------------------------------------------------------------
  #blobFile(f, k) { return path.join(this.dataDir, "blob", f, sha(key(k))); }
  async blobPut(f, k, buf) {
    const data = Buffer.from(buf);
    if (data.length > MAX_BLOB_BYTES) throw new Error("blob too large (max 64 MiB)");
    const file = this.#blobFile(f, k);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    await fs.writeFile(tmp, data);
    await fs.rename(tmp, file);
    this.db.prepare("INSERT INTO blobs (feature,k,size) VALUES (?,?,?) ON CONFLICT(feature,k) DO UPDATE SET size=excluded.size").run(f, k, data.length);
    return true;
  }
  async blobGet(f, k) {
    if (!this.db.prepare("SELECT 1 FROM blobs WHERE feature=? AND k=?").get(f, key(k))) return null;
    try { return await fs.readFile(this.#blobFile(f, k)); } catch { return null; }
  }
  async blobDelete(f, k) {
    const had = this.db.prepare("DELETE FROM blobs WHERE feature=? AND k=?").run(f, key(k)).changes > 0;
    await fs.rm(this.#blobFile(f, k), { force: true });
    return had;
  }
  blobList(f, prefix = "") {
    return this.db.prepare("SELECT k FROM blobs WHERE feature=? ORDER BY k").all(f).map((r) => r.k).filter((k) => k.startsWith(String(prefix)));
  }

  // ---- events (ctx.push) ---------------------------------------------------
  pushEvent(f, channel, data) {
    if (typeof channel !== "string" || !/^[a-zA-Z0-9_.:-]{1,64}$/.test(channel)) throw new Error("push channel must be 1-64 characters of [a-zA-Z0-9_.:-]");
    const s = JSON.stringify(data ?? null);
    if (Buffer.byteLength(s) > MAX_EVENT_BYTES) throw new Error("pushed event too large (max 256 KiB)");
    const at = Date.now();
    const { lastInsertRowid } = this.db.prepare("INSERT INTO events (feature,channel,data,at) VALUES (?,?,?,?)").run(f, channel, s, at);
    const seq = Number(lastInsertRowid);
    this.db.prepare(`DELETE FROM events WHERE feature=? AND seq <= coalesce((SELECT seq FROM events WHERE feature=? ORDER BY seq DESC LIMIT 1 OFFSET ${EVENT_RETENTION}), -1)`).run(f, f);
    return { seq, channel, data: JSON.parse(s), at };
  }
  // Events after `since`, oldest first. channels: array or null for all.
  // Returns { events, last }: `last` is the newest seq looked at, the cursor to
  // resume from even when a channel filter dropped every row.
  events(f, since = 0, channels = null, limit = 500) {
    const rows = this.db.prepare("SELECT seq, channel, data, at FROM events WHERE feature=? AND seq>? ORDER BY seq LIMIT ?").all(f, since, limit);
    const last = rows.length ? rows[rows.length - 1].seq : since;
    const events = rows.filter((r) => !channels || channels.includes(r.channel)).map((r) => ({ seq: r.seq, channel: r.channel, data: JSON.parse(r.data), at: r.at }));
    return { events, last };
  }
  eventHead(f) { return this.db.prepare("SELECT coalesce(max(seq),0) AS s FROM events WHERE feature=?").get(f).s; }

  // ---- jobs ----------------------------------------------------------------
  scheduleJob(f, { job, payload = null, runAt, key: k = null, maxAttempts = 3, everyMs = null }) {
    const s = JSON.stringify(payload ?? null);
    if (Buffer.byteLength(s) > MAX_VALUE_BYTES) throw new Error("job payload too large (max 1 MiB)");
    const id = crypto.randomUUID();
    const now = Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // A key names "the" pending job for something: scheduling again replaces it.
      if (k != null) this.db.prepare("DELETE FROM jobs WHERE feature=? AND key=? AND state='pending'").run(f, key(k));
      this.db.prepare(`INSERT INTO jobs (id,feature,job,payload,key,state,run_at,attempt,max_attempts,every_ms,created_at,updated_at)
        VALUES (?,?,?,?,?,'pending',?,0,?,?,?,?)`).run(id, f, job, s, k, runAt, maxAttempts, everyMs, now, now);
      this.db.exec("COMMIT");
    } catch (e) { this.db.exec("ROLLBACK"); throw e; }
    return id;
  }
  cancelJob(f, idOrKey) {
    return this.db.prepare("UPDATE jobs SET state='cancelled', updated_at=? WHERE feature=? AND (id=? OR key=?) AND state='pending' AND every_ms IS NULL").run(Date.now(), f, idOrKey, idOrKey).changes > 0;
  }
  getJob(f, id) { const r = this.db.prepare("SELECT * FROM jobs WHERE feature=? AND (id=? OR (key=? AND state IN ('pending','running')))").get(f, id, id); return r ? publicJob(r) : null; }
  listJobs(f, { state = null, job = null, limit = 100 } = {}) {
    return this.db.prepare("SELECT * FROM jobs WHERE feature=?1 AND (?2 IS NULL OR state=?2) AND (?3 IS NULL OR job=?3) ORDER BY run_at DESC LIMIT ?4")
      .all(f, state ?? null, job ?? null, Math.max(1, Math.min(1000, Number(limit) || 100))).map(publicJob);
  }
  // Recurring jobs mirror the manifest's schedules: keep matching rows, drop the rest.
  syncSchedules(f, schedules) {
    const want = new Map(schedules.map((s) => [`schedule:${s.job}`, s]));
    for (const r of this.db.prepare("SELECT id, key, job, every_ms FROM jobs WHERE feature=? AND every_ms IS NOT NULL").all(f)) {
      const s = want.get(r.key);
      if (s && s.everyMs === r.every_ms && s.job === r.job) want.delete(r.key);
      else this.db.prepare("DELETE FROM jobs WHERE id=?").run(r.id);
    }
    for (const [k, s] of want) this.scheduleJob(f, { job: s.job, key: k, runAt: Date.now() + s.everyMs, everyMs: s.everyMs, maxAttempts: 1 });
  }
  // The scheduler's side.
  nextDueAt() { return this.db.prepare("SELECT min(run_at) AS t FROM jobs WHERE state='pending'").get().t; }
  dueJobs(now, limit = 50) { return this.db.prepare("SELECT * FROM jobs WHERE state='pending' AND run_at<=? ORDER BY run_at LIMIT ?").all(now, limit); }
  claimJob(id) {
    return this.db.prepare("UPDATE jobs SET state='running', attempt=attempt+1, updated_at=? WHERE id=? AND state='pending'").run(Date.now(), id).changes > 0;
  }
  releaseJob(id) { this.db.prepare("UPDATE jobs SET state='pending', attempt=max(attempt-1,0) WHERE id=? AND state='running'").run(id); }
  finishJob(row, { ok, result, error, retryAt }) {
    const now = Date.now();
    if (row.every_ms != null) {
      this.db.prepare("UPDATE jobs SET state='pending', attempt=0, run_at=?, updated_at=?, last_error=?, result=? WHERE id=?")
        .run(now + row.every_ms, now, ok ? null : String(error), ok ? json(result) : null, row.id);
    } else if (ok) {
      this.db.prepare("UPDATE jobs SET state='done', updated_at=?, result=?, last_error=NULL WHERE id=?").run(now, json(result), row.id);
    } else if (retryAt != null && row.attempt < row.max_attempts) {
      this.db.prepare("UPDATE jobs SET state='pending', run_at=?, updated_at=?, last_error=? WHERE id=?").run(retryAt, now, String(error), row.id);
    } else {
      this.db.prepare("UPDATE jobs SET state='failed', updated_at=?, last_error=? WHERE id=?").run(now, String(error), row.id);
    }
  }
  // After a restart: a job that was running when the server stopped runs again
  // (at-least-once), unless that was its last attempt.
  recoverInterruptedJobs() {
    const now = Date.now();
    this.db.prepare("UPDATE jobs SET state='failed', updated_at=?, last_error='interrupted by a restart on its last attempt' WHERE state='running' AND every_ms IS NULL AND attempt>=max_attempts").run(now);
    this.db.prepare("UPDATE jobs SET state='pending', updated_at=? WHERE state='running'").run(now);
  }
  prune() {
    const now = Date.now();
    this.db.prepare("DELETE FROM jobs WHERE state IN ('done','failed','cancelled') AND updated_at<?").run(now - FINISHED_JOB_MAX_AGE_MS);
    this.db.prepare("DELETE FROM events WHERE at<?").run(now - EVENT_MAX_AGE_MS);
  }

  // Everything a feature owns here (on DELETE /features/:id).
  async dropFeature(f) {
    for (const t of ["kv", "blobs", "events", "jobs"]) this.db.prepare(`DELETE FROM ${t} WHERE feature=?`).run(f);
    await fs.rm(path.join(this.dataDir, "blob", f), { recursive: true, force: true });
  }
}

function json(v) { try { return v === undefined ? null : JSON.stringify(v); } catch { return null; } }
function publicJob(r) {
  return {
    id: r.id, job: r.job, key: r.key, state: r.state, payload: JSON.parse(r.payload), runAt: r.run_at,
    attempt: r.attempt, maxAttempts: r.max_attempts, everyMs: r.every_ms, createdAt: r.created_at,
    updatedAt: r.updated_at, lastError: r.last_error, result: r.result == null ? null : JSON.parse(r.result),
  };
}
