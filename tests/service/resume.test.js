// Sessions that outlive the overlay (src/service/sessions.js): the overlay's
// open (`reuse`) picks up the session already open on that app, with a `view`
// it can draw again from; `session.resume` does the same by id; closing says
// so (session.closed). Against the real service on the test composition.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestService, collect } from "./helper.js";
import { fakeTarget } from "./fakes.js";

// The tests of a question waiting for the person turn autopilot off.
const ASK = { autonomy: "ask" };

async function overlaySession(t, opts) {
  const ctx = await startTestService(opts);
  t.after(ctx.stop);
  const opened = await ctx.client.call("session.open", { reuse: true });
  const c = collect(ctx.client, opened.sessionId);
  return { ...ctx, opened, sessionId: opened.sessionId, c };
}

function notices(client, method) {
  const got = [];
  client.on((m, p) => { if (m === method) got.push(p); });
  return got;
}

const waitUntil = async (fn, ms, what) => {
  const end = Date.now() + ms;
  while (!(await fn())) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 10)); }
};

test("the overlay's open picks up the session already open on that app; another app gets its own; the command line always starts fresh", async (t) => {
  const s = await overlaySession(t);
  assert.equal(s.opened.resumed, false);
  assert.deepEqual(s.opened.view, { request: "", startedAt: 0, events: [] }, "nothing asked yet: nothing to draw again");

  const again = await s.client.call("session.open", { reuse: true });
  assert.equal(again.sessionId, s.sessionId, "the same app: the same session");
  assert.equal(again.resumed, true);
  assert.equal(again.target.name, "Spotify");

  const slack = await s.client.call("session.open", { pid: 5000, reuse: true });
  assert.notEqual(slack.sessionId, s.sessionId, "another app: a session of its own");
  assert.equal((await s.client.call("session.open", { pid: 5000, reuse: true })).sessionId, slack.sessionId, "picked by pid too");

  const cli = await s.client.call("session.open", {});
  assert.notEqual(cli.sessionId, s.sessionId, "without reuse (the command line): a fresh session");
  assert.equal(cli.resumed, undefined, "and the answer it always had");
  assert.equal(cli.view, undefined);
  const third = await s.client.call("session.open", { reuse: true });
  assert.equal(third.sessionId, s.sessionId, "the command line's session is never picked up by the overlay");

  const list = await s.client.call("session.list");
  assert.equal(list.length, 3);
  assert.deepEqual(list.map((x) => x.reusable).sort(), [false, true, true]);
  assert.equal(list[0].id, s.sessionId, "most recently used first");
});

test("drawn again mid-run: the request, the steps, the line, and the question still waiting, answerable by its id", async (t) => {
  const s = await overlaySession(t, ASK);
  await s.client.call("session.request", { sessionId: s.sessionId, text: "ask, then hide the sidebar" });
  const q = await s.c.waitFor("question");

  // The person closed the overlay; the shortcut over the same app opens it again.
  const back = await s.client.call("session.open", { reuse: true });
  assert.equal(back.sessionId, s.sessionId);
  assert.equal(back.view.request, "ask, then hide the sidebar");
  assert.ok(back.view.startedAt > 0 && back.view.startedAt <= Date.now());
  const types = back.view.events.map((e) => e.type);
  assert.equal(types.at(-1), "question", `the question is the last word: ${types}`);
  assert.ok(types.includes("progress") || types.includes("tool"), "and what Morse was doing");
  assert.equal(new Set(types).size, types.length, "one of each kind, not the whole stream");
  assert.deepEqual(back.view.events.at(-1), q, "exactly as the overlay saw it");

  // By id, as from the list of sessions.
  const resumed = await s.client.call("session.resume", { sessionId: s.sessionId });
  assert.deepEqual(resumed.view, back.view);
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.target.name, "Spotify");

  await s.client.call("session.answer", { sessionId: s.sessionId, id: q.id, answer: "Left" });
  await s.c.waitFor("done");
  const after = (await s.client.call("session.resume", { sessionId: s.sessionId })).view;
  const kinds = after.events.map((e) => e.type);
  assert.ok(!kinds.includes("question"), "an answered question isn't asked again");
  assert.ok(kinds.indexOf("answered") > -1 && kinds.indexOf("answered") < kinds.indexOf("done"), `answered, then done: ${kinds}`);
  const done = after.events.find((e) => e.type === "done");
  assert.match(done.mod.title, /hide the sidebar/i, "the change to keep or undo");
  assert.equal("usage" in done, false, "what it cost is counted once, live; drawn again it costs nothing");
  assert.ok(kinds.includes("preview"));
});

