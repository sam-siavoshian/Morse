// One feature in its own worker thread. It opens the feature's database and
// applies its migrations, loads the handler module, then serves the requests
// and jobs the parent forwards. Everything shared is an RPC to the parent.
// If this thread throws, rejects unhandled or exits, the parent sees it die
// and restarts it; if it hangs, the parent terminates it.
//
// The thread starts blank and waits for an "init" message naming its feature,
// so the parent can start one ahead of time (supervisor.js keeps a spare) and
// a deploy doesn't wait for a new thread to boot.

import { parentPort, workerData } from "node:worker_threads";
import { pathToFileURL } from "node:url";
import { promises as fs, mkdirSync } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { buildReq, buildRes, buildCtx, toAb } from "./handler-api.js";
import { compileRoutes } from "./manifest.js";
import { lockDown, prepareLockDown } from "./sandbox.js";

let id, dir, manifest, dbFile, routes;
let mod = null;
let db = null;

// A feature's database reaches only its own file: no ATTACH (which would open
// the server's database or another feature's) and no VACUUM INTO (which writes
// a copy anywhere). Refused by SQLite's authorizer where Node has one, and by
// the SQL text everywhere; defensive mode keeps the schema from being forged.
const OTHER_FILES = /\battach\b|\bdetach\b|\bvacuum\b[\s\S]*\binto\b/i;
export function guardDb(raw, C = {}) {
  try { raw.enableDefensive?.(true); } catch {}
  if (typeof raw.setAuthorizer === "function" && C.SQLITE_ATTACH != null) {
    raw.setAuthorizer((action) => (action === C.SQLITE_ATTACH || action === C.SQLITE_DETACH ? C.SQLITE_DENY : C.SQLITE_OK));
  }
  const check = (sql) => {
    if (OTHER_FILES.test(String(sql))) throw new Error("A feature's database can't ATTACH, DETACH or VACUUM INTO: it reaches only its own file.");
  };
  // A plain, frozen object with no prototype and only these methods: nothing
  // reaches the DatabaseSync class (its constructor would open any file).
  const db = Object.create(null);
  db.exec = (sql) => { check(sql); raw.exec(sql); };
  db.prepare = (sql) => { check(sql); return statement(raw.prepare(sql)); };
  db.function = (...args) => { raw.function(...args); };
  db.aggregate = (...args) => { raw.aggregate(...args); };
  Object.defineProperty(db, "isTransaction", { get: () => raw.isTransaction, enumerable: true });
  Object.defineProperty(db, "isOpen", { get: () => raw.isOpen, enumerable: true });
  return Object.freeze(db);
}

// A statement, the same way: its own methods only.
function statement(st) {
  const out = Object.create(null);
  for (const k of ["run", "get", "all", "iterate", "columns", "setReadBigInts", "setAllowBareNamedParameters", "setAllowUnknownNamedParameters", "setReturnArrays"]) {
    if (typeof st[k] === "function") out[k] = (...args) => st[k](...args);
  }
  Object.defineProperty(out, "sourceSQL", { get: () => st.sourceSQL, enumerable: true });
  Object.defineProperty(out, "expandedSQL", { get: () => st.expandedSQL, enumerable: true });
  return Object.freeze(out);
}

const pending = new Map(); // cid -> { resolve, reject }
let cidSeq = 0;
function call(op, args, transfer = []) {
  const cid = cidSeq++;
  return new Promise((resolve, reject) => {
    pending.set(cid, { resolve, reject });
    parentPort.postMessage({ type: "host-call", cid, op, args }, transfer);
  });
}
const emit = (m, transfer = []) => parentPort.postMessage(m, transfer);
function emitLog(level, args) {
  emit({ type: "log", level, text: args.map((a) => (typeof a === "string" ? a : safeStr(a))).join(" ") });
}
const controllers = new Map(); // rid -> AbortController, aborted on cancel

process.on("unhandledRejection", (e) => fatal("unhandledRejection", e));
process.on("uncaughtException", (e) => fatal("uncaughtException", e));
function fatal(kind, e) {
  try { emit({ type: "fatal", kind, error: errStr(e) }); } catch {}
  process.exit(1);
}

