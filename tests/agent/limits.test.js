// Morse's own tool loops stop on their own: steps, tool calls, time and
// credits per request are capped, and the person is told why in plain words.
import { tempDir } from "../helpers/home.js";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { runOpenAI } from "../../src/agent/runners/openai.js";
import { runApi } from "../../src/agent/runners/api.js";
import { createCredits } from "../../src/billing/credits.js";

// A model that never stops calling tools; `n` calls per turn.
function loopingModel({ n = 1, usage = { input_tokens: 10, output_tokens: 10 } } = {}) {
  const bodies = [];
  const fetch = async (_u, init) => {
    bodies.push(JSON.parse(init.body));
    const output = Array.from({ length: n }, (_, i) => ({ type: "function_call", call_id: `c${bodies.length}-${i}`, name: "report", arguments: "{}" }));
    return new Response(JSON.stringify({ output, usage }), { status: 200 });
  };
  return { fetch, bodies };
}
const base = () => ({ workspace: tempDir(), briefing: "B", request: "r", apiKey: "k", emit: () => {}, handlers: { report: async () => ({ shown: true }) } });

test("OpenAI runner: a model that loops stops at the step cap with a clear message", async () => {
  const m = loopingModel();
  await assert.rejects(runOpenAI({ ...base(), fetch: m.fetch, maxSteps: 5 }), (e) => e.code === "steps" && /after 5 steps without finishing/.test(e.message));
  assert.equal(m.bodies.length, 5);
  assert.equal(m.bodies[0].max_output_tokens, 32000, "each turn's output is bounded");
});

test("OpenAI runner: the default caps hold even when the caller sets none", async () => {
  const m = loopingModel();
  await assert.rejects(runOpenAI({ ...base(), fetch: m.fetch }), (e) => e.code === "steps");
  assert.equal(m.bodies.length, 60);
});

test("OpenAI runner: one request can't spend more than its credit cap", async () => {
  const credits = createCredits({ file: path.join(tempDir(), "credits.json"), starter: 10_000 });
  // gpt-6.2-astra output: $50 per million; 100k output tokens is $5 = 1250 credits.
  const m = loopingModel({ usage: { input_tokens: 0, output_tokens: 100_000 } });
  await assert.rejects(runOpenAI({ ...base(), fetch: m.fetch, credits, model: "gpt-6.2-astra", maxCredits: 2000 }), (e) => e.code === "credits" && /limit of 2000 credits/.test(e.message));
  assert.equal(m.bodies.length, 2, "stops once the request has spent its cap");
  assert.ok((await credits.get()).spent <= 2500);
});

test("OpenAI runner: too many calls in one turn; the extra ones aren't run", async () => {
  const m = loopingModel({ n: 50 });
  let ran = 0;
  await assert.rejects(runOpenAI({ ...base(), handlers: { report: async () => { ran++; return {}; } }, fetch: m.fetch, maxSteps: 2 }), (e) => e.code === "steps");
  assert.equal(ran, 64, "32 per turn");
  const outs = m.bodies[1].input.filter((x) => x.type === "function_call_output");
  assert.equal(outs.filter((o) => /at most 32 tool calls/.test(o.output)).length, 18);
});

test("OpenAI runner: the tool-call cap for the whole request", async () => {
  const m = loopingModel({ n: 10 });
  await assert.rejects(runOpenAI({ ...base(), fetch: m.fetch, maxToolCalls: 25 }), (e) => e.code === "tools" && /after 25 tool calls/.test(e.message));
});

test("API runner: steps and wall-clock time are capped too", async () => {
  const sdk = { messages: { create: async () => ({ stop_reason: "tool_use", content: [{ type: "tool_use", id: "x", name: "report", input: {} }] }) } };
  await assert.rejects(runApi({ ...base(), sdk, maxSteps: 3 }), (e) => e.code === "steps");
  const slow = { messages: { create: async () => { await new Promise((r) => setTimeout(r, 30)); return { stop_reason: "tool_use", content: [{ type: "tool_use", id: "x", name: "report", input: {} }] }; } } };
  await assert.rejects(runApi({ ...base(), sdk: slow, maxMs: 100 }), (e) => e.code === "time" && /minutes without finishing/.test(e.message));
});
