// The two bundled examples, end to end.
//  - send-later: a full-stack feature (database, a scheduled job, a recurring
//    job, pushes). Its real client half (client.js) runs against a backend
//    handle shaped like the web adapter's morse.backend(id): requests under
//    /f/<id>/, JSON bodies as strings, answers as { ok, status, body }.
//  - lyrics: transcribes only the audio the client posts, merged by offset.
import { tempDir } from "../helpers/home.js";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { startServer, bundleDir, EXAMPLES, until, sleep } from "./helpers.js";

const CLIENT = await fs.readFile(path.join(EXAMPLES, "send-later", "client.js"), "utf8");
const startSendLater = new Function(`${CLIENT}\nreturn startSendLater;`)();

// What morse.backend(featureId) gives a web part, minus the CDP hop.
function bridgeHandle(S, featureId) {
  const call = async (p, init = {}) => {
    const body = init.body == null ? undefined : typeof init.body === "string" ? init.body : JSON.stringify(init.body);
    const res = await S.call(`/f/${featureId}/${String(p).replace(/^\/+/, "")}`, { method: init.method || "GET", headers: init.headers || {}, body });
    const text = await res.text();
    let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { ok: res.ok, status: res.status, body: parsed };
  };
  return { call, get: (p) => call(p), post: (p, body) => call(p, { method: "POST", body: body != null ? JSON.stringify(body) : undefined, headers: { "content-type": "application/json" } }) };
}

