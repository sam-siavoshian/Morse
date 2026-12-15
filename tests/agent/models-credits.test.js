// Morse's models on credits: the price list, the 60% margin, the ledger, and
// the OpenAI runner's tool loop against a stand-in for the Responses API.
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { MODELS, MARGIN, CREDIT_USD, LONG_CONTEXT, costUsd, creditsFor, creditPrice, modelList, modelById, DEFAULT_MODEL, requestFor } from "../../src/agent/models.js";
import { createCredits } from "../../src/billing/credits.js";
import { runOpenAI, detect } from "../../src/agent/runners/openai.js";

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), "morse-credits-"));

test("the list: OpenAI's and Abliteration's top and fast models, all available", () => {
  const ids = MODELS.map((m) => m.id);
  assert.deepEqual(ids, ["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna", "abliterated-model-large-v2", "abliterated-model-large-flash"]);
  assert.equal(modelById(DEFAULT_MODEL).available, undefined);
  for (const m of modelList()) {
    assert.equal(m.available, true);
    assert.ok(["top", "fast"].includes(m.tier));
    assert.ok(["OpenAI", "Abliteration"].includes(m.providerName));
    assert.ok(m.credits.input > 0 && m.credits.output > m.credits.input);
  }
});

test("a 60% margin: the person pays 2.5x our cost and we keep 60% of it", () => {
  assert.equal(MARGIN, 0.6);
  const usage = { inputTokens: 100_000, outputTokens: 100_000 };
  const cost = costUsd("gpt-6.2-sol", usage);                 // $0.20 + $1.00
  assert.ok(Math.abs(cost - 1.2) < 1e-12);
  const credits = creditsFor("gpt-6.2-sol", usage);
  assert.equal(credits, 300);
  const paid = credits * CREDIT_USD;
  assert.equal(paid, 3);                                       // 1.20 / 0.4
  assert.ok(Math.abs((paid - cost) / paid - 0.6) < 1e-9);
  assert.deepEqual(creditPrice("gpt-6.2-astra"), { input: 2000, cached: 100, output: 10000 });
});

test("prices match OpenAI's Standard price list (checked 2026-11-27)", () => {
  const p = Object.fromEntries(MODELS.filter((m) => m.provider === "openai").map((m) => [m.id, m.price]));
  assert.deepEqual(p["gpt-6.2-astra"], { input: 8, cached: 0.4, write: 10, output: 40, long: { input: 16, cached: 0.8, write: 20, output: 60 } });
  assert.deepEqual(p["gpt-6.2-sol"], { input: 2, cached: 0.1, write: 2.5, output: 10, long: { input: 4, cached: 0.2, write: 5, output: 15 } });
  assert.deepEqual(p["gpt-6.1-terra"], { input: 1, cached: 0.05, write: 1.25, output: 5, long: { input: 2, cached: 0.1, write: 2.5, output: 7.5 } });
  assert.deepEqual(p["gpt-6-luna"], { input: 0.1, cached: 0.01, write: 0.125, output: 0.5, long: { input: 0.2, cached: 0.02, write: 0.25, output: 0.75 } });
  for (const x of Object.values(p)) {
    assert.equal(x.write, x.input * 1.25);                      // 30-minute cache writes
    assert.ok(x.cached > 0 && x.cached <= x.input / 10);
    assert.deepEqual(x.long, { input: x.input * 2, cached: x.cached * 2, write: x.write * 2, output: x.output * 1.5 });
  }
});

test("cache writes cost 1.25x input; reads, writes and plain input don't overlap", () => {
  // 10,000 input: 6,000 read from cache, 3,000 written, 1,000 plain; 100 output.
  const usd = costUsd("gpt-6.2-sol", { inputTokens: 10_000, cachedTokens: 6_000, cacheWriteTokens: 3_000, outputTokens: 100 });
  assert.ok(Math.abs(usd - (1000 * 2 + 6000 * 0.1 + 3000 * 2.5 + 100 * 10) / 1e6) < 1e-12);
  // Counts that add up to more than the input never charge more than the input.
  const capped = costUsd("gpt-6.2-sol", { inputTokens: 1000, cachedTokens: 800, cacheWriteTokens: 900, outputTokens: 0 });
  assert.ok(Math.abs(capped - (800 * 0.1 + 200 * 2.5) / 1e6) < 1e-12);
});

