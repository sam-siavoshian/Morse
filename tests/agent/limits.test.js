// Morse's tool loop has no cap of its own on a request's steps, actions or
// minutes: it runs until the work is done, the person stops it, or the credits
// run out. A caller can still cap one request, and is told why in plain words
// when that cap is reached.
import { tempDir } from "../helpers/home.js";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { runOpenAI } from "../../src/agent/runners/openai.js";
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

// A model that works for `steps` turns, `n` tool calls a turn, then answers.
function longJob({ steps, n = 1, usage = { input_tokens: 10, output_tokens: 10 } }) {
  let turns = 0;
  const fetch = async () => {
    turns++;
    const output = turns <= steps
      ? Array.from({ length: n }, (_, i) => ({ type: "function_call", call_id: `c${turns}-${i}`, name: "report", arguments: "{}" }))
      : [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Built it." }] }];
    return new Response(JSON.stringify({ output, usage }), { status: 200 });
  };
  return { fetch, get turns() { return turns; } };
}

// Until 2.1.15 every request stopped at 60 steps, 300 actions or 30 minutes,
// and deep work on an app's native code ended there with the job half done.
test("OpenAI runner: a request has no step or action cap of its own; a long job runs to its end", async () => {
  const m = longJob({ steps: 150, n: 3 });           // 150 steps and 450 actions: past both old caps
  let ran = 0;
  const r = await runOpenAI({ ...base(), handlers: { report: async () => { ran++; return {}; } }, fetch: m.fetch });
  assert.equal(r.summary, "Built it.");
  assert.equal(m.turns, 151);
  assert.equal(r.usage.steps, 151);
  assert.equal(ran, 450);
});

test("OpenAI runner: what ends a request that never finishes is the balance, with the credits message", async () => {
  const credits = createCredits({ file: path.join(tempDir(), "credits.json"), starter: 100 });
  // gpt-6.2-astra output is $50 per million: 80 output tokens a step is under a credit.
  const m = loopingModel({ usage: { input_tokens: 0, output_tokens: 80 } });
  await assert.rejects(runOpenAI({ ...base(), fetch: m.fetch, credits, model: "gpt-6.2-astra" }),
    (e) => e.code === "out_of_credits" && /^You're out of credits\. Add credits in Morse's settings to keep going\.$/.test(e.message));
  assert.ok(m.bodies.length > 60 && m.bodies.length < 300, `it ran until the credits were gone (${m.bodies.length} steps)`);
  assert.ok((await credits.get()).balance <= 0);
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
  await assert.rejects(runOpenAI({ ...base(), fetch: m.fetch, maxToolCalls: 25 }), (e) => e.code === "tools" && /after 25 actions/.test(e.message));
});

test("OpenAI runner: wall-clock time is capped too", async () => {
  const m = loopingModel();
  const slow = async (u, init) => { await new Promise((r) => setTimeout(r, 30)); return m.fetch(u, init); };
  await assert.rejects(runOpenAI({ ...base(), fetch: slow, maxMs: 100 }), (e) => e.code === "time" && /minutes without finishing/.test(e.message));
});
