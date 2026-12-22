# Analytics, cost tracking and crash reports

Morse sends usage counts, what its own models cost, and crash reports to
[PostHog](https://posthog.com). This page is for whoever runs Morse's PostHog
project: what is sent, how to turn it on, and ready-made queries.

The person using Morse controls it with one switch, **Settings, Share usage
and crash reports** (`telemetry` in `~/.morse/settings.json`, on by default).
Off stops everything at once, crash reports included. What they're told is in
[Privacy](../privacy.md).

## Why PostHog

One tool covers the three jobs: product analytics (events, people, trends),
cost and revenue (numeric event properties summed per person and per model,
in SQL), and error tracking (`$exception` events grouped into issues). It has
an official Node SDK (`posthog-node`) that batches and runs in both the
service and the Electron main process, and it can be self-hosted later.
Sentry would be stronger for crashes alone, but it would add a second vendor
and a second SDK for less than PostHog's error tracking already gives here.

## Turning it on

The project key is in `config/posthog.json`. It is public by design: it can
only send events. Nothing is sent from a source checkout or the tests, only from:

| What | How it gets the key |
|---|---|
| The app | `app/scripts/stage.mjs` writes `config/telemetry.json` into each package |
| The website | `site/config.js` `siteAnalytics()`, only in Vercel's production build |

To try it from source, set `POSTHOG_KEY` (and `POSTHOG_HOST`) for the app, or
`MORSE_SITE_ANALYTICS=1` when building the site. `MORSE_TELEMETRY=off` or
`DO_NOT_TRACK=1` turns the app's off on one computer; set one on your own
computers to keep your use out of the numbers.

## The app and the website, apart

Both go to one PostHog project. Every event says which it is from:

- `surface`: `app` or `website`. Every chart filters on it.
- `platform`: `Mac`, `Windows` or `Linux` (the website adds `Phone or tablet`
  and `other`). It is on the person too.

The project also gets events from another website, which have no `surface`.
Always filter on `surface`, or they mix in.

## Recordings

- **The website**: PostHog's own, from `site/assets/analytics.js`. In the EU,
  the UK and near them (by the computer's time zone) nothing loads before a
  yes.
- **The app**: the bar and the Morse window. The pages can't reach the network
  (`connect-src 'none'`), so `app/renderer/src/lib/replay.ts` hands rrweb events
  to the shell over `morse:replay`, and `src/telemetry/replay.js` masks and
  sends them. It lets known-safe parts through (layout, Morse's own labels in
  `LABELS`) and drops the rest. A new fixed label shows as asterisks until it is
  added there; never add one that can hold a person's words.
- **When**: a new install at once. An install older than 2.1.28 is told by a
  notice in the Morse window, with the switch beside it, and recorded from 30
  days after the notice was on screen for 3 seconds in the window the person was
  in, because the privacy policy promises that notice. A notification points to
  it once and counts for nothing. Until then nothing is recorded, however long
  that takes. The date is in `~/.morse/recordings.json`.
- Find the app's under **Session replay** with the URL `https://app.morse/`.

## Payments

`src/telemetry/payments.js` reads the signed-in person's own rows of the
credit ledger and reports each payment once, at its own time, past ones too. It
happens when their app next reads the account, so someone who paid and never
opened Morse again isn't counted. Stripe stays the source for accounting.

## How it works

- `src/telemetry/index.js`: `createTelemetry({ source })` gives `capture(event,
  props)`, `exception(err, context)`, `identify(userId)`, `setEnabled(on)`,
  `setPlan(plan)`, `setSession(id)`, `flush()`, `shutdown(ms)`. The service (`src/service/index.js`) and the shell
  (`app/main.js`) each make one. Pages in the shell send nothing themselves:
  what they report reaches `main.js` over IPC first.
- `posthog-node` is pinned to 5.21.2. It was the last release for the Node
  20.18 inside Electron 33; the shell now runs Electron 45 (Node 24.22), so a
  later release can be tried, with the telemetry tests.
- Batches of 20 events, or every 10 seconds. A send that fails (offline,
  PostHog down) is dropped, not retried, and nothing is logged. Nothing waits
  on the network; shutdown waits at most 2 seconds.
- Who: an anonymous install id, a random UUID in `~/.morse/install-id` (0600),
  shared by the service and the shell. When Morse has accounts, the sign-in
  code calls `telemetry.identify(accountId)`: events then go out under the
  account id, with the install id aliased to it (`$create_alias`), and
  `identify(null)` on sign-out goes back to the install id.
- Switch off: nothing more is queued, and the client holding what was queued
  is closed behind a shut gate, so not even those go out.
- `src/telemetry/schema.js` is the allowlist. A property not listed there is
  dropped, a string outside its vocabulary becomes `other`, and
  `tests/telemetry/allowlist.test.js` drives the real service and fails if
  anything else reaches the wire.

## Events

Every event carries: `surface` (`app`), `platform`, `source` (`service` or
`shell`), `app_version`, `morse_version`, `os` (`darwin`, `win32`, `linux`),
`os_version`, `arch`, `install_id`, `signed_in`, `plan` (`signed_out`, `free`,
`starter`, `pro`), `$session_id` while a recording runs, plus the SDK's
`$lib`, `$lib_version` and `$geoip_disable`.

`app_kind` is the target app's kind (`electron`, `cef`, `browser`, `tauri`,
`dotnet`, `java`, `qt`, `native`, `unknown`). `app_hash` is the first 16 hex
characters of an HMAC-SHA256 of the app's id with a fixed Morse key: the same
app gives the same hash on every computer, so rates per app can be counted,
but the app's name and id never leave. `model` is one of Morse's model ids, another
GPT or GLM name, `auto`, or `other`.

| Event | Sent by | When | Properties |
|---|---|---|---|
| `app_installed` | either | the first event after the install id is made | `already_installed`: true for someone who had Morse before it reported. Leave these out of "new people" |
| `app_opened` | shell | the desktop app starts | `at_login` |
| `app_updated` | shell | back from restarting into an update | (common only) |
| `window_opened` | shell | a page of the Morse window opened | `page` |
| `signed_in`, `signed_out` | service | the account | `method` (`email`, `google`, `github`) |
| `checkout_opened` | service | Stripe's page to pay opened | `kind` (`plan`, `pack`), `offer`, `price_usd` |
| `plan_page_opened` | service | Stripe's page for the plan opened | (common only) |
| `payment_received` | service | a payment in the ledger | `kind`, `offer`, `amount_usd`, `credits`, `first_payment` |
| `payment_refunded` | service | a refund in the ledger | `kind`, `offer`, `amount_usd`, `credits` |
| `overlay_opened` | service | the shortcut opened the overlay over an app (`session.open`) | `app_kind`, `app_hash`, `ok`, `resumed` (Morse picked up the session already open on that app), `web_ok`, `native_ok`, `ui_ok`, `saved_changes` (count), `error_category` when `ok` is false |
| `request_sent` | service | the person sent a request | `app_kind`, `app_hash`, `runner` and `model` (the settings), `turn` (1, 2… in the session), `attachments` (count), `has_preview`, `request_kind` (`src/telemetry/request-kind.js`), `request_length` |
| `run_finished` | service | a request's outcome is known | `app_kind`, `app_hash`, `outcome`, `runner`, `model`, `input_tokens`, `cached_tokens`, `output_tokens`, `credits`, `cost_usd`, `revenue_usd`, `margin_usd`, `billed`, `duration_ms`, `steps`, `tool_calls`, `turn`, `error_category` (failed only) |
| `change_kept` | service | Keep | `app_kind`, `app_hash`, `runner`, `model`, `web_parts`, `native_parts`, `ui_parts`, `backend_parts` |
| `change_undone` | service | Undo | `app_kind`, `app_hash`, `runner`, `model` |
| `feature_removed` | service | a kept change removed (`scope: change`) or a server feature removed in Settings (`scope: server_feature`) | `app_kind`, `app_hash` (change only), `scope`, `backend_features_removed` |
| `model_picked` | shell | a choice in the overlay's model menu | `model` |
| `credits_ran_out` | service | a run on Morse's models stopped for lack of credits | `app_kind`, `app_hash`, `runner`, `model` |
| `settings_changed` | service | one per setting that changed | `setting`; `value` only for `model`, `agent` and `telemetry` |
| `accessibility_asked` | shell | a wait for macOS's Accessibility permission ended (the overlay's card or the Morse window's Allow) | `from` (`overlay`, `window`); `ok` (it got turned on, rather than Not now, closing, or ten minutes passing) |
| `key_saved` | service | the person saved a key on the Keys page | `created` (new, not a replacement); `known_service` (a key for a service Morse lists). Never the key's name or value |
| `$exception` | either | a crash | `$exception_list` (scrubbed type, message, frames), `$exception_level` (`error`/`fatal`), `$exception_fingerprint`, `crash_kind` (`uncaught_exception`, `unhandled_rejection`), `process_type` (`service`, `main`), `error_category` |

`outcome` on `run_finished`:

| Outcome | Meaning |
|---|---|
| `kept` | the person pressed Keep |
| `undone` | the person pressed Undo |
| `failed` | the run ended in an error (`error_category` says which kind) |
| `cancelled` | the person stopped it, or closed the overlay while it worked |
| `no_change` | it finished without a change to keep (an answer, a question) |
| `revised` | the person asked for a change to the change on screen |
| `abandoned` | the overlay closed with the change on screen, no Keep or Undo |

`error_category`: `out_of_credits`, `cancelled`, `signed_out`, `agent_error`,
`model_service`, `step_limit`, `app_unreachable`, `permission`, `timeout`,
`stopped_early`, `invalid_request`, `busy`, `crash`, `other`. It's worked out
from the error; the message itself is never sent with a run.

### Money on `run_finished`

From `src/telemetry/cost.js`, with the prices in `src/agent/models.js`:

- `cost_usd`: what the provider charges Morse for the run's tokens (fresh
  input, cached input and output at the model's list price).
- `credits`: what the person was charged, as the ledger charged it, step by
  step (`src/billing/credits.js`).
- `revenue_usd`: `credits × CREDIT_USD` ($0.01).
- `margin_usd`: `revenue_usd − cost_usd`. About 60% of revenue (`MARGIN`),
  a little more because each step rounds up to a hundredth of a credit.
- `billed`: true for a run on one of Morse's models with a price (`runner:
  openai`, the only runner). A model with no price (GLM, not out yet) has its
  tokens counted and its money fields at 0.
- `cost_usd` is added up step by step at the checked prices
  (`src/agent/models.js`: cache reads and writes, and the long-context rate
  per request), not from the run's totals.

A run that fails after it was charged (out of credits, a step limit, a
provider error) still reports what it used.

### Crash reports

The service reports uncaught exceptions (then shuts down and restarts as
before) and unhandled rejections (logged as before). The shell reports its
uncaught exceptions (the shell ends and the host starts it again), its
unhandled rejections (still printed as a warning), and errors in its
handlers. `src/telemetry/scrub.js` builds `$exception_list` itself: frames in
the Morse tree keep their place in it (`src/service/sessions.js`), every other
path becomes `<path>`; messages lose paths, the home folder, the user name,
URLs, emails and anything key-shaped. A thrown value that isn't an Error is
sent as only that. They show up in PostHog's **Error tracking**, grouped by
`$exception_fingerprint`.

## Dashboards

`node infra/posthog/dashboards.mjs` makes or updates three dashboards in the
project, "Morse app", "Morse money" and "Morse website". Set `POSTHOG_PERSONAL_KEY`
to a personal API key for the project. Change a chart there, not in PostHog:
the next run puts it back.

## Insights

The project runs in UTC with person-on-events on, so `person_id` is on every
event. Paste these into **SQL** (HogQL) and save them as insights, or build
the trend versions in **Product analytics, Trends**. Money properties are
numbers; set their type to Numeric in **Data management, Properties** if
PostHog guessed otherwise.

### Daily cost vs credits charged

```sql
SELECT
  toDate(timestamp) AS day,
  round(sum(toFloat(properties.cost_usd)), 4)    AS cost_usd,
  round(sum(toFloat(properties.credits)), 2)     AS credits,
  round(sum(toFloat(properties.revenue_usd)), 4) AS revenue_usd,
  round(sum(toFloat(properties.margin_usd)), 4)  AS margin_usd
FROM events
WHERE event = 'run_finished'
  AND properties.runner = 'openai'
  AND timestamp >= now() - INTERVAL 30 DAY
GROUP BY day
ORDER BY day
```

As a trend: event `run_finished`, filter `runner = openai`, two series,
*Property value sum* of `cost_usd` and of `revenue_usd`, interval Day, chart
Line.

### Margin by model

```sql
SELECT
  properties.model AS model,
  count() AS runs,
  round(sum(toFloat(properties.revenue_usd)), 2) AS revenue_usd,
  round(sum(toFloat(properties.cost_usd)), 2)    AS cost_usd,
  round(sum(toFloat(properties.margin_usd)), 2)  AS margin_usd,
  round(sum(toFloat(properties.margin_usd)) / nullIf(sum(toFloat(properties.revenue_usd)), 0), 3) AS margin_share,
  round(avg(toFloat(properties.cost_usd)), 4)    AS cost_per_run
FROM events
WHERE event = 'run_finished'
  AND properties.runner = 'openai'
  AND timestamp >= now() - INTERVAL 30 DAY
GROUP BY model
ORDER BY revenue_usd DESC
```

As a trend: `run_finished`, filter `runner = openai`, *Property value sum* of
`margin_usd`, breakdown by `model`, chart Bar (total value).

### Runs, revenue and cost per person

```sql
SELECT
  person_id,
  count() AS runs,
  countIf(properties.outcome = 'kept')   AS kept,
  countIf(properties.outcome = 'failed') AS failed,
  round(sum(toFloat(properties.revenue_usd)), 2) AS revenue_usd,
  round(sum(toFloat(properties.cost_usd)), 2)    AS cost_usd,
  round(sum(toFloat(properties.margin_usd)), 2)  AS margin_usd,
  argMax(properties.runner, timestamp) AS last_runner
FROM events
WHERE event = 'run_finished'
  AND timestamp >= now() - INTERVAL 30 DAY
GROUP BY person_id
ORDER BY runs DESC
LIMIT 200
```

As a trend: `run_finished`, math *Count per user* (average and median), or
a Stickiness insight on `run_finished` for how many days a week people use it.

### Failure rate by app kind

```sql
SELECT
  properties.app_kind AS app_kind,
  count() AS runs,
  countIf(properties.outcome = 'failed') AS failed,
  round(countIf(properties.outcome = 'failed') / count(), 3) AS failure_rate,
  round(countIf(properties.outcome = 'kept') / count(), 3)   AS keep_rate,
  topK(3)(properties.error_category) AS top_errors
FROM events
WHERE event = 'run_finished'
  AND properties.outcome != 'cancelled'
  AND timestamp >= now() - INTERVAL 30 DAY
GROUP BY app_kind
ORDER BY runs DESC
```

The same grouped by `properties.app_hash` gives the apps that fail most,
without their names. Hash a known app's id with
`appHash({ id })` from `src/telemetry/schema.js` to find its row.

### Crashes

```sql
SELECT
  toDate(timestamp) AS day,
  properties.source AS source,
  properties.process_type AS process,
  properties.crash_kind AS kind,
  count() AS crashes,
  count(DISTINCT person_id) AS people,
  any(properties.morse_version) AS version
FROM events
WHERE event = '$exception'
  AND timestamp >= now() - INTERVAL 14 DAY
GROUP BY day, source, process, kind
ORDER BY day DESC, crashes DESC
```

Crash-free people per day, by version:

```sql
SELECT
  toDate(timestamp) AS day,
  properties.morse_version AS version,
  count(DISTINCT person_id) AS active,
  count(DISTINCT if(event = '$exception', person_id, NULL)) AS crashed,
  round(1 - crashed / active, 4) AS crash_free
FROM events
WHERE event IN ('app_opened', 'overlay_opened', '$exception')
  AND timestamp >= now() - INTERVAL 14 DAY
GROUP BY day, version
ORDER BY day DESC
```

For single crashes, their stacks and how many people each hits, use
**Error tracking**: it groups `$exception` by fingerprint.

### More worth a look

- Funnel: `overlay_opened` → `request_sent` → `run_finished` (outcome =
  kept), by `app_kind`.
- Trend of `credits_ran_out`, unique users, weekly: how many people would buy
  credits.
- `model_picked` breakdown by `model`: which models people choose.
- `settings_changed` where `setting = telemetry`: how often people turn
  sharing back on (turning it off is, by design, never sent).
