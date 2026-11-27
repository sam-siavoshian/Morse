// Cost tracking: run_finished carries what a run cost Morse (cost_usd, at the
// provider's prices in src/agent/models.js), what the person was charged
// (credits, revenue_usd) and the difference (margin_usd), so revenue, cost and
// margin can be read per person and per model in PostHog.
import { home, tempDir } from "../helpers/home.js";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { runCost } from "../../src/telemetry/index.js";
import { costUsd, creditsFor, CREDIT_USD, MARGIN } from "../../src/agent/models.js";
import { createCredits } from "../../src/billing/credits.js";
import { runOpenAI } from "../../src/agent/runners/openai.js";
import { startTestService, collect } from "../service/helper.js";
import { fakeComposition } from "../service/fakes.js";
import { fakeWire, telemetryOn } from "./wire.js";

const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test("runCost: Morse's models cost the provider's price and bring in the credits charged", () => {
  const usage = { model: "gpt-6.2-sol", inputTokens: 120_000, cachedTokens: 20_000, outputTokens: 8_000, credits: 70.5 };
  const c = runCost({ runner: "openai", usage });
  // 100k fresh at $2, 20k cached at $0.10, 8k out at $10 (per million)
  close(c.cost_usd, 0.282);
  close(c.cost_usd, costUsd("gpt-6.2-sol", usage));
  assert.equal(c.credits, creditsFor("gpt-6.2-sol", usage), "70.5 credits, as the ledger charges");
  close(c.revenue_usd, 70.5 * CREDIT_USD);
  close(c.margin_usd, c.revenue_usd - c.cost_usd, 1e-6);
  close(c.margin_usd / c.revenue_usd, MARGIN, 1e-3);
  assert.deepEqual([c.input_tokens, c.cached_tokens, c.output_tokens, c.billed], [120_000, 20_000, 8_000, true]);
});

test("runCost: the checked prices, cache writes included, added up per step so long context is priced per request", async () => {
  // Cache writes are priced at the write rate.
  const w = runCost({ runner: "openai", usage: { model: "gpt-6.2-sol", inputTokens: 10_000, cacheWriteTokens: 10_000, outputTokens: 0 } });
  close(w.cost_usd, 10_000 * 2.5 / 1e6);
  // Thirty steps of 20k input: 600k in total, but no single request is long.
  let k = 0;
  const fetch = async () => new Response(JSON.stringify(++k < 30
    ? { status: "completed", output: [{ type: "function_call", call_id: `c${k}`, name: "report", arguments: "{}" }], usage: { input_tokens: 20_000, output_tokens: 100 } }
    : { status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "Done" }] }], usage: { input_tokens: 20_000, output_tokens: 100 } }), { status: 200 });
  const res = await runOpenAI({ handlers: { report: async () => ({}) }, workspace: tempDir(), briefing: "", request: "x", emit() {}, fetch, apiKey: "k", model: "gpt-6.2-sol" });
  assert.equal(res.usage.steps, 30);
  const perStep = costUsd("gpt-6.2-sol", { inputTokens: 20_000, outputTokens: 100 }) * 30;
  close(res.usage.costUsd, perStep, 1e-6);
  close(runCost({ runner: "openai", usage: res.usage }).cost_usd, perStep, 1e-6);
  assert.ok(costUsd("gpt-6.2-sol", res.usage) > perStep, "the run's total, priced as one request, would wrongly use the long-context rate");
});

test("runCost: the person's own agent costs Morse nothing; its tokens are still counted", () => {
  const c = runCost({ runner: "claude-code", model: "claude-opus-4-1", usage: { inputTokens: 5000, cacheReadTokens: 4000, outputTokens: 900, costUsd: 0.31 } });
  assert.deepEqual(c, { input_tokens: 5000, cached_tokens: 4000, output_tokens: 900, credits: 0, cost_usd: 0, revenue_usd: 0, margin_usd: 0, billed: false });
  assert.equal(runCost({ runner: "openai", usage: null }).cost_usd, 0, "no usage, no cost");
});

