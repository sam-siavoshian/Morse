// Backups of a feature: made before each new version is deployed, once a day
// when its data changed, and on request. Putting one back returns the code
// and every kind of data (its database, kv and blobs) to that moment, so a
// migration that destroyed data can be undone, and the restore itself can be
// undone the same way.

import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { startServer } from "./helpers.js";
import { KEEP_MIN, KEEP_MAX } from "../../backend/src/backups.js";

const feature = (version, migrations) => ({
  files: {
    "feature.json": JSON.stringify({
      id: "notes", database: { migrations: "migrations" },
      routes: [{ method: "GET", path: "/v", handler: "v" }, { method: "POST", path: "/add", handler: "add" }, { method: "GET", path: "/all", handler: "all" }],
    }),
    "handler.js": `
      export const v = (q, r) => r.json({ v: ${version} });
      export async function add(q, r, ctx) {
        const { text } = q.json();
        ctx.db.prepare("INSERT INTO notes (text) VALUES (?)").run(text);
        await ctx.kv.set("last", text);
        await ctx.blob.put("pic-" + text, Buffer.from("bytes of " + text));
        r.json({ ok: true });
      }
      export async function all(q, r, ctx) {
        const rows = ctx.db.prepare("SELECT text FROM notes ORDER BY id").all().map((x) => x.text);
        const pic = await ctx.blob.get("pic-one");
        r.json({ rows, last: await ctx.kv.get("last"), pic: pic ? pic.toString() : null });
      }`,
    ...Object.fromEntries(Object.entries(migrations).map(([n, sql]) => [`migrations/${n}`, sql])),
  },
});
const V1 = { "001_init.sql": "CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT NOT NULL);" };
// The mistake: a migration that throws the notes away.
const V2 = { ...V1, "002_oops.sql": "DELETE FROM notes;" };

test("a bad migration undone: restore puts back the code and all the data; the restore can be undone too", async () => {
  const S = await startServer();
  try {
    assert.equal((await S.deploy("notes", feature(1, V1))).ok, true);
    const add = (text) => S.json("/f/notes/add", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) });
    await add("one"); await add("two");
    assert.deepEqual(await S.json("/f/notes/all"), { rows: ["one", "two"], last: "two", pic: "bytes of one" });

    const dep = await S.deploy("notes", feature(2, V2));
    assert.equal(dep.ok, true);
    assert.match(dep.backup, /^\d{8}T\d{9}Z-before-deploy$/, "the deploy says which backup it made first");
    assert.deepEqual((await S.json("/f/notes/all")).rows, [], "the bad migration ran");
    assert.equal((await S.json("/f/notes/v")).v, 2);

    const list = (await S.json("/features/notes/backups")).backups;
    assert.equal(list.length, 1);
    assert.equal(list[0].name, dep.backup);
    assert.deepEqual(list[0].migrations, ["001_init.sql"]);
    assert.ok(list[0].bytes > 0);

    const back = await S.json(`/features/notes/backups/${dep.backup}/restore`, { method: "POST" });
    assert.equal(back.ok, true, JSON.stringify(back));
    assert.equal(back.restored, dep.backup);
    assert.match(back.undo, /-before-restore$/);
    assert.equal((await S.json("/f/notes/v")).v, 1, "the code from then: 002 doesn't run again");
    assert.deepEqual(await S.json("/f/notes/all"), { rows: ["one", "two"], last: "two", pic: "bytes of one" }, "database, kv and blobs all back");
    const schema = await S.json("/features/notes/db", { method: "POST", body: "{}" });
    assert.deepEqual(schema.migrations.map((m) => m.name), ["001_init.sql"]);

    // Changed my mind: the restore's own backup puts the later state back.
    const undo = await S.json(`/features/notes/backups/${back.undo}/restore`, { method: "POST" });
    assert.equal(undo.ok, true);
    assert.equal((await S.json("/f/notes/v")).v, 2);
    assert.deepEqual((await S.json("/f/notes/all")).rows, []);

    // Wrong names.
    assert.equal((await S.call("/features/notes/backups/..%2F..%2Fetc/restore", { method: "POST" })).status, 400);
    assert.equal((await S.call("/features/notes/backups/20260101T000000000Z-daily/restore", { method: "POST" })).status, 404);
    assert.equal((await S.call("/features/ghost/backups")).status, 404);
  } finally { await S.app.close(); }
});

test("daily backups only when the data changed; a backup by hand; old ones pruned; removing the feature removes them", async () => {
  const S = await startServer();
  try {
    assert.equal((await S.deploy("notes", feature(1, V1))).ok, true);
    const reg = S.app.registry;
    const day = 24 * 3_600_000;
    assert.equal((await reg.dailyBackups(Date.now())).length, 1, "first: there's none yet");
    assert.deepEqual(await reg.dailyBackups(Date.now() + day), [], "a day later, nothing changed: none");
    await S.json("/f/notes/add", { method: "POST", body: JSON.stringify({ text: "three" }) });
    assert.equal((await reg.dailyBackups(Date.now() + day)).length, 1, "the data changed: one");
    assert.deepEqual(await reg.dailyBackups(Date.now() + day), [], "not twice in a day");

    const byHand = await S.json("/features/notes/backups", { method: "POST" });
    assert.equal(byHand.ok, true);
    assert.equal(byHand.backup.reason, "by-hand");

    // Many backups: the newest KEEP_MAX stay; past KEEP_DAYS, only the newest KEEP_MIN.
    for (let i = 0; i < KEEP_MAX + 2; i++) await S.json("/features/notes/backups", { method: "POST" });
    assert.equal((await reg.backupsOf("notes")).length, KEEP_MAX);
    await reg.backups.prune("notes", Date.now() + 8 * day);
    assert.equal((await reg.backupsOf("notes")).length, KEEP_MIN);

    const dir = reg.backups.dir("notes");
    assert.ok(await fs.stat(dir));
    assert.equal((await S.call("/features/notes", { method: "DELETE" })).status, 200);
    await assert.rejects(fs.stat(dir), "a removed feature's backups go with the rest of its data");
  } finally { await S.app.close(); }
});

test("a backup is consistent while the feature writes, and holds no stray files", async () => {
  const S = await startServer();
  try {
    assert.equal((await S.deploy("notes", feature(1, V1))).ok, true);
    // One note first: a backup made before any note holds no blob folder, rightly.
    assert.equal((await S.json("/f/notes/add", { method: "POST", body: JSON.stringify({ text: "first" }) })).ok, true);
    const writes = [];
    for (let i = 0; i < 40; i++) writes.push(S.json("/f/notes/add", { method: "POST", body: JSON.stringify({ text: `n${i}` }) }));
    const made = await S.json("/features/notes/backups", { method: "POST" });
    await Promise.all(writes);
    const files = (await fs.readdir(path.join(S.app.registry.backups.dir("notes"), made.backup.name))).sort();
    assert.deepEqual(files, ["blob", "blobs.json", "code", "db.sqlite", "kv.json", "meta.json"]);
    const { DatabaseSync } = await import("node:sqlite");
    const copy = new DatabaseSync(path.join(S.app.registry.backups.dir("notes"), made.backup.name, "db.sqlite"), { readOnly: true });
    assert.equal(copy.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    copy.close();
  } finally { await S.app.close(); }
});
