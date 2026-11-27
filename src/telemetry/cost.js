// What one run cost Morse and what it brought in, for run_finished.
//
//   runCost({ runner, model, usage }) ->
//     { input_tokens, cached_tokens, output_tokens, credits, cost_usd, revenue_usd, margin_usd, billed }
//
// Only Morse's own models ("openai" runner) cost Morse anything: cost_usd is
// what the provider charges for the tokens at the checked prices in
// src/agent/models.js (cache reads, cache writes, and the long-context rate).
// The tool loop adds the cost up step by step (usage.costUsd), since the
// long-context rate depends on each request's size, not the run's total; a
// usage without it is priced as one request,
// revenue_usd is the credits the person was charged times CREDIT_USD, and
// margin_usd the difference. A run on the person's own agent (Claude Code,
// Codex, their API key) is billed to them by their provider: its tokens are
// counted, its cost, credits and revenue are 0, and billed is false.

import { costUsd, modelById, CREDIT_USD } from "../agent/models.js";

const n = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
const usd = (v) => Math.round(v * 1e6) / 1e6;

export function runCost({ runner, model, usage } = {}) {
  const u = usage && typeof usage === "object" ? usage : {};
  const input = n(u.inputTokens);
  // The OpenAI runner says cachedTokens; Claude Code says cacheReadTokens.
  const cached = n(u.cachedTokens ?? u.cacheReadTokens);
  const written = n(u.cacheWriteTokens);
  const output = n(u.outputTokens);
  const m = modelById(u.model || model);
  const billed = runner === "openai" && !!m?.price;
  const cost = !billed ? 0
    : Number.isFinite(u.costUsd) && u.costUsd >= 0 ? u.costUsd
      : costUsd(m, { inputTokens: input, cachedTokens: cached, cacheWriteTokens: written, outputTokens: output });
  const credits = billed ? Math.round(n(u.credits) * 100) / 100 : 0;
  const revenue = credits * CREDIT_USD;
  return {
    input_tokens: input, cached_tokens: cached, output_tokens: output,
    credits, cost_usd: usd(cost), revenue_usd: usd(revenue), margin_usd: usd(revenue - cost), billed,
  };
}
