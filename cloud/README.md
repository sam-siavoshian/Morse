# Morse's hosted models (AWS)

When a person signed in to their Morse account picks one of Morse's models,
the model side of the work runs here, on Morse's server. The tools still run
on the person's computer, because they act on the person's own apps.

```
 the Morse app (person's computer)                Morse's server (AWS Lambda)              OpenAI / Supabase
 ─────────────────────────────────                ───────────────────────────              ─────────────────
 runAgent → runners/cloud.js
   step n: conversation so far,      ── POST /v1/step ─►  check the sign-in (Supabase JWT)
   the app's facts (name, kind,         (gzip, bearer     limits (DynamoDB)
   what Morse learned, saved              token)          account: suspended? balance? (Supabase)
   features), model id                                    build Morse's instructions + tool list
                                                          from src/agent (the same files the app has)
                                                          call the model with the server's key  ──► OpenAI Responses API
                                                          charge the step, once per step id     ──► Supabase charge_credits()
   ◄── output (tool calls or text),  ◄────────────────    keep the answer a day for retries
       usage, credits, balance
   run the tool calls here, send step n+1
```

- The app never holds the OpenAI key and never sends instructions. A changed
  copy of the app can't drop Morse's rules: the briefing and skills
  (`src/agent/briefing.js`, `src/agent/skills/`) are built on the server, from
  the facts the app sends, and a conversation that carries a developer or
  system message is refused.
- The credits a step costs are worked out on the server from OpenAI's own
  token counts (`src/agent/models.js`), not reported by the app.
