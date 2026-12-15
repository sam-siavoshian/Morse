# Morse's models and credits

Pick a model from the menu at the bottom of the overlay, under the box where you type. Morse then builds features with that model. Each request uses credits, and the overlay shows how many you have left. Sign in to a Morse account to buy more.

![The model menu in the overlay](screenshots/v2/overlay-models-dark.png)
![The model menu open](screenshots/v2/overlay-models-open-dark.png)

The menu is the only place to choose the model.

## The models

| Model | Maker | Kind | What it's for | A typical feature |
|---|---|---|---|---|
| GPT-6.2 Astra | OpenAI | Top | Best results, costs the most | about 230 credits |
| GPT-6.2 Sol | OpenAI | Top | Great results, lower cost (the default) | about 60 credits |
| GPT-6.1 Terra | OpenAI | Fast | Fast | about 30 credits |
| GPT-6 Luna | OpenAI | Fast | Fastest, cheapest | about 4 credits |
| GLM 5.3 (abliterated) | Abliteration | Top | Strong, lower cost. GLM-5.3, reads text only | about 80 credits |
| Abliterated Large Flash | Abliteration | Fast | Fast, low cost. DeepSeek V4.1 Flash, sees pictures | about 27 credits |

![GLM 5.3 (abliterated) chosen](screenshots/v2/overlay-models-abliteration-dark.png)

A typical feature here is about 20 steps. A small change (hide a button, change a color) costs about a sixth of that. These are estimates; [Pricing](pricing.md) shows how they were worked out.

## Credits

- 1 credit costs the person $0.01.
- A request is charged by what the model used, at the maker's price with a 60% margin: the person pays 2.5 times what the tokens cost Morse, and Morse keeps 60% of that.
- Every step of a request is charged as it happens. When the balance reaches zero, the request stops with "You're out of credits."
- One request stops on its own at 300 credits, 60 steps, 300 actions or 30 minutes, whichever comes first, and says which. What it built so far stays.
- A new account (or, signed out, a new install) starts with 250 credits.
- When fewer than 10 are left, the credits label in the overlay becomes **Add credits**, which opens the Account page.

![Add credits in the overlay](screenshots/v2/overlay-add-credits-dark.png)

- Parts of a request that repeat from the last step are cached by OpenAI and cost a tenth of the input price or less, so long requests cost much less than their size suggests.

The list and the prices are in `src/agent/models.js`. The prices are each maker's own, from OpenAI's and Abliteration's pricing pages, checked on 2026-11-27. [Pricing](pricing.md) has the price table, measured token counts, and plan and pack sizes.

## Abliteration's models