// Apply <migrations>/*.sql in name order, each once, each in a transaction.
// An applied migration must not change: add a new file instead.
async function migrate() {
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
  db.exec("CREATE TABLE IF NOT EXISTS _morse_migrations (name TEXT PRIMARY KEY, sha256 TEXT NOT NULL, applied_at INTEGER NOT NULL)");
  if (!manifest.database.migrations) return;
  const mdir = path.join(dir, manifest.database.migrations);
  let names;
  try { names = (await fs.readdir(mdir)).filter((n) => n.endsWith(".sql")).sort(); }
  catch { throw new Error(`database.migrations folder "${manifest.database.migrations}" not found`); }
  const applied = new Map(db.prepare("SELECT name, sha256 FROM _morse_migrations").all().map((r) => [r.name, r.sha256]));
  for (const name of names) {
    const sql = await fs.readFile(path.join(mdir, name), "utf8");
    const sum = crypto.createHash("sha256").update(sql).digest("hex");
    if (applied.has(name)) {
      if (applied.get(name) !== sum) throw new Error(`migration ${name} changed after it was applied; add a new migration instead`);
      continue;
    }
    db.exec("BEGIN");
    try {
      db.exec(sql);
      db.prepare("INSERT INTO _morse_migrations (name, sha256, applied_at) VALUES (?,?,?)").run(name, sum, Date.now());
      db.exec("COMMIT");
    } catch (e) {
      try { db.exec("ROLLBACK"); } catch {}
      throw new Error(`migration ${name} failed: ${e.message}`);
    }
  }
}

async function load() {
  try {
    // Code first, then migrations: a deploy whose module does not load never
    // touches the database, so rolling the code back leaves the schema matching.
    // From here on, imports may reach only the feature's folder and pure
    // built-ins, and the network only through ctx.fetch (sandbox.js).
    // node:sqlite is loaded first, and only for a feature with a database.
    const sqlite = manifest.database ? await import("node:sqlite") : null;
    lockDown({ dir });
    mod = await import(pathToFileURL(path.join(dir, manifest.handler)).href + `?v=${Date.now()}`);
    const missing = [...manifest.routes.map((r) => r.handler), ...manifest.jobs].filter((n) => typeof mod[n] !== "function");
    if (missing.length) throw new Error(`handler module does not export: ${[...new Set(missing)].join(", ")}`);
    if (manifest.database) {
      mkdirSync(path.dirname(dbFile), { recursive: true });
      db = guardDb(new sqlite.DatabaseSync(dbFile), sqlite.constants);
      await migrate();
    }
    emit({ type: "ready" });
  } catch (e) {
    emit({ type: "load-error", error: errStr(e) });
    process.exit(1);
  }
}

function init(data) {
  ({ id, dir, manifest, dbFile } = data);
  routes = compileRoutes(manifest.routes);
  load();
}

parentPort.on("message", (msg) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "init") {
    if (!manifest) init(msg.data);
  } else if (msg.type === "host-reply") {
    const p = pending.get(msg.cid);
    if (!p) return;
    pending.delete(msg.cid);
    if (msg.ok) p.resolve(msg.value); else p.reject(new Error(msg.error || "host call failed"));
  } else if (msg.type === "cancel") {
    controllers.get(msg.rid)?.abort(new Error("cancelled"));
  } else if (msg.type === "request") {
    handleRequest(msg).catch((e) => fatal("handler", e));
  } else if (msg.type === "job") {
    runJob(msg).catch((e) => fatal("job", e));
  }
});

function ctxFor(rid) {
  const ac = new AbortController();
  controllers.set(rid, ac);
  return buildCtx({ id, limits: manifest.limits, call, emitLog, signal: ac.signal, db });
}

async function handleRequest({ rid, req }) {
  const fail = (status, error) => emit({ type: "res-full", rid, status, headers: { "content-type": "application/json; charset=utf-8" }, body: toAb(JSON.stringify({ error })) });
  let match = null, params = null;
  try {
    for (const r of routes) {
      if (r.method !== "ALL" && r.method !== req.method && !(r.method === "GET" && req.method === "HEAD")) continue;
      const p = r.test(req.path);
      if (p) { match = r; params = p; break; }
    }
  } catch { return fail(400, "malformed percent-encoding in path"); }
  if (!match) return fail(404, `no route ${req.method} ${req.path} in feature "${id}"`);

  const fn = mod[match.handler];
  const ctx = ctxFor(rid);
  const res = buildRes(rid, emit);
  try {
    const ret = await fn(buildReq({ ...req, params }), res, ctx);
    if (res.started) { /* the handler answered, or a stream owns the response */ }
    else if (ret !== undefined) res.json(ret);
    else res.empty(204);
  } catch (e) {
    if (!res.started) fail(500, String(e?.message || e));
    else emit({ type: "res-error", rid, error: String(e?.message || e) });
  } finally {
    controllers.delete(rid);
  }
}

async function runJob({ rid, job }) {
  const ctx = ctxFor(rid);
  try {
    const result = await mod[job.job](job, ctx);
    let safe = null;
    try { safe = result === undefined ? null : JSON.parse(JSON.stringify(result)); } catch {}
    emit({ type: "job-done", rid, ok: true, result: safe });
  } catch (e) {
    emit({ type: "job-done", rid, ok: false, error: String(e?.message || e) });
  } finally {
    controllers.delete(rid);
  }
}

function errStr(e) { return String(e?.stack || e?.message || e); }
function safeStr(a) { try { return JSON.stringify(a); } catch { return String(a); } }

if (workerData?.manifest) init(workerData);
else prepareLockDown(); // a spare: do the slow part of the lock-down while waiting
