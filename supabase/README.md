# Morse accounts and payments (Supabase + Stripe)

Supabase holds the accounts, the credit ledger and three small functions.
Stripe takes the payments. Morse has no other server yet. Model calls still
go from the app to OpenAI.

```
migrations/…accounts_and_credits.sql   tables, row level security, spend_credits(), the sign-up grant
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
     STRIPE_PRICE_PACK_1000=price_... STRIPE_PRICE_PACK_2500=price_... \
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

Copy its signing secret, then `supabase secrets set STRIPE_WEBHOOK_SECRET=whsec_...`.
Try it with `stripe trigger checkout.session.completed` or a test-mode purchase.

## 5. Point the app at the project

The Morse service reads two settings from its environment:

```sh
SUPABASE_URL=https://<your-project-ref>.supabase.co
SUPABASE_ANON_KEY=eyJ...
```

The anon key is public by design: every copy of the app sends it, and row
level security decides what it can read. Without these two, Morse has no
account and keeps credits on the computer, as before.

## What it does

- A new account gets 100 starter credits once (the trigger on `auth.users`).
- A pack adds its credits once per Checkout Session. A plan adds its monthly
  credits once per paid invoice, so each month. Unused credits stay.
- Every grant carries its Stripe id, which is unique in the ledger: when
  Stripe sends an event twice, the second does nothing.
- A user reads only their own rows and can't add, change or delete any. The
  app spends only through `spend_credits()`, which refuses once the balance is
  at zero.
- Refunds aren't automatic. To take credits back, add a `refund` row with a
  negative amount in the SQL editor.

## Honest limits

The app works out what a model step cost and calls `spend_credits` with that
amount. A modified app could report less. Fixing that needs the model calls
to go through Morse's own server, which would count the tokens and charge
them itself. That server doesn't exist yet.
