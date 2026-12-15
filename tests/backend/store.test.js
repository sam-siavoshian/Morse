// The Morse Backend's own store (backend/src/store.js): the faster paths give
// exactly what the plain ones did. Listings read only the keys they return,
// the kv size and the event count are kept as values change, and the event
// feed and job lists are written as JSON text without parsing each row.
import { tempDir } from "../helpers/home.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { ServerDb, prefixEnd, publicJob, EVENT_RETENTION } from "../../backend/src/store.js";

const fresh = () => new ServerDb(tempDir("morse-store-"));

test("prefixEnd: the first string past every string with the prefix", () => {
  assert.equal(prefixEnd("a"), "b");
  assert.equal(prefixEnd("p:1"), "p:2");
  assert.equal(prefixEnd("x\u{10FFFF}"), "y", "the highest code point carries over");
  assert.equal(prefixEnd("\u{10FFFF}"), null, "nothing is past it");
  assert.equal(prefixEnd("a퟿"), "a", "never a lone surrogate");
  assert.equal(prefixEnd("😀"), "😁");
});

test("kv and blob listings match a plain filter for every kind of prefix", async () => {
  const db = fresh();
  const keys = ["a", "ab", "abc", "b", "p:1", "p:10", "p:2", "é", "éa", "😀", "😀x", "😁", "\u{10FFFF}", "\u{10FFFF}a", "z\u{10FFFF}", "z\u{10FFFF}b", "zz", "", "A"].filter(Boolean);
  for (const k of keys) { db.kvSet("f", k, k); await db.blobPut("f", k, Buffer.from(k)); }
  db.kvSet("other", "a", 1);
  const all = db.db.prepare("SELECT k FROM kv WHERE feature='f' ORDER BY k").all().map((r) => r.k);
  for (const p of ["", "a", "ab", "p:1", "é", "😀", "\u{10FFFF}", "z\u{10FFFF}", "z", "nothing", "\uD800"]) {
    const want = all.filter((k) => k.startsWith(p));
    assert.deepEqual(db.kvList("f", p), want, `kv prefix ${JSON.stringify(p)}`);
    assert.deepEqual(db.blobList("f", p), want, `blob prefix ${JSON.stringify(p)}`);
    db.orderedAgg = false;
    assert.deepEqual(db.kvList("f", p), want, `kv prefix ${JSON.stringify(p)}, without ordered aggregates`);
    db.orderedAgg = true;
  }
  db.close();
});

test("the kv size kept in memory matches the table after sets, overwrites and deletes", () => {
  const db = fresh();
  const used = (f) => db.db.prepare("SELECT coalesce(sum(length(v)),0) AS n FROM kv WHERE feature=?").get(f).n;
  db.kvSet("f", "seed", "x".repeat(100)); // read from the table on first use
  for (let i = 0; i < 300; i++) {
    const k = `k${i % 37}`;
    if (i % 5 === 4) db.kvDelete("f", k);
    else db.kvSet("f", k, { i, s: "😀é".repeat(i % 11), pad: "y".repeat(i) });
    assert.equal(db.kvBytes.get("f"), used("f"));
  }
  assert.equal(db.kvDelete("f", "missing"), false);
  assert.equal(db.kvGet("f", "missing"), null);
  db.kvSet("f", "n", null);
  assert.equal(db.kvGet("f", "n"), null);
  assert.equal(db.kvGetJson("f", "n"), "null");
  db.dropFeature("f");
  assert.equal(db.kvBytes.has("f"), false);
  db.close();
});

test("events: the newest EVENT_RETENTION are kept per feature, also after a prune", () => {
  const db = fresh();
  const count = (f) => db.db.prepare("SELECT count(*) AS n FROM events WHERE feature=?").get(f).n;
  for (let i = 0; i < EVENT_RETENTION + 150; i++) { db.pushEvent("a", "c", { i }); if (i % 3 === 0) db.pushEvent("b", "c", { i }); }
  assert.equal(count("a"), EVENT_RETENTION);
  assert.equal(count("b"), Math.ceil((EVENT_RETENTION + 150) / 3));
  const first = db.db.prepare("SELECT data FROM events WHERE feature='a' ORDER BY seq LIMIT 1").get().data;
  assert.equal(JSON.parse(first).i, 150, "the oldest went first");
  db.db.prepare("UPDATE events SET at=0 WHERE feature='a' AND seq IN (SELECT seq FROM events WHERE feature='a' ORDER BY seq LIMIT 10)").run();
  db.prune();
  assert.equal(count("a"), EVENT_RETENTION - 10);
  for (let i = 0; i < 25; i++) db.pushEvent("a", "c", { more: i });
  assert.equal(count("a"), EVENT_RETENTION, "the count is read again after a prune");
  const ev = db.pushEvent("a", "c", { x: [1, "é"] });
  assert.deepEqual(ev.data, { x: [1, "é"] });
  db.close();
});

