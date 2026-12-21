// The cloud runner (src/agent/runners/cloud.js) against a local instance of
// Morse's hosted server (cloud/src/handler.js behind node:http), with a fake
// model behind the server. The app sends the conversation and the app's
// facts; the server adds the instructions, calls the model and charges.
import "../helpers/home.js";
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { runCloud, detect, trimImages } from "../../src/agent/runners/cloud.js";
import { MODELS } from "../../src/agent/models.js";
import { startLocal } from "../../cloud/src/local.js";
import { setup, hsToken, toolAnswer, finalAnswer, fakeOpenAI, usage } from "../../cloud/test/helpers.js";

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), "morse-cloud-"));
const account = (token = hsToken()) => ({ signedIn: async () => true, accessToken: async () => token });

async function server(opts) {
  const s = setup(opts);
  const http = await startLocal({ handler: s.handle });
  return { ...s, url: http.url, close: http.close };
}

test("detect: needs MORSE_CLOUD_URL and a signed-in account", async () => {
  const saved = process.env.MORSE_CLOUD_URL;
  delete process.env.MORSE_CLOUD_URL; delete process.env.MORSE_CLOUD_TOKEN;
  try {
    assert.equal((await detect({ account: account() })).signedIn, false);
    const out = await detect({ url: "https://x.example", account: { signedIn: async () => false, accessToken: async () => "t" } });
    assert.equal(out.signedIn, false);
    assert.match(out.reason, /Sign in to your Morse account/);
    assert.equal((await detect({ url: "https://x.example", account: account() })).signedIn, true);
    assert.equal((await detect({ url: "https://x.example", token: "dev" })).signedIn, true);
  } finally { if (saved !== undefined) process.env.MORSE_CLOUD_URL = saved; }
});

test("runCloud: a tool loop through the server; the app never sends instructions or holds a key", async (t) => {
  const s = await server({ answers: [toolAnswer("report", { line: "Looking" }, "c1", usage(2000, 50)), finalAnswer("Added the word count.")] });
  t.after(s.close);
  const dir = await tmp();
  const seen = [];
  const f = async (url, init) => { seen.push({ url, init }); return fetch(url, init); };
  const calls = [];
  const events = [];
  const res = await runCloud({
    url: s.url, account: account(), fetch: f, workspace: dir,
    handlers: { report: async (a) => { calls.push(a); return { ok: true }; } },
    context: { target: { name: "Notes", kind: "electron" }, dossier: { summary: "A notes app." }, mods: [] },
    request: "Add a word count", model: "gpt-6-luna", emit: (e) => events.push(e),
  });
  assert.equal(res.summary, "Added the word count.");
  assert.deepEqual(calls, [{ line: "Looking" }]);
  assert.ok(events.some((e) => e.type === "tool" && e.name === "report"));
  // Two steps, one run id, step numbers in order, a bearer token, no OpenAI key.
  const steps = seen.filter((x) => x.url.endsWith("/v1/step"));
  assert.equal(steps.length, 2);
  for (const x of steps) {
    assert.match(x.init.headers.authorization, /^Bearer eyJ/);
    assert.doesNotMatch(JSON.stringify(x.init.headers), /sk-/);
  }
  // The server got the conversation and added the instructions itself.
  const [b0, b1] = s.respond.bodies;
  assert.equal(b0.input[0].role, "developer");
  assert.match(b0.input[0].content[0].text, /Name: <<app-data: app name>> Notes/);
  assert.equal(b1.input.filter((i) => i.role === "developer").length, 1);
  assert.ok(b1.input.some((i) => i.type === "function_call_output" && i.call_id === "c1"));
  // Usage and credits come from the server's charges; the saved history has no instructions.
  assert.equal(res.usage.inputTokens, 3000);
  assert.equal(res.usage.credits, Math.round(s.accounts.ledger.reduce((a, l) => a + l.amount, 0) * 100) / 100);
  assert.equal(res.usage.balance, s.accounts.user((await import("../../cloud/test/helpers.js")).USER).balance);
  assert.equal(res.input.strands, 1, "the conversation to carry on, in the agent framework's form");
  assert.ok(!JSON.stringify(res.input).includes("SKILL:") && !res.input.messages.some((m) => m.role === "developer"));
  // The final step freed the run's slot; no extra end call needed.
  assert.equal(seen.filter((x) => x.url.endsWith("/v1/run/end")).length, 0);
});

