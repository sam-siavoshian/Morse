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
//   requestFor(model, body) one step's request body, in the shape its maker takes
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
//
// Abliteration's prices are from https://abliteration.ai/pricing, checked
// 2026-11-27, in dollars per million tokens. Cached input is 10% of input, and
// cache writes are billed as plain input. There is no long-context rate (the
// models take up to 1M tokens at one price), and plan discounts (2.5-10% on a
// monthly plan) are not counted. Its usage has the same fields as OpenAI's.
//
// vision: false means the model can't look at pictures: requestFor sends a
// line of text in place of each one (Abliterated Large v2 answers 400 to an image).

export const MARGIN = 0.6;
export const CREDIT_USD = 0.01;

// Where each maker's models run. Both speak OpenAI's Responses API
// (POST {baseUrl}/responses, Authorization: Bearer <key>). keyEnv is where the
// development runner (runners/openai.js) finds the key; Morse's server
// (cloud/) keeps its own. mark is the logo the model menu shows
// (app/renderer/src/lib/marks.tsx).
export const PROVIDERS = {
  openai: { name: "OpenAI", baseUrl: "https://api.openai.com/v1", keyEnv: "OPENAI_API_KEY", mark: "openai" },
  // docs.abliteration.ai/api/openai-compatibility. Large v2 is GLM-5.3, so the
  // menu shows the mark of GLM's maker, Z.ai.
  abliteration: { name: "Abliteration", baseUrl: "https://api.abliteration.ai/v1", keyEnv: "ABLITERATION_API_KEY", mark: "zai" },
};

// tier: "top" (best results) or "fast" (quick and cheap). available: false
// keeps a model on the list, crossed out, until Morse can run it.
export const MODELS = [
  { id: "gpt-6.2-astra", contextWindow: 200_000, provider: "openai", label: "GPT-6.2 Astra", tier: "top", note: "Best results", price: { input: 8, cached: 0.4, write: 10, output: 40, long: { input: 16, cached: 0.8, write: 20, output: 60 } } },
  { id: "gpt-6.2-sol", contextWindow: 200_000, provider: "openai", label: "GPT-6.2 Sol", tier: "top", note: "Great results, lower cost", price: { input: 2, cached: 0.1, write: 2.5, output: 10, long: { input: 4, cached: 0.2, write: 5, output: 15 } } },
  { id: "gpt-6.1-terra", contextWindow: 200_000, provider: "openai", label: "GPT-6.1 Terra", tier: "fast", note: "Fast", price: { input: 1, cached: 0.05, write: 1.25, output: 5, long: { input: 2, cached: 0.1, write: 2.5, output: 7.5 } } },
  { id: "gpt-6-luna", contextWindow: 200_000, provider: "openai", label: "GPT-6 Luna", tier: "fast", note: "Fastest, cheapest", price: { input: 0.1, cached: 0.01, write: 0.125, output: 0.5, long: { input: 0.2, cached: 0.02, write: 0.25, output: 0.75 } } },
  // Abliteration: Large v2 is GLM-5.3 and reads text only; Large Flash is DeepSeek V4.1 Flash and sees pictures.
  { id: "abliterated-model-large-v2", contextWindow: 128_000, provider: "abliteration", label: "GLM 5.3 (abliterated)", tier: "top", note: "Strong, lower cost", vision: false, price: { input: 3, cached: 0.3, write: 3, output: 5 } },
  { id: "abliterated-model-large-flash", contextWindow: 128_000, provider: "abliteration", label: "Abliterated Large Flash", tier: "fast", note: "Fast, low cost", price: { input: 1, cached: 0.1, write: 1, output: 2 } },
];

export const DEFAULT_MODEL = "gpt-6.2-sol";

// How much conversation the agent keeps before older turns are summarized
// (runners/loop.js, the context manager summarizes at 85% of it). OpenAI's
// models are capped below LONG_CONTEXT, so a long run never pays the
// long-context rate.
export const DEFAULT_CONTEXT_WINDOW = 128_000;
export function contextWindowOf(id) {
  return modelById(id)?.contextWindow || DEFAULT_CONTEXT_WINDOW;
}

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
    mark: PROVIDERS[m.provider]?.mark || null, label: m.label, tier: m.tier, note: m.note, available: m.available !== false,
    credits: creditPrice(m),
  }));
}

// ---------------------------------------------------------------- one request

// What a model that can't see pictures gets in place of each one.
const NO_PICTURE = { type: "input_text", text: "[A picture was here. This model can't look at pictures, so work from the text.]" };
const withoutPictures = (items) => items.map((it) => (Array.isArray(it?.content) && it.content.some((c) => c?.type === "input_image")
  ? { ...it, content: it.content.map((c) => (c?.type === "input_image" ? NO_PICTURE : c)) }
  : it));
const textOf = (item) => (Array.isArray(item?.content) ? item.content.filter((c) => c?.type === "input_text").map((c) => c.text).join("\n\n") : String(item?.content ?? ""));

// One step's request body in the shape the model's maker takes. body is the
// OpenAI shape both runners build: { model, input: [developer message, ...],
// tools, store, include, parallel_tool_calls, max_output_tokens, safety_identifier? }.
// OpenAI gets it as it is. Abliteration's Responses API is stateless and
// documents model, instructions, input, tools and max_output_tokens: the
// developer message becomes `instructions`, earlier reasoning items are left
// out (they are optional, and one OpenAI encrypted can't be read anywhere
// else), and so are the fields it doesn't list.
export function requestFor(model, body) {
  const m = typeof model === "string" ? modelById(model) : model;
  let input = Array.isArray(body.input) ? body.input : [];
  if (m?.vision === false) input = withoutPictures(input);
  if (!m || m.provider === "openai") return input === body.input ? body : { ...body, input };
  const [first, ...rest] = input;
  const dev = first?.role === "developer";
  return {
    model: body.model,
    ...(dev && { instructions: textOf(first) }),
    input: (dev ? rest : input).filter((it) => it?.type !== "reasoning"),
    ...(body.tools && { tools: body.tools }),
    ...(body.max_output_tokens && { max_output_tokens: body.max_output_tokens }),
  };
}
