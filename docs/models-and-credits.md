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
| GLM 5.3 | Z.ai | Top | Not available yet |

## Credits

- 1 credit costs the person $0.01.
- A request is charged by what the model used, at the maker's price with a 60% margin: the person pays 2.5 times what the tokens cost Morse, and Morse keeps 60% of that.
- Every step of a request is charged as it happens. When the balance reaches zero, the request stops with "You're out of credits."
- One request stops on its own at 300 credits, 60 steps, 300 tool calls or 30 minutes, whichever comes first, and says which. What it built so far stays. These caps are in `src/agent/limits.js`.
- A new install starts with 100 credits.

The list and the prices are in `src/agent/models.js`. The prices come from third-party price lists (November 2026). Check them against OpenAI's pricing page before charging anyone.

## What isn't built yet

- **Buying credits.** No payment or accounts exist yet. The balance lives in `~/.morse/credits.json` on the person's computer, where anyone can edit it.
- **Morse's server.** Today the app calls OpenAI with `OPENAI_API_KEY` from its own environment. For a paid product, Morse's server should hold the OpenAI key and the real balance, and do the charging. Set `MORSE_MODELS_URL` (and `MORSE_MODELS_KEY`) to point the app at that server. It must speak OpenAI's Responses API.
