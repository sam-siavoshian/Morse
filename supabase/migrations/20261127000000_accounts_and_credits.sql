-- Morse accounts and credits: profiles, an append-only credit ledger, the
-- balance, subscriptions, and the one function the app calls to spend.
--
-- Who can write what:
--   the app (a signed-in user, role "authenticated")  reads its own rows; spends
--                                                      only through spend_credits()
--   the Stripe webhook (service role)                  grants purchases and plan credits
--   the sign-up trigger                                 grants the starter credits, once
-- Nobody can update or delete a ledger row through the API.

-- ---------------------------------------------------------------- tables

create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  email text,
  stripe_customer_id text unique,
  created_at timestamptz not null default now()
);

create table public.credit_ledger (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  amount numeric(12, 2) not null check (amount <> 0),           -- + adds credits, - spends them
  kind text not null check (kind in ('grant', 'purchase', 'subscription', 'run', 'refund')),
  model text,                                                     -- runs: which model
  usage jsonb,                                                    -- runs: the provider's token counts
  note text,
  -- The Stripe object a grant came from (Checkout Session, invoice), or
  -- 'starter:<user id>' for the starter credits. UNIQUE, so a retried
  -- webhook can't grant twice.
  stripe_ref text unique,
  created_at timestamptz not null default now(),
  check (kind <> 'run' or amount < 0),
  check (kind not in ('purchase', 'subscription') or stripe_ref is not null)
);
create index credit_ledger_user_created on public.credit_ledger (user_id, created_at desc);

create table public.subscriptions (
  id text primary key,                                            -- Stripe subscription id
  user_id uuid not null references auth.users (id) on delete cascade,
  status text not null,                                           -- Stripe's: active, past_due, canceled…
  plan text,                                                      -- a key from plans.js, or null for a price it doesn't know
  price_id text,
  current_period_end timestamptz,
  cancel_at_period_end boolean not null default false,
  event_at timestamptz,                                           -- the Stripe event this row is from (older ones are ignored)
  updated_at timestamptz not null default now()
);
create index subscriptions_user on public.subscriptions (user_id);

-- ---------------------------------------------------------------- row level security

alter table public.profiles enable row level security;
alter table public.credit_ledger enable row level security;
alter table public.subscriptions enable row level security;

create policy "read own profile" on public.profiles for select to authenticated using (id = auth.uid());
create policy "read own ledger" on public.credit_ledger for select to authenticated using (user_id = auth.uid());
create policy "read own subscriptions" on public.subscriptions for select to authenticated using (user_id = auth.uid());
-- No insert, update or delete policy: with RLS on, the API refuses them for
-- anon and authenticated. The grants below say the same a second way.
revoke insert, update, delete, truncate on public.profiles, public.credit_ledger, public.subscriptions from anon, authenticated;
revoke all on public.profiles, public.credit_ledger, public.subscriptions from anon;

-- ---------------------------------------------------------------- the balance

-- security_invoker: the view runs as the caller, so RLS shows each user only
-- their own total.
create view public.credit_balances with (security_invoker = true) as
  select user_id,
         coalesce(sum(amount), 0)::numeric(12, 2) as balance,
         coalesce(-sum(amount) filter (where kind = 'run'), 0)::numeric(12, 2) as spent
  from public.credit_ledger
  group by user_id;
revoke all on public.credit_balances from anon;
grant select on public.credit_balances to authenticated;

-- What the app shows in one call: balance, spent, and the plan.
create function public.account_summary()
returns json
language sql
stable
security invoker
set search_path = public, pg_temp
as $$
  select json_build_object(
    'balance', coalesce((select balance from public.credit_balances where user_id = auth.uid()), 0),
    'spent', coalesce((select spent from public.credit_balances where user_id = auth.uid()), 0),
    'plan', s.plan,
    'status', s.status,
    'current_period_end', s.current_period_end,
    'cancel_at_period_end', s.cancel_at_period_end
  )
  from (select 1) one
  left join lateral (
    select plan, status, current_period_end, cancel_at_period_end
    from public.subscriptions
    where user_id = auth.uid()
    order by (status in ('active', 'trialing', 'past_due')) desc, current_period_end desc nulls last
    limit 1
  ) s on true
$$;
revoke all on function public.account_summary() from public, anon;
grant execute on function public.account_summary() to authenticated;

-- ---------------------------------------------------------------- spending

-- The app calls this after each model step with what the step cost. One
-- transaction: lock this user's ledger, check the balance is above zero,
-- append the negative row. A step that started with credits left may take the
-- balance below zero (the same as the app's local ledger); the next one is
-- refused. Returns the balance after the charge.
--
-- The amount is what the app computed. A modified app could report less: see
-- docs/models-and-credits.md, "Honest limits".
create function public.spend_credits(amount numeric, model text default null, usage jsonb default null)
returns numeric
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  uid uuid := auth.uid();
  bal numeric;
begin
  if uid is null then
    raise exception 'Sign in to use credits.' using errcode = '28000';
  end if;
  if spend_credits.amount is null or spend_credits.amount <= 0 then
    raise exception 'The amount must be above zero.' using errcode = '22023';
  end if;
  -- No single model step costs anywhere near this; a bigger number is a bug or abuse.
  if spend_credits.amount > 5000 then
    raise exception 'That amount is too large for one step.' using errcode = '22023';
  end if;
  if spend_credits.model is not null and length(spend_credits.model) > 100 then
    raise exception 'The model name is too long.' using errcode = '22023';
  end if;
  if spend_credits.usage is not null and (jsonb_typeof(spend_credits.usage) <> 'object' or pg_column_size(spend_credits.usage) > 4096) then
    raise exception 'usage must be a small JSON object.' using errcode = '22023';
  end if;

  -- One spender at a time per user, so two steps can't both pass the check.
  perform pg_advisory_xact_lock(hashtextextended('morse.credits:' || uid::text, 0));

  select coalesce(sum(l.amount), 0) into bal from public.credit_ledger l where l.user_id = uid;
  if bal <= 0 then
    raise exception 'out_of_credits' using errcode = 'P0001', hint = 'You''re out of credits.';
  end if;

  insert into public.credit_ledger (user_id, amount, kind, model, usage)
  values (uid, -round(spend_credits.amount, 2), 'run', spend_credits.model, spend_credits.usage);

  return bal - round(spend_credits.amount, 2);
end
$$;
revoke all on function public.spend_credits(numeric, text, jsonb) from public, anon;
grant execute on function public.spend_credits(numeric, text, jsonb) to authenticated;

-- ---------------------------------------------------------------- new accounts

-- When Supabase Auth creates a user: a profile, and the starter credits, once
-- (stripe_ref 'starter:<id>' is unique). 100 = STARTER_CREDITS in src/billing/plans.js.
create function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  insert into public.profiles (id, email) values (new.id, new.email)
  on conflict (id) do nothing;
  insert into public.credit_ledger (user_id, amount, kind, note, stripe_ref)
  values (new.id, 100, 'grant', 'Starter credits', 'starter:' || new.id::text)
  on conflict (stripe_ref) do nothing;
  return new;
end
$$;
revoke all on function public.handle_new_user() from public, anon, authenticated;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();