test("a request over 272K input tokens is charged at the long-context rates", () => {
  assert.equal(LONG_CONTEXT, 272_000);
  const at = costUsd("gpt-6.2-sol", { inputTokens: 272_000, outputTokens: 1000 });
  assert.ok(Math.abs(at - (272_000 * 2 + 1000 * 10) / 1e6) < 1e-12);
  const over = costUsd("gpt-6.2-sol", { inputTokens: 272_001, cachedTokens: 200_000, outputTokens: 1000 });
  assert.ok(Math.abs(over - (72_001 * 4 + 200_000 * 0.2 + 1000 * 15) / 1e6) < 1e-12);
});

test("cached input is charged at the cached price, and rounding is up", () => {
  const a = costUsd("gpt-6.2-astra", { inputTokens: 1000, cachedTokens: 1000, outputTokens: 0 });
  assert.equal(a, 0.0004);
  assert.equal(creditsFor("gpt-6-luna", { inputTokens: 1, outputTokens: 0 }), 0.01);   // never charges zero for real use
  assert.equal(creditsFor("gpt-6-luna", { inputTokens: 0, outputTokens: 0 }), 0);
});

test("the ledger: starter credits, a charge, a grant, kept across restarts", async () => {
  const dir = await tmp();
  const file = path.join(dir, "credits.json");
  const c = createCredits({ file, starter: 100 });
  assert.equal((await c.get()).balance, 100);
  const { charged, balance } = await c.charge({ model: "gpt-6.2-sol", usage: { inputTokens: 100_000, outputTokens: 10_000 } });
  assert.equal(charged, 75);                                  // ($0.20 + $0.10) / 0.4 = $0.75
  assert.equal(balance, 25);
  await c.grant(500, "Bought 500 credits");
  const again = createCredits({ file, starter: 100 });
  const s = await again.get();
  assert.equal(s.balance, 525);
  assert.equal(s.spent, 75);
  assert.equal(s.history.at(-1).note, "Bought 500 credits");
  if (process.platform !== "win32") assert.equal((await fs.stat(file)).mode & 0o777, 0o600);   // Windows has no POSIX modes
  await assert.rejects(c.charge({ model: "nope", usage: {} }), /Unknown model/);
});

// A stand-in for POST /v1/responses: first a tool call, then a final message.
function fakeResponses(steps) {
  const seen = [];
  const f = async (url, init) => {
    const body = JSON.parse(init.body);
    seen.push({ url, body, auth: init.headers.authorization });
    const out = steps[seen.length - 1];
    return { ok: true, status: 200, text: async () => JSON.stringify(out) };
  };
  return { f, seen };
}

