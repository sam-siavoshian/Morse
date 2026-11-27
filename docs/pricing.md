# Pricing: credits, plans and packs

This page is for whoever sets Morse's prices. It shows what OpenAI charges Morse, what a request costs in credits, and what plan and pack sizes make sense. Numbers were checked on 2026-11-27.

## The rules that stay the same

- 1 credit costs the person $0.01.
- A request is charged at what its tokens cost Morse, times 2.5. Morse keeps 60% of what the person pays (before card fees).
- Each step of a request is charged as it happens, rounded up to the next 0.01 credit.

Nothing below needed a change to these rules. They live in `src/agent/models.js` (`CREDIT_USD`, `MARGIN`).

## What OpenAI charges

OpenAI's Standard prices, in dollars per million tokens, from OpenAI's pricing page, https://developers.openai.com/api/docs/pricing (platform.openai.com/docs/pricing now sends you there). The GPT-6.2 Astra model page, https://developers.openai.com/api/docs/models/gpt-6.2-astra, shows the same figures.

| Model | Input | Cached input | Cache write (30 min) | Output |
|---|---|---|---|---|
| gpt-6.2-astra | $8.00 | $0.40 | $10.00 | $40.00 |
| gpt-6.2-sol | $2.00 | $0.10 | $2.50 | $10.00 |
| gpt-6.1-terra | $1.00 | $0.05 | $1.25 | $5.00 |
| gpt-6-luna | $0.10 | $0.01 | $0.125 | $0.50 |

When a single request sends more than 272,000 input tokens, the long-context price applies: input, cached input and cache writes cost twice as much, and output costs 1.5 times as much. The page doesn't say whether that covers the whole request or only the part over 272,000. Morse charges the whole request at the long price, so it can't lose money there.

What changed from the old, unchecked list:

