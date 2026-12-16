# Morse accounts and payments (Supabase + Stripe)

Supabase holds the accounts, the credit ledger and three small functions.
Stripe takes the payments. Morse's server (`cloud/`) runs the model calls for
signed-in people and charges each step to this ledger (`charge_credits`).

```
migrations/…accounts_and_credits.sql   tables, row level security, spend_credits(), the sign-up grant
migrations/…abuse_controls.sql         free credits once per confirmed inbox, payment page limits
migrations/…hosted_models.sql          what Morse's server (cloud/) reads and charges
migrations/…starter_credits_250.sql    the sign-up grant: 250 credits
migrations/…billing_review.sql         payments to review; refunds tied to the grant they take from
functions/create-checkout              the app asks for a Stripe Checkout page (a plan or a pack)
functions/stripe-webhook               Stripe says what was paid; credits go in the ledger
functions/billing-portal               Stripe's page to change or cancel a plan
functions/_shared/billing-core.js      what each Stripe event does (plain JS, tested in Node)
functions/_shared/plans.js             a copy of src/billing/plans.js (a test keeps them the same)
```

## 1. Make the project

1. Create a project at supabase.com. Note its URL and its anon key
   (Project settings, API).
2. Install the Supabase CLI, then from the repo root:

   ```sh
   supabase login
   supabase link --project-ref <your-project-ref>
   supabase db push            # runs supabase/migrations
   ```

3. Sign-in sends a 6-digit code. In Authentication, Emails, edit the
   **Magic link** and **Confirm signup** templates so they show the code:
   `Your Morse code is {{ .Token }}`. Set a real SMTP sender before launch;
   Supabase's built-in one sends only a few emails an hour.

## 2. Set up Stripe

1. In Stripe, make a Product for each plan and pack in `src/billing/plans.js`,
   each with one Price: monthly recurring for a plan, one-off for a pack.
   Each Price must cost exactly what plans.js says (Starter $10, Pro $30,
   packs $10 and $25, in USD). A payment at any other amount grants nothing
   and goes to `billing_review` (see "Payments to review").
2. Turn on the Customer portal (Settings, Billing, Customer portal) and let it
   cancel and switch plans. Set "Proration behavior" to prorate and charge
   at once ("Always invoice"), so a plan change is paid when it is made and
   the new plan's credits for the rest of the month come with it.