test("runOpenAI: calls a tool, sends the result back, charges each step, returns the summary", async () => {
  const dir = await tmp();
  const credits = createCredits({ file: path.join(dir, "c.json"), starter: 100 });
  const { f, seen } = fakeResponses([
    { status: "completed", usage: { input_tokens: 1000, output_tokens: 100 }, output: [{ type: "function_call", call_id: "c1", name: "report", arguments: JSON.stringify({ line: "Looking" }) }] },
    { status: "completed", usage: { input_tokens: 2000, input_tokens_details: { cached_tokens: 1000, cache_write_tokens: 900 }, output_tokens: 50 }, output: [{ type: "message", content: [{ type: "output_text", text: "Done. Added the button." }] }] },
  ]);
  const events = [];
  const calls = [];
  const res = await runOpenAI({
    handlers: { report: async (a) => { calls.push(a); return { ok: true }; } },
    workspace: dir, briefing: "BRIEF", request: "Add a button", model: "gpt-6.2-sol",
    emit: (e) => events.push(e), credits, fetch: f, apiKey: "k", baseUrl: "https://models.example/v1",
  });
  assert.equal(res.summary, "Done. Added the button.");
  assert.deepEqual(calls, [{ line: "Looking" }]);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].url, "https://models.example/v1/responses");
  assert.equal(seen[0].body.model, "gpt-6.2-sol");
  // Instructions lead the input as a developer message (GPT-6.2 bills top-level
  // instructions uncached), the same on every step, and never saved in the history.
  assert.equal(seen[0].body.instructions, undefined);
  assert.equal(seen[0].body.input[0].role, "developer");
  assert.match(seen[0].body.input[0].content[0].text, /^BRIEF/);
  assert.deepEqual(seen[1].body.input[0], seen[0].body.input[0]);
  assert.deepEqual(seen[1].body.input.slice(1, seen[0].body.input.length), seen[0].body.input.slice(1));
  assert.deepEqual(JSON.stringify(seen[1].body.tools), JSON.stringify(seen[0].body.tools));
  assert.equal(res.input.strands, 1);
  assert.ok(!JSON.stringify(res.input).includes("BRIEF"), "the saved conversation has no instructions");
  assert.equal(seen[0].body.store, false);
  assert.ok(seen[0].body.tools.some((t) => t.type === "function" && t.name === "workspace_write"));
  const back = seen[1].body.input.find((i) => i.type === "function_call_output");
  assert.equal(back.call_id, "c1");
  assert.equal(res.usage.inputTokens, 3000);
  assert.equal(res.usage.cachedTokens, 1000);
  assert.equal(res.usage.cacheWriteTokens, 900);
  assert.equal(res.usage.outputTokens, 150);
  const bal = (await credits.get()).balance;
  assert.equal(Math.round((100 - bal) * 100) / 100, res.usage.credits);
  assert.ok(res.usage.credits > 0);
  assert.ok(events.some((e) => e.type === "tool" && e.name === "report"));
});

test("runOpenAI: out of credits stops before calling the model; a model marked unavailable is refused", async () => {
  const dir = await tmp();
  const credits = createCredits({ file: path.join(dir, "c.json"), starter: 0 });
  const { f, seen } = fakeResponses([]);
  await assert.rejects(
    runOpenAI({ handlers: {}, workspace: dir, briefing: "", request: "x", emit() {}, credits, fetch: f, apiKey: "k" }),
    /out of credits/,
  );
  assert.equal(seen.length, 0);
  MODELS.push({ id: "test-soon", provider: "openai", label: "Test Soon", tier: "top", available: false, price: null });
  try {
    await assert.rejects(
      runOpenAI({ handlers: {}, workspace: dir, briefing: "", request: "x", model: "test-soon", emit() {}, fetch: f, apiKey: "k" }),
      /isn't available yet/,
    );
  } finally { MODELS.pop(); }
});

test("runOpenAI: a provider error is reported in plain words", async () => {
  const dir = await tmp();
  const f = async () => ({ ok: false, status: 401, text: async () => JSON.stringify({ error: { message: "Invalid key" } }) });
  await assert.rejects(
    runOpenAI({ handlers: {}, workspace: dir, briefing: "", request: "x", emit() {}, fetch: f, apiKey: "k" }),
    /answered 401: Invalid key/,
  );
});