test("drawn again after stop, undo and keep: stopped, undone, and nothing after a keep", async (t) => {
  const s = await overlaySession(t, ASK);
  await s.client.call("session.request", { sessionId: s.sessionId, text: "ask, then hide the sidebar" });
  await s.c.waitFor("question");
  await s.client.call("session.cancel", { sessionId: s.sessionId });
  let view = (await s.client.call("session.resume", { sessionId: s.sessionId })).view;
  assert.equal(view.events.at(-1).type, "cancelled");
  assert.ok(!view.events.some((e) => e.type === "question"), "the question went with the run");

  let mark = s.c.mark();
  await s.client.call("session.request", { sessionId: s.sessionId, text: "hide the sidebar" });
  await s.c.waitFor("done", { from: mark });
  view = (await s.client.call("session.resume", { sessionId: s.sessionId })).view;
  assert.equal(view.request, "hide the sidebar", "a new request starts the view again");
  assert.ok(!view.events.some((e) => e.type === "cancelled"), "nothing of the last one");
  await s.client.call("session.undo", { sessionId: s.sessionId });
  await s.c.waitFor("reverted");
  view = (await s.client.call("session.resume", { sessionId: s.sessionId })).view;
  assert.equal(view.events.at(-1).type, "reverted");

  mark = s.c.mark();
  await s.client.call("session.request", { sessionId: s.sessionId, text: "hide the sidebar" });
  await s.c.waitFor("done", { from: mark });
  await s.client.call("session.keep", { sessionId: s.sessionId });
  view = (await s.client.call("session.resume", { sessionId: s.sessionId })).view;
  assert.deepEqual(view, { request: "", startedAt: 0, events: [] }, "kept: nothing left to draw");
});

test("a request that is still running stays running while nobody looks, and the run's events keep coming", async (t) => {
  let open;
  const gate = new Promise((r) => { open = r; });
  const s = await overlaySession(t, { fakes: { gate } });
  await s.client.call("session.request", { sessionId: s.sessionId, text: "slow: hide the sidebar" });
  await s.c.waitFor("preview");
  // The overlay was put away (nothing is closed) and opened over another app meanwhile.
  await s.client.call("session.open", { pid: 5000, reuse: true });
  assert.equal((await s.client.call("status")).working >= 1, true, "still working");
  open();
  await s.c.waitFor("done");
  const back = await s.client.call("session.open", { reuse: true });
  assert.equal(back.sessionId, s.sessionId);
  assert.equal(back.view.events.at(-1).type, "done");
});

test("the app quit and opened again: the overlay picks up its session, which follows the new process", async (t) => {
  const s = await overlaySession(t);
  const running = new Set([4242]);
  s.composition.targets.alive = (pid) => running.has(pid);
  // Same executable, new process: not the same app while the old one runs.
  const reopened = fakeTarget({ pid: 4300 });
  s.composition.targets._list.unshift(reopened);
  running.add(4300);
  assert.notEqual((await s.client.call("session.open", { reuse: true })).sessionId, s.sessionId, "two of it running: each its own");
  await s.client.call("session.close", { sessionId: (await s.client.call("session.open", { reuse: true })).sessionId });
  running.delete(4242);
  const back = await s.client.call("session.open", { reuse: true });
  assert.equal(back.sessionId, s.sessionId, "the old one is gone: its session is picked up");
});

test("session.resume: an id that isn't open, or isn't the overlay's, says so with the no-session code", async (t) => {
  const s = await overlaySession(t);
  await assert.rejects(s.client.call("session.resume", { sessionId: "nope" }), (e) => e.code === -32001);
  await assert.rejects(s.client.call("session.resume", {}), (e) => e.code === -32602);
  // One the command line opened is not the overlay's: it can't be taken over by id.
  const cli = await s.client.call("session.open", { pid: 5000 });
  await assert.rejects(s.client.call("session.resume", { sessionId: cli.sessionId }), (e) => e.code === -32001);
  assert.ok((await s.client.call("session.list")).some((x) => x.id === cli.sessionId), "and it is left as it was");
});

test("closing a session tells every subscriber, whoever closed it: the person, or idle time", async (t) => {
  const s = await overlaySession(t, { sessionIdleMs: 1 });
  const closed = notices(s.client, "session.closed");
  const other = await s.client.call("session.open", { pid: 5000, reuse: true });
  await s.client.call("session.close", { sessionId: s.sessionId });
  await waitUntil(() => closed.length === 1, 2000, "session.closed");
  assert.deepEqual(closed[0], { sessionId: s.sessionId });
  await s.client.call("session.close", { sessionId: s.sessionId });
  assert.equal(closed.length, 1, "closing one that's gone says nothing");
  await new Promise((r) => setTimeout(r, 5));
  await s.service.sessions.sweep();
  await waitUntil(() => closed.length === 2, 2000, "the idle one's session.closed");
  assert.equal(closed[1].sessionId, other.sessionId);
  assert.equal(s.service.sessions.count(), 0);
});

test("session.list: what the overlay's list shows, the last request in one line", async (t) => {
  const s = await overlaySession(t, ASK);
  await s.client.call("session.request", { sessionId: s.sessionId, text: "ask, then\n\nhide the sidebar" });
  await s.c.waitFor("question");
  const [x] = await s.client.call("session.list");
  assert.equal(x.id, s.sessionId);
  assert.equal(x.state, "question");
  assert.equal(x.request, "ask, then hide the sidebar");
  assert.equal(x.reusable, true);
  assert.equal(x.target.name, "Spotify");
  assert.ok(Number.isFinite(x.lastUsed));
});
