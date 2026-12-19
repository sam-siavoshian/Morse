// What makes the backend able to host real features: a per-feature SQL
// database with declared migrations, persisted jobs (one-off and recurring)
// that survive a restart, and pushes to the client through the event feed.
import { tempDir } from "../helpers/home.js";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { startServer, bundle, route, until, sleep } from "./helpers.js";

const NOTES = `
export function add(q,r,c){ const { lastInsertRowid } = c.db.prepare("INSERT INTO notes (body) VALUES (?)").run(q.json().body); r.json({ id: Number(lastInsertRowid) }); }
export function all(q,r,c){ r.json(c.db.prepare("SELECT * FROM notes ORDER BY id").all().map((x) => ({ ...x }))); }
export function migrations(q,r,c){ r.json(c.db.prepare("SELECT name FROM _morse_migrations ORDER BY name").all().map((x) => x.name)); }`;
const notes = (migs, extra = {}) => bundle("notes", { routes: [route("POST", "/add", "add"), route("GET", "/all", "all"), route("GET", "/m", "migrations")], database: { migrations: "migrations" }, ...extra }, NOTES,
  Object.fromEntries(Object.entries(migs).map(([n, sql]) => [`migrations/${n}`, sql])));

// Each test starts servers of its own (its own folders): they run at the same time.
describe("feature databases, jobs and pushes", { concurrency: true }, () => {
  test("database: migrations apply once, in order; data survives redeploys and restarts; a failing migration rolls the deploy back", async () => {
    const root = tempDir("morse-db-");
    let S = await startServer({ root });
    const m1 = { "001_init.sql": "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL);" };
    assert.equal((await S.deploy("notes", notes(m1))).ok, true);
    await S.json("/f/notes/add", { method: "POST", body: JSON.stringify({ body: "first" }) });
    const m2 = { ...m1, "002_pinned.sql": "ALTER TABLE notes ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;" };
    assert.equal((await S.deploy("notes", notes(m2))).ok, true);
    assert.deepEqual(await S.json("/f/notes/m"), ["001_init.sql", "002_pinned.sql"]);
    assert.deepEqual(await S.json("/f/notes/all"), [{ id: 1, body: "first", pinned: 0 }]);
    assert.ok(existsSync(path.join(root, "data", "db", "notes.sqlite")));

    // A broken third migration: the deploy fails, the schema and the old code stay.
    const bad = await S.deploy("notes", notes({ ...m2, "003_bad.sql": "ALTER TABLE notes ADD COLUMN x INTEGER; THIS IS NOT SQL;" }));
    assert.equal(bad.ok, false);
    assert.match(bad.errors.join(), /migration 003_bad\.sql failed/);
    assert.deepEqual(await S.json("/f/notes/m"), ["001_init.sql", "002_pinned.sql"]);
    assert.deepEqual(Object.keys((await S.json("/f/notes/all"))[0]), ["id", "body", "pinned"], "003 rolled back as a whole");

    // Editing an applied migration is refused.
    const edited = await S.deploy("notes", notes({ ...m2, "001_init.sql": m1["001_init.sql"] + " -- changed" }));
    assert.match(edited.errors.join(), /changed after it was applied/);

    await S.app.close();
    S = await startServer({ root });
    assert.deepEqual(await S.json("/f/notes/all"), [{ id: 1, body: "first", pinned: 0 }], "after a server restart");
    // Without "database" in feature.json, ctx.db explains itself.
    await S.deploy("nodb", bundle("nodb", { routes: [route("GET", "/x", "x")] }, "export function x(q,r,c){ try { c.db; } catch (e) { r.json({ err: e.message }); } }"));
    assert.match((await S.json("/f/nodb/x")).err, /has no database/);
    await S.app.close();
  });

  const JOBS = `
export async function sched(q,r,c){ const b = q.json(); r.json({ id: await c.jobs.schedule(b.job, b.payload, b.opts) }); }
export async function get(q,r,c){ r.json(await c.jobs.get(q.query.id)); }
export async function cancel(q,r,c){ r.json({ ok: await c.jobs.cancel(q.query.id) }); }
export async function list(q,r,c){ r.json(await c.jobs.list({ state: q.query.state })); }
export async function work(job, c){ await c.kv.set("ran:" + job.payload.n, { attempt: job.attempt, at: Date.now() }); return { n: job.payload.n }; }
export async function flaky(job, c){ if (job.attempt < 3) throw new Error("not yet " + job.attempt); return "third time"; }
export async function slow(job, c){ await c.kv.set("slow:started", (await c.kv.get("slow:started") || 0) + 1); await new Promise((r) => setTimeout(r, 60000)); }
export async function tick(job, c){ await c.kv.set("ticks", (await c.kv.get("ticks") || 0) + 1); }
export async function ran(q,r,c){ r.json(await c.kv.get(q.query.k)); }`;
  const jobsBundle = (extra = {}) => bundle("jobs", {
    routes: [route("POST", "/s", "sched"), route("GET", "/get", "get"), route("POST", "/cancel", "cancel"), route("GET", "/list", "list"), route("GET", "/ran", "ran")],
    jobs: ["work", "flaky", "slow", "tick"], limits: { timeoutMs: 120000 }, ...extra,
  }, JOBS);

  test("jobs: run at their time, retry with backoff, cancel, and a key replaces the pending job", async () => {
    const S = await startServer();
    assert.equal((await S.deploy("jobs", jobsBundle())).ok, true);
    const sched = (job, payload, opts) => S.json("/f/jobs/s", { method: "POST", body: JSON.stringify({ job, payload, opts }) });
    const job = (id) => S.json(`/f/jobs/get?id=${id}`);

    const t0 = Date.now();
    const { id } = await sched("work", { n: 1 }, { delayMs: 300 });
    assert.equal((await job(id)).state, "pending");
    await until(async () => (await job(id)).state === "done");
    const ran = await S.json("/f/jobs/ran?k=ran:1");
    assert.ok(ran.at - t0 >= 280, `ran after its time (${ran.at - t0}ms)`);
    assert.deepEqual((await job(id)).result, { n: 1 });

    const f = await sched("flaky", null, { attempts: 3 });
    await until(async () => (await job(f.id)).state === "done", { timeoutMs: 5000 });
    assert.equal((await job(f.id)).attempt, 3);
    assert.equal((await job(f.id)).result, "third time");
    const g = await sched("flaky", null, { attempts: 2 });
    await until(async () => (await job(g.id)).state === "failed");
    assert.match((await job(g.id)).lastError, /not yet 2/);

    const c = await sched("work", { n: 2 }, { delayMs: 60000 });
    assert.equal((await S.json(`/f/jobs/cancel?id=${c.id}`, { method: "POST" })).ok, true);
    assert.equal((await job(c.id)).state, "cancelled");

    const k1 = await sched("work", { n: 3 }, { delayMs: 60000, key: "reminder" });
    const k2 = await sched("work", { n: 4 }, { delayMs: 100, key: "reminder" });
    await until(async () => (await job(k2.id)).state === "done");
    assert.equal(await job(k1.id), null, "replaced, not run");
    assert.equal(await S.json("/f/jobs/ran?k=ran:3"), null);

    const refused = await S.call("/f/jobs/s", { method: "POST", body: JSON.stringify({ job: "undeclared" }) });
    assert.equal(refused.status, 500);
    assert.match((await refused.json()).error, /not in this feature's jobs/);
    assert.equal((await S.json("/features/jobs/jobs")).jobs.length >= 5, true, "management view of jobs");
    await S.app.close();
  });

  test("jobs survive a restart: a pending one runs after it, an interrupted one runs again", async () => {
    const root = tempDir("morse-jobs-");
    let S = await startServer({ root });
    await S.deploy("jobs", jobsBundle());
    const sched = (job, payload, opts) => S.json("/f/jobs/s", { method: "POST", body: JSON.stringify({ job, payload, opts }) });
    const slow = await sched("slow", null, { attempts: 1 });
    await until(async () => (await S.json("/f/jobs/ran?k=slow:started")) === 1);
    // Scheduled once "slow" runs, just before the server closes: due 400 ms later, so only after the restart
    // (it was due 1.5 s after it was scheduled, before the wait for "slow" to start).
    const later = await sched("work", { n: 9 }, { delayMs: 400 });
    await S.app.close(); // while "slow" is running, before "work" is due

    S = await startServer({ root });
    await until(async () => (await S.json(`/f/jobs/get?id=${later.id}`)).state === "done", { timeoutMs: 5000 });
    await until(async () => (await S.json("/f/jobs/ran?k=slow:started")) === 2);
    const s = await S.json(`/f/jobs/get?id=${slow.id}`);
    assert.equal(s.state, "running");
    assert.equal(s.attempt, 1, "a shutdown does not spend an attempt");
    await S.app.close();
  });

  test("schedules: recurring jobs follow the manifest, and redeploying without one removes it", async () => {
    const S = await startServer();
    assert.equal((await S.deploy("jobs", jobsBundle({ schedules: [{ job: "tick", every: "1h" }] }))).ok, true);
    const rows = (await S.json("/features/jobs/jobs")).jobs.filter((j) => j.everyMs);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].everyMs, 3_600_000);
    assert.ok(rows[0].runAt > Date.now() + 3_500_000, "first run one interval from now");
    // Bring it due without waiting an hour.
    S.app.db.db.prepare("UPDATE jobs SET run_at = ? WHERE id = ?").run(Date.now(), rows[0].id);
    S.app.scheduler.wake();
    await until(async () => (await S.json("/f/jobs/ran?k=ticks")) === 1);
    const after = (await S.json("/features/jobs/jobs")).jobs.find((j) => j.id === rows[0].id);
    assert.equal(after.state, "pending", "recurring: pending again");
    assert.ok(after.runAt > Date.now() + 3_500_000);
    await S.deploy("jobs", jobsBundle());
    assert.equal((await S.json("/features/jobs/jobs")).jobs.filter((j) => j.everyMs).length, 0);
    await S.app.close();
  });

  const PUSH = "export async function p(q,r,c){ const b = q.json(); r.json({ seq: await c.push(b.channel, b.data) }); }";
  test("push: long-poll and SSE feeds, resumable by seq, filtered by channel, scoped per feature", async () => {
    const S = await startServer();
    for (const id of ["pusher", "other"]) await S.deploy(id, bundle(id, { routes: [route("POST", "/p", "p")] }, PUSH));
    const push = (channel, data, id = "pusher") => S.json(`/f/${id}/p`, { method: "POST", body: JSON.stringify({ channel, data }) });

    const head = await S.json("/f/pusher/_morse/events?since=latest");
    assert.deepEqual(head, { events: [], next: 0 });
    // A waiting long-poll is answered by the push.
    const waiting = S.json(`/f/pusher/_morse/events?since=${head.next}&wait=5000`);
    await sleep(100);
    const { seq } = await push("due", { n: 1 });
    const got = await waiting;
    assert.deepEqual(got.events.map((e) => [e.seq, e.channel, e.data]), [[seq, "due", { n: 1 }]]);
    assert.equal(got.next, seq);

    await push("noise", 1);
    await push("due", { n: 2 });
    await push("due", { n: "elsewhere" }, "other");
    const filtered = await S.json(`/f/pusher/_morse/events?since=${got.next}&channel=due`);
    assert.deepEqual(filtered.events.map((e) => e.data), [{ n: 2 }], "channel filter, and no other feature's events");
    assert.ok(filtered.next > got.next);
    const timedOut = await S.json(`/f/pusher/_morse/events?since=${filtered.next}&wait=200`);
    assert.deepEqual(timedOut.events, []);

    // SSE: replay from Last-Event-ID, then live.
    const ac = new AbortController();
    const res = await S.call("/f/pusher/_morse/events", { headers: { accept: "text/event-stream", "last-event-id": String(seq) }, signal: ac.signal });
    assert.equal(res.headers.get("content-type"), "text/event-stream");
    const reader = res.body.getReader();
    let text = "";
    const readUntil = async (re) => { while (!re.test(text)) text += Buffer.from((await reader.read()).value).toString(); };
    await readUntil(/"n":2/);
    await push("due", { n: 3 });
    await readUntil(/"n":3/);
    assert.doesNotMatch(text, /"n":1\b/, "resumed after Last-Event-ID");
    assert.match(text, /^event: noise$/m);
    ac.abort();

    assert.equal((await S.call("/f/pusher/_morse/other")).status, 404);
    assert.equal((await S.call("/f/missing/_morse/events")).status, 404);
    await S.app.close();
  });
});