// Each test has its own server and folder, so they run side by side: the
// send-later ones spend most of their time waiting for a message's time.
describe("bundled examples", { concurrency: true }, () => {
  test("send-later: queue in the client, stored and scheduled in the backend, pushed back at its time, sent through the app", async () => {
    const S = await startServer();
    const dep = await S.deploy("send-later", await bundleDir(path.join(EXAMPLES, "send-later")));
    assert.equal(dep.ok, true, JSON.stringify(dep.errors));
    assert.deepEqual(dep.permissions.hosts, [], "never contacts the chat service");

    const sent = [];
    const app = { send: async (conversation, text) => { sent.push({ conversation, text, at: Date.now() }); } };
    // (stop() waits for the long-poll in flight: a short one ends it sooner; pushes come at once either way)
    const client = startSendLater(bridgeHandle(S, "send-later"), app, { pollWaitMs: 250, retryMs: 50 });

    try {
      // Times are relative to when each step happens, so a slow machine can't
      // reorder them: "moved earlier" is set to fire ~0.3 s after the move,
      // "standup in 5" 0.4 s after that, and "cancel me" is cancelled at once,
      // 0.6 s before it is due.
      const m1sendAt = Date.now() + 60_000;
      const m1 = await client.queue({ conversation: "general", text: "standup in 5", sendAt: new Date(m1sendAt).toISOString() });
      const m2 = await client.queue({ conversation: "random", text: "cancel me", sendAt: Date.now() + 600 });
      const m3 = await client.queue({ conversation: "general", text: "moved earlier", sendAt: Date.now() + 120_000 });
      assert.equal(m1.status, "scheduled");
      await client.cancel(m2.id);
      const movedAt = Date.now() + 300;
      const moved = await bridgeHandle(S, "send-later").call(`/messages/${m3.id}`, { method: "PATCH", body: { sendAt: movedAt } });
      assert.equal(moved.body.sendAt, movedAt);
      const standupAt = movedAt + 400;
      await bridgeHandle(S, "send-later").call(`/messages/${m1.id}`, { method: "PATCH", body: { sendAt: standupAt } });

      await until(() => sent.length === 2, { timeoutMs: 20_000 });
      assert.deepEqual(sent.map((s) => s.text), ["moved earlier", "standup in 5"]);
      assert.ok(sent[0].at >= movedAt - 10, "not before its time");
      assert.ok(sent[1].at >= standupAt - 10, "not before its time");
      await until(async () => (await client.list("general")).every((m) => m.status === "sent"));
      assert.equal((await client.list("random"))[0].status, "cancelled");
      // 300 ms more, and past the cancelled one's time: a send it shouldn't make shows by then
      await sleep(Math.max(300, m2.sendAt + 300 - Date.now()));
      assert.equal(sent.length, 2, "each message sent exactly once; the cancelled one never");
    } finally {
      await client.stop();
      await S.app.close();
    }
  });

  test("send-later: a message falling due while the server is down and the app closed is sent when both come back", async () => {
    const root = tempDir("morse-sl-");
    let S = await startServer({ root });
    await S.deploy("send-later", await bundleDir(path.join(EXAMPLES, "send-later")));
    const handle = bridgeHandle(S, "send-later");
    const queued = await handle.post("/messages", { conversation: "c", text: "while you were away", sendAt: Date.now() + 500 });
    assert.equal(queued.status, 201);
    await S.app.close(); // server down before the job is due
    await sleep(Math.max(0, queued.body.sendAt + 200 - Date.now())); // until it is overdue

    S = await startServer({ root }); // the job is overdue: it runs now and pushes
    await until(async () => (await bridgeHandle(S, "send-later").get("/due")).body.messages.length === 1);
    const sent = [];
    const client = startSendLater(bridgeHandle(S, "send-later"), { send: async (c, t) => sent.push(t) }, { pollWaitMs: 250, retryMs: 50 });
    await until(() => sent.length === 1);
    assert.deepEqual(sent, ["while you were away"], "caught up from /due when the client part started");
    await until(async () => (await bridgeHandle(S, "send-later").get("/due")).body.messages.length === 0);
    await client.stop();
    await S.app.close();
  });

  test("send-later: the recurring sweep re-pushes a due message nobody confirmed", async (t) => {
    const S = await startServer();
    t.after(() => S.app.close()); // closed even when a check fails, so nothing keeps the file running
    await S.deploy("send-later", await bundleDir(path.join(EXAMPLES, "send-later")));
    const h = bridgeHandle(S, "send-later");
    const { body: m } = await h.post("/messages", { conversation: "c", text: "hello", sendAt: Date.now() });
    await until(async () => (await h.get("/due")).body.messages.length === 1);
    const before = (await h.get("/_morse/events?since=0")).body.events.length;
    // Age the push and bring the sweep due, instead of waiting minutes.
    const { DatabaseSync } = await import("node:sqlite");
    const fdb = new DatabaseSync(path.join(S.root, "data", "db", "send-later.sqlite"));
    fdb.prepare("UPDATE messages SET pushed_at = ? WHERE id = ?").run(Date.now() - 10 * 60_000, m.id);
    fdb.close();
    S.app.db.db.prepare("UPDATE jobs SET run_at = ? WHERE feature = 'send-later' AND job = 'sweep'").run(Date.now());
    S.app.scheduler.wake();
    await until(async () => (await h.get("/_morse/events?since=0")).body.events.length === before + 1);
    // The sweep pushes while it runs; its result is stored once it returns, a moment later.
    let sweep;
    await until(async () => (sweep = (await S.json("/features/send-later/jobs")).jobs.find((j) => j.job === "sweep"))?.result != null);
    assert.deepEqual(sweep.result, { repushed: 1, deleted: 0 });
  });

  test("lyrics: transcribes exactly the posted audio, chunk by chunk, in track time", async () => {
    const S = await startServer();
    const out = await S.deploy("lyrics", await bundleDir(path.join(EXAMPLES, "lyrics")));
    assert.equal(out.ok, true, JSON.stringify(out.errors));
    assert.deepEqual(out.permissions.hosts, [], "no outbound hosts: it can only use what the client sends");
    const post = (q, audio) => S.call(`/f/lyrics/transcribe?${q}`, { method: "POST", headers: { "content-type": "audio/wav" }, body: audio });

    // The echo transcriber turns the posted bytes into lines: what comes back is what was sent.
    const a = await (await post("track=t7&offset=0", "first line|second line")).json();
    assert.deepEqual(a.lines.map((l) => [l.start, l.end, l.text]), [[0, 1, "first line"], [1, 2, "second line"]]);
    const b = await (await post("track=t7&offset=30", "chorus")).json();
    assert.deepEqual(b.lines.map((l) => [l.start, l.text]), [[0, "first line"], [1, "second line"], [30, "chorus"]]);
    const c = await (await post("track=t7&offset=0", "first line, corrected|second")).json();
    assert.deepEqual(c.lines.map((l) => l.text), ["first line, corrected", "second", "chorus"], "a re-sent span replaces the old one");

    assert.deepEqual((await S.json("/f/lyrics/lyrics/t7")).lines, c.lines);
    assert.equal((await S.call("/f/lyrics/lyrics/nope")).status, 404);
    assert.equal((await post("track=x", "")).status, 400);
    assert.equal((await post("", "a")).status, 400);
    assert.equal((await S.json("/f/lyrics/lyrics/t7", { method: "DELETE" })).ok, true);
    assert.equal((await S.call("/f/lyrics/lyrics/t7")).status, 404);
    await S.app.close();
  });
});
