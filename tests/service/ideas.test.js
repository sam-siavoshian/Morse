// The ideas the bar's empty box types (src/service/ideas.js): a batch per
// opening from Morse's server, the next one asked for ahead, the list when
// the server can't, and no asking at all for a while after it couldn't.
import test from "node:test";
import assert from "node:assert/strict";
import IDEAS from "../../src/shared/ideas.json" with { type: "json" };
import { createIdeas, cloudIdeas, listIdeas, pauseFor } from "../../src/service/ideas.js";
import { BATCH, ideaKey } from "../../src/agent/ideas.js";

const SPOTIFY = { id: "com.spotify.client", name: "Spotify", kind: "electron", capabilities: { web: { ok: true }, audio: { ok: false } } };
const GHOSTTY = { id: "com.mitchellh.ghostty", name: "Ghostty", kind: "native", capabilities: {} };

// A server that writes `n` new ideas per ask, numbered, and records the facts it was sent.
function fakeServer({ n = BATCH, fail = null, delay = 0 } = {}) {
  let count = 0;
  const asks = [];
  const fetchBatch = async (facts) => {
    asks.push(structuredClone(facts));
    if (delay) await new Promise((r) => setTimeout(r, delay));
    const f = typeof fail === "function" ? fail(asks.length) : fail;
    if (f) throw f;
    return Array.from({ length: n }, () => `Show idea number ${++count} for ${facts.app.name}`);
  };
  return { fetchBatch, asks };
}

const clock = (t = 1_000_000) => Object.assign(() => t, { advance: (ms) => { t += ms; } });
const settle = () => new Promise((r) => setImmediate(r));

test("each opening gets a new batch from the server, and the next one is asked for ahead", async () => {
  const server = fakeServer();
  const ideas = createIdeas({ fetchBatch: server.fetchBatch });
  const first = await ideas.get(SPOTIFY, { built: ["Synced lyrics"] });
  assert.equal(first.source, "model");
  assert.equal(first.ideas.length, BATCH);
  await settle();
  assert.equal(server.asks.length, 2, "the next batch is on its way before the box opens again");
  const second = await ideas.get(SPOTIFY, {});
  assert.equal(second.source, "model");
  assert.equal(new Set([...first.ideas, ...second.ideas]).size, BATCH * 2, "different every time");

  const facts = server.asks[0];
  assert.deepEqual(facts.app, { name: "Spotify", id: "com.spotify.client", kind: "electron" });
  assert.deepEqual(facts.reach, { web: true, audio: false });
  assert.deepEqual(facts.built, ["Synced lyrics"]);
  assert.deepEqual(facts.seen, []);
  assert.equal(facts.quick, true, "the box is open and nothing is ready: a quick batch");
  assert.deepEqual(server.asks[1].seen, first.ideas, "what was shown goes back, so the server doesn't write it again");
  assert.equal("quick" in server.asks[1], false, "the next one, for later, takes its time");
});

test("a hashed app id (Windows, Linux) isn't sent: it says nothing about the app", async () => {
  const server = fakeServer();
  await createIdeas({ fetchBatch: server.fetchBatch }).get({ id: "exe:0123456789abcdef", name: "Notepad++", kind: "native" });
  assert.deepEqual(server.asks[0].app, { name: "Notepad++", kind: "native" });
});

test("signed out, no server, or a failed ask: the list, and no asking again for a while", async () => {
  const now = clock();
  const server = fakeServer({ fail: Object.assign(new Error("offline"), { name: "TypeError" }) });
  const logs = [];
  const ideas = createIdeas({ fetchBatch: server.fetchBatch, now, log: (...a) => logs.push(a) });
  const got = await ideas.get(SPOTIFY);
  assert.equal(got.source, "list");
  assert.equal(got.ideas.length, BATCH);
  const music = IDEAS.groups.find((g) => /spotify/.test(g.match)).ideas;
  assert.ok(got.ideas.slice(0, music.length).every((i) => music.includes(i)), "this kind of app's own ideas first");
  await settle();
  assert.equal(server.asks.length, 1, "paused: not asked again right away");
  await ideas.get(GHOSTTY);
  assert.equal(server.asks.length, 1, "nor for another app");
  assert.equal(logs.length, 1, "a failure is logged once");
  now.advance(61_000);
  await ideas.get(SPOTIFY);
  assert.equal(server.asks.length, 2, "asked again after the pause");
});

