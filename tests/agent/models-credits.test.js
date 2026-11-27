// Morse's models on credits: the price list, the 60% margin, the ledger, and
// the OpenAI runner's tool loop against a stand-in for the Responses API.
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { MODELS, MARGIN, CREDIT_USD, costUsd, creditsFor, creditPrice, modelList, modelById, DEFAULT_MODEL } from "../../src/agent/models.js";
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
  const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
  const cost = costUsd("gpt-6.2-sol", usage);                 // $2 + $10
  assert.equal(cost, 12);
  const credits = creditsFor("gpt-6.2-sol", usage);
  const paid = credits * CREDIT_USD;
  assert.equal(paid, 30);                                      // 12 / 0.4
  assert.ok(Math.abs((paid - cost) / paid - 0.6) < 1e-9);
  assert.deepEqual(creditPrice("gpt-6.2-astra"), { input: 2500, output: 12500 });
});

test("cached input is charged at the cached price, and rounding is up", () => {
  const a = costUsd("gpt-6.2-astra", { inputTokens: 1000, cachedTokens: 1000, outputTokens: 0 });
  assert.equal(a, 0.001);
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
    { status: "completed", usage: { input_tokens: 2000, input_tokens_details: { cached_tokens: 1000 }, output_tokens: 50 }, output: [{ type: "message", content: [{ type: "output_text", text: "Done. Added the button." }] }] },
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
  assert.match(seen[0].body.instructions, /^BRIEF/);
  assert.equal(seen[0].body.store, false);
  assert.ok(seen[0].body.tools.some((t) => t.type === "function" && t.name === "workspace_write"));
  const back = seen[1].body.input.find((i) => i.type === "function_call_output");
  assert.equal(back.call_id, "c1");
  assert.equal(res.usage.inputTokens, 3000);
  assert.equal(res.usage.cachedTokens, 1000);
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

test("Abliteration: big and fast models at abliteration.ai's prices, with the Z.ai (GLM) mark", () => {
  const big = modelList().find((m) => m.id === "abliterated-model-large-v2");
  const flash = modelList().find((m) => m.id === "abliterated-model-large-flash");
  assert.equal(big.label, "GLM 5.3 (abliterated)");
  assert.equal(big.tier, "top");
  assert.equal(flash.label, "Abliterated Large Flash");
  assert.equal(flash.tier, "fast");
  for (const m of [big, flash]) { assert.equal(m.providerName, "Abliteration"); assert.equal(m.mark, "zai"); assert.equal(m.available, true); }
  assert.equal(modelList().find((m) => m.id === "gpt-6.2-sol").mark, "openai");
  // $3 in, $0.30 cached, $5 out per million (abliteration.ai/pricing).
  assert.equal(costUsd("abliterated-model-large-v2", { inputTokens: 1_000_000, outputTokens: 1_000_000 }), 8);
  assert.ok(Math.abs(costUsd("abliterated-model-large-v2", { inputTokens: 1_000_000, cachedTokens: 1_000_000 }) - 0.3) < 1e-12);
  assert.equal(costUsd("abliterated-model-large-flash", { inputTokens: 1_000_000, outputTokens: 1_000_000 }), 3);
  // The same 60% margin: credits are 2.5x the cost, at $0.01 each.
  assert.equal(creditsFor("abliterated-model-large-v2", { inputTokens: 1_000_000, outputTokens: 1_000_000 }), 2000);
  assert.deepEqual(creditPrice("abliterated-model-large-v2"), { input: 750, output: 1250 });
  assert.deepEqual(creditPrice("abliterated-model-large-flash"), { input: 250, output: 500 });
  assert.equal(creditsFor("abliterated-model-large-flash", { inputTokens: 1, outputTokens: 0 }), 0.01);
});

test("runOpenAI: an Abliteration model goes to api.abliteration.ai with its own key and is charged its price", async () => {
  const dir = await tmp();
  const saved = { a: process.env.ABLITERATION_API_KEY, o: process.env.OPENAI_API_KEY, u: process.env.MORSE_MODELS_URL, m: process.env.MORSE_MODELS_KEY };
  delete process.env.MORSE_MODELS_URL; delete process.env.MORSE_MODELS_KEY;
  process.env.ABLITERATION_API_KEY = "ak_test"; process.env.OPENAI_API_KEY = "sk_test";
  try {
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
    // Only the fields Abliteration documents.
    assert.deepEqual(Object.keys(seen[0].body).sort(), ["input", "instructions", "model", "tools"]);
    // Large v2 is text only: no picture reaches it, from the request or from a tool.
    for (const s of seen) assert.ok(!JSON.stringify(s.body.input).includes("input_image"));
    assert.match(JSON.stringify(seen[0].body.input), /can't look at pictures/);
    assert.ok(!seen[1].body.input.some((i) => i.type === "reasoning"));
    // (6000 x $3 + 4000 x $0.30 + 1000 x $5) / 1e6 = $0.0242 -> 6.05 credits; then ($0.00035 / 0.4) 0.0875 -> 0.09, rounded up.
    assert.equal(res.usage.credits, 6.14);
    assert.equal((await credits.get()).balance, 93.86);
  } finally {
    for (const [k, v] of [["ABLITERATION_API_KEY", saved.a], ["OPENAI_API_KEY", saved.o], ["MORSE_MODELS_URL", saved.u], ["MORSE_MODELS_KEY", saved.m]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test("runOpenAI: Large Flash sees pictures; a model with no key here is refused before any call", async () => {
  const dir = await tmp();
  const saved = { a: process.env.ABLITERATION_API_KEY, u: process.env.MORSE_MODELS_URL, m: process.env.MORSE_MODELS_KEY };
  delete process.env.MORSE_MODELS_URL; delete process.env.MORSE_MODELS_KEY;
  try {
    process.env.ABLITERATION_API_KEY = "ak_test";
    const { f, seen } = fakeResponses([{ status: "completed", usage: {}, output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] }]);
    await runOpenAI({ handlers: {}, workspace: dir, briefing: "", request: "x", model: "abliterated-model-large-flash", images: [{ mime: "image/png", base64: "BBBB" }], emit() {}, fetch: f });
    assert.ok(JSON.stringify(seen[0].body.input).includes("input_image"));
    delete process.env.ABLITERATION_API_KEY;
    const none = fakeResponses([]);
    await assert.rejects(
      runOpenAI({ handlers: {}, workspace: dir, briefing: "", request: "x", model: "abliterated-model-large-v2", emit() {}, fetch: none.f }),
      /ABLITERATION_API_KEY/,
    );
    assert.equal(none.seen.length, 0);
    assert.equal((await detect()).signedIn, !!process.env.OPENAI_API_KEY);
    process.env.ABLITERATION_API_KEY = "ak_test";
    assert.equal((await detect()).signedIn, true);
  } finally {
    for (const [k, v] of [["ABLITERATION_API_KEY", saved.a], ["MORSE_MODELS_URL", saved.u], ["MORSE_MODELS_KEY", saved.m]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});
