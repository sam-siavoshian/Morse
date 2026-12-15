// The services people most often keep a key for, so the Keys page can offer
// them by name and Morse's models can build features that use them. `name` is
// the key's name: what a feature lists in permissions.secrets and reads with
// ctx.secrets.get(name). Anything else is saved under a name the person picks.

export const PROVIDERS = [
  { id: "openai", label: "OpenAI", name: "openai_api_key", hint: "Starts with sk-" },
  { id: "anthropic", label: "Anthropic", name: "anthropic_api_key", hint: "Starts with sk-ant-" },
  { id: "gemini", label: "Google Gemini", name: "gemini_api_key" },
  { id: "openrouter", label: "OpenRouter", name: "openrouter_api_key", hint: "Starts with sk-or-" },
  { id: "groq", label: "Groq", name: "groq_api_key", hint: "Starts with gsk_" },
  { id: "mistral", label: "Mistral", name: "mistral_api_key" },
  { id: "elevenlabs", label: "ElevenLabs", name: "elevenlabs_api_key" },
  { id: "deepgram", label: "Deepgram", name: "deepgram_api_key" },
  { id: "replicate", label: "Replicate", name: "replicate_api_token", hint: "Starts with r8_" },
];

// A key's name: the same rule the Morse Backend applies to permissions.secrets.
export const KEY_NAME = /^[a-z0-9_.-]{1,128}$/;
export const MAX_KEY_VALUE = 8192;

export const providerById = (id) => PROVIDERS.find((p) => p.id === id) || null;
export const providerByName = (name) => PROVIDERS.find((p) => p.name === name) || null;

/** The words a person reads for a key: "OpenAI key", or its name. */
export function keyLabel(name) {
  const p = providerByName(name);
  return p ? `${p.label} key` : name;
}