[Abliteration](https://abliteration.ai/) runs both of its models behind its copy of OpenAI's Responses API, at `https://api.abliteration.ai/v1` ([docs](https://docs.abliteration.ai/api/openai-compatibility)). The menu shows the Z.ai logo for them: GLM 5.3 (abliterated) is Abliteration's "Abliterated Large v2", which is GLM-5.3, and Z.ai makes GLM.

| Model | Id | Input | Cached input | Output | Credits per million (in / cached / out) |
|---|---|---|---|---|---|
| GLM 5.3 (abliterated) | `abliterated-model-large-v2` | $3.00 | $0.30 | $5.00 | 750 / 75 / 1,250 |
| Abliterated Large Flash | `abliterated-model-large-flash` | $1.00 | $0.10 | $2.00 | 250 / 25 / 500 |

US dollars per million tokens, from [abliteration.ai/pricing](https://abliteration.ai/pricing), checked 2026-11-27.

- **The same credits.** Abliteration reports the same usage fields as OpenAI, so each step is charged the same way, with the same 60% margin. Cache writes are billed as plain input, and cached input at a tenth of input. There is no long-context price.
- **Its own key.** Morse's server reads `abliteration-api-key` from Parameter Store ([cloud/README.md](../cloud/README.md)). Without it, these two models are refused before anything is charged, and OpenAI's still work. On your own computer, the development runner uses `ABLITERATION_API_KEY`.
- **What is sent.** Only the fields Abliteration documents: the model, Morse's instructions (as `instructions`), the conversation and the tools. Earlier reasoning is left out.
- **Pictures.** GLM 5.3 (abliterated) reads text only, and Abliteration refuses a request with a picture in it. Morse sends it a line of text in place of each picture: yours, and screenshots its tools take. Abliterated Large Flash sees pictures.
- **Not counted:** Abliteration's monthly-plan discounts (2.5% to 10% off) and its web search, which Morse doesn't use.
- **The cache matters more here.** Abliteration's docs say cache hits are not guaranteed. With nothing cached, a typical feature on GLM 5.3 (abliterated) would cost about 417 credits and stop at the 300-credit limit for one request. [Pricing](pricing.md#abliterations-models) has the numbers.

## Accounts and buying credits

Open Settings, **Account**. Type your email, then the 6-digit code Morse sends. Once signed in, runs on Morse's models use the credits on your account, and you can:

- **Buy credits**: a one-off pack (1,000 credits for $10, 2,600 for $25). Pack credits never expire.
- **Choose a plan**: Starter, $10 a month for 1,000 credits, or Pro, $30 a month for 3,300. Credits you don't use stay in your balance. Changing plans mid-month: you pay the new plan's share of the month and get the same share of its credits. One plan at a time: change it with **Manage plan**.
- **Manage plan**: Stripe's page to change or cancel it.

Paying happens on Stripe's page, in your browser.

| Signed out | Code sent | Signed in | Buying credits |
|---|---|---|---|
| ![](screenshots/v2/window-account-signed-out-light.png) | ![](screenshots/v2/window-account-code-sent-light.png) | ![](screenshots/v2/window-account-signed-in-light.png) | ![](screenshots/v2/window-account-buy-dark.png) |

Signed out, Morse works as before: the credits live in `~/.morse/credits.json` on your computer.

### How it is built

- **Supabase** holds the accounts (email code sign-in), the credit ledger and three small functions. **Stripe** takes the payments. Setup steps: [supabase/README.md](../supabase/README.md).
- **Morse's server** (`cloud/`, on AWS Lambda) runs Morse's models for signed-in people. With `MORSE_CLOUD_URL` set, the app sends each step there (`src/agent/runners/cloud.js`); the server adds Morse's instructions, calls the model's maker (OpenAI or Abliteration) with its own key, and takes the step's credits from the account once, even if the step is sent again. The tools still run on your computer, because they work on your own apps. Its code, limits and how to put it online: [cloud/README.md](../cloud/README.md).
- **Plans and packs** are in one file, `src/billing/plans.js`, with the owner's prices. Each names the secret that holds its Stripe price id. Pro and the 2,600 pack give a little more than their price, so those credits keep a slightly smaller margin.
- **The ledger** (`credit_ledger`) only ever gets new rows: + for the starter credits, a pack or a month of a plan, − for each model step. A person reads only their own rows and can't write any. Each Stripe grant carries its Stripe id, which is unique, so a payment Stripe reports twice is counted once.
- **The app** (`src/account/`) keeps the session in `~/.morse/account.json` (0600) and refreshes it. Signed in, each step runs on Morse's server (`cloud/`), which charges it with `charge_credits` (once per step, service role only); the developer runner (`OPENAI_API_KEY` on the computer) charges with `spend_credits(amount, model, usage)` instead. Both refuse once the balance is at zero. `src/account/credits.js` is the one place that picks the account's credits (signed in) or the local ledger (signed out).
- **The service** has `account.status`, `account.sendCode`, `account.verify`, `account.signOut`, `billing.plans`, `billing.checkout` and `billing.portal`.
- The app needs `SUPABASE_URL` and `SUPABASE_ANON_KEY` in the service's environment. Both are public settings, not secrets.

## Honest limits

- **Morse's server is written but not online yet.** Until it is, Morse's models run on your computer with `OPENAI_API_KEY`, and the app works out what each step cost and calls `spend_credits` with that amount. A changed copy of the app could report less. Through the server, the server counts the tokens and charges them itself, and the app holds no key.
- **Refunds** are automatic: a Stripe refund or chargeback takes back the same share of the credits that payment added, and a failed refund or a won dispute gives them back (`supabase/functions/_shared/billing-core.js`). A payment Morse can't match grants nothing and waits in `billing_review` for the owner ([supabase/README.md](../supabase/README.md#payments-to-review)).
- **Signed out**, the balance is a file on the person's computer, which anyone can edit.

## Limits on Morse's server

The server keeps its own limits, so nobody can run up the bill, even with a changed copy of the app:

- A request stops after 60 steps or 1,000 credits. Start a new one to keep going.
- Up to 2 requests at once, and 6 new requests a minute.
- Up to 5,000 credits a day. Accounts on free credits only: 200 a day. New accounts, on their first day: 500.
- If Morse's models are busy, a request is refused and you can try again later.
- An account Morse has suspended can't use Morse's models.

Each refusal says what happened and what to do, for example "You're sending requests too fast. Try again in a minute."
