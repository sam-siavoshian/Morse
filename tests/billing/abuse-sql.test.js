// The abuse controls migration (supabase/migrations/20261128000000_abuse_controls.sql)
// on a real Postgres, on top of the billing branch's accounts migration:
// starter credits only for a confirmed email, once per inbox (aliases and
// re-made accounts included), none for throwaway domains, a circuit breaker,
// the sign-up hook, and the per-user checkout limit.
//
// The accounts migration lives in the billing branch. Until the two branches
// are merged this test finds it at MORSE_BILLING_DIR (a checkout of that
// branch) and skips, saying so, when it can't. Skips too when Postgres isn't
// installed (MORSE_PG_BIN points at its bin folder).
import { tempDir } from "../helpers/home.js";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { existsSync, readdirSync, chownSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const MINE = path.join(ROOT, "supabase", "migrations", "20261128000000_abuse_controls.sql");
const BASE_NAME = "20261127000000_accounts_and_credits.sql";
const baseMigration = () => [path.join(ROOT, "supabase", "migrations", BASE_NAME), process.env.MORSE_BILLING_DIR && path.join(process.env.MORSE_BILLING_DIR, "supabase", "migrations", BASE_NAME)].find((f) => f && existsSync(f));

function findPg() {
  const has = (dir) => dir && ["initdb", "pg_ctl", "psql"].every((b) => existsSync(path.join(dir, b)));
  const candidates = [process.env.MORSE_PG_BIN];
  const cfg = spawnSync("pg_config", ["--bindir"], { encoding: "utf8" });
  if (cfg.status === 0) candidates.push(cfg.stdout.trim());
  for (const root of ["/usr/lib/postgresql", "/usr/local/opt", "/opt/homebrew/opt"]) {
    try {
      for (const v of readdirSync(root).filter((d) => /^\d+$|^postgresql/.test(d)).sort((a, b) => parseFloat(b.replace(/\D+/, "")) - parseFloat(a.replace(/\D+/, "")))) candidates.push(path.join(root, v, "bin"));
    } catch {}
  }
  candidates.push("/usr/local/pgsql/bin");
  return candidates.find(has) || null;
}

// What Supabase gives every project before its migrations run, as far as this
// migration uses it.
const SUPABASE_STANDIN = `
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
create extension if not exists pgcrypto;
create schema auth;
create table auth.users (id uuid primary key default gen_random_uuid(), email text, email_confirmed_at timestamptz);
create function auth.uid() returns uuid language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claim.sub', true), ''), (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'))::uuid
$$;
grant usage on schema auth to anon, authenticated, service_role;
grant execute on function auth.uid() to anon, authenticated, service_role;
grant usage on schema public to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
`;

function cluster(bin) {
  const dir = tempDir("morse-pg-");
  const data = path.join(dir, "data"), sock = path.join(dir, "s");
  const root = process.getuid?.() === 0;
  // Postgres won't run as root: run it as nobody, in a folder nobody owns.
  const as = (cmd, args) => (root ? spawnSync("runuser", ["-u", "nobody", "--", cmd, ...args], { encoding: "utf8" }) : spawnSync(cmd, args, { encoding: "utf8" }));
  if (root) {
    const nobody = spawnSync("id", ["-u", "nobody"], { encoding: "utf8" });
    if (nobody.status !== 0 || spawnSync("runuser", ["--help"]).error) return { skip: "running as root with no nobody user or runuser to start Postgres as" };
    const uid = Number(nobody.stdout.trim()), gid = Number(spawnSync("id", ["-g", "nobody"], { encoding: "utf8" }).stdout.trim());
    chownSync(dir, uid, gid);
  }
  const init = as(path.join(bin, "initdb"), ["-D", data, "-U", "postgres", "-A", "trust", "-E", "UTF8", "--no-sync"]);
  if (init.status !== 0) return { skip: `initdb failed: ${(init.stderr || "").split("\n")[0]}` };
  const sockDir = sock;
  as("mkdir", [sockDir]);  // as the user Postgres runs as
  const start = as(path.join(bin, "pg_ctl"), ["-D", data, "-l", path.join(dir, "log"), "-w", "-t", "30", "-o", `-k ${sockDir} -c listen_addresses= -F -p 54329`, "start"]);
  if (start.status !== 0) return { skip: `Postgres didn't start: ${(start.stderr || start.stdout || "").split("\n")[0]}` };
  const psql = (sql, { file } = {}) => {
    const r = spawnSync(path.join(bin, "psql"), ["-h", sockDir, "-p", "54329", "-U", "postgres", "-d", "postgres", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", ...(file ? ["-f", file] : ["-c", sql])], { encoding: "utf8" });
    return { ok: r.status === 0, out: (r.stdout || "").trim(), err: (r.stderr || "").trim() };
  };
  const stop = () => as(path.join(bin, "pg_ctl"), ["-D", data, "-m", "immediate", "-w", "stop"]);
  return { psql, stop, dir };
}


test("abuse controls on Postgres: one starter grant per confirmed inbox, throwaway domains held, checkout limits", async (t) => {
  if (process.platform === "win32") return t.skip("the throwaway Postgres cluster is set up for macOS and Linux");
  const base = baseMigration();
  if (!base) return t.skip(`needs the billing branch's ${BASE_NAME}: merge it, or set MORSE_BILLING_DIR to a checkout of it`);
  const bin = findPg();
  if (!bin) return t.skip("Postgres isn't installed here (set MORSE_PG_BIN to its bin folder).");
  const pg = cluster(bin);
  if (pg.skip) return t.skip(pg.skip);
  t.after(() => pg.stop());
  const { psql } = pg;
  const must = (sql) => { const r = psql(sql); assert.ok(r.ok, `${sql}\n${r.err}`); return r.out; };
  const fails = (sql, re) => { const r = psql(sql); assert.ok(!r.ok, `should fail: ${sql}\n${r.out}`); if (re) assert.match(r.err, re, sql); return r.err; };
  must(SUPABASE_STANDIN);
  for (const f of [base, MINE]) { const r = psql(null, { file: f }); assert.ok(r.ok, `${path.basename(f)}: ${r.err}`); }

  const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const starter = (n) => must(`select coalesce(sum(amount), 0) from public.credit_ledger where user_id = '${id(n)}' and kind = 'grant'`);
  const confirm = (n) => must(`update auth.users set email_confirmed_at = now() where id = '${id(n)}'`);
  const as = (uid, sql) => `begin; set local role authenticated; set local request.jwt.claim.sub = '${uid}'; ${sql}; commit;`;

  // Asking for a code makes the user; no credits until the code is typed.
  must(`insert into auth.users (id, email) values ('${id(1)}', 'Ann.Lee@gmail.com')`);
  assert.equal(must("select count(*) from public.profiles"), "1");
  assert.equal(starter(1), "0");
  confirm(1);
  assert.equal(starter(1), "100.00");
  confirm(1); // confirming again changes nothing
  assert.equal(starter(1), "100.00");

  // Aliases of the same inbox get nothing.
  must(`insert into auth.users (id, email, email_confirmed_at) values ('${id(2)}', 'annlee+morse@googlemail.com', now()), ('${id(3)}', 'a.n.n.l.e.e@gmail.com', now()), ('${id(4)}', 'ANNLEE@GMAIL.COM', now())`);
  for (const n of [2, 3, 4]) assert.equal(starter(n), "0", `alias ${n}`);
  // Deleting the account and making it again gets nothing either.
  must(`delete from auth.users where id = '${id(1)}'`);
  must(`insert into auth.users (id, email, email_confirmed_at) values ('${id(5)}', 'ann.lee@gmail.com', now())`);
  assert.equal(starter(5), "0");
  // Plus-tags on other providers are one inbox too; a different person is not.
  must(`insert into auth.users (id, email, email_confirmed_at) values ('${id(6)}', 'bo@example.org', now()), ('${id(7)}', 'bo+2@example.org', now()), ('${id(8)}', 'cy@example.org', now())`);
  assert.deepEqual([starter(6), starter(7), starter(8)], ["100.00", "0", "100.00"]);

  // Throwaway inboxes: held, not granted; the hook refuses them at sign-up.
  must(`insert into auth.users (id, email, email_confirmed_at) values ('${id(9)}', 'x@mailinator.com', now()), ('${id(10)}', 'y@eu.yopmail.com', now())`);
  assert.deepEqual([starter(9), starter(10)], ["0", "0"]);
  assert.equal(must("select count(*) from public.starter_grants where status = 'held' and reason = 'throwaway email domain'"), "2");
  assert.match(must(`select public.hook_before_user_created('{"user":{"email":"z@Mailinator.com"}}'::jsonb)::text`), /"http_code": 403/);
  assert.equal(must(`select public.hook_before_user_created('{"user":{"email":"z@example.org"}}'::jsonb)::text`), "{}");
  // The owner can release a held grant after a look.
  assert.equal(must("select public.release_starter_grant('x@mailinator.com')"), "granted");
  assert.equal(starter(9), "100.00");

  // The circuit breaker: past the hourly cap, grants are held.
  must("update public.abuse_settings set starter_grants_per_hour = 3");
  must(`insert into auth.users (id, email, email_confirmed_at) values ('${id(11)}', 'dee@example.org', now())`);
  assert.equal(starter(11), "0");
  assert.equal(must("select reason from public.starter_grants where email_key = 'dee@example.org'"), "more sign-ups than usual this hour");
  must("update public.abuse_settings set starter_grants_per_hour = 200");

  // Nobody reaches any of this through the API.
  for (const tbl of ["abuse_settings", "disposable_email_domains", "starter_grants", "checkout_attempts"]) {
    fails(as(id(6), `select count(*) from public.${tbl}`), /permission denied/);
    fails(as(id(6), `delete from public.${tbl}`), /permission denied/);
  }
  fails(as(id(6), "update public.abuse_settings set starter_grants_per_hour = 1000000"), /permission denied/);
  for (const fn of [`grant_starter_credits('${id(6)}', 'new@example.org')`, "release_starter_grant('dee@example.org')", `note_checkout_attempt('${id(6)}')`, "email_key('a@b.co')", "is_disposable_email('a@b.co')"]) {
    fails(as(id(6), `select public.${fn}`), /permission denied/);
  }
  // Every table in public has row level security on.
  assert.equal(must("select coalesce(string_agg(relname, ','), '') from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity"), "");

  // Checkout pages: only for a confirmed email, and at most 10 an hour.
  must(`insert into auth.users (id, email) values ('${id(12)}', 'eve@example.org')`);
  fails(`select public.note_checkout_attempt('${id(12)}')`, /email_not_confirmed/);
  for (let i = 0; i < 10; i++) must(`select public.note_checkout_attempt('${id(6)}')`);
  fails(`select public.note_checkout_attempt('${id(6)}')`, /too_many_checkouts/);
  must(`select public.note_checkout_attempt('${id(8)}')`); // someone else is not held up

  // email_key is the inbox, not the spelling.
  assert.equal(must("select public.email_key(' A.B+x@GoogleMail.com ') || ' ' || public.email_key('C.D+y@Example.org') || ' ' || coalesce(public.email_key('not-an-email'), 'null')"), "ab@gmail.com c.d@example.org null");
});
