-- The service roles' passwords, set once when the database is first made.
-- Supabase's own roles.sql (docker/volumes/db/roles.sql) also sets
-- supabase_functions_admin, which only its webhooks.sql creates; Morse doesn't
-- run webhooks, and an error here stops the image's first-start setup before
-- the auth schema is handed to supabase_auth_admin. So: only roles that exist.
\set pgpass `echo "$POSTGRES_PASSWORD"`
select set_config('morse.pgpass', :'pgpass', false);

do $$
declare
  r text;
begin
  foreach r in array array['authenticator', 'pgbouncer', 'supabase_auth_admin', 'supabase_functions_admin', 'supabase_storage_admin'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('alter user %I with password %L', r, current_setting('morse.pgpass'));
    end if;
  end loop;
end
$$;

select set_config('morse.pgpass', '', false);