test("runCloud: a refusal from the server stops the run with its plain words, and the run's slot is given back", async (t) => {
  const s = await server({ limits: { user: { maxStepsPerRequest: 2 } }, answers: () => toolAnswer() });
  t.after(s.close);
  const dir = await tmp();
  const seen = [];
  const f = async (url, init) => { seen.push(url); return fetch(url, init); };
  await assert.rejects(
    runCloud({ url: s.url, account: account(), fetch: f, workspace: dir, handlers: { report: async () => ({}) }, context: {}, request: "x", model: "gpt-6-luna", emit() {} }),
    /This request reached its limit of 2 steps\. Start a new request to keep going\./,
  );
  assert.ok(seen.some((u) => u.endsWith("/v1/run/end")));
  assert.equal((await s.store.get(`slot#${(await import("../../cloud/test/helpers.js")).USER}#0`)), null);
});

test("runCloud: a dropped connection retries the same step and is charged once", async (t) => {
  const s = await server({ answers: [toolAnswer(), finalAnswer("ok")] });
  t.after(s.close);
  const dir = await tmp();
  let dropped = false;
  // The first answer is lost on the way back: the server ran and charged the step.
  const f = async (url, init) => {
    const res = await fetch(url, init);
    if (url.endsWith("/v1/step") && !dropped) { dropped = true; await res.text(); throw new TypeError("fetch failed"); }
    return res;
  };
  const res = await runCloud({ url: s.url, account: account(), fetch: f, workspace: dir, handlers: { report: async () => ({}) }, context: {}, request: "x", model: "gpt-6-luna", emit() {}, retryDelayMs: 1 });
  assert.equal(res.summary, "ok");
  assert.equal(s.respond.bodies.length, 2);       // the model ran once per step
  assert.equal(s.accounts.ledger.length, 2);      // and each step was charged once
});

