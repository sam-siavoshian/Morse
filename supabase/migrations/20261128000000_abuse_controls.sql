-- Abuse controls for accounts and credits. Runs after
-- 20261127000000_accounts_and_credits.sql (the billing branch).
--
-- Free credits are the main thing people will try to farm. Before this
-- migration the 100 starter credits were granted the moment Supabase Auth
-- created a user, which happens when a sign-in code is *requested*, and once
-- per user id, so:
--   - every alias of one inbox (a+1@gmail.com, a.b@gmail.com, A@Gmail.com)
--     got its own 100 credits;
--   - deleting the account and signing up again with the same email got 100
--     more (a new user id makes a new 'starter:<id>' reference);
--   - throwaway inboxes (mailinator and the like) gave unlimited accounts.
--
-- Now:
--   1. Starter credits are granted when the email is confirmed (the person
--      typed the code), not when a code is requested.
--   2. Once per inbox, ever: the email is reduced to one key (lowercased, +tag
--      dropped, Gmail dots dropped) and recorded in starter_grants, which has
--      no foreign key, so deleting the account does not forget it.
--   3. Throwaway email domains get no starter credits (the grant is held for
--      review), and can be refused at sign-up with the Before User Created
--      hook below (turn it on in the dashboard: Authentication, Hooks).
--   4. A circuit breaker: past abuse_settings.starter_grants_per_hour grants
--      in an hour, further grants are held, not given, until someone looks.
--   5. Opening Stripe Checkout pages is limited per user (the create-checkout
--      function calls note_checkout_attempt), which slows card testing.
-- Every new table has row level security on and nothing granted to anon or
-- authenticated: only the service role and these functions touch them.

-- ---------------------------------------------------------------- settings

create table public.abuse_settings (
  id boolean primary key default true check (id),
  starter_grants_per_hour integer not null default 200 check (starter_grants_per_hour >= 0),
  checkouts_per_user_per_hour integer not null default 10 check (checkouts_per_user_per_hour >= 0),
  checkouts_per_user_per_day integer not null default 30 check (checkouts_per_user_per_day >= 0)
);
insert into public.abuse_settings default values;

-- ---------------------------------------------------------------- one inbox, one key

-- 'A.B+morse@GoogleMail.com' -> 'ab@gmail.com'. Null for something that
-- isn't an email address.
create function public.email_key(email text)
returns text
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  e text := lower(trim(coalesce(email, '')));
  local text;
  domain text;
begin
  if e !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then return null; end if;
  local := split_part(e, '@', 1);
  domain := split_part(e, '@', 2);
  local := split_part(local, '+', 1);
  if domain in ('gmail.com', 'googlemail.com') then
    local := replace(local, '.', '');
    domain := 'gmail.com';
  end if;
  if local = '' then return null; end if;
  return local || '@' || domain;
end
$$;

-- ---------------------------------------------------------------- throwaway domains

create table public.disposable_email_domains (domain text primary key check (domain = lower(domain)));
-- A starting list of the common ones. Add more with plain inserts; a
-- maintained list (github.com/disposable-email-domains) can be loaded the same way.
insert into public.disposable_email_domains (domain) values
  ('mailinator.com'), ('guerrillamail.com'), ('guerrillamail.net'), ('guerrillamail.org'), ('guerrillamailblock.com'),
  ('sharklasers.com'), ('grr.la'), ('10minutemail.com'), ('10minutemail.net'), ('tempmail.com'), ('temp-mail.org'),
  ('temp-mail.io'), ('tempmailo.com'), ('throwawaymail.com'), ('yopmail.com'), ('yopmail.net'), ('trashmail.com'),
  ('trashmail.de'), ('getnada.com'), ('nada.email'), ('dispostable.com'), ('maildrop.cc'), ('mailnesia.com'),
  ('mintemail.com'), ('mohmal.com'), ('fakeinbox.com'), ('emailondeck.com'), ('spamgourmet.com'), ('mailcatch.com'),
  ('moakt.com'), ('tempr.email'), ('discard.email'), ('burnermail.io'), ('33mail.com'), ('mail.tm'), ('mail.gw'),
  ('inboxkitten.com'), ('tmpmail.org'), ('tmpmail.net'), ('emailfake.com'), ('fakemail.net'), ('spam4.me'),
  ('mytemp.email'), ('tempinbox.com'), ('mailpoof.com'), ('linshiyouxiang.net'), ('1secmail.com'), ('1secmail.org'),
  ('1secmail.net'), ('byom.de'), ('harakirimail.com'), ('incognitomail.org'), ('jetable.org'), ('mailforspam.com')
on conflict do nothing;

-- Is this email's domain, or a domain it sits under, a throwaway one?
create function public.is_disposable_email(email text)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1 from public.disposable_email_domains d
    where lower(split_part(trim(coalesce(email, '')), '@', 2)) = d.domain
       or lower(split_part(trim(coalesce(email, '')), '@', 2)) like '%.' || d.domain
  )
$$;

-- ---------------------------------------------------------------- starter credits, once per inbox

create table public.starter_grants (
  email_key text primary key,
  user_id uuid not null,                 -- no foreign key: deleting the account doesn't forget the inbox
  status text not null check (status in ('granted', 'held')),
  reason text,
  created_at timestamptz not null default now()
);
create index starter_grants_recent on public.starter_grants (created_at desc) where status = 'granted';