- **GPT-6.2 Astra is cheaper**: $8 / $0.40 / $40, not $10 / $1 / $50 (those are GPT-6 Astra's prices).
- **GPT-6.1 Terra's cached input is $0.05**, not $0.10.
- **Cache writes cost extra.** On these models, the first time a part of the prompt is cached it is charged at 1.25 times the input price. The old code charged it at the plain input price, about 20% too little on those tokens.
- GPT-6.2 Sol and GPT-6 Luna were right.

Not used by Morse: Batch and Flex (half price, but slow), Fast mode (twice the price), the 12-hour cache (2.5 times input to write), and data-residency endpoints (10% more).

## What a request costs in credits

What the person pays per million tokens:

| Model | Input | Cached input | Cache write | Output |
|---|---|---|---|---|
| GPT-6.2 Astra | 2,000 | 100 | 2,500 | 10,000 |
| GPT-6.2 Sol | 500 | 25 | 625 | 2,500 |
| GPT-6.1 Terra | 250 | 12.5 | 312.5 | 1,250 |
| GPT-6 Luna | 25 | 2.5 | 31.25 | 125 |

### Measured: one small request

A scripted request, run against OpenAI on 2026-11-27: "write a Morse Backend feature folder named word-count with one route". The model reported once, wrote two files and answered. It took 3 or 4 steps and 5 to 8 seconds.

Every step sends Morse's instructions and its tool list again, about 12,800 tokens on GPT-6 Luna and 13,200 on GPT-6.2 Sol, before the conversation itself. Almost all of that comes from the cache after the first step.

GPT-6.2 Sol, after the caching fix below:

| Step | Input | From cache | Written to cache | Output |
|---|---|---|---|---|
| 1 | 13,163 | 0 | 13,160 | 37 |
| 2 | 13,218 | 13,160 | 55 | 316 |
| 3 | 13,594 | 13,215 | 376 | 48 |

GPT-6 Luna, a run started with nothing in the cache:

| Step | Input | From cache | Written to cache | Output |
|---|---|---|---|---|
| 1 | 12,833 | 0 | 12,830 | 146 |
| 2 | 12,997 | 12,830 | 164 | 111 |
| 3 | 13,139 | 12,994 | 142 | 103 |
| 4 | 13,273 | 13,136 | 134 | 37 |

Three more Luna runs looked the same: 3 steps, about 39,000 input tokens and 360 to 500 output tokens in all. When a request starts within about 30 minutes of the last one, step 1 also comes from the cache.

That small request, priced on each model (Sol's token counts, empty cache at the start):

| Model | Costs Morse | Person pays |
|---|---|---|
| GPT-6.2 Astra | $0.16 | 41 credits |
| GPT-6.2 Sol | $0.041 | 10 credits |
| GPT-6.1 Terra | $0.020 | 5 credits |
| GPT-6 Luna | $0.0022 | 0.6 credits |

Most of that is step 1 writing the instructions to the cache. Without the cache, the same request would cost about twice as much.

### Estimated: a real feature

A real feature takes many more steps than the test: Morse looks at the app, tries a change, reads the result and fixes it. Each tool result adds to the conversation (one result can be up to 24,000 characters, about 6,000 tokens). These are estimates built from the measured numbers above, not measurements:

- **Typical feature**: 20 steps, the conversation grows about 1,500 tokens a step, 400 output tokens a step. About 545,000 input tokens in all.
- **Big feature**: 50 steps, about 2,000 tokens of growth and 500 output tokens a step. About 3.1 million input tokens.

| Model | Typical feature | Big feature |
|---|---|---|
| GPT-6.2 Astra | 234 credits ($0.94 to Morse) | 826 credits ($3.31) |
| GPT-6.2 Sol | 59 credits ($0.23) | 207 credits ($0.83) |
| GPT-6.1 Terra | 29 credits ($0.12) | 104 credits ($0.41) |
| GPT-6 Luna | 3.7 credits ($0.014) | 14 credits ($0.056) |

These only hold while the cache works. If nothing were cached, a typical feature would cost about five times as much (293 credits on Sol), and a big one about eight times as much. Morse should watch the share of input that comes from the cache once real people use it.

## Abliteration's models

The same estimate on Abliteration's prices ($3.00 input, $0.30 cached, $5.00 output for GLM 5.3 (abliterated); $1.00, $0.10 and $2.00 for Abliterated Large Flash; cache writes at the input price):

| Model | Typical feature | Big feature | Typical, nothing cached |
|---|---|---|---|
| GLM 5.3 (abliterated) | 79 credits ($0.32 to Morse) | 339 credits ($1.36) | 417 credits ($1.67) |
| Abliterated Large Flash | 27 credits ($0.11) | 115 credits ($0.46) | 140 credits ($0.56) |

These are estimates, not measured on Abliteration. Its docs say cache hits are best-effort and not guaranteed. Without the cache, a typical feature on GLM 5.3 (abliterated) passes the 300-credit limit for one request and stops part way. Morse should watch the share of input Abliteration reports as cached once real people use it.

## Plans and packs

The owner's prices, in `src/billing/plans.js`: Starter $10 a month for 1,000 credits, Pro $30 a month for 3,300, and packs of $10 for 1,000 and $25 for 2,600. Starter and the small pack are $0.01 a credit, the rate the per-request charge assumes, so they keep the 60% margin on what is used. Pro and the big pack carry a small bonus: about 56% and 58%.

What each plan buys:

| Model | Starter, 1,000 credits | Pro, 3,300 credits |
|---|---|---|
| GPT-6.2 Astra | about 4 typical features | about 13 |
| GPT-6.2 Sol (the default) | about 17 | about 56 |
| GPT-6.1 Terra | about 34 | about 112 |
| GPT-6 Luna | about 270 | about 900 |

Small requests (hide a button, change a color) cost about a sixth of a typical feature, so a Starter plan on Sol covers about 100 of them.

What Morse keeps on a $10 Starter plan used to the last credit: the tokens cost $4.00, card fees are about $0.59 (Stripe's usual 2.9% + $0.30, not checked here), and Morse keeps about $5.41, or 54%. Credits that go unused cost Morse nothing.

Why these sizes:

- **Starter, $10 a month, 1,000 credits.** About 17 typical features a month on the default model is a fair amount for one person.
- **Pro, $30 a month, 3,300 credits.** 10% more, so the bigger plan is worth choosing. Morse still keeps about 52% after card fees if every credit is used ($13.20 in tokens, about $1.17 in fees).
- **Packs: $10 for 1,000 credits, $25 for 2,600.** Packs don't beat the plans per credit, but the bigger pack carries a small bonus. Card fees are a smaller share of a $25 charge, so the bonus costs Morse little.
- **No plan below $10.** The $0.30 card fee would take too large a share.

## Starter credits

A new account gets **250 starter credits** (`STARTER_CREDITS` in `src/billing/plans.js` and `src/billing/credits.js`, and the sign-up grant in `supabase/migrations/20261129000000_starter_credits_250.sql`). That covers about four typical features or one big one (about 207) on GPT-6.2 Sol, and costs Morse at most $1.00 in tokens per new person. The 100 given before covered one typical feature, and a big one stopped part way. Accounts that already got 100 keep them.

## Do credits roll over?

The owner's rule:

- **Plan credits roll over for one month**, up to one month's worth. A person who builds little one month and a lot the next isn't punished, and the balance can't grow without end.
- **Pack credits don't expire** while the account is open. They were paid for in full.
- The credits that expire first are spent first.

**Not enforced yet.** The ledger keeps one balance per person, so the Stripe webhook can't tell plan credits from pack or starter credits, and each paid month is granted in full: today plan credits never expire. Enforcing the cap needs the ledger to keep plan credits apart (a `bucket` on each row, spends taken from plan credits first) and an expiry row before each month's grant.

Rolling over costs Morse nothing in tokens: a credit costs the same to serve whenever it is used, and the margin is the same. What it changes is how much prepaid, unused credit Morse holds on its books.

## The caching fix

OpenAI caches the part of a request that repeats from the last one. Morse sends its instructions, its tool list and the conversation so far on every step, so nearly all of it should come from the cache. OpenAI's prompt caching guide (https://developers.openai.com/api/docs/guides/prompt-caching) says that from GPT-6.2 on, instructions sent in the separate `instructions` field are placed after the conversation and always charged at the full price. Morse sent them that way.

Measured on 2026-11-27, two calls each, the second one message longer:

| GPT-6.2 Sol | Call 1 written to cache | Call 2 from cache, of about 13,100 |
|---|---|---|
| Instructions in the `instructions` field (before) | 5,365 | 5,365 |
| Instructions as the first message (after) | 13,082 | 13,082 |

About 7,700 tokens of instructions missed the cache on every step. GPT-6 Luna cached them either way (12,751 of 12,771).

Morse now sends its instructions as the first message of each request (`src/agent/runners/openai.js`). On GPT-6.2 Sol this lowers the small request from about 16.6 to 10.2 credits, and the estimated typical feature from about 127 to 59 credits. On GPT-6.2 Astra the typical feature drops from about 509 to 234 credits. GPT-6.1 Terra and GPT-6 Luna don't change.

Nothing else was needed. OpenAI caches without being asked on these models, and `prompt_cache_key` is optional on them (it only splits cache reporting by customer). The tool list and instructions are the same on every step of a request.
