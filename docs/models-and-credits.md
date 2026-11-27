# Morse's models and credits

Pick a model from the menu at the bottom of the overlay, under the box where you type. Morse then builds features with that model. You don't need a coding agent of your own. Each request uses credits, and the overlay shows how many you have left.

![The model menu in the overlay](screenshots/v2/overlay-models-dark.png)
![The model menu open](screenshots/v2/overlay-models-open-dark.png)

To go back to your own coding agent (Claude Code or Codex), choose it under **Built by** in Settings.

## The models

| Model | Maker | Kind | What it's for |
|---|---|---|---|
| GPT-6.2 Astra | OpenAI | Top | Best results, costs the most |
| GPT-6.2 Sol | OpenAI | Top | Great results, lower cost (the default) |
| GPT-6.1 Terra | OpenAI | Fast | Fast |
| GPT-6 Luna | OpenAI | Fast | Fastest, cheapest |
| GLM 5.3 (abliterated) | Abliteration | Top | Strong, lower cost. Abliteration's "Abliterated Large v2", which is GLM-5.3. Text only |
| Abliterated Large Flash | Abliteration | Fast | Fast, low cost. DeepSeek V4.1 Flash, sees pictures |

![GLM 5.3 (abliterated) chosen](screenshots/v2/overlay-models-abliteration-dark.png)

### Abliteration

[abliteration.ai](https://abliteration.ai/) runs both models behind its copy of OpenAI's Responses API, at `https://api.abliteration.ai/v1` ([docs](https://docs.abliteration.ai/api/openai-compatibility)). Set `ABLITERATION_API_KEY` (an `ak_…` key) in the app's environment. The menu shows the Z.ai logo (the maker of GLM) for both models.

Prices, from [abliteration.ai/pricing](https://abliteration.ai/pricing) on November 27, 2026, in US dollars per million tokens, and what the person pays in credits:

| Model | Id | Input | Cached input | Output | Credits per million (in / out) |
|---|---|---|---|---|---|
| GLM 5.3 (abliterated) | `abliterated-model-large-v2` | $3.00 | $0.30 | $5.00 | 750 / 1,250 |
| Abliterated Large Flash | `abliterated-model-large-flash` | $1.00 | $0.10 | $2.00 | 250 / 500 |

How it fits the credit system:

- Abliteration reports `usage.input_tokens`, `usage.input_tokens_details.cached_tokens` and `usage.output_tokens` in every Responses reply. These are the same fields OpenAI uses, so each step is charged exactly as an OpenAI step is, with the same 60% margin.
- Abliteration bills cache writes as ordinary input, and cached reads at 10% of input. That is how `costUsd` already counts them.
- Morse sends Abliteration only the fields its Responses API documents: `model`, `instructions`, `input` and `tools`. It sends no `store`, `include` or `parallel_tool_calls`, and leaves out earlier reasoning items.
- GLM 5.3 (abliterated) can't look at pictures, and answers 400 to an image. Morse sends it a line of text in place of each picture: the person's screenshot, and screenshots that tools return.
- Abliteration's plan discounts (2.5% to 10% off usage on a monthly plan) and web search ($8 per 1,000 searches) are not counted. Morse doesn't turn on web search.

## Credits

- 1 credit costs the person $0.01.
- A request is charged by what the model used, at the maker's price with a 60% margin: the person pays 2.5 times what the tokens cost Morse, and Morse keeps 60% of that.
- Every step of a request is charged as it happens. When the balance reaches zero, the request stops with "You're out of credits."
- A new install starts with 100 credits.

The list and the prices are in `src/agent/models.js`. OpenAI's prices come from third-party price lists (November 2026). Check them against OpenAI's pricing page before charging anyone. Abliteration's come from its own pricing page.

## What isn't built yet

- **Buying credits.** No payment or accounts exist yet. The balance lives in `~/.morse/credits.json` on the person's computer, where anyone can edit it.
- **Morse's server.** Today the app calls OpenAI with `OPENAI_API_KEY` and Abliteration with `ABLITERATION_API_KEY`, from its own environment. For a paid product, Morse's server should hold the providers' keys and the real balance, and do the charging. Set `MORSE_MODELS_URL` (and `MORSE_MODELS_KEY`) to point the app at that server. It must speak OpenAI's Responses API.