3. Turn on Stripe Tax (Tax, Get started: add your business address and where
   you're registered to collect). Checkout asks for tax with
   `automatic_tax`, so **without Stripe Tax on, every checkout fails**.
4. Settings, Public details: set "Terms of service" to the URL of
   `docs/legal/terms.md` as published (e.g. https://trymorse.xyz/terms).
   Checkout asks people to accept it (`consent_collection`), so **without that
   URL, every checkout fails**.
5. Give the functions their secrets:

   ```sh
   supabase secrets set \
     STRIPE_SECRET_KEY=sk_live_... \
     STRIPE_PRICE_STARTER=price_... STRIPE_PRICE_PRO=price_... \
     STRIPE_PRICE_PACK_1000=price_... STRIPE_PRICE_PACK_2600=price_... \
     MORSE_RETURN_URL=https://trymorse.xyz/
   ```

   `MORSE_RETURN_URL` is where Stripe sends people after paying (optional).
   `SUPABASE_URL`, `SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY` are set
   by Supabase. The service role key never leaves the functions.

## 3. Deploy the functions

```sh
supabase functions deploy create-checkout
supabase functions deploy billing-portal
supabase functions deploy stripe-webhook --no-verify-jwt
```

## 4. Point Stripe at the webhook

In Stripe, Developers, Webhooks, add an endpoint:
`https://<your-project-ref>.supabase.co/functions/v1/stripe-webhook`, sending

- `checkout.session.completed`, `checkout.session.async_payment_succeeded`
- `invoice.paid`
- `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`
- `refund.created`, `refund.updated`, `charge.dispute.created`, `charge.dispute.funds_reinstated`

Copy its signing secret, then `supabase secrets set STRIPE_WEBHOOK_SECRET=whsec_...`.
Try it with `stripe trigger checkout.session.completed` or a test-mode purchase.

## 5. Turn on the abuse controls

Free credits and the payment page are what people will try to misuse. The
migration `…_abuse_controls.sql` does the database side. Set these by hand:

**Supabase dashboard**

1. Authentication, Rate Limits: emails sent 60 an hour (needs your own SMTP
   sender), sign-ups and sign-ins 20 per 5 minutes per IP, code checks 20 per
   5 minutes per IP, session refreshes 150 per 5 minutes per IP. The same
   numbers are in `config.toml` for local runs.
2. Authentication, Providers, Email: keep "Confirm email" on, code length 6,
   and at least 60 seconds between codes to one address.
3. Authentication, Hooks (where your plan offers it): add a **Before User Created** hook of type
   Postgres, function `public.hook_before_user_created`. It refuses throwaway
   email domains before an account or an email exists.
4. Authentication, Attack Protection: turn on CAPTCHA (Cloudflare Turnstile)
   once the app can show it; until then the IP limits above are the guard.
5. Keep `abuse_settings` sensible: `starter_grants_per_hour` (200) is a circuit
   breaker. Past it, new accounts' starter credits are held. Look at
   `starter_grants` where `status = 'held'`, and give one with
   `select public.release_starter_grant('<email key>')`.

**Stripe dashboard**

1. Radar, Rules: keep "Block if CVC verification fails" and "Block if postal
   code verification fails" on; add "Request 3D Secure if :risk_level: =
   'elevated'" and "Block if :risk_level: = 'highest'". With Radar for Fraud
   Teams, add a velocity rule that blocks a card or customer after a few
   declines in an hour.
2. Radar, Settings: turn on card testing protection (on by default with
   Radar). Lower the block threshold if you see many declines.
3. Payments, Payment methods, Cards: leave 3D Secure on "Automatic", so the
   card's bank can ask for it.
4. Settings, Checkout: turn on "Limit customers to one subscription". (The
   app also refuses a second plan checkout while one is live, and sends the
   person to Manage plan instead.)
5. Developers, Webhooks: send the refund and dispute events listed in step 4,
   so a refund or chargeback takes the credits back.

## 6. Point the app at the project

The Morse service reads two settings from its environment:

```sh
SUPABASE_URL=https://<your-project-ref>.supabase.co
SUPABASE_ANON_KEY=eyJ...
```

The anon key is public by design: every copy of the app sends it, and row
level security decides what it can read. Without these two, Morse has no
account and keeps credits on the computer, as before.

## Test it on this computer first (Stripe test mode, local Supabase)

Everything below uses Morse's own Stripe account (not another business's)
in **test mode**, and a Supabase that runs in Docker on this computer. No real
money moves. Needs Docker Desktop running, the Supabase CLI and the Stripe CLI.

1. **Supabase in Docker.** From the repository root:

   ```sh
   supabase start            # applies supabase/migrations; prints the API URL, anon key and service_role key
   supabase db reset         # later, to start again from empty with every migration
   ```

   Sign-in codes don't leave the computer: read them in Mailpit at
   http://127.0.0.1:54324.

2. **Stripe, test mode.** In Morse's Stripe account, switch to test mode.
   Sign the CLI in to that account (`stripe login`, pick Morse's account in
   the browser), or pass `--api-key sk_test_...` to each command below. Then
   make the four prices, at exactly the plans.js amounts:

   ```sh
   stripe prices create --currency usd --unit-amount 1000 -d "recurring[interval]=month" -d "product_data[name]=Morse Starter"
   stripe prices create --currency usd --unit-amount 3000 -d "recurring[interval]=month" -d "product_data[name]=Morse Pro"
   stripe prices create --currency usd --unit-amount 1000 -d "product_data[name]=Morse 1,000 credits"
   stripe prices create --currency usd --unit-amount 2500 -d "product_data[name]=Morse 2,600 credits"
   ```

   Each prints an `id` (`price_...`). Give each of the four products a tax
   code, or Stripe Tax can't price them (`txcd_10000000` is "electronically
   supplied services"; check it fits before going live):

   ```sh
   stripe products update prod_... -d tax_code=txcd_10000000   # once per product
   ```

   Then, in the test-mode dashboard, before the first checkout:
   - **Settings, Managed Payments: off.** New Stripe accounts have it on, and
     it doesn't work with the API version the functions pin
     (`2025-02-24.acacia`): every checkout fails with a 500.
   - **Settings, Tax:** add the head office address and turn Stripe Tax on.
     Without it: "You must have a valid head office address to enable
     automatic tax calculation".
   - **Settings, Public details:** the terms of service URL. Without it
     checkout refuses `consent_collection`.
   - **Settings, Billing, Customer portal:** on, with plan switching between
     Starter and Pro, prorated and invoiced at once, and one subscription per
     customer.

3. **The webhook, forwarded to this computer.** In its own terminal:

   ```sh
   stripe listen --forward-to http://127.0.0.1:54321/functions/v1/stripe-webhook \
     --events checkout.session.completed,checkout.session.async_payment_succeeded,invoice.paid,customer.subscription.created,customer.subscription.updated,customer.subscription.deleted,refund.created,refund.updated,charge.dispute.created,charge.dispute.funds_reinstated
   ```

   It prints a signing secret (`whsec_...`) for this session. Each event it
   passes on shows as a `<-- [200] POST` line. If a payment goes through and
   no line appears, the CLI lost its connection ("Session expired"): stop it,
   start it again (the secret stays the same) and send the event again with
   `stripe events resend evt_...`.

4. **The functions' secrets**, in `supabase/functions/.env.local` (git
   ignores it):

   ```sh
   STRIPE_SECRET_KEY=sk_test_...
   STRIPE_WEBHOOK_SECRET=whsec_...        # from stripe listen
   STRIPE_PRICE_STARTER=price_...
   STRIPE_PRICE_PRO=price_...
   STRIPE_PRICE_PACK_1000=price_...
   STRIPE_PRICE_PACK_2600=price_...
   MORSE_RETURN_URL=https://trymorse.xyz   # after paying: <this>/paid
   ```

   Then serve them:

   ```sh
   supabase functions serve --no-verify-jwt --env-file supabase/functions/.env.local
   ```

   `--no-verify-jwt` is for this computer only. The local gateway rejects
   signed-in users' tokens ("Invalid JWT") with the new signing keys.
   `create-checkout` and `billing-portal` still check the token with Supabase
   Auth themselves and answer 401 without a good one. When deployed, the
   gateway check stays on for every function but the webhook (`config.toml`).