// Seen for real: one "503 overloaded" ended a native run that had already
// built a working feature. Busy and unreachable moments are waited out.
test("runOpenAI: a busy or unreachable model service is retried, then reported", async () => {
  const dir = await tmp();
  const answers = [
    () => ({ ok: false, status: 503, headers: new Headers(), text: async () => JSON.stringify({ error: { message: "Our servers are currently overloaded." } }) }),
    () => { throw new TypeError("fetch failed"); },
    () => ({ ok: false, status: 429, headers: new Headers({ "retry-after": "1" }), text: async () => "{}" }),
    () => ({ ok: true, status: 200, text: async () => JSON.stringify({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] }) }),
  ];
  let n = 0;
  const waits = [];
  const res = await runOpenAI({ handlers: {}, workspace: dir, briefing: "", request: "x", emit() {}, fetch: async () => answers[n++](), apiKey: "k",
    retryDelaysMs: [10, 20, 30, 40], sleep: async (ms) => { waits.push(ms); } });
  assert.equal(res.summary, "ok");
  assert.equal(n, 4);
  assert.deepEqual(waits, [10, 20, 1000], "the service's retry-after wins");

  // Not retried: a refusal that won't change (401), and a service that stays down past the last try.
  let calls = 0;
  await assert.rejects(runOpenAI({ handlers: {}, workspace: dir, briefing: "", request: "x", emit() {}, apiKey: "k", retryDelaysMs: [1, 1], sleep: async () => {},
    fetch: async () => { calls++; return { ok: false, status: 401, text: async () => "{}" }; } }), /answered 401/);
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(runOpenAI({ handlers: {}, workspace: dir, briefing: "", request: "x", emit() {}, apiKey: "k", retryDelaysMs: [1, 1], sleep: async () => {},
    fetch: async () => { calls++; return { ok: false, status: 502, text: async () => "bad gateway" }; } }), /answered 502: bad gateway/);
  assert.equal(calls, 3);
});

// A run that used all its steps keeps its conversation (index.js saves it), so
// "keep going" resumes instead of starting over.
test("runOpenAI: running out of steps hands back the conversation so far", async () => {
  const dir = await tmp();
  const step = { status: "completed", output: [{ type: "function_call", call_id: "c", name: "report", arguments: "{}" }] };
  const e = await runOpenAI({ handlers: { report: async () => ({}) }, workspace: dir, briefing: "", request: "x", emit() {}, apiKey: "k", maxSteps: 2,
    fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify(step) }) }).then(() => null, (x) => x);
  assert.match(e.message, /after 2 steps without finishing/);
  const results = e.input?.messages?.flatMap((m) => m.content).filter((b) => b.toolResult) || [];
  assert.equal(results.length, 2, "both tool results are kept for the follow-up");
});

// Seen for real: a run spent its last steps on extras and ended with "used all
// 60 steps" although its feature already worked. A few steps before the end the
// agent is told to settle on a working preview and finish.
test("runOpenAI: near the end of its steps the agent is told to wrap up, once", async () => {
  const { wrapUpAt, budgetNote } = await import("../../src/agent/runners/openai.js");
  const dir = await tmp();
  const step = { status: "completed", output: [{ type: "function_call", call_id: "c", name: "report", arguments: "{}" }] };
  const bodies = [];
  await runOpenAI({ handlers: { report: async () => ({}) }, workspace: dir, briefing: "", request: "x", emit() {}, apiKey: "k", maxSteps: 30,
    fetch: async (_u, init) => { bodies.push(JSON.parse(init.body)); return { ok: true, status: 200, text: async () => JSON.stringify(step) }; } }).catch(() => {});
  assert.equal(wrapUpAt(30), 5);
  assert.equal(wrapUpAt(60), 10);
  assert.equal(wrapUpAt(6), 2);
  const notes = (b) => b.input.filter((i) => i.role === "user" && /steps are left in this run/.test(i.content?.[0]?.text || ""));
  assert.equal(notes(bodies.at(-1)).length, 1, "said once");
  assert.equal(bodies.findIndex((b) => notes(b).length), 30 - 5, "with five steps to go");
  assert.match(budgetNote(5), /\[Morse\] 5 steps are left[\s\S]*mod_preview with all its parts[\s\S]*end with your short summary/);
});

test("detect: usable with a key or a Morse models server, not otherwise", async () => {
  const saved = { k: process.env.OPENAI_API_KEY, a: process.env.ABLITERATION_API_KEY, u: process.env.MORSE_MODELS_URL, m: process.env.MORSE_MODELS_KEY };
  delete process.env.OPENAI_API_KEY; delete process.env.ABLITERATION_API_KEY; delete process.env.MORSE_MODELS_URL; delete process.env.MORSE_MODELS_KEY;
  try {
    assert.equal((await detect()).signedIn, false);
    assert.equal((await detect({ apiKey: "k" })).signedIn, true);
  } finally {
    for (const [k, v] of [["OPENAI_API_KEY", saved.k], ["ABLITERATION_API_KEY", saved.a], ["MORSE_MODELS_URL", saved.u], ["MORSE_MODELS_KEY", saved.m]]) if (v !== undefined) process.env[k] = v;
  }
});

