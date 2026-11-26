# Morse's models and credits

Turn on **Use Morse's models** in Settings and Morse builds features with its own models. You don't need a coding agent of your own. Each request uses credits.

![Settings with Morse's models on](screenshots/v2/window-settings-models-dark.png)
![The model list](screenshots/v2/window-settings-models-list-dark.png)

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
- A new install starts with 100 credits.

The list and the prices are in `src/agent/models.js`. The prices come from third-party price lists (November 2026). Check them against OpenAI's pricing page before charging anyone.

## What isn't built yet

- **Buying credits.** No payment or accounts exist yet. The balance lives in `~/.morse/credits.json` on the person's computer, where anyone can edit it.
- **Morse's server.** Today the app calls OpenAI with `OPENAI_API_KEY` from its own environment. For a paid product, Morse's server should hold the OpenAI key and the real balance, and do the charging. Set `MORSE_MODELS_URL` (and `MORSE_MODELS_KEY`) to point the app at that server. It must speak OpenAI's Responses API.
