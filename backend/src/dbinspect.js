// A look inside one feature's own SQLite database, for the agent building it
// (the backend_db tool, through POST /features/:id/db): its schema with row
// counts and applied migrations, or one read-only statement's rows.
//
// It runs in a short-lived child process on a read-only connection, so a slow
// query can't hold up the server: it is killed at the time limit (a worker
// thread can't be, while SQLite is busy in native code). Nothing it runs can
// change the data. Only statements that read are taken.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

export const DB_TIMEOUT_MS = 3000;
export const MAX_ROWS = 500;
const READS = /^\s*(select|with|explain|pragma|values)\b/i;

// Whether `sql` is one statement that reads: { ok } | { ok:false, error }.
export function checkReadSql(sql) {
  if (typeof sql !== "string" || !sql.trim()) return { ok: false, error: "sql is empty" };
  if (sql.length > 20_000) return { ok: false, error: "sql is longer than 20,000 characters" };
  const body = sql.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "").trim().replace(/;\s*$/, "");
  if (!READS.test(body)) return { ok: false, error: "only statements that read: SELECT, WITH, EXPLAIN, PRAGMA or VALUES. Changes go through the feature's routes and migrations." };
  // A second statement after a semicolon (outside quotes) would be ignored by
  // SQLite's prepare; say so instead of running half of what was asked.
  const unquoted = body.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]/g, "''");
  if (unquoted.includes(";")) return { ok: false, error: "one statement at a time" };
  if (/\b(attach|detach|load_extension)\b/i.test(unquoted)) return { ok: false, error: "this statement reaches outside the feature's database" };
  return { ok: true, sql: body };
}

// The reader's code: reads its job from stdin, opens the file read-only and
// answers once on stdout.
const READER = `
const { DatabaseSync } = require("node:sqlite");
const send = (v) => process.stdout.write(JSON.stringify(v));
let input = "";
process.stdin.on("data", (d) => { input += d; });
process.stdin.on("end", () => {
const { file, sql, params, limit } = JSON.parse(input);
const cell = (v) => typeof v === "bigint" ? String(v) : v instanceof Uint8Array ? { blob: v.byteLength } : v;
const row = (r) => { const o = {}; for (const k of Object.keys(r)) o[k] = cell(r[k]); return o; };
let db;
try {
  db = new DatabaseSync(file, { readOnly: true });
  db.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 1000;");
  if (sql == null) {
    const objects = db.prepare("SELECT type, name, tbl_name AS tableName, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'view' THEN 1 ELSE 2 END, name").all();
    const tables = [], views = [], indexes = [], triggers = [];
    let migrations = [];
    for (const o of objects) {
      if (o.name === "_morse_migrations") { migrations = db.prepare("SELECT name, applied_at AS appliedAt FROM _morse_migrations ORDER BY name").all().map(row); continue; }
      if (o.type === "table") tables.push({ name: o.name, rows: Number(db.prepare('SELECT count(*) AS n FROM "' + o.name.replace(/"/g, '""') + '"').get().n), sql: o.sql });
      else if (o.type === "view") views.push({ name: o.name, sql: o.sql });
      else if (o.type === "index") { if (o.sql) indexes.push({ name: o.name, table: o.tableName, sql: o.sql }); }
      else if (o.type === "trigger") triggers.push({ name: o.name, table: o.tableName, sql: o.sql });
    }
    send({ ok: true, tables, views, indexes, triggers, migrations });
  } else {
    const st = db.prepare(sql);
    const rows = [];
    let more = false;
    for (const r of st.iterate(...(params || []))) { if (rows.length >= limit) { more = true; break; } rows.push(row(r)); }
    const columns = typeof st.columns === "function" ? st.columns().map((c) => c.name) : (rows[0] ? Object.keys(rows[0]) : []);
    send({ ok: true, columns, rows, more });
  }
} catch (e) { send({ ok: false, error: String(e && e.message || e) }); }
finally { try { db && db.close(); } catch {} }
});
`;

// inspectDb(file, { sql?, params?, limit?, timeoutMs? }) -> { ok, ... }
export async function inspectDb(file, { sql = null, params = [], limit = 100, timeoutMs = DB_TIMEOUT_MS } = {}) {
  let text = null;
  if (sql != null) {
    const c = checkReadSql(sql);
    if (!c.ok) return { ok: false, error: c.error };
    text = c.sql;
    if (!Array.isArray(params) || params.some((p) => p !== null && !["string", "number", "boolean"].includes(typeof p))) return { ok: false, error: "params must be a list of strings, numbers, booleans or null" };
  }
  if (!existsSync(file)) return sql == null ? { ok: true, tables: [], views: [], indexes: [], triggers: [], migrations: [], note: "The database is made when the feature first starts." } : { ok: false, error: "the database doesn't exist yet: it is made when the feature first starts" };
  const max = Math.max(1, Math.min(Number(limit) || 100, MAX_ROWS));
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--max-old-space-size=128", "-e", READER], { stdio: ["pipe", "pipe", "pipe"], env: Object.fromEntries(["PATH", "SystemRoot"].filter((k) => process.env[k]).map((k) => [k, process.env[k]])), windowsHide: true });
    let out = "", err = "", done = false;
    const finish = (v) => { if (done) return; done = true; clearTimeout(timer); child.kill("SIGKILL"); resolve(v); };
    const timer = setTimeout(() => finish({ ok: false, error: `stopped after ${timeoutMs / 1000} seconds; narrow the query (a WHERE on an indexed column, a LIMIT)` }), timeoutMs);
    child.stdout.on("data", (d) => { out += d; if (out.length > 8 * 1024 * 1024) finish({ ok: false, error: "the answer is too large; ask for fewer rows or columns" }); });
    child.stderr.on("data", (d) => { if (err.length < 4096) err += d; });
    child.on("error", (e) => finish({ ok: false, error: e.message }));
    child.on("close", () => {
      try { finish(JSON.parse(out)); }
      catch { finish({ ok: false, error: err.trim().split("\n").pop() || "the reader stopped without an answer" }); }
    });
    child.stdin.end(JSON.stringify({ file, sql: text, params: (params || []).map((p) => typeof p === "boolean" ? Number(p) : p), limit: max }));
  });
}
