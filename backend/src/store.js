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

// The smallest string greater than every string that starts with `prefix`, in
// SQLite's BINARY (UTF-8 byte) order, which is also code point order: the
// prefix with its last code point moved up by one. null when there is none
// (every code point is the highest). Lets a prefix listing read only the keys
// it returns, through the (feature, k) primary key.
export function prefixEnd(prefix) {
  const cps = Array.from(prefix);
  while (cps.length) {
    let cp = cps.pop().codePointAt(0) + 1;
    if (cp > 0x10ffff) continue;
    if (cp >= 0xd800 && cp <= 0xdfff) cp = 0xe000; // never a lone surrogate
    return cps.join("") + String.fromCodePoint(cp);
  }
  return null;
}

export class ServerDb {
  constructor(dataDir) {
    this.dataDir = dataDir;
    mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(path.join(dataDir, "server.sqlite"));
    // Features whose kv or blobs changed since their last backup (backups.js).
    this.changed = new Set();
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
      CREATE INDEX IF NOT EXISTS jobs_feature_run ON jobs (feature, run_at);
    `);
    this.stmts = new Map(); // sql -> prepared statement, compiled once
    this.kvBytes = new Map(); // feature -> sum(length(v)) of its kv, kept as values change
    this.eventCount = new Map(); // feature -> rows in events, kept as events come and go
    // SQLite 3.44+ takes ORDER BY inside an aggregate (json_group_array,
    // group_concat): rows become one JSON string in SQLite. Older ones fall
    // back to building it in JS, with the same result.
    this.orderedAgg = true;
  }

  close() { try { this.db.close(); } catch {} }

  // Every query here runs on each request: compile it once.
  #q(sql) {
    let st = this.stmts.get(sql);
    if (!st) { st = this.db.prepare(sql); this.stmts.set(sql, st); }
    return st;
  }

  // ---- kv ------------------------------------------------------------------
  kvGet(f, k) { const s = this.kvGetJson(f, k); return s == null ? null : JSON.parse(s); }
  // The stored JSON text, or null: the feature's worker parses it, not the server.
  kvGetJson(f, k) { const r = this.#q("SELECT v FROM kv WHERE feature=? AND k=?").get(f, key(k)); return r ? r.v : null; }
  // The size of a feature's kv, read from the table once, then kept up to
  // date by kvSet/kvDelete (this process is the only writer).
  #kvUsed(f) {
    let n = this.kvBytes.get(f);
    if (n === undefined) { n = this.#q("SELECT coalesce(sum(length(v)),0) AS n FROM kv WHERE feature=?").get(f).n; this.kvBytes.set(f, n); }
    return n;
  }
  kvSet(f, k, v) {
    key(k);
    const s = JSON.stringify(v ?? null);
    if (Buffer.byteLength(s) > MAX_VALUE_BYTES) throw new Error("kv value too large (max 1 MiB)");
    const old = this.#q("SELECT length(v) AS n FROM kv WHERE feature=? AND k=?").get(f, k);
    const used = this.#kvUsed(f) - (old ? old.n : 0);
    if (used + s.length > MAX_KV_BYTES) throw new Error("kv store full for this feature (64 MiB); use ctx.db or ctx.blob");
    const row = this.#q("INSERT INTO kv (feature,k,v) VALUES (?,?,?) ON CONFLICT(feature,k) DO UPDATE SET v=excluded.v RETURNING length(v) AS n").get(f, k, s);
    this.kvBytes.set(f, used + row.n);
    this.changed.add(f);
    return true;
  }
  kvDelete(f, k) {
    const row = this.#q("DELETE FROM kv WHERE feature=? AND k=? RETURNING length(v) AS n").get(f, key(k));
    if (!row) return false;
    if (this.kvBytes.has(f)) this.kvBytes.set(f, this.kvBytes.get(f) - row.n);
    this.changed.add(f);
    return true;
  }
  kvList(f, prefix = "") { return JSON.parse(this.kvListJson(f, prefix)); }
  kvListJson(f, prefix = "") { return this.#keysJson("kv", f, String(prefix)); }

  // Keys of one feature in kv or blobs that start with prefix, in key order,
  // as a JSON array. Reads only the matching range of the (feature, k)
  // primary key, and SQLite writes the array, not one JS object per key.
  #keysJson(table, f, p) {
    if (!p.isWellFormed()) { // a lone surrogate: SQLite can't hold it, so compare in JS as before
      return JSON.stringify(this.#q(`SELECT k FROM ${table} WHERE feature=? ORDER BY k`).all(f).map((r) => r.k).filter((k) => k.startsWith(p)));
    }
    const end = p ? prefixEnd(p) : null;
    const where = !p ? "feature=?" : end == null ? "feature=? AND k>=?" : "feature=? AND k>=? AND k<?";
    const args = !p ? [f] : end == null ? [f, p] : [f, p, end];
    if (this.orderedAgg) {
      try { return this.#q(`SELECT json_group_array(k ORDER BY k) AS j FROM ${table} WHERE ${where}`).get(...args).j; }
      catch (e) { if (!/syntax error|ORDER BY/i.test(e.message)) throw e; this.orderedAgg = false; }
    }
    return JSON.stringify(this.#q(`SELECT k FROM ${table} WHERE ${where} ORDER BY k`).all(...args).map((r) => r.k));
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
    this.#q("INSERT INTO blobs (feature,k,size) VALUES (?,?,?) ON CONFLICT(feature,k) DO UPDATE SET size=excluded.size").run(f, k, data.length);
    this.changed.add(f);
    return true;
  }
  async blobGet(f, k) {
    if (!this.#q("SELECT 1 FROM blobs WHERE feature=? AND k=?").get(f, key(k))) return null;
    try { return await fs.readFile(this.#blobFile(f, k)); } catch { return null; }
  }
  async blobDelete(f, k) {
    const had = this.#q("DELETE FROM blobs WHERE feature=? AND k=?").run(f, key(k)).changes > 0;
    await fs.rm(this.#blobFile(f, k), { force: true });
    this.changed.add(f);
    return had;
  }
  blobList(f, prefix = "") { return JSON.parse(this.blobListJson(f, prefix)); }
  blobListJson(f, prefix = "") { return this.#keysJson("blobs", f, String(prefix)); }

  // ---- events (ctx.push) ---------------------------------------------------
  pushEvent(f, channel, data) {
    if (typeof channel !== "string" || !/^[a-zA-Z0-9_.:-]{1,64}$/.test(channel)) throw new Error("push channel must be 1-64 characters of [a-zA-Z0-9_.:-]");
    const s = JSON.stringify(data ?? null);
    if (Buffer.byteLength(s) > MAX_EVENT_BYTES) throw new Error("pushed event too large (max 256 KiB)");
    const at = Date.now();
    const count = this.#eventRows(f);
    const { lastInsertRowid } = this.#q("INSERT INTO events (feature,channel,data,at) VALUES (?,?,?,?)").run(f, channel, s, at);
    const seq = Number(lastInsertRowid);
    // Keep the newest EVENT_RETENTION: drop only the rows past it (usually one).
    const over = count + 1 - EVENT_RETENTION;
    const gone = over > 0 ? Number(this.#q("DELETE FROM events WHERE feature=? AND seq <= (SELECT seq FROM events WHERE feature=? ORDER BY seq LIMIT 1 OFFSET ?)").run(f, f, over - 1).changes) : 0;
    this.eventCount.set(f, count + 1 - gone);
    let parsed;
    return { seq, channel, at, get data() { return (parsed ??= { v: JSON.parse(s) }).v; } };
  }
  #eventRows(f) {
    let n = this.eventCount.get(f);
    if (n === undefined) { n = this.#q("SELECT count(*) AS n FROM events WHERE feature=?").get(f).n; this.eventCount.set(f, n); }
    return n;
  }
  #eventRowsAfter(f, since, limit) { return this.#q("SELECT seq, channel, data, at FROM events WHERE feature=? AND seq>? ORDER BY seq LIMIT ?").all(f, since, limit); }
  // Events after `since`, oldest first. channels: array or null for all.
  // Returns { events, last }: `last` is the newest seq looked at, the cursor to
  // resume from even when a channel filter dropped every row.
  events(f, since = 0, channels = null, limit = 500) {
    const rows = this.#eventRowsAfter(f, since, limit);
    const last = rows.length ? rows[rows.length - 1].seq : since;
    const events = rows.filter((r) => !channels || channels.includes(r.channel)).map((r) => ({ seq: r.seq, channel: r.channel, data: JSON.parse(r.data), at: r.at }));
    return { events, last };
  }
  // The same events as text, ready to send, with nothing parsed: the stored
  // data is already JSON, so it goes out as it is. Each event is written
  // exactly as JSON.stringify({ seq, channel, data, at }) writes it.
  //   format "json": the events joined with "," (the inside of a JSON array)
  //   format "sse":  one server-sent event per event (id, event, data)
  // Returns { text, count, last }; `last` as in events().
  eventsText(f, since = 0, channels = null, { limit = 500, format = "json" } = {}) {
    const sse = format === "sse";
    // Nothing newer (the usual answer to a poll): one index lookup, no scan.
    if (this.eventHead(f) <= since) return { text: "", count: 0, last: since };
    if (this.orderedAgg) {
      try {
        // The channel is [a-zA-Z0-9_.:-] (pushEvent); json_quote writes it as JSON.stringify does.
        const ev = `'{"seq":' || seq || ',"channel":' || json_quote(channel) || ',"data":' || data || ',"at":' || at || '}'`;
        const item = sse ? `'id: ' || seq || char(10) || 'event: ' || channel || char(10) || 'data: ' || ${ev} || char(10) || char(10)` : ev;
        const r = this.#q(`SELECT max(seq) AS last, count(ev) AS n, group_concat(ev, '${sse ? "" : ","}' ORDER BY seq) AS body FROM (
            SELECT seq, CASE WHEN ?3 IS NULL OR channel IN (SELECT value FROM json_each(?3)) THEN ${item} END AS ev
            FROM events WHERE feature=?1 AND seq>?2 ORDER BY seq LIMIT ?4)`)
          .get(f, since, channels ? JSON.stringify(channels) : null, limit);
        return { text: r.body ?? "", count: r.n, last: r.last ?? since };
      } catch (e) { if (!/syntax error|ORDER BY/i.test(e.message)) throw e; this.orderedAgg = false; }
    }
    const rows = this.#eventRowsAfter(f, since, limit);
    const last = rows.length ? rows[rows.length - 1].seq : since;
    const out = [];
    for (const r of rows) {
      if (channels && !channels.includes(r.channel)) continue;
      const json = `{"seq":${r.seq},"channel":${JSON.stringify(r.channel)},"data":${r.data},"at":${r.at}}`;
      out.push(sse ? `id: ${r.seq}\nevent: ${r.channel}\ndata: ${json}\n\n` : json);
    }
    return { text: out.join(sse ? "" : ","), count: out.length, last };
  }
  // The newest seq, read from the end of the (feature, seq) index.
  eventHead(f) { return this.#q("SELECT seq FROM events WHERE feature=? ORDER BY seq DESC LIMIT 1").get(f)?.seq ?? 0; }

  // ---- jobs ----------------------------------------------------------------
  scheduleJob(f, { job, payload = null, runAt, key: k = null, maxAttempts = 3, everyMs = null }) {
    const s = JSON.stringify(payload ?? null);
    if (Buffer.byteLength(s) > MAX_VALUE_BYTES) throw new Error("job payload too large (max 1 MiB)");
    const id = crypto.randomUUID();
    const now = Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // A key names "the" pending job for something: scheduling again replaces it.
      if (k != null) this.#q("DELETE FROM jobs WHERE feature=? AND key=? AND state='pending'").run(f, key(k));
      this.#q(`INSERT INTO jobs (id,feature,job,payload,key,state,run_at,attempt,max_attempts,every_ms,created_at,updated_at)
        VALUES (?,?,?,?,?,'pending',?,0,?,?,?,?)`).run(id, f, job, s, k, runAt, maxAttempts, everyMs, now, now);
      this.db.exec("COMMIT");
    } catch (e) { this.db.exec("ROLLBACK"); throw e; }
    return id;
  }
  cancelJob(f, idOrKey) {
    return this.#q("UPDATE jobs SET state='cancelled', updated_at=? WHERE feature=? AND (id=? OR key=?) AND state='pending' AND every_ms IS NULL").run(Date.now(), f, idOrKey, idOrKey).changes > 0;
  }
  getJob(f, id) { const s = this.getJobJson(f, id); return s == null ? null : JSON.parse(s); }
  getJobJson(f, id) { const r = this.#q("SELECT * FROM jobs WHERE feature=? AND (id=? OR (key=? AND state IN ('pending','running')))").get(f, id, id); return r ? publicJobJson(r) : null; }
  // One query per filter shape, so SQLite can use (feature, state) or (feature, run_at).
  listJobs(f, { state = null, job = null, limit = 100 } = {}) {
    return JSON.parse(this.listJobsJson(f, { state, job, limit }));
  }
  // As a JSON array, written from the rows without parsing each payload and result.
  listJobsJson(f, { state = null, job = null, limit = 100 } = {}) {
    const n = Math.max(1, Math.min(1000, Number(limit) || 100));
    const where = ["feature=?"], args = [f];
    if (state != null) { where.push("state=?"); args.push(state); }
    if (job != null) { where.push("job=?"); args.push(job); }
    if (this.orderedAgg) {
      // SQLite writes the array: the same text as the JS below, without making
      // a JS object per row. Falls back on an old SQLite or a payload nested
      // deeper than SQLite's JSON reader goes.
      try {
        return this.#q(`SELECT json_group_array(json_object('id',id,'job',job,'key',key,'state',state,'payload',json(payload),'runAt',run_at,
            'attempt',attempt,'maxAttempts',max_attempts,'everyMs',every_ms,'createdAt',created_at,'updatedAt',updated_at,
            'lastError',last_error,'result',json(result)) ORDER BY run_at DESC, rowid DESC) AS j
          FROM (SELECT rowid, * FROM jobs WHERE ${where.join(" AND ")} ORDER BY run_at DESC, rowid DESC LIMIT ?)`).get(...args, n).j;
      } catch (e) { if (/syntax error|ORDER BY/i.test(e.message)) this.orderedAgg = false; }
    }
    const rows = this.#q(`SELECT * FROM jobs WHERE ${where.join(" AND ")} ORDER BY run_at DESC, rowid DESC LIMIT ?`).all(...args, n);
    let out = "[";
    for (let i = 0; i < rows.length; i++) out += (i ? "," : "") + publicJobJson(rows[i]);
    return out + "]";
  }
  // Recurring jobs mirror the manifest's schedules: keep matching rows, drop the rest.
  syncSchedules(f, schedules) {
    const want = new Map(schedules.map((s) => [`schedule:${s.job}`, s]));
    for (const r of this.#q("SELECT id, key, job, every_ms FROM jobs WHERE feature=? AND every_ms IS NOT NULL").all(f)) {
      const s = want.get(r.key);
      if (s && s.everyMs === r.every_ms && s.job === r.job) want.delete(r.key);
      else this.#q("DELETE FROM jobs WHERE id=?").run(r.id);
    }
    for (const [k, s] of want) this.scheduleJob(f, { job: s.job, key: k, runAt: Date.now() + s.everyMs, everyMs: s.everyMs, maxAttempts: 1 });
  }
  // The scheduler's side.
  nextDueAt() { return this.#q("SELECT min(run_at) AS t FROM jobs WHERE state='pending'").get().t; }
  dueJobs(now, limit = 50) { return this.#q("SELECT * FROM jobs WHERE state='pending' AND run_at<=? ORDER BY run_at LIMIT ?").all(now, limit); }
  claimJob(id) {
    return this.#q("UPDATE jobs SET state='running', attempt=attempt+1, updated_at=? WHERE id=? AND state='pending'").run(Date.now(), id).changes > 0;
  }
  releaseJob(id) { this.#q("UPDATE jobs SET state='pending', attempt=max(attempt-1,0) WHERE id=? AND state='running'").run(id); }
  finishJob(row, { ok, result, error, retryAt }) {
    const now = Date.now();
    if (row.every_ms != null) {
      this.#q("UPDATE jobs SET state='pending', attempt=0, run_at=?, updated_at=?, last_error=?, result=? WHERE id=?")
        .run(now + row.every_ms, now, ok ? null : String(error), ok ? json(result) : null, row.id);
    } else if (ok) {
      this.#q("UPDATE jobs SET state='done', updated_at=?, result=?, last_error=NULL WHERE id=?").run(now, json(result), row.id);
    } else if (retryAt != null && row.attempt < row.max_attempts) {
      this.#q("UPDATE jobs SET state='pending', run_at=?, updated_at=?, last_error=? WHERE id=?").run(retryAt, now, String(error), row.id);
    } else {
      this.#q("UPDATE jobs SET state='failed', updated_at=?, last_error=? WHERE id=?").run(now, String(error), row.id);
    }
  }
  // After a restart: a job that was running when the server stopped runs again
  // (at-least-once), unless that was its last attempt.
  recoverInterruptedJobs() {
    const now = Date.now();
    this.#q("UPDATE jobs SET state='failed', updated_at=?, last_error='interrupted by a restart on its last attempt' WHERE state='running' AND every_ms IS NULL AND attempt>=max_attempts").run(now);
    this.#q("UPDATE jobs SET state='pending', updated_at=? WHERE state='running'").run(now);
  }
  prune() {
    const now = Date.now();
    this.#q("DELETE FROM jobs WHERE state IN ('done','failed','cancelled') AND updated_at<?").run(now - FINISHED_JOB_MAX_AGE_MS);
    if (Number(this.#q("DELETE FROM events WHERE at<?").run(now - EVENT_MAX_AGE_MS).changes)) this.eventCount.clear();
  }

  // ---- backups (backups.js) --------------------------------------------------
  // A feature's kv and blob rows, to copy out and put back whole.
  kvRows(f) { return this.#q("SELECT k, v FROM kv WHERE feature=? ORDER BY k").all(f).map((r) => ({ k: r.k, v: r.v })); }
  blobRows(f) { return this.#q("SELECT k, size FROM blobs WHERE feature=? ORDER BY k").all(f).map((r) => ({ k: r.k, size: r.size })); }
  blobDir(f) { return path.join(this.dataDir, "blob", f); }
  blobName(k) { return sha(key(k)); }
  // What changed since a backup: the rows' sizes and counts.
  dataPrint(f) {
    const kv = this.#q("SELECT count(*) AS n, coalesce(sum(length(v)),0) AS b FROM kv WHERE feature=?").get(f);
    const bl = this.#q("SELECT count(*) AS n, coalesce(sum(size),0) AS b FROM blobs WHERE feature=?").get(f);
    return `${kv.n}:${kv.b}:${bl.n}:${bl.b}`;
  }
  // Put a feature's kv and blob rows back as they were (the blob files are put back by the caller).
  replaceRows(f, kv, blobs) {
    this.db.exec("BEGIN");
    try {
      this.#q("DELETE FROM kv WHERE feature=?").run(f);
      this.#q("DELETE FROM blobs WHERE feature=?").run(f);
      const ik = this.#q("INSERT INTO kv (feature,k,v) VALUES (?,?,?)"), ib = this.#q("INSERT INTO blobs (feature,k,size) VALUES (?,?,?)");
      for (const r of kv) ik.run(f, String(r.k), String(r.v));
      for (const r of blobs) ib.run(f, String(r.k), Number(r.size) || 0);
      this.db.exec("COMMIT");
    } catch (e) { this.db.exec("ROLLBACK"); throw e; }
    this.kvBytes.delete(f);
  }

  // Everything a feature owns here (on DELETE /features/:id).
  async dropFeature(f) {
    for (const t of ["kv", "blobs", "events", "jobs"]) this.#q(`DELETE FROM ${t} WHERE feature=?`).run(f);
    this.kvBytes.delete(f);
    this.eventCount.delete(f);
    await fs.rm(path.join(this.dataDir, "blob", f), { recursive: true, force: true });
  }
}

function json(v) { try { return v === undefined ? null : JSON.stringify(v); } catch { return null; } }
// publicJob(r) as JSON text: JSON.stringify(publicJob(r)), byte for byte. The
// payload and result columns are already JSON (written by JSON.stringify), so
// they go in as they are.
const js = (v) => (v == null ? "null" : JSON.stringify(v));
function publicJobJson(r) {
  return `{"id":${js(r.id)},"job":${js(r.job)},"key":${js(r.key)},"state":${js(r.state)},"payload":${r.payload},"runAt":${js(r.run_at)},`
    + `"attempt":${js(r.attempt)},"maxAttempts":${js(r.max_attempts)},"everyMs":${js(r.every_ms)},"createdAt":${js(r.created_at)},`
    + `"updatedAt":${js(r.updated_at)},"lastError":${js(r.last_error)},"result":${r.result == null ? "null" : r.result}}`;
}
export function publicJob(r) {
  return {
    id: r.id, job: r.job, key: r.key, state: r.state, payload: JSON.parse(r.payload), runAt: r.run_at,
    attempt: r.attempt, maxAttempts: r.max_attempts, everyMs: r.every_ms, createdAt: r.created_at,
    updatedAt: r.updated_at, lastError: r.last_error, result: r.result == null ? null : JSON.parse(r.result),
  };
}