// ---------------------------------------------------------------- Abliteration

const KEYS = ["OPENAI_API_KEY", "ABLITERATION_API_KEY", "MORSE_MODELS_URL", "MORSE_MODELS_KEY"];
async function withEnv(set, fn) {
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, set);
  try { return await fn(); } finally { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
}

test("Abliteration: top and fast models at abliteration.ai's prices, with the Z.ai (GLM) mark", () => {
  const big = modelList().find((m) => m.id === "abliterated-model-large-v2");
  const flash = modelList().find((m) => m.id === "abliterated-model-large-flash");
  assert.equal(big.label, "GLM 5.3 (abliterated)");
  assert.equal(big.tier, "top");
  assert.equal(flash.label, "Abliterated Large Flash");
  assert.equal(flash.tier, "fast");
  for (const m of [big, flash]) { assert.equal(m.providerName, "Abliteration"); assert.equal(m.mark, "zai"); }
  assert.equal(modelList().find((m) => m.id === "gpt-6.2-sol").mark, "openai");
  // abliteration.ai/pricing: $3 in, $0.30 cached, $5 out; $1, $0.10, $2. Cache writes are plain input; no long-context rate.
  assert.deepEqual(modelById("abliterated-model-large-v2").price, { input: 3, cached: 0.3, write: 3, output: 5 });
  assert.deepEqual(modelById("abliterated-model-large-flash").price, { input: 1, cached: 0.1, write: 1, output: 2 });
  assert.equal(costUsd("abliterated-model-large-v2", { inputTokens: 1_000_000, outputTokens: 1_000_000 }), 8);
  assert.ok(Math.abs(costUsd("abliterated-model-large-v2", { inputTokens: 1_000_000, cachedTokens: 1_000_000 }) - 0.3) < 1e-12);
  assert.ok(Math.abs(costUsd("abliterated-model-large-v2", { inputTokens: 1000, cacheWriteTokens: 1000 }) - 0.003) < 1e-12);
  assert.equal(costUsd("abliterated-model-large-flash", { inputTokens: 1_000_000, outputTokens: 1_000_000 }), 3);
  // No long-context rate: past 272K input the price stays the same.
  assert.equal(costUsd("abliterated-model-large-v2", { inputTokens: LONG_CONTEXT * 2 }), LONG_CONTEXT * 2 * 3 / 1e6);
  // The same 60% margin: credits are 2.5x the cost, at $0.01 each.
  assert.equal(creditsFor("abliterated-model-large-v2", { inputTokens: 1_000_000, outputTokens: 1_000_000 }), 2000);
  assert.deepEqual(creditPrice("abliterated-model-large-v2"), { input: 750, cached: 75, output: 1250 });
  assert.deepEqual(creditPrice("abliterated-model-large-flash"), { input: 250, cached: 25, output: 500 });
  assert.equal(creditsFor("abliterated-model-large-flash", { inputTokens: 1, outputTokens: 0 }), 0.01);
});

