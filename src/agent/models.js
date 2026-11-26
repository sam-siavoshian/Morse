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
// Prices are OpenAI's list prices per million tokens for short prompts, taken
// from third-party price lists in November 2026, not from OpenAI's own page:
// check them against https://openai.com/api/pricing before charging anyone.
// The 6.2 releases are priced the same as the 6 / 6.1 releases of their tier.

export const MARGIN = 0.6;
export const CREDIT_USD = 0.01;

export const PROVIDERS = {
  openai: { name: "OpenAI" },
  zai: { name: "Z.ai" },
};

// tier: "top" (best results) or "fast" (quick and cheap). available: false
// keeps a model on the list, crossed out, until Morse can run it.
export const MODELS = [
  { id: "gpt-6.2-astra", provider: "openai", label: "GPT-6.2 Astra", tier: "top", note: "Best results", price: { input: 10, cached: 1, output: 50 } },
  { id: "gpt-6.2-sol", provider: "openai", label: "GPT-6.2 Sol", tier: "top", note: "Great results, lower cost", price: { input: 2, cached: 0.1, output: 10 } },
  { id: "gpt-6.1-terra", provider: "openai", label: "GPT-6.1 Terra", tier: "fast", note: "Fast", price: { input: 1, cached: 0.1, output: 5 } },
  { id: "gpt-6-luna", provider: "openai", label: "GPT-6 Luna", tier: "fast", note: "Fastest, cheapest", price: { input: 0.1, cached: 0.01, output: 0.5 } },
  { id: "glm-5.3", provider: "zai", label: "GLM 5.3", tier: "top", note: "Not available yet", available: false, price: null },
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
    label: m.label, tier: m.tier, note: m.note, available: m.available !== false,
    credits: creditPrice(m),
  }));
}