5. **Point Morse at it**, then start Morse from that terminal:

   ```sh
   SUPABASE_URL=http://127.0.0.1:54321
   SUPABASE_ANON_KEY=<the anon key supabase start printed>
   ```

6. **Try it.** Sign in (the code is in Mailpit), buy a pack and a plan with
   the test card `4242 4242 4242 4242`, any future date and any CVC, and see
   the credits in the Account page. Then try the rest:
   - a plan change in Manage plan (credits for the new plan's share only);
   - a second plan checkout (refused, sent to Manage plan);
   - a refund: `stripe refunds create --charge ch_... --amount 500` (credits
     taken back in proportion);
   - a payment Morse can't match: buy Pro on a customer with a test clock,
     remove `STRIPE_PRICE_PRO` from `.env.local` and restart `functions
     serve`, then advance the clock a month. The next invoice is paid, lands
     in `billing_review`, and grants nothing. (`stripe trigger invoice.paid`
     makes its own price, so it shows the same.)

   Look at the ledger in Studio (http://127.0.0.1:54323), table
   `credit_ledger`, and at `billing_review`.

   On the checkout page, pick **Card** first (the card fields stay hidden
   until then). Untick "Save my information" or Link asks for a phone number.

7. **What each check should show.** This is the run from 2026-12-15, one
   buyer, in order. Read the ledger with:

   ```sh
   psql postgresql://postgres:postgres@127.0.0.1:54322/postgres -c \
     "select amount, kind, note, stripe_ref from credit_ledger where user_id = '<id>' order by id"
   ```

   | Step | Ledger | Balance |
   | --- | --- | --- |
   | Sign in by email code | `+250 grant`, `starter:<user id>` | 250 |
   | Buy the 1,000 pack | `+1000 purchase`, the `cs_test_...` session | 1,250 |
   | `stripe events resend` the checkout event | no new row | 1,250 |
   | Buy Starter | `+1000 subscription`, the `in_...` invoice | 2,250 |
   | Resend `invoice.paid` | no new row | 2,250 |
   | Second plan checkout | 409 `{"portal": true}`, nothing charged | 2,250 |
   | Refund $4 of the pack | `-400 refund`, `refund:re_...` | 1,850 |
   | Refund the other $6 | `-600 refund` (1,000 back in all) | 1,250 |
   | Resend `refund.created` | no new row | 1,250 |
   | Spend: two 800-credit steps, then a third | 450, then -350, then `out_of_credits` | -350 |
   | Starter to Pro (`proration_behavior=always_invoice`) | invoice $30 - $10 = $20 paid, `+2200 subscription` (Pro plan, change) | 1,850 |

   A step is refused only once the balance is at zero or below, so the last
   step that runs can take it under zero (by at most one step's cost).

## What it does

- A new account gets 250 starter credits once its email is confirmed, and
  only once per inbox: `a.b+x@gmail.com` and `ab@gmail.com` are one inbox, and
  deleting the account and making it again gives nothing. Throwaway email
  domains get none.
- A pack adds its credits once per Checkout Session. A plan adds its monthly
  credits once per paid invoice, so each month. A plan change adds credits
  for what was paid for the new plan only, at its rate: $20 of Pro is 2,200
  credits. Credits don't expire; the ledger is one balance.
- Every grant carries its Stripe id, which is unique in the ledger: when
  Stripe sends an event twice, the second does nothing.
- A user reads only their own rows and can't add, change or delete any. The
  app spends only through `spend_credits()`, which refuses once the balance is
  at zero.
- A refund or a chargeback takes back the same share of the credits that
  payment granted (half the money back, half the credits), once each, and
  never more than the payment granted, however many partial refunds there
  are. A refund that fails, or a won dispute, gives them back. The balance
  can go below zero; spending stops until it is above zero again.
- One person can open at most 10 payment pages an hour, 30 a day, and only
  with a confirmed email.

## Payments to review

A payment the webhook can't match grants nothing and is kept in the
`billing_review` table instead of being lost: a price that isn't in plans.js
(or a missing `STRIPE_PRICE_*` secret), an amount or currency that isn't the
plan's or pack's (a coupon, a price changed in Stripe but not in plans.js), a
billing reason it doesn't expect, or money going back on a charge that
granted nothing. The webhook answers Stripe 200 (so it doesn't retry for
three days) and logs `stripe-webhook REVIEW` as an error.

To see them: Table Editor, `billing_review`, or in the SQL editor

```sql
select created_at, event_type, object_id, customer, user_id, amount_cents, currency, reason
from public.billing_review where resolved_at is null order by created_at desc;
```

To settle one, grant or take credits by hand with a unique `stripe_ref`, then
mark it done:

```sql
insert into public.credit_ledger (user_id, amount, kind, note, stripe_ref)
values ('<user id>', 1000, 'purchase', 'Settled by hand', 'manual:<object id>');
update public.billing_review set resolved_at = now(), resolution = 'granted 1000 by hand' where object_id = '<object id>';
```

Add a log alert on `stripe-webhook REVIEW` (Logs, Edge Functions) so you hear
about one the day it happens. Only the service role can read or write this
table.

## Honest limits

Signed in, model calls go through Morse's server (`cloud/`), which counts the
tokens and charges each step itself with `charge_credits` (service role only,
once per step). `spend_credits`, which the app calls with its own figure, is
still there for the developer runner (`OPENAI_API_KEY` on the computer); a
modified app could report less through it. Revoke `spend_credits` from
`authenticated` once every signed-in run goes through the server.