test("the event feed's text is exactly what JSON.stringify wrote before, for JSON and SSE", () => {
  const db = fresh();
  const datas = [{ a: 1 }, "s\n\u0001\"q\"", [1.5, null, true, { "2": 1, b: 2 }], null, 1e21, { emoji: "😀", lone: "\uD83D" }, { deep: { er: [] } }];
  for (let i = 0; i < 40; i++) db.pushEvent("f", ["ch1", "ch.2", "x:y-z_"][i % 3], datas[i % datas.length]);
  db.pushEvent("other", "ch1", { not: "mine" });
  const oldJson = (r) => JSON.stringify({ events: r.events, next: r.last });
  const oldSse = (r) => r.events.map((ev) => `id: ${ev.seq}\nevent: ${ev.channel}\ndata: ${JSON.stringify({ ...ev })}\n\n`).join("");
  const head = db.eventHead("f");
  for (const ordered of [true, false]) {
    db.orderedAgg = ordered;
    for (const [since, channels, limit] of [[0, null, 500], [5, null, 500], [0, ["ch1"], 500], [0, ["ch.2", "x:y-z_"], 7], [0, ["none"], 500], [head, null, 500], [head + 50, null, 500]]) {
      const r = db.events("f", since, channels, limit);
      const j = db.eventsText("f", since, channels, { limit });
      assert.equal(`{"events":[${j.text}],"next":${j.last}}`, oldJson(r), `json since ${since} ${channels} ${limit} ordered ${ordered}`);
      assert.equal(j.count, r.events.length);
      const s = db.eventsText("f", since, channels, { limit, format: "sse" });
      assert.equal(s.text, oldSse(r), `sse since ${since} ${channels} ordered ${ordered}`);
      assert.equal(s.last, r.last);
    }
  }
  db.close();
});

test("job lists and single jobs are exactly JSON.stringify of publicJob", () => {
  const db = fresh();
  const now = Date.now();
  const payloads = [{ a: 1 }, null, "text\n\"q\"", [1, 2, { "3": [] }], { u: "é😀", lone: "\uD800" }, 12.5];
  const ids = [];
  for (let i = 0; i < 30; i++) ids.push(db.scheduleJob("f", { job: i % 2 ? "send" : "sync", payload: payloads[i % payloads.length], runAt: now + (i % 7) * 1000, key: i % 4 ? null : `key-${i}` }));
  db.scheduleJob("other", { job: "send", payload: 1, runAt: now });
  // Some finished, failed and cancelled ones, with results and errors.
  for (const row of db.dueJobs(now + 10_000, 6)) { db.claimJob(row.id); db.finishJob({ ...row, attempt: 1 }, { ok: row.run_at % 2 === 0, result: { done: row.id, nested: [1, { x: "é" }] }, error: "line one\nline two", retryAt: null }); }
  db.cancelJob("f", ids[3]);
  const plain = (filter) => db.db.prepare(`SELECT * FROM jobs WHERE feature='f'${filter.state ? ` AND state='${filter.state}'` : ""}${filter.job ? ` AND job='${filter.job}'` : ""} ORDER BY run_at DESC, rowid DESC LIMIT ${filter.limit || 100}`).all().map(publicJob);
  for (const ordered of [true, false]) {
    db.orderedAgg = ordered;
    for (const filter of [{}, { state: "pending" }, { state: "done" }, { job: "send" }, { job: "sync", state: "pending", limit: 3 }, { limit: 1 }, { state: "nope" }]) {
      assert.equal(db.listJobsJson("f", filter), JSON.stringify(plain(filter)), `${JSON.stringify(filter)} ordered ${ordered}`);
      assert.deepEqual(db.listJobs("f", filter), plain(filter));
    }
  }
  for (const id of [...ids, "key-0", "missing"]) {
    const row = db.db.prepare("SELECT * FROM jobs WHERE feature='f' AND (id=? OR (key=? AND state IN ('pending','running')))").get(id, id);
    assert.equal(db.getJobJson("f", id), row ? JSON.stringify(publicJob(row)) : null);
  }
  db.close();
});
