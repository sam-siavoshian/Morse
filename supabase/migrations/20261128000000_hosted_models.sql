-- Morse's hosted models (cloud/): what the server needs from the accounts
-- database. Runs after 20261127000000_accounts_and_credits.sql (the billing
-- branch), which made profiles, credit_ledger and subscriptions.
--
--   profiles.suspended       an account Morse has stopped; the server checks it every step
--   credit_ledger.request_id one charge per model step, however often the step is retried
--   cloud_account_state()    what the server checks before a step (service role only)
--   charge_credits()         what the server charges after a step (service role only)
--
-- The server computes each step's cost from the token counts OpenAI sent it,
-- so the amount no longer comes from the app.

-- ---------------------------------------------------------------- columns

alter table public.profiles
  add column suspended boolean not null default false,
  add column suspended_reason text,
  add column suspended_at timestamptz;

-- step:<user id>:<run id>:<step>. UNIQUE: a retried step can't be charged twice.
alter table public.credit_ledger
  add column request_id text unique check (request_id is null or length(request_id) <= 200);

-- To suspend:   update public.profiles set suspended = true, suspended_reason = '…', suspended_at = now() where id = '<user id>';
-- To lift it:   update public.profiles set suspended = false where id = '<user id>';
-- Users read their own profile (and so see that they're suspended) but can't change it:
-- the billing migration revoked update on profiles from anon and authenticated.

-- ---------------------------------------------------------------- before a step

-- One call: does the account exist, its balance, whether it's suspended, when
-- it was made (new accounts get a lower daily limit), and whether it has ever
-- paid (accounts on free credits only get a lower daily limit).
create function public.cloud_account_state(p_user_id uuid)
returns json
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select json_build_object(
    'exists', p.id is not null,
    'balance', coalesce((select sum(l.amount) from public.credit_ledger l where l.user_id = p_user_id), 0),
    'suspended', coalesce(p.suspended, false),
    'created_at', p.created_at,
    'paid', exists (
      select 1 from public.credit_ledger l
      where l.user_id = p_user_id and l.kind in ('purchase', 'subscription') and l.amount > 0
    )
  )
  from (select 1) one
  left join public.profiles p on p.id = p_user_id
$$;
revoke all on function public.cloud_account_state(uuid) from public, anon, authenticated;
grant execute on function public.cloud_account_state(uuid) to service_role;

-- ---------------------------------------------------------------- after a step

-- Appends the step's charge, once per request_id. The step has already run
-- (and cost Morse money), so it is charged even if it takes the balance below
-- zero; the server refuses the next step. Returns the balance after it, what
-- was charged, and whether this request_id had been charged before.
create function public.charge_credits(
  p_user_id uuid, p_amount numeric, p_model text, p_usage jsonb, p_request_id text
)
returns json
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  bal numeric;
  earlier numeric;
begin
  if p_user_id is null then
    raise exception 'A user is needed.' using errcode = '22023';
  end if;
  if p_request_id is null or length(p_request_id) = 0 or length(p_request_id) > 200 then
    raise exception 'A step id is needed.' using errcode = '22023';
  end if;
  if p_amount is null or p_amount < 0 then
    raise exception 'The amount can''t be below zero.' using errcode = '22023';
  end if;
  if p_amount > 5000 then
    raise exception 'That amount is too large for one step.' using errcode = '22023';
  end if;
  if p_model is not null and length(p_model) > 100 then
    raise exception 'The model name is too long.' using errcode = '22023';
  end if;
  if p_usage is not null and (jsonb_typeof(p_usage) <> 'object' or pg_column_size(p_usage) > 4096) then
    raise exception 'usage must be a small JSON object.' using errcode = '22023';
  end if;

  -- The same lock spend_credits takes: one writer per user's ledger at a time.
  perform pg_advisory_xact_lock(hashtextextended('morse.credits:' || p_user_id::text, 0));

  select -l.amount into earlier from public.credit_ledger l where l.request_id = p_request_id;
  if found then
    select coalesce(sum(l.amount), 0) into bal from public.credit_ledger l where l.user_id = p_user_id;
    return json_build_object('balance', bal, 'charged', earlier, 'duplicate', true);
  end if;

  if round(p_amount, 2) > 0 then
    insert into public.credit_ledger (user_id, amount, kind, model, usage, request_id)
    values (p_user_id, -round(p_amount, 2), 'run', p_model, p_usage, p_request_id);
  end if;

  select coalesce(sum(l.amount), 0) into bal from public.credit_ledger l where l.user_id = p_user_id;
  return json_build_object('balance', bal, 'charged', round(p_amount, 2), 'duplicate', false);
end
$$;
revoke all on function public.charge_credits(uuid, numeric, text, jsonb, text) from public, anon, authenticated;
grant execute on function public.charge_credits(uuid, numeric, text, jsonb, text) to service_role;
