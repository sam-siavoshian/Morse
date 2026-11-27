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
- **Morse's server is written but not running yet.** When you're signed in to your Morse account, Morse sends each step of a request to Morse's server, which runs the model and takes the credits from your account. The app on your computer holds no key, and the rules Morse gives the model live on the server, where a changed copy of the app can't remove them. The tools still run on your computer, because they work on your own apps. The server's code, its limits and how to put it online are in [cloud/README.md](../cloud/README.md). Until it is online, Morse's models run on your computer with `OPENAI_API_KEY`, as before.

## Limits on Morse's server

So one request can't run away with your credits, and so nobody can run up the bill:

- A request stops after 60 steps or 1,000 credits. Start a new one to keep going.
- Up to 2 requests at once, and 6 new requests a minute.
- Up to 5,000 credits a day. Accounts on free credits only: 200 a day. New accounts, on their first day: 500.
- If Morse's models are busy, a request is refused and you can try again later.
- An account Morse has suspended can't use Morse's models.

Each refusal says what happened and what to do, for example "You're sending requests too fast. Try again in a minute."