test("the OpenAI runner counts its steps, and a run that fails after charging still reports what it used", async () => {
  const credits = createCredits({ file: path.join(tempDir(), "credits.json"), starter: 1 });
  let n = 0;
  const f = async () => {
    n++;
    // One expensive tool step that spends the starter credit, then the balance check stops the run.
    return { ok: true, status: 200, text: async () => JSON.stringify({ status: "completed", usage: { input_tokens: 200_000, output_tokens: 20_000, input_tokens_details: { cached_tokens: 0 } },
      output: [{ type: "function_call", name: "report", call_id: `c${n}`, arguments: "{}" }] }) };
  };
  const err = await runOpenAI({ handlers: { report: async () => ({ ok: true }) }, workspace: tempDir(), briefing: "", request: "x", emit() {}, credits, fetch: f, apiKey: "k", model: "gpt-6.2-sol" })
    .then(() => null, (e) => e);
  assert.equal(err.code, "out_of_credits");
  assert.equal(err.usage.steps, 1);
  assert.equal(err.usage.inputTokens, 200_000);
  assert.equal(err.usage.credits, creditsFor("gpt-6.2-sol", { inputTokens: 200_000, outputTokens: 20_000 }));
});

// A composition whose agent is Morse's own model, scripted: the events
// src/agent sends for an openai run, with its usage on done (or on error).
function openaiComposition(script) {
  const comp = fakeComposition({});
  comp.agent = {
    runAgent(o) {
      return (async function* () {
        yield { type: "ready", runner: "openai", model: "gpt-6.2-astra" };
        yield* script(o);
        yield { type: "exit", code: 0, reason: null };
      })();
    },
  };
  return comp;
}

const USAGE = { model: "gpt-6.2-astra", inputTokens: 40_000, cachedTokens: 30_000, outputTokens: 2_000, credits: 0, steps: 3 };
USAGE.credits = creditsFor("gpt-6.2-astra", USAGE);

test("run_finished: outcome, runner, model, tokens, credits, cost, revenue, margin, duration and steps", async (t) => {
  const wire = fakeWire();
  const telemetry = telemetryOn(wire, { flushAt: 1000 });
  const composition = openaiComposition(async function* (o) {
    if (/broke/.test(o.request)) {
      yield { type: "tool", name: "mcp__morse__web_inspect" };
      yield { type: "error", message: "You're out of credits. Add credits in Morse's settings to keep going.", code: "out_of_credits", usage: { ...USAGE, steps: 1 } };
      return;
    }
    yield { type: "tool", name: "mcp__morse__web_inspect" };
    yield { type: "tool", name: "mcp__morse__mod_preview" };
    await o.deps.mods.preview([{ kind: "web", css: ".x{}" }]);
    await new Promise((r) => setTimeout(r, 30));
    yield { type: "done", summary: "Done.", usage: USAGE };
  });
  const ctx = await startTestService({ telemetry, composition });
  t.after(ctx.stop);
  const { sessionId } = await ctx.client.call("session.open", {});
  const c = collect(ctx.client, sessionId);
  await ctx.client.call("session.request", { sessionId, text: "add a dark mode" });
  await c.waitFor("done");
  await ctx.client.call("session.keep", { sessionId });
  const m = c.mark();
  await ctx.client.call("session.request", { sessionId, text: "broke now" });
  await c.waitFor("error", { from: m });
  await telemetry.shutdown();

  const [kept, failed] = wire.named("run_finished").map((e) => e.properties);
  const cost = costUsd("gpt-6.2-astra", USAGE);   // OpenAI's checked prices: 10k fresh at $8, 30k cached at $0.40, 2k out at $40
  close(cost, 0.172);
  assert.equal(kept.outcome, "kept");
  assert.equal(kept.runner, "openai");
  assert.equal(kept.model, "gpt-6.2-astra");
  assert.deepEqual([kept.input_tokens, kept.cached_tokens, kept.output_tokens], [40_000, 30_000, 2_000]);
  assert.equal(kept.credits, USAGE.credits);
  close(kept.cost_usd, cost, 1e-6);
  close(kept.revenue_usd, USAGE.credits * CREDIT_USD, 1e-6);
  close(kept.margin_usd, kept.revenue_usd - kept.cost_usd, 1e-6);
  assert.equal(kept.billed, true);
  assert.equal(kept.steps, 3);
  assert.equal(kept.tool_calls, 2);
  assert.ok(kept.duration_ms >= 25 && kept.duration_ms < 10_000, `duration ${kept.duration_ms}`);
  assert.equal(kept.turn, 1);

  // A run that ran out of credits: failed, with what it used, and credits_ran_out.
  assert.equal(failed.outcome, "failed");
  assert.equal(failed.error_category, "out_of_credits");
  assert.equal(failed.credits, USAGE.credits);
  assert.equal(failed.steps, 1);
  const [out] = wire.named("credits_ran_out");
  assert.deepEqual([out.properties.runner, out.properties.model], ["openai", "gpt-6.2-astra"]);
  // The kept change, and the request that started each run.
  assert.equal(wire.named("change_kept")[0].properties.web_parts, 1);
  assert.deepEqual(wire.named("request_sent").map((e) => e.properties.turn), [1, 2]);
});
