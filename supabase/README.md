# Morse accounts and payments (Supabase + Stripe)

Supabase holds the accounts, the credit ledger and three small functions.
Stripe takes the payments. Morse has no other server yet. Model calls still
go from the app to OpenAI.

```
migrations/…accounts_and_credits.sql   tables, row level security, spend_credits(), the sign-up grant
migrations/…abuse_controls.sql         free credits once per confirmed inbox, payment page limits
migrations/…hosted_models.sql          what Morse's server (cloud/) reads and charges
migrations/…starter_credits_250.sql    the sign-up grant: 250 credits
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
   The prices and credit amounts in plans.js are placeholders: change them
   there first, then copy the file to `supabase/functions/_shared/plans.js`.
2. Turn on the Customer portal (Settings, Billing, Customer portal) and let it
   cancel and switch plans.
3. Give the functions their secrets:

   ```sh
   supabase secrets set \
     STRIPE_SECRET_KEY=sk_live_... \
     STRIPE_PRICE_STARTER=price_... STRIPE_PRICE_PRO=price_... \
     STRIPE_PRICE_PACK_1000=price_... STRIPE_PRICE_PACK_2600=price_... \
     MORSE_RETURN_URL=https://getmorse.vercel.app/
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
4. Settings, Checkout: turn on "Limit customers to one subscription".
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

## What it does

- A new account gets 250 starter credits once its email is confirmed, and
  only once per inbox: `a.b+x@gmail.com` and `ab@gmail.com` are one inbox, and
  deleting the account and making it again gives nothing. Throwaway email
  domains get none.
- A pack adds its credits once per Checkout Session. A plan adds its monthly
  credits once per paid invoice, so each month. The rule is that unused plan
  credits carry over one month, up to a month's worth, and pack credits never
  expire; the cap is not enforced yet (docs/pricing.md), so unused credits stay.
- Every grant carries its Stripe id, which is unique in the ledger: when
  Stripe sends an event twice, the second does nothing.
- A user reads only their own rows and can't add, change or delete any. The
  app spends only through `spend_credits()`, which refuses once the balance is
  at zero.
- A refund or a chargeback takes the credits back (once each). A won dispute
  gives them back. The balance can go below zero; spending stops until it is
  above zero again.
- One person can open at most 10 payment pages an hour, 30 a day, and only
  with a confirmed email.

## Honest limits

The app works out what a model step cost and calls `spend_credits` with that
amount. A modified app could report less. Fixing that needs the model calls
to go through Morse's own server, which would count the tokens and charge
them itself. That server doesn't exist yet.