test("the list doesn't repeat what was shown lately, until it has nothing else", async () => {
  const ideas = createIdeas({ fetchBatch: fakeServer({ fail: Object.assign(new Error("x"), { code: "signed_out" }) }).fetchBatch, now: clock() });
  const seen = new Set();
  const own = IDEAS.groups.find((g) => /spotify/.test(g.match)).ideas.length + IDEAS.anyApp.length;
  for (let i = 0; i < Math.ceil(own / BATCH); i++) {
    for (const idea of (await ideas.get(SPOTIFY)).ideas) { assert.ok(!seen.has(idea), `again: ${idea}`); seen.add(idea); }
  }
  assert.equal((await ideas.get(SPOTIFY)).ideas.length > 0, true, "and still has some once all were shown");
});

test("a slow server: the box waits up to waitMs, then gets the list; the batch is there next time", async () => {
  const server = fakeServer({ delay: 80 });
  const ideas = createIdeas({ fetchBatch: server.fetchBatch, waitMs: 20 });
  const first = await ideas.get(SPOTIFY);
  assert.equal(first.source, "list");
  await new Promise((r) => setTimeout(r, 120));
  const next = await ideas.get(SPOTIFY);
  assert.equal(next.source, "model");
  assert.equal(server.asks.length >= 1 && server.asks.length <= 2, true);
});

test("warm starts the first batch as the bar opens; opening at once asks only once", async () => {
  const server = fakeServer({ delay: 30 });
  const ideas = createIdeas({ fetchBatch: server.fetchBatch });
  ideas.warm(SPOTIFY, { built: [] });
  ideas.warm(SPOTIFY, { built: [] });
  const both = Promise.all([ideas.get(SPOTIFY), ideas.get(SPOTIFY)]);
  assert.equal(server.asks.length, 1, "one ask at a time per app");
  const [a, b] = await both;
  assert.equal(a.source, "model");
  // The two openings share one batch: neither shows the other's ideas.
  assert.equal(a.ideas.filter((i) => b.ideas.includes(i)).length, 0);
  ideas.warm(null);
});

test("a short batch is handed out as it is; ideas the server wrote twice are kept once", async () => {
  let call = 0;
  const ideas = createIdeas({ fetchBatch: async () => (++call === 1 ? ["Show a word count at the bottom", "show a word count at the bottom.", "Add a timer to every slide"] : []) });
  const got = await ideas.get(SPOTIFY);
  assert.equal(got.source, "model");
  assert.deepEqual(got.ideas, ["Show a word count at the bottom", "Add a timer to every slide"]);
});

test("every app has its own queue and history, and only the 40 used last are kept", async () => {
  const server = fakeServer({ n: 2 });
  const ideas = createIdeas({ fetchBatch: server.fetchBatch });
  for (let i = 0; i < 45; i++) await ideas.get({ id: `app.${i}`, name: `App ${i}` });
  await settle();
  const before = server.asks.length;
  await ideas.get({ id: "app.0", name: "App 0" });
  assert.equal(server.asks[before].app.name, "App 0");
  assert.deepEqual(server.asks[before].seen, [], "app 0 was dropped: it starts over");
  await ideas.get({ id: "app.44", name: "App 44" });
  assert.ok(server.asks.at(-1).seen.length > 0, "app 44 is kept: what it was shown goes along");
});

test("seen is capped, so the facts stay small", async () => {
  const server = fakeServer();
  const ideas = createIdeas({ fetchBatch: server.fetchBatch });
  for (let i = 0; i < 12; i++) { await ideas.get(SPOTIFY); await settle(); }
  assert.ok(server.asks.every((a) => a.seen.length <= 60));
  assert.equal(server.asks.at(-1).seen.length, 60);
});

test("how long to wait after a failure", () => {
  assert.equal(pauseFor({ code: "signed_out" }), 30_000);
  assert.equal(pauseFor({ code: "no_server" }), 30_000);
  assert.equal(pauseFor({ status: 401 }), 300_000);
  assert.equal(pauseFor({ status: 429, retryAfter: 3600 }), 3_600_000);
  assert.equal(pauseFor({ status: 429, retryAfter: 99_999 }), 3_600_000, "at most an hour");
  assert.equal(pauseFor({ status: 503 }), 60_000);
  assert.equal(pauseFor({ status: 500 }), 60_000);
  assert.equal(pauseFor(new TypeError("fetch failed")), 60_000);
});

test("the list: this kind of app first, then any app, shuffled by random", () => {
  const term = listIdeas("Ghostty", { random: () => 0.3 });
  const own = IDEAS.groups.find((g) => /ghostty/.test(g.match)).ideas;
  assert.ok(term.slice(0, own.length).every((i) => own.includes(i)));
  assert.notDeepEqual(listIdeas("Ghostty", { random: () => 0.1 }), listIdeas("Ghostty", { random: () => 0.9 }));
  const unknown = listIdeas("Some App", { n: 50 });
  assert.deepEqual(new Set(unknown), new Set(IDEAS.anyApp), "an app Morse has no list for: ideas for any app");
  assert.equal(listIdeas(undefined).length, BATCH);
});