-- Grant the starter credits to this user if their inbox never had them.
-- Returns 'granted', 'already', 'held' or 'no email'. Called by the
-- confirmation trigger; the service role may call it to retry.
create function public.grant_starter_credits(uid uuid, email text)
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
  values (uid, 100, 'grant', 'Starter credits', 'starter:' || uid::text)
  on conflict (stripe_ref) do nothing;
  insert into public.starter_grants (email_key, user_id, status) values (k, uid, 'granted');
  return 'granted';
end
$$;

-- For the owner, from the SQL editor: give a held grant after a look.
create function public.release_starter_grant(key text)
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
  values (g.user_id, 100, 'grant', 'Starter credits', 'starter:' || g.user_id::text)
  on conflict (stripe_ref) do nothing;
  update public.starter_grants set status = 'granted', reason = coalesce(reason, '') || ' (released)' where email_key = key;
  return 'granted';
end
$$;

-- A new user gets a profile; credits wait for a confirmed email.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  insert into public.profiles (id, email) values (new.id, new.email)
  on conflict (id) do nothing;
  if new.email_confirmed_at is not null then
    perform public.grant_starter_credits(new.id, new.email);
  end if;
  return new;
end
$$;

-- The person typed the code: now the starter credits.
create function public.handle_user_confirmed()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if old.email_confirmed_at is null and new.email_confirmed_at is not null then
    perform public.grant_starter_credits(new.id, new.email);
  end if;
  return new;
end
$$;

create trigger on_auth_user_confirmed
  after update of email_confirmed_at on auth.users
  for each row execute function public.handle_user_confirmed();

-- ---------------------------------------------------------------- refusing throwaway inboxes at sign-up

-- Supabase Auth's "Before User Created" hook (Authentication, Hooks, choose
-- this Postgres function). An error here means no account and no email sent.
create function public.hook_before_user_created(event jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  if public.is_disposable_email(event -> 'user' ->> 'email') then
    return jsonb_build_object('error', jsonb_build_object('http_code', 403, 'message', 'Use a permanent email address to make a Morse account.'));
  end if;
  return '{}'::jsonb;
end
$$;

-- ---------------------------------------------------------------- checkout pages, per user

create table public.checkout_attempts (
  id bigint generated always as identity primary key,
  user_id uuid not null,
  created_at timestamptz not null default now()
);
create index checkout_attempts_user_recent on public.checkout_attempts (user_id, created_at desc);

-- The create-checkout function calls this (as the service role) before it
-- asks Stripe for a page. Raises 'email_not_confirmed' or
-- 'too_many_checkouts' (P0001); otherwise records the attempt.
create function public.note_checkout_attempt(uid uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  per_hour integer;
  per_day integer;
begin
  if uid is null or not exists (select 1 from auth.users u where u.id = uid and u.email_confirmed_at is not null) then
    raise exception 'email_not_confirmed' using errcode = 'P0001';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('morse.checkout:' || uid::text, 0));
  select checkouts_per_user_per_hour, checkouts_per_user_per_day into per_hour, per_day from public.abuse_settings where id;
  if (select count(*) from public.checkout_attempts a where a.user_id = uid and a.created_at > now() - interval '1 hour') >= coalesce(per_hour, 10)
     or (select count(*) from public.checkout_attempts a where a.user_id = uid and a.created_at > now() - interval '1 day') >= coalesce(per_day, 30) then
    raise exception 'too_many_checkouts' using errcode = 'P0001';
  end if;
  insert into public.checkout_attempts (user_id) values (uid);
  delete from public.checkout_attempts a where a.user_id = uid and a.created_at < now() - interval '2 days';
end
$$;

-- ---------------------------------------------------------------- who may touch what

alter table public.abuse_settings enable row level security;
alter table public.disposable_email_domains enable row level security;
alter table public.starter_grants enable row level security;
alter table public.checkout_attempts enable row level security;
revoke all on public.abuse_settings, public.disposable_email_domains, public.starter_grants, public.checkout_attempts from anon, authenticated;

revoke all on function public.email_key(text) from public, anon, authenticated;
revoke all on function public.is_disposable_email(text) from public, anon, authenticated;
revoke all on function public.grant_starter_credits(uuid, text) from public, anon, authenticated;
revoke all on function public.release_starter_grant(text) from public, anon, authenticated;
revoke all on function public.handle_new_user() from public, anon, authenticated;
revoke all on function public.handle_user_confirmed() from public, anon, authenticated;
revoke all on function public.hook_before_user_created(jsonb) from public, anon, authenticated;
revoke all on function public.note_checkout_attempt(uuid) from public, anon, authenticated;
grant execute on function public.note_checkout_attempt(uuid) to service_role;
grant execute on function public.grant_starter_credits(uuid, text) to service_role;

-- Supabase Auth runs hooks as supabase_auth_admin (not present in a plain Postgres).
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'supabase_auth_admin') then
    execute 'grant usage on schema public to supabase_auth_admin';
    execute 'grant execute on function public.hook_before_user_created(jsonb) to supabase_auth_admin';
  end if;
end
$$;