- Helpers and summaries ride the same route. A step may say `role` (a helper's
  role from `src/agent/instructions.js` ROLES: the server builds that role's
  fixed instructions and tool list; the app can't write them) and `kind:
  "summary"` (older turns summarized by the app's context manager: charged,
  but counted apart from steps, with their own `summariesPerMinute`). One
  request has no cap on its steps or summaries (`maxStepsPerRequest` and
  `maxSummariesPerRequest` are 0, which means no limit; a number sets one):
  it ends when the work is done, the person stops it or the credits run out.
  `maxCreditsPerRequest` is 0 too: the account's balance is what one request
  may spend. Helpers share the run's id and
  slot; every call has its own step number, so each is charged once. Only the
  main agent's last turn ends the run.
- **Ideas for the empty box** (`POST /v1/ideas`) ride the same sign-in. The
  app sends the app's name and kind, what Morse can reach in it, the titles of
  the features already built and the ideas shown lately; the server builds the
  instructions (`src/agent/ideas.js`), asks `gpt-6-luna` (structured output)
  for 8 ideas in three sizes: with no reasoning when the app says `quick`
  (someone is waiting: about 2 s), with low reasoning for a batch kept for
  later (better big ideas, about 10 s), checks each one (length,
  words Morse doesn't use, limits) and answers `{ ideas: [{ text, size }] }`.
  Not charged to the person: `ideas.perMinute` and `ideas.perDay` per person,
  and `global.ideasDailyUsd` for everyone (also counted in `global.dailyUsd`),
  keep what it costs Morse small ($0.0001 to $0.0006 a batch, measured). The app falls back to
  its own list on any refusal.
- Each step is answered whole (a buffered Function URL). The app shows progress
  from the tool calls, and those only arrive when a step ends, so streaming
  the text would show nothing more.

## What's in this folder

| File | What it does |
|---|---|
| `template.yaml` | The AWS resources (AWS SAM) |
| `src/handler.js` | The server: routes, the order of checks, the model call, the charge |
| `src/config.js` | Every limit, with its default |
| `src/guard.js` | The limits, kept in the store |
| `src/validate.js` | What one step may carry |
| `src/jwt.js` | Checks the Supabase access token (JWKS or the JWT secret) |
| `src/supabase.js` | `cloud_account_state` and `charge_credits`, with the service key |
| `src/openai.js` | One call to the Responses API |
| `src/store/` | The store: DynamoDB in AWS, memory on this computer |
| `src/lambda.js` | The Lambda entry: secrets from Parameter Store, once per instance |
| `src/local.js` | The same server on this computer, for development and tests |
| `src/errors.js` | Every refusal, in the words the app shows |
| `scripts/build.js` | Packs `src/lambda.js` and the app modules it imports into `.build/` |
| `../supabase/migrations/20261128000100_hosted_models.sql` | The two functions and the suspend flag |

## Choices, and why

- **Lambda behind a Function URL**, Node.js 22 on arm64, 256 MB, 15-minute
  timeout. No API Gateway: the server checks its own sign-ins and limits, and
  a Function URL costs nothing beyond the Lambda calls. Its limits fit: 6 MB a
  request (the app sends at most 5.5 MB, gzip'd), 15 minutes a call.
- **DynamoDB, on demand, one table** for the rate counters, run slots and kept
  answers. Every item has a `ttl`, so the table cleans itself. Postgres in
  Supabase could hold these too, but every step would then write counters into
  the account database, and every unauthenticated call (the ones the per-IP
  limit is for) would touch it. DynamoDB keeps that traffic off the database
  that holds the money, needs no clean-up job and no connection, the Lambda
  reaches it with its IAM role (no secret), and it costs cents to tens of
  dollars a month (see the estimate). Supabase is asked twice a step: the
  account's state before, the charge after.
- **Parameter Store SecureString** for the secrets (standard parameters are
  free; Secrets Manager is $0.40 a secret a month). Read once when an instance
  starts and kept in memory.
- **AWS SAM**, not CDK: one YAML file, no packages to install, and
  `sam deploy` packs `.build/` as it is.
- **CloudWatch Logs kept 14 days**, with ids, counts and errors only: never a
  conversation, a request, a tool result, a token or a key (`src/log.js`).

## Deploy

You need the AWS CLI with credentials for the account, the AWS SAM CLI, and
the Supabase project from `../supabase/README.md`.

1. **Run the migrations** (all of `supabase/migrations`, in order):

   ```sh
   supabase db push
   ```

2. **Bootstrap SAM** once per account and region: `sam deploy --guided` (step 4)
   makes the bucket SAM uploads to. Pick the region nearest your Supabase
   project; each step talks to Supabase twice.

3. **Put the secrets in Parameter Store**, in the same region:

   ```sh
   aws ssm put-parameter --type SecureString --name /morse/openai-api-key        --value 'sk-...'
   aws ssm put-parameter --type SecureString --name /morse/supabase-service-key  --value 'sb_secret_...'   # or the service_role JWT
   # optional, for Abliteration's models (without it they are refused and the rest work):
   aws ssm put-parameter --type SecureString --name /morse/abliteration-api-key  --value 'ak_...'
   # only with JwtMode=secret (projects on the older shared JWT secret):
   aws ssm put-parameter --type SecureString --name /morse/supabase-jwt-secret   --value '...'
   ```

   With `JwtMode=jwks` (the default) the server reads the project's public
   keys from `https://<ref>.supabase.co/auth/v1/.well-known/jwks.json`; no
   secret is needed for sign-ins. Use it once the project has moved to
   Supabase's signing keys.

4. **Deploy**:

   ```sh
   cd cloud
   bun run deploy        # builds .build/, then sam deploy --guided
   ```

   SAM asks for the parameters:

   | Parameter | What to give |
   |---|---|
   | `SupabaseUrl` | `https://<ref>.supabase.co` |
   | `JwtMode` | `jwks` or `secret` |
   | `SsmPrefix` | `/morse/` (where step 3 put the secrets) |
   | `AlertEmail` | who gets the budget and alarm emails (confirm the SNS email) |
   | `MonthlyAwsBudgetUsd` | AWS's own bill a month before the budget emails, e.g. 25 |
   | `GlobalDailyUsd` | the most OpenAI may cost a day, across everyone, e.g. 300 |
   | `MemorySize` | 256 (128 halves the Lambda cost; try it with real traffic) |
   | `ReservedConcurrency` | 0, or the most steps at once across everyone |

   Later deploys: `bun run build && sam deploy`.

5. **Point the app at it.** The stack's output `MorseCloudUrl` is the
   Function URL. The Morse service reads it from its environment:

   ```sh
   MORSE_CLOUD_URL=https://<id>.lambda-url.<region>.on.aws
   ```

   With it set and the person signed in to their Morse account, picking one
   of Morse's models runs through the server. Without it (or signed out),
   `OPENAI_API_KEY` on the computer runs them locally, for development.

6. **Check it**: `curl $MORSE_CLOUD_URL/v1/health` answers `{"ok":true}`.
   Then run one request from the app and look for its `step` lines in the log
   group `/aws/lambda/<stack>-model-step`.

7. **Set a usage limit at OpenAI too.** `GlobalDailyUsd` stops Morse's
   server; OpenAI's own monthly limit stops everything else that uses the key.

To suspend an account (checked on every step):

```sql
update public.profiles set suspended = true, suspended_reason = '…', suspended_at = now() where id = '<user id>';
```

If the Function URL answers `403 Forbidden` to every call, the account needs
the newer public-URL permission as well (`lambda:InvokeFunction` for the
Function URL, besides `lambda:InvokeFunctionUrl`); add it with
`aws lambda add-permission` as AWS's Function URL guide shows.

## Alarms

All go to `AlertEmail` through one SNS topic.

- **Error rate**: server errors above 5% of steps for 15 minutes.
- **Charge failures**: a step ran but couldn't be charged (look for `charge_failed`).
- **Spend ceiling**: today's OpenAI spend reached `GlobalDailyUsd`.
- **AWS budget**: 80% of `MonthlyAwsBudgetUsd` spent, or 100% forecast.

## What it costs a month

Assumptions, per active user a month: 30 requests (one a day), 20 model steps
each, so 600 steps. A step waits about 12 seconds for the model (the Lambda is
billed while it waits). A step's conversation averages 40,000 input tokens
(12,750 of them Morse's instructions and tool list, measured), 85% read from
OpenAI's cache, 10% written to it, 5% new, and 800 output tokens. Prices:
us-east-1, November 2026; OpenAI's from `src/agent/models.js`.

**AWS** (with the always-free tier: 400,000 GB-seconds and 1M Lambda calls,
5 GB of logs, 10 metrics and 10 alarms):

| Active users | Steps a month | Lambda | DynamoDB | Logs, metrics, alarms | AWS total | Without the free tier |
|---|---|---|---|---|---|---|
| 100 | 60,000 | $0 | $0.46 | $0 | **about $0.50** | about $5 |
| 1,000 | 600,000 | $18.67 | $4.58 | $0 | **about $23** | about $31 |
| 10,000 | 6,000,000 | $235.73 | $45.75 | $0.20 | **about $282** | about $292 |

- Lambda: 256 MB × 12 s = 3 GB-seconds a step at $0.0000133 (arm64), plus
  $0.20 a million calls. At 128 MB it's half.
- DynamoDB: about 11 writes and 6 reads a step (counters, the run slot, the
  kept answer of a few KB) at $0.625 and $0.125 a million; storage under 1 GB.
- Parameter Store, KMS (the AWS-managed key), the budget and data transfer
  round to $0.

**OpenAI**, which is most of the bill. Per step about $0.025 on GPT-6.2 Sol
(the default) and $0.0014 on GPT-6 Luna:

| Active users | GPT-6.2 Sol | GPT-6 Luna | AWS's share (Sol) |
|---|---|---|---|
| 100 | $1,524 | $86 | 0.03% |
| 1,000 | $15,240 | $864 | 0.15% |
| 10,000 | $152,400 | $8,640 | 0.19% |

People pay 2.5 times the OpenAI cost in credits (`MARGIN` in
`src/agent/models.js`), so these are covered by what they spend; AWS is a
rounding error next to them. The numbers move most with steps per request and
the share read from cache.

## On this computer

```sh
cd cloud
bun run test                     # the server's tests, on Node (no AWS, no network)
bun run test:live                # one real step with gpt-6-luna (needs OPENAI_API_KEY)
MORSE_BILLING_MIGRATIONS=../../Morse-billing/supabase/migrations bun run test   # also runs the SQL on a real Postgres
bun run dev                      # the server on http://127.0.0.1:8787, store in memory
```

`bun run dev` reads `OPENAI_API_KEY`, `SUPABASE_URL`,
`SUPABASE_SERVICE_ROLE_KEY` and `SUPABASE_JWT_SECRET` (or uses the project's
JWKS). Point the app at it with `MORSE_CLOUD_URL=http://127.0.0.1:8787`. For a
quick try without the account code, `MORSE_CLOUD_TOKEN=<a Supabase access token>`
stands in for the signed-in account.

From the repository root, `bun run test` runs these tests too, plus the app's
cloud runner against a local server (`tests/agent/cloud-runner.test.js`) and
a full tool loop through it (`tests/integration/cloud-e2e.test.js`).
