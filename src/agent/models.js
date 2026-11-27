// The models Morse runs for people on credits, what each costs us, and what a
// run costs the person in credits.
//
//   MODELS                  the list the app shows, in order (provider, tier, price)
//   modelById(id)           one entry, or null
//   DEFAULT_MODEL           what "Automatic" means
//   MARGIN                  the share of what the person pays that we keep (0.6)
//   CREDIT_USD              what one credit costs the person, in dollars
//   costUsd(model, usage)   what a run cost us at the provider's prices
//   creditsFor(model, usage) what the person is charged for it
//
// usage is the provider's own count, for one request (one model step):
//   { inputTokens, cachedTokens, cacheWriteTokens, outputTokens }
// OpenAI reports these as usage.input_tokens, input_tokens_details.cached_tokens
// (cache reads), input_tokens_details.cache_write_tokens and output_tokens.
// Reads and writes don't overlap and are both part of input_tokens; the rest
// of the input is plain uncached input.
//
// Prices are OpenAI's Standard prices in dollars per million tokens, from
// https://developers.openai.com/api/docs/pricing (where
// platform.openai.com/docs/pricing now redirects), checked 2026-11-27. The
// GPT-6.2 Astra model page (developers.openai.com/api/docs/models/gpt-6.2-astra)
// shows the same figures.
//   input    uncached input
//   cached   cache reads
//   write    cache writes with the default 30-minute lifetime (1.25x input;
//            Morse never asks for the 12-hour lifetime, which costs 2.5x)
//   output   output, reasoning included
//   long     the same four when a request has more than 272K input tokens
//            ("Long context: >272K input tokens"): input, cached and write
//            double, output is 1.5x. The page doesn't say whether this applies
//            to the whole request or only the tokens past 272K; we charge the
//            whole request at the long rate, the safe side for Morse.
// Not used: Batch and Flex (half price, slow), Fast (double price), and the
// 10% uplift for regional data-residency endpoints.

export const MARGIN = 0.6;
export const CREDIT_USD = 0.01;

export const PROVIDERS = {
  openai: { name: "OpenAI" },
  zai: { name: "Z.ai" },
};

// tier: "top" (best results) or "fast" (quick and cheap). available: false
// keeps a model on the list, crossed out, until Morse can run it.
export const MODELS = [
  { id: "gpt-6.2-astra", provider: "openai", label: "GPT-6.2 Astra", tier: "top", note: "Best results", price: { input: 8, cached: 0.4, write: 10, output: 40, long: { input: 16, cached: 0.8, write: 20, output: 60 } } },
  { id: "gpt-6.2-sol", provider: "openai", label: "GPT-6.2 Sol", tier: "top", note: "Great results, lower cost", price: { input: 2, cached: 0.1, write: 2.5, output: 10, long: { input: 4, cached: 0.2, write: 5, output: 15 } } },
  { id: "gpt-6.1-terra", provider: "openai", label: "GPT-6.1 Terra", tier: "fast", note: "Fast", price: { input: 1, cached: 0.05, write: 1.25, output: 5, long: { input: 2, cached: 0.1, write: 2.5, output: 7.5 } } },
  { id: "gpt-6-luna", provider: "openai", label: "GPT-6 Luna", tier: "fast", note: "Fastest, cheapest", price: { input: 0.1, cached: 0.01, write: 0.125, output: 0.5, long: { input: 0.2, cached: 0.02, write: 0.25, output: 0.75 } } },
  { id: "glm-5.3", provider: "zai", label: "GLM 5.3", tier: "top", note: "Not available yet", available: false, price: null },
];

export const DEFAULT_MODEL = "gpt-6.2-sol";

export function modelById(id) {
  return MODELS.find((m) => m.id === id) || null;
}

const n = (v) => (Number.isFinite(v) && v > 0 ? v : 0);

// Requests above this many input tokens are charged at the long-context rates.
export const LONG_CONTEXT = 272_000;

export function costUsd(model, usage = {}) {
  const m = typeof model === "string" ? modelById(model) : model;
  if (!m?.price) throw new Error(`No price for model ${model?.id || model}.`);
  const input = n(usage.inputTokens);
  const p = input > LONG_CONTEXT && m.price.long ? m.price.long : m.price;
  const cached = Math.min(n(usage.cachedTokens), input);
  const written = Math.min(n(usage.cacheWriteTokens), input - cached);
  const fresh = input - cached - written;
  return (fresh * p.input + cached * p.cached + written * (p.write ?? p.input) + n(usage.outputTokens) * p.output) / 1e6;
}

// A 60% margin: the person pays cost / (1 - 0.6), 2.5 times our cost, and we
// keep 60% of it. Charged in hundredths of a credit, rounded up.
export function creditsFor(model, usage) {
  const usd = costUsd(model, usage) / (1 - MARGIN);
  return Math.ceil((usd / CREDIT_USD) * 100) / 100;
}

// What the person pays per million tokens, in credits, for the price list.
export function creditPrice(model) {
  const m = typeof model === "string" ? modelById(model) : model;
  if (!m?.price) return null;
  const per = (usd) => Math.round((usd / (1 - MARGIN) / CREDIT_USD) * 100) / 100;
  return { input: per(m.price.input), cached: per(m.price.cached), output: per(m.price.output) };
}

// What the app shows: every model, with its price in credits.
export function modelList() {
  return MODELS.map((m) => ({
    id: m.id, provider: m.provider, providerName: PROVIDERS[m.provider]?.name || m.provider,
    label: m.label, tier: m.tier, note: m.note, available: m.available !== false,
    credits: creditPrice(m),
  }));
}
