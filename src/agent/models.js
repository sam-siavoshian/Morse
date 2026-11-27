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
// usage is the provider's own count: { inputTokens, cachedTokens, outputTokens }.
//
// Prices are in US dollars per million tokens.
// OpenAI: list prices for short prompts, taken from third-party price lists in
// November 2026, not from OpenAI's own page: check them against
// https://openai.com/api/pricing before charging anyone. The 6.2 releases are
// priced the same as the 6 / 6.1 releases of their tier.
// Abliteration: from https://abliteration.ai/pricing (November 27, 2026).
// Cached input is 10% of the input price. Cache writes are billed as input.
//
// vision: false means the model can't look at pictures. The runner sends a
// line of text in place of each picture (Abliterated Large v2 answers 400 to
// an image).

export const MARGIN = 0.6;
export const CREDIT_USD = 0.01;

// Where each maker's models run. Every one speaks OpenAI's Responses API
// (POST {baseUrl}/responses, Authorization: Bearer <key>). keyEnv is where the
// app finds the key until Morse's server holds the keys (MORSE_MODELS_URL).
// mark is the logo the model menu shows (app/renderer/src/lib/marks.tsx).
export const PROVIDERS = {
  openai: { name: "OpenAI", baseUrl: "https://api.openai.com/v1", keyEnv: "OPENAI_API_KEY", mark: "openai" },
  // docs.abliteration.ai/api/openai-compatibility. Abliteration has no mark of
  // its own in the set; Large v2 is GLM-5.3, so the menu shows the GLM mark.
  abliteration: { name: "Abliteration", baseUrl: "https://api.abliteration.ai/v1", keyEnv: "ABLITERATION_API_KEY", mark: "glm" },
};

// tier: "top" (best results) or "fast" (quick and cheap). available: false
// keeps a model on the list, crossed out, until Morse can run it.
export const MODELS = [
  { id: "gpt-6.2-astra", provider: "openai", label: "GPT-6.2 Astra", tier: "top", note: "Best results", price: { input: 10, cached: 1, output: 50 } },
  { id: "gpt-6.2-sol", provider: "openai", label: "GPT-6.2 Sol", tier: "top", note: "Great results, lower cost", price: { input: 2, cached: 0.1, output: 10 } },
  { id: "gpt-6.1-terra", provider: "openai", label: "GPT-6.1 Terra", tier: "fast", note: "Fast", price: { input: 1, cached: 0.1, output: 5 } },
  { id: "gpt-6-luna", provider: "openai", label: "GPT-6 Luna", tier: "fast", note: "Fastest, cheapest", price: { input: 0.1, cached: 0.01, output: 0.5 } },
  // Abliterated Large v2 is GLM-5.3, text only. Large Flash is DeepSeek V4.1 Flash, and sees pictures.
  { id: "abliterated-model-large-v2", provider: "abliteration", label: "GLM 5.3 (abliterated)", tier: "top", note: "Strong, lower cost", vision: false, price: { input: 3, cached: 0.3, output: 5 } },
  { id: "abliterated-model-large-flash", provider: "abliteration", label: "Abliterated Large Flash", tier: "fast", note: "Fast, low cost", price: { input: 1, cached: 0.1, output: 2 } },
];

export const DEFAULT_MODEL = "gpt-6.2-sol";

export function modelById(id) {
  return MODELS.find((m) => m.id === id) || null;
}

const n = (v) => (Number.isFinite(v) && v > 0 ? v : 0);

export function costUsd(model, usage = {}) {
  const m = typeof model === "string" ? modelById(model) : model;
  if (!m?.price) throw new Error(`No price for model ${model?.id || model}.`);
  const cached = Math.min(n(usage.cachedTokens), n(usage.inputTokens));
  const fresh = n(usage.inputTokens) - cached;
  return (fresh * m.price.input + cached * m.price.cached + n(usage.outputTokens) * m.price.output) / 1e6;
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
  return { input: per(m.price.input), output: per(m.price.output) };
}

// What the app shows: every model, with its price in credits.
export function modelList() {
  return MODELS.map((m) => ({
    id: m.id, provider: m.provider, providerName: PROVIDERS[m.provider]?.name || m.provider,
    mark: PROVIDERS[m.provider]?.mark || null, label: m.label, tier: m.tier, note: m.note, available: m.available !== false,
    credits: creditPrice(m),
  }));
}
