-- Payments Morse couldn't match, and refunds tied to the grant they take from.
--
-- billing_review: a paid Stripe event the webhook couldn't turn into credits
-- (an unknown price, an amount or currency that isn't the plan's or pack's, a
-- billing reason it doesn't expect, money going back on a charge with no
-- grant). Nothing is granted for it; the owner settles each one by hand
-- (supabase/README.md, "Payments to review"). Service role only.
--
-- credit_ledger.grant_ref: on a refund or dispute row, the stripe_ref of the
-- grant (Checkout Session or invoice) it takes credits back from, so partial
-- refunds add up and never take back more than was granted.

alter table public.credit_ledger add column grant_ref text;
create index credit_ledger_grant_ref on public.credit_ledger (grant_ref) where grant_ref is not null;

create table public.billing_review (
  id bigint generated always as identity primary key,
  stripe_ref text not null unique,                 -- '<event type>:<object id>': one row per event, however often Stripe sends it
  event_id text,
  event_type text not null,
  object_id text,
  customer text,                                   -- Stripe customer id
  user_id uuid references auth.users (id) on delete set null,
  amount_cents bigint,
  currency text,
  reason text not null,
  created_at timestamptz not null default now(),
  resolved_at timestamptz,                         -- the owner sets these when it is settled
  resolution text
);
create index billing_review_open on public.billing_review (created_at desc) where resolved_at is null;

-- Nobody but the service role (the webhook, the owner's dashboard) reads or writes it.
alter table public.billing_review enable row level security;
revoke all on public.billing_review from anon, authenticated;