// ---- the call to Morse's server

function fakeFetch(reply) {
  const calls = [];
  const f = async (url, init) => { calls.push({ url, init }); return typeof reply === "function" ? reply(url, init) : reply; };
  f.calls = calls;
  return f;
}
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const account = (signedIn = true) => ({ signedIn: async () => signedIn, accessToken: async () => "tok-123" });

test("the server call: signed in, POST with the bearer token, each idea checked again here", async () => {
  const f = fakeFetch(json(200, { ideas: [
    { text: "Show synced lyrics for the song that's playing", size: "medium" },
    { text: "Add a magic button", size: "big" },
    { text: 42 },
    { text: "  add a sleep timer that fades the music out. ", size: "small" },
  ] }));
  const fetchBatch = cloudIdeas({ account: account(), url: "https://server.test/", fetch: f });
  const got = await fetchBatch({ app: { name: "Spotify" } });
  assert.deepEqual(got, ["Show synced lyrics for the song that's playing", "Add a sleep timer that fades the music out"]);
  assert.equal(f.calls[0].url, "https://server.test/v1/ideas");
  assert.equal(f.calls[0].init.method, "POST");
  assert.equal(f.calls[0].init.headers.authorization, "Bearer tok-123");
  assert.deepEqual(JSON.parse(f.calls[0].init.body), { app: { name: "Spotify" } });
  assert.ok(f.calls[0].init.signal, "it gives up after a while");
});

test("the server call: no server, signed out, a refusal, a broken answer", async () => {
  const f = fakeFetch(json(200, {}));
  await assert.rejects(cloudIdeas({ account: account(), url: "", fetch: f })({}), (e) => e.code === "no_server");
  await assert.rejects(cloudIdeas({ account: account(false), url: "https://s.test", fetch: f })({}), (e) => e.code === "signed_out");
  await assert.rejects(cloudIdeas({ account: null, url: "https://s.test", fetch: f })({}), (e) => e.code === "signed_out");
  assert.equal(f.calls.length, 0, "nothing sent without a server and a sign-in");
  const limited = fakeFetch(json(429, { error: { code: "ideas_daily" } }, { "retry-after": "3600" }));
  await assert.rejects(cloudIdeas({ account: account(), url: "https://s.test", fetch: limited })({}), (e) => e.status === 429 && e.retryAfter === 3600);
  const broken = fakeFetch(new Response("<html>", { status: 200 }));
  assert.deepEqual(await cloudIdeas({ account: account(), url: "https://s.test", fetch: broken })({}), []);
});

test("an idea only ever goes out once per app, however it's written", async () => {
  const server = fakeServer();
  const ideas = createIdeas({ fetchBatch: server.fetchBatch });
  const all = [];
  for (let i = 0; i < 5; i++) { all.push(...(await ideas.get(GHOSTTY)).ideas); await settle(); }
  assert.equal(new Set(all.map(ideaKey)).size, all.length);
});

// ---- over the service's socket

test("ideas.get over the socket: for the session's own app, with its saved features; the bar's opening starts a batch", async (t) => {
  const { startTestService } = await import("./helper.js");
  const calls = [];
  const fake = {
    warm: (target, opts) => calls.push(["warm", target?.name, opts?.built]),
    get: async (target, opts) => { calls.push(["get", target?.name, opts?.built]); return { ideas: ["Show a word count at the bottom"], source: "model" }; },
  };
  const ctx = await startTestService({ ideas: fake });
  t.after(ctx.stop);
  const cli = await ctx.client.call("session.open", {});
  assert.equal(calls.length, 0, "the command line's sessions don't ask for ideas");
  const bar = await ctx.client.call("session.open", { reuse: true });
  assert.equal(calls[0][0], "warm");
  assert.equal(calls[0][1], bar.target.name);
  const got = await ctx.client.call("ideas.get", { sessionId: bar.sessionId });
  assert.deepEqual(got, { ideas: ["Show a word count at the bottom"], source: "model" });
  assert.deepEqual(calls.at(-1), ["get", bar.target.name, []]);
  const { RPC } = await import("../../src/service/errors.js");
  await assert.rejects(ctx.client.call("ideas.get", { sessionId: "nope" }), (e) => e.code === RPC.noSession);
  await assert.rejects(ctx.client.call("ideas.get", {}), (e) => e.code === RPC.invalidParams);
  assert.ok(cli.sessionId);
});
