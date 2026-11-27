-- Starter credits: 250 for a new account, up from 100 (the owner's prices,
-- src/billing/plans.js STARTER_CREDITS). Applied migrations aren't edited:
-- this one replaces the two functions that grant them, from
-- 20261128000000_abuse_controls.sql, with the same checks and the new amount.
-- Accounts that already got 100 keep them.

create or replace function public.starter_credit_amount()
returns numeric
language sql
immutable
as $$ select 250::numeric $$;

create or replace function public.grant_starter_credits(uid uuid, email text)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  k text := public.email_key(email);
  cap integer;
  recent integer;
begin
  if k is null then return 'no email'; end if;
  -- One grant decision at a time, so the hourly count and the per-inbox check hold.
  perform pg_advisory_xact_lock(hashtextextended('morse.starter-grants', 0));
  if exists (select 1 from public.starter_grants g where g.email_key = k) then return 'already'; end if;

  if public.is_disposable_email(email) then
    insert into public.starter_grants (email_key, user_id, status, reason) values (k, uid, 'held', 'throwaway email domain');
    return 'held';
  end if;

  select starter_grants_per_hour into cap from public.abuse_settings where id;
  select count(*) into recent from public.starter_grants g where g.status = 'granted' and g.created_at > now() - interval '1 hour';
  if recent >= coalesce(cap, 200) then
    insert into public.starter_grants (email_key, user_id, status, reason) values (k, uid, 'held', 'more sign-ups than usual this hour');
    return 'held';
  end if;

  insert into public.credit_ledger (user_id, amount, kind, note, stripe_ref)
  values (uid, public.starter_credit_amount(), 'grant', 'Starter credits', 'starter:' || uid::text)
  on conflict (stripe_ref) do nothing;
  insert into public.starter_grants (email_key, user_id, status) values (k, uid, 'granted');
  return 'granted';
end
$$;

create or replace function public.release_starter_grant(key text)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  g record;
begin
  select * into g from public.starter_grants where email_key = key and status = 'held' for update;
  if not found then return 'nothing held for that email'; end if;
  if not exists (select 1 from auth.users u where u.id = g.user_id) then return 'that account is gone'; end if;
  insert into public.credit_ledger (user_id, amount, kind, note, stripe_ref)
  values (g.user_id, public.starter_credit_amount(), 'grant', 'Starter credits', 'starter:' || g.user_id::text)
  on conflict (stripe_ref) do nothing;
  update public.starter_grants set status = 'granted', reason = coalesce(reason, '') || ' (released)' where email_key = key;
  return 'granted';
end
$$;

revoke all on function public.starter_credit_amount() from public, anon, authenticated;
