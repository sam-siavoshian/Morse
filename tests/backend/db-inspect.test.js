// POST /features/:id/db: the agent's look inside a feature's own SQLite
// database (backend_db). The schema with row counts and migrations; one
// read-only statement's rows; never a write, never another file; a slow
// query is stopped without holding up the server.

import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { startServer, bundle, route, bundleDir, EXAMPLES } from "./helpers.js";
import { checkReadSql, inspectDb } from "../../backend/src/dbinspect.js";

test("checkReadSql takes one statement that reads, and nothing else", () => {
  for (const ok of ["SELECT 1", "  with x as (select 1) select * from x;", "EXPLAIN QUERY PLAN SELECT * FROM t", "PRAGMA table_info(t)", "VALUES (1)", "SELECT ';' AS semi", "-- note\nSELECT 1"]) assert.ok(checkReadSql(ok).ok, ok);
  for (const bad of ["", "DELETE FROM t", "UPDATE t SET a=1", "INSERT INTO t VALUES (1)", "DROP TABLE t", "SELECT 1; DELETE FROM t", "ATTACH 'x.db' AS x", "SELECT load_extension('x')", "select * from pragma_database_list; attach 'a' as b"]) assert.equal(checkReadSql(bad).ok, false, bad);
});

test("backend_db: schema, rows and the limits, on the send-later example", async () => {
  const S = await startServer();
  try {
    const dep = await S.deploy("send-later", await bundleDir(path.join(EXAMPLES, "send-later")));
    assert.equal(dep.ok, true, JSON.stringify(dep));
    const db = (body) => S.json("/features/send-later/db", { method: "POST", body: JSON.stringify(body) });

    // Before the feature first starts, the database may not exist yet.
    const early = await db({});
    assert.equal(early.ok, true);

    for (let i = 0; i < 3; i++) {
      const r = await S.call("/f/send-later/messages", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ conversation: "c1", text: `hello ${i}`, sendAt: Date.now() + 3600_000 }) });
      assert.equal(r.status, 201);
    }

    const schema = await db({});
    assert.equal(schema.ok, true);
    const messages = schema.tables.find((t) => t.name === "messages");
    assert.equal(messages.rows, 3);
    assert.match(messages.sql, /CREATE TABLE messages/);
    assert.deepEqual(schema.migrations.map((m) => m.name), ["001_init.sql", "002_conversation_title.sql"]);
    assert.ok(!schema.tables.some((t) => t.name === "_morse_migrations"), "Morse's own table is shown as migrations");

    const rows = await db({ sql: "SELECT id, text, status FROM messages WHERE conversation = ? ORDER BY id", params: ["c1"], limit: 2 });
    assert.deepEqual(rows.columns, ["id", "text", "status"]);
    assert.deepEqual(rows.rows.map((r) => r.text), ["hello 0", "hello 1"]);
    assert.equal(rows.more, true);

    // Writes are refused, by the check and by the read-only connection.
    const del = await db({ sql: "DELETE FROM messages" });
    assert.equal(del.ok, false);
    assert.match(del.error, /only statements that read/);
    const sneaky = await db({ sql: "WITH x AS (SELECT 1) DELETE FROM messages" });
    assert.equal(sneaky.ok, false);
    const pragmaWrite = await db({ sql: "PRAGMA user_version = 7" });
    assert.equal(pragmaWrite.ok, false, "a pragma that writes fails on the read-only connection");
    assert.equal((await db({ sql: "SELECT count(*) AS n FROM messages" })).rows[0].n, 3, "nothing changed");

    // A statement SQLite can't run says why.
    const typo = await db({ sql: "SELECT nope FROM messages" });
    assert.equal(typo.ok, false);
    assert.match(typo.error, /no such column/);

    // A feature without a database, and no such feature.
    await S.deploy("plain", bundle("plain", { title: "Plain", handler: "handler.js", routes: [route("GET", "/", "hi")] }, "export function hi(req, res) { res.json({ hi: 1 }); }"));
    const none = await S.json("/features/plain/db", { method: "POST", body: "{}" });
    assert.match(none.error, /has no database/);
    const missing = await S.call("/features/nope/db", { method: "POST", body: "{}" });
    assert.equal(missing.status, 404);
  } finally { await S.app.close(); }
});

test("inspectDb stops a slow query at its time limit", async () => {
  const S = await startServer();
  try {
    await S.deploy("slow", bundle("slow", { title: "Slow", handler: "handler.js", database: true, routes: [route("GET", "/", "hi")] }, "export function hi(req, res, ctx) { ctx.db.exec('CREATE TABLE IF NOT EXISTS t (a)'); res.json({ ok: 1 }); }"));
    await S.call("/f/slow/");
    const file = path.join(S.root, "data", "db", "slow.sqlite");
    const t0 = Date.now();
    const r = await inspectDb(file, { sql: "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c", timeoutMs: 300 });
    assert.equal(r.ok, false);
    assert.match(r.error, /stopped after/);
    assert.ok(Date.now() - t0 < 3000);
    // The server still answers.
    assert.equal((await S.call("/health")).status, 200);
  } finally { await S.app.close(); }
});