test("requestFor: OpenAI's body as it is; Abliteration's in its documented shape, pictures out for a text-only model", () => {
  const dev = { role: "developer", content: [{ type: "input_text", text: "RULES" }] };
  const pic = { role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64,AAAA" }, { type: "input_text", text: "this" }] };
  const body = (model) => ({ model, input: [dev, pic, { type: "reasoning", id: "r1", encrypted_content: "x" }], tools: [{ type: "function", name: "t" }], store: false, include: ["reasoning.encrypted_content"], parallel_tool_calls: true, max_output_tokens: 100, safety_identifier: "s" });
  const o = body("gpt-6.2-sol");
  assert.equal(requestFor("gpt-6.2-sol", o), o);
  const a = requestFor("abliterated-model-large-v2", body("abliterated-model-large-v2"));
  assert.deepEqual(Object.keys(a).sort(), ["input", "instructions", "max_output_tokens", "model", "tools"]);
  assert.equal(a.instructions, "RULES");
  assert.ok(!a.input.some((i) => i.role === "developer" || i.type === "reasoning"));
  assert.ok(!JSON.stringify(a.input).includes("input_image"));
  assert.match(JSON.stringify(a.input), /can't look at pictures/);
  const f = requestFor("abliterated-model-large-flash", body("abliterated-model-large-flash"));
  assert.ok(JSON.stringify(f.input).includes("input_image"));
});

test("runOpenAI: an Abliteration model goes to api.abliteration.ai with its own key and is charged its price", async () => {
  const dir = await tmp();
  await withEnv({ ABLITERATION_API_KEY: "ak_test", OPENAI_API_KEY: "sk_test" }, async () => {
    const credits = createCredits({ file: path.join(dir, "c.json"), starter: 100 });
    const { f, seen } = fakeResponses([
      { status: "completed", usage: { input_tokens: 10_000, input_tokens_details: { cached_tokens: 4000 }, output_tokens: 1000 }, output: [
        { type: "reasoning", id: "r1", summary: [] },
        { type: "function_call", call_id: "c1", name: "report", arguments: "{}" },
      ] },
      { status: "completed", usage: { input_tokens: 100, output_tokens: 10 }, output: [{ type: "message", content: [{ type: "output_text", text: "Done." }] }] },
    ]);
    const res = await runOpenAI({
      handlers: { report: async () => ({ __image: { mimeType: "image/png", data: "AAAA" } }) },
      workspace: dir, briefing: "B", request: "Add a button", model: "abliterated-model-large-v2",
      images: [{ mime: "image/png", base64: "BBBB" }], emit() {}, credits, fetch: f,
    });
    assert.equal(res.summary, "Done.");
    assert.equal(seen[0].url, "https://api.abliteration.ai/v1/responses");
    assert.equal(seen[0].auth, "Bearer ak_test");
    assert.equal(seen[0].body.model, "abliterated-model-large-v2");
    assert.match(seen[0].body.instructions, /^B/);
    for (const s of seen) {
      assert.equal(s.body.store, undefined);
      assert.equal(s.body.include, undefined);
      assert.ok(!JSON.stringify(s.body.input).includes("input_image"));      // text only: no picture, from the request or a tool
      assert.ok(!s.body.input.some((i) => i.type === "reasoning" || i.role === "developer"));
    }
    // (6000 x $3 + 4000 x $0.30 + 1000 x $5) / 1e6 = $0.0242 -> 6.05 credits; then ($0.00035 / 0.4) 0.0875 -> 0.09, rounded up.
    assert.equal(res.usage.credits, 6.14);
    assert.equal((await credits.get()).balance, 93.86);
  });
});

test("runOpenAI: Large Flash sees pictures; a model with no key here is refused before any call", async () => {
  const dir = await tmp();
  await withEnv({ ABLITERATION_API_KEY: "ak_test" }, async () => {
    const { f, seen } = fakeResponses([{ status: "completed", usage: {}, output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] }]);
    await runOpenAI({ handlers: {}, workspace: dir, briefing: "", request: "x", model: "abliterated-model-large-flash", images: [{ mime: "image/png", base64: "BBBB" }], emit() {}, fetch: f });
    assert.ok(JSON.stringify(seen[0].body.input).includes("input_image"));
    assert.equal((await detect()).signedIn, true);
  });
  await withEnv({}, async () => {
    const none = fakeResponses([]);
    await assert.rejects(
      runOpenAI({ handlers: {}, workspace: dir, briefing: "", request: "x", model: "abliterated-model-large-v2", emit() {}, fetch: none.f }),
      /ABLITERATION_API_KEY/,
    );
    assert.equal(none.seen.length, 0);
    assert.equal((await detect()).signedIn, false);
  });
});
