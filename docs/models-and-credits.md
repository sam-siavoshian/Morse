# Morse's models and credits

Pick a model from the menu at the bottom of the overlay, under the box where you type. Morse then builds features with that model. You don't need a coding agent of your own. Each request uses credits, and the overlay shows how many you have left.

![The model menu in the overlay](screenshots/v2/overlay-models-dark.png)
![The model menu open](screenshots/v2/overlay-models-open-dark.png)

To go back to your own coding agent (Claude Code or Codex), choose it under **Built by** in Settings.

## The models

| Model | Maker | Kind | What it's for | A typical feature |
|---|---|---|---|---|
| GPT-6.2 Astra | OpenAI | Top | Best results, costs the most | about 230 credits |
| GPT-6.2 Sol | OpenAI | Top | Great results, lower cost (the default) | about 60 credits |
| GPT-6.1 Terra | OpenAI | Fast | Fast | about 30 credits |
| GPT-6 Luna | OpenAI | Fast | Fastest, cheapest | about 4 credits |
| GLM 5.3 | Z.ai | Top | Not available yet | |

A typical feature here is about 20 steps. A small change (hide a button, change a color) costs about a sixth of that. These are estimates; [Pricing](pricing.md) shows how they were worked out.

## Credits

- 1 credit costs the person $0.01.
- A request is charged by what the model used, at the maker's price with a 60% margin: the person pays 2.5 times what the tokens cost Morse, and Morse keeps 60% of that.
- Every step of a request is charged as it happens. When the balance reaches zero, the request stops with "You're out of credits."
- A new install starts with 100 credits.

- Parts of a request that repeat from the last step are cached by OpenAI and cost a tenth of the input price or less, so long requests cost much less than their size suggests.

The list and the prices are in `src/agent/models.js`. The prices are OpenAI's own, from its pricing page, checked on 2026-11-27. [Pricing](pricing.md) has the price table, measured token counts, and plan and pack sizes.

## What isn't built yet

- **Buying credits.** No payment or accounts exist yet. The balance lives in `~/.morse/credits.json` on the person's computer, where anyone can edit it.
- **Morse's server.** Today the app calls OpenAI with `OPENAI_API_KEY` from its own environment. For a paid product, Morse's server should hold the OpenAI key and the real balance, and do the charging. Set `MORSE_MODELS_URL` (and `MORSE_MODELS_KEY`) to point the app at that server. It must speak OpenAI's Responses API.