test("runCloud: a model marked unavailable is refused before anything is sent; out of credits is the server's words", async (t) => {
  const s = await server({ accounts: { balance: 0 } });
  t.after(s.close);
  const dir = await tmp();
  MODELS.push({ id: "test-soon", provider: "openai", label: "Test Soon", tier: "top", available: false, price: null });
  try {
    await assert.rejects(runCloud({ url: s.url, account: account(), workspace: dir, handlers: {}, context: {}, request: "x", model: "test-soon", emit() {} }), /isn't available yet/);
  } finally { MODELS.pop(); }
  await assert.rejects(runCloud({ url: s.url, account: account(), workspace: dir, handlers: {}, context: {}, request: "x", model: "gpt-6-luna", emit() {} }), /You're out of credits/);
  assert.equal(s.respond.bodies.length, 0);
});

test("trimImages: only the newest pictures are sent; older ones become a short note", () => {
  const img = (n) => ({ type: "input_image", image_url: `data:image/png;base64,${"A".repeat(n)}` });
  const input = [
    { role: "user", content: [img(10), { type: "input_text", text: "Add a button" }] },
    { type: "function_call", call_id: "c1", name: "screenshot", arguments: "{}" },
    { type: "function_call_output", call_id: "c1", output: "The picture follows." },
    { role: "user", content: [img(20)] },
    { type: "function_call", call_id: "c2", name: "screenshot", arguments: "{}" },
    { type: "function_call_output", call_id: "c2", output: "The picture follows." },
    { role: "user", content: [img(30), img(31)] },
  ];
  const out = trimImages(input, 1);
  const images = out.flatMap((i) => (Array.isArray(i.content) ? i.content : [])).filter((p) => p.type === "input_image");
  assert.equal(images.length, 1);
  assert.equal(images[0].image_url.length, "data:image/png;base64,".length + 31);
  assert.match(JSON.stringify(out[0]), /left out/);
  assert.equal(out[0].content[1].text, "Add a button");
  // The first step keeps the person's own pictures; the input itself isn't changed.
  assert.equal(trimImages(input.slice(0, 1), 4)[0].content[0].type, "input_image");
  assert.equal(input[0].content[0].type, "input_image");
});

test("signed in with the Morse account (src/account), Morse's models go through the server with its token; signed out, they don't", async () => {
  const { createAccount } = await import("../../src/account/index.js");
  const { fakeSupabase, URL_, ANON } = await import("../account/fake-supabase.js");
  const fake = fakeSupabase();
  const file = path.join(await tmp(), "account.json");
  const acct = createAccount({ url: URL_, anonKey: ANON, file, fetch: fake.fetch });
  const url = "https://cloud.example";
  assert.equal((await detect({ url, account: acct })).signedIn, false);
  await acct.sendCode("ada@example.com");
  await acct.verify("ada@example.com", fake.lastCode);
  assert.equal((await detect({ url, account: acct })).signedIn, true);

  const token = await acct.accessToken();
  const seen = [];
  const f = async (u, init) => {
    seen.push(init.headers.authorization);
    return new Response(JSON.stringify({ output: [{ type: "message", content: [{ type: "output_text", text: "Done" }] }], usage: { inputTokens: 10, outputTokens: 2 }, charged: 0.5, balance: 99.5 }), { status: 200 });
  };
  const res = await runCloud({ url, account: acct, fetch: f, workspace: await tmp(), handlers: {}, context: {}, request: "x", emit() {} });
  assert.equal(res.summary, "Done");
  assert.deepEqual(seen, [`Bearer ${token}`]);
});

test("runCloud: the app's own limits (src/agent/limits.js) apply in the shared loop too", async () => {
  const f = async () => new Response(JSON.stringify({ output: [{ type: "function_call", call_id: "c", name: "report", arguments: "{}" }], usage: {}, charged: 1 }), { status: 200 });
  await assert.rejects(
    runCloud({ url: "https://cloud.example", account: account(), fetch: f, workspace: await tmp(), handlers: { report: async () => ({}) }, context: {}, request: "x", emit() {}, maxSteps: 3 }),
    (e) => e.code === "steps" && /after 3 steps without finishing/.test(e.message),
  );
});

// Morse's server has no cap on one request's steps either (cloud/src/config.js):
// a long job goes through it to its end.
test("runCloud: a long request goes through the server past the old 60 steps", async (t) => {
  let n = 0;
  const s = await server({ limits: { user: { stepsPerMinute: 1e9 } }, accounts: { balance: 5000 },
    answers: () => (++n <= 90 ? toolAnswer("report", { line: "Working" }, `c${n}`, usage(100, 10)) : finalAnswer("Built it.")) });
  t.after(s.close);
  const r = await runCloud({ url: s.url, account: account(), workspace: await tmp(), handlers: { report: async () => ({}) }, context: {}, request: "build it", emit() {} });
  assert.equal(r.summary, "Built it.");
  assert.equal(r.usage.steps, 91);
});

// The server lets an account take so many steps a minute. A long request with
// helpers can reach that, and used to end there with nothing.
test("runCloud: a refusal for too many steps this minute is waited out, and the request goes on", async () => {
  let n = 0;
  const steps = [];
  const f = async (u, init) => {
    if (!String(u).endsWith("/v1/step")) return new Response("{}", { status: 200 });
    n++;
    const { gunzipSync } = await import("node:zlib");
    steps.push(JSON.parse(gunzipSync(Buffer.from(init.body)).toString()).step);
    if (n === 2) return new Response(JSON.stringify({ error: { code: "step_rate", message: "Morse is taking steps faster than your account allows. Try again in a minute." } }), { status: 429, headers: { "retry-after": "60" } });
    if (n === 1) return new Response(JSON.stringify({ output: [{ type: "function_call", call_id: "c1", name: "report", arguments: "{}" }], usage: {}, charged: 1 }), { status: 200 });
    return new Response(JSON.stringify({ output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Built it." }] }], usage: {}, charged: 1 }), { status: 200 });
  };
  const lines = [];
  const r = await runCloud({ url: "https://cloud.example", account: account(), fetch: f, workspace: await tmp(), handlers: { report: async () => ({}) }, context: {}, request: "x",
    emit: (e) => { if (e.type === "progress") lines.push(e.line); }, rateWaitMs: 5 });
  assert.equal(r.summary, "Built it.");
  assert.deepEqual(steps, [0, 1, 1], "the refused step was sent again");
  assert.ok(lines.includes("Waiting a minute: too many steps at once"), JSON.stringify(lines));
});

test("runCloud: the shared loop's retry on a busy server reaches the cloud runner too", async () => {
  let n = 0;
  const bodies = [];
  const f = async (_u, init) => {
    n++;
    if (n === 1) return new Response(JSON.stringify({ error: { code: "model_failed", message: "The model service is busy." } }), { status: 502 });
    const { gunzipSync } = await import("node:zlib");
    const b = JSON.parse(gunzipSync(Buffer.from(init.body)).toString());
    if (b.input) bodies.push(b);
    return new Response(JSON.stringify({ output: [{ type: "function_call", call_id: `c${n}`, name: "report", arguments: "{}" }], usage: {}, charged: 0 }), { status: 200 });
  };
  const waits = [];
  await assert.rejects(runCloud({ url: "https://cloud.example", account: account(), fetch: f, workspace: await tmp(), handlers: { report: async () => ({}) }, context: {}, request: "x", emit() {},
    maxSteps: 12, retryDelaysMs: [5], sleep: async (ms) => { waits.push(ms); } }), (e) => e.code === "steps");
  assert.deepEqual(waits, [5], "the 502 was waited out once");
  assert.equal(bodies[0].step, 0, "and the same step was sent again");
});

// Helpers through Morse's server, end to end: the app says the role, the server
// picks that role's instructions and tools, every step has its own number in
// the one run, and only the main agent's last turn ends the run.
test("runCloud: helpers go through the server under the parent's run, with the role the server builds", async (t) => {
  const { roleInstructionsText, stepTools } = await import("../../src/agent/instructions.js");
  const helperText = roleInstructionsText("explore");
  const answers = (body) => {
    const sys = body.input[0].content[0].text;
    const outs = body.input.filter((i) => i.type === "function_call_output");
    if (sys === helperText) return outs.length ? finalAnswer("Lyrics view: data-testid=lyrics-line") : toolAnswer("web_inspect", { selector: ".lyrics" }, `h${body.input.length}`);
    if (!outs.length) return { status: "completed", usage: usage(), output: [{ type: "function_call", call_id: "s1", name: "subagent", arguments: JSON.stringify({ task: "Find the lyrics view", agent_type: "explore" }) }] };
    return finalAnswer(`From the helper: ${outs[0].output}`);
  };
  const s = await server({ answers });
  t.after(s.close);
  const seen = [];
  const zlib = await import("node:zlib");
  const f = async (url, init) => { if (url.endsWith("/v1/step")) seen.push(JSON.parse(zlib.gunzipSync(init.body))); return fetch(url, init); };
  const res = await runCloud({
    url: s.url, account: account(), fetch: f, workspace: await tmp(),
    handlers: { web_inspect: async () => ({ found: true }) },
    context: { target: { name: "Spotify", kind: "electron" }, dossier: null, mods: [] },
    request: "Add lyrics", model: "gpt-6-luna", emit() {},
  });
  assert.match(res.summary, /From the helper: .*data-testid=lyrics-line/);
  const helperSteps = seen.filter((b) => b.role === "explore");
  assert.ok(helperSteps.length >= 2, "the helper's steps said its role");
  assert.ok(seen.filter((b) => !b.role).every((b) => b.kind === undefined), "a plain main step is sent as before");
  assert.equal(new Set(seen.map((b) => b.runId)).size, 1, "one run");
  assert.equal(new Set(seen.map((b) => b.step)).size, seen.length, "each step its own number");
  const helperBodies = s.respond.bodies.filter((b) => b.input[0].content[0].text === helperText);
  assert.deepEqual(helperBodies[0].tools, stepTools("explore"), "the server picked the helper's tools");
  // The run ended with the main agent's last answer, not with the helper's.
  assert.equal(seen.length, s.respond.bodies.length);
});
