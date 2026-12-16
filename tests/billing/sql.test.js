// The migration (supabase/migrations) on a real Postgres, without Docker: a
// throwaway cluster made with the local initdb, a small stand-in for what
// Supabase provides (the auth schema, auth.uid(), the anon / authenticated
// roles and Supabase's default grants), then the migration itself. Checks RLS,
// spend_credits, the sign-up grant and the UNIQUE Stripe reference.
//
// Skips, saying why, when Postgres isn't installed. MORSE_PG_BIN points at its
// bin folder when it isn't on PATH or in /usr/lib/postgresql/<version>/bin.
import { tempDir } from "../helpers/home.js";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { existsSync, readdirSync, chownSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const MIGRATIONS = path.join(ROOT, "supabase", "migrations");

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

test("the migration on Postgres: RLS, spend_credits, the sign-up grant, one grant per Stripe id", async (t) => {
  if (process.platform === "win32") return t.skip("the throwaway Postgres cluster is set up for macOS and Linux");
  const bin = findPg();
  if (!bin) return t.skip("Postgres isn't installed here (no initdb/pg_ctl/psql; set MORSE_PG_BIN to its bin folder). Docker isn't needed.");
  const pg = cluster(bin);
  if (pg.skip) return t.skip(pg.skip);
  t.after(() => pg.stop());
  const { psql } = pg;
  const must = (sql) => { const r = psql(sql); assert.ok(r.ok, `${sql}\n${r.err}`); return r.out; };
  const fails = (sql, re) => { const r = psql(sql); assert.ok(!r.ok, `should fail: ${sql}\n${r.out}`); if (re) assert.match(r.err, re, sql); return r.err; };

  must(SUPABASE_STANDIN);
  for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
    const r = psql(null, { file: path.join(MIGRATIONS, f) });
    assert.ok(r.ok, `${f}: ${r.err}`);
  }

  const A = "00000000-0000-4000-8000-00000000000a", B = "00000000-0000-4000-8000-00000000000b";
  // As a signed-in user: the role PostgREST uses and the JWT's sub.
  const as = (uid, sql) => `begin; set local role authenticated; set local request.jwt.claim.sub = '${uid}'; ${sql}; commit;`;
  const anon = (sql) => `begin; set local role anon; ${sql}; commit;`;

  // Sign-up: a profile and, once the email is confirmed, 250 starter credits, once.
  must(`insert into auth.users (id, email, email_confirmed_at) values ('${A}', 'a@example.com', now()), ('${B}', 'b@example.com', now())`);
  assert.equal(must(`select count(*) from public.profiles`), "2");
  assert.equal(must(`select amount || ' ' || kind || ' ' || stripe_ref from public.credit_ledger where user_id = '${A}'`), `250.00 grant starter:${A}`);
  fails(`insert into public.credit_ledger (user_id, amount, kind, stripe_ref) values ('${A}', 100, 'grant', 'starter:${A}')`, /duplicate key|unique/);

  // Each user reads only their own rows; the view and the summary agree.
  assert.equal(must(as(A, "select count(*) from public.credit_ledger")), "1");
  assert.equal(must(as(A, "select string_agg(user_id::text, ',') from public.credit_balances")), A);
  assert.equal(must(as(A, "select (public.account_summary() ->> 'balance')")), "250.00");
  assert.equal(must(as(B, `select count(*) from public.credit_ledger where user_id = '${A}'`)), "0");
  assert.equal(must(as(A, `select count(*) from public.profiles`)), "1");

  // Nobody writes the ledger, the profiles or the subscriptions through the API.
  fails(as(A, `insert into public.credit_ledger (user_id, amount, kind) values ('${A}', 1000000, 'grant')`), /permission denied|row-level security/);
  fails(as(A, `insert into public.credit_ledger (user_id, amount, kind, stripe_ref) values ('${A}', 1000, 'purchase', 'cs_fake')`), /permission denied|row-level security/);
  fails(as(A, `update public.credit_ledger set amount = 1000000`), /permission denied/);
  fails(as(A, `delete from public.credit_ledger`), /permission denied/);
  fails(as(A, `update public.profiles set stripe_customer_id = 'cus_other'`), /permission denied/);
  fails(as(A, `insert into public.subscriptions (id, user_id, status, plan) values ('sub_x', '${A}', 'active', 'pro')`), /permission denied|row-level security/);
  fails(anon("select count(*) from public.credit_ledger"), /permission denied/);
  fails(anon("select public.spend_credits(1, 'm', null)"), /permission denied/);
  fails(anon("select public.account_summary()"), /permission denied/);

  // spend_credits: bad amounts refused; a charge appends a run row for auth.uid().
  for (const bad of ["0", "-5", "null", "5001"]) fails(as(A, `select public.spend_credits(${bad}, 'gpt-6-luna', null)`), /above zero|too large/);
  fails(as(A, `select public.spend_credits(1, 'm', '[1,2]'::jsonb)`), /small JSON object/);
  fails(`select public.spend_credits(1, 'm', null)`, /Sign in/);
  assert.equal(must(as(A, `select public.spend_credits(30.004, 'gpt-6-luna', '{"inputTokens": 10}'::jsonb)`)), "220.00");
  assert.equal(must(`select amount || ' ' || kind || ' ' || model || ' ' || (usage ->> 'inputTokens') from public.credit_ledger where user_id = '${A}' and kind = 'run'`), "-30.00 run gpt-6-luna 10");
  assert.equal(must(as(A, "select public.account_summary() ->> 'spent'")), "30.00");
  // The step that crosses zero goes through; the next is refused.
  assert.equal(must(as(A, `select public.spend_credits(230, 'gpt-6-luna', null)`)), "-10.00");
  fails(as(A, `select public.spend_credits(1, 'gpt-6-luna', null)`), /out_of_credits/);
  // B's credits are B's.
  assert.equal(must(as(B, "select public.account_summary() ->> 'balance'")), "250.00");

  // The webhook (service role): one grant per Stripe id, and the plan shows in the summary.
  must(`insert into public.credit_ledger (user_id, amount, kind, note, stripe_ref) values ('${A}', 1000, 'purchase', '1,000 credits', 'cs_test_1') on conflict (stripe_ref) do nothing`);
  must(`insert into public.credit_ledger (user_id, amount, kind, note, stripe_ref) values ('${A}', 1000, 'purchase', '1,000 credits', 'cs_test_1') on conflict (stripe_ref) do nothing`);
  assert.equal(must(as(A, "select public.account_summary() ->> 'balance'")), "990.00");
  fails(`insert into public.credit_ledger (user_id, amount, kind) values ('${A}', 1000, 'purchase')`, /check constraint/);
  fails(`insert into public.credit_ledger (user_id, amount, kind) values ('${A}', 5, 'run')`, /check constraint/);
  must(`insert into public.subscriptions (id, user_id, status, plan, current_period_end) values ('sub_1', '${A}', 'active', 'pro', '2026-12-27')`);
  assert.equal(must(as(A, "select public.account_summary() ->> 'plan'")), "pro");
  assert.equal(must(as(B, "select coalesce(public.account_summary() ->> 'plan', 'none')")), "none");
  assert.equal(must(as(B, "select count(*) from public.subscriptions")), "0");

  // Payments to review: the webhook writes them once per event; no user reads or writes them.
  must(`insert into public.billing_review (stripe_ref, event_type, object_id, user_id, amount_cents, reason) values ('invoice.paid:in_x', 'invoice.paid', 'in_x', '${A}', 3000, 'unknown price') on conflict (stripe_ref) do nothing`);
  must(`insert into public.billing_review (stripe_ref, event_type, object_id, reason) values ('invoice.paid:in_x', 'invoice.paid', 'in_x', 'again') on conflict (stripe_ref) do nothing`);
  assert.equal(must(`select count(*) || ' ' || max(reason) from public.billing_review`), "1 unknown price");
  fails(as(A, "select count(*) from public.billing_review"), /permission denied/);
  fails(as(A, `insert into public.billing_review (stripe_ref, event_type, reason) values ('x', 'y', 'z')`), /permission denied/);
  fails(as(A, `update public.billing_review set resolved_at = now()`), /permission denied/);
  fails(anon("select count(*) from public.billing_review"), /permission denied/);
  // A refund row names the grant it takes from, and the user still sees only their own ledger.
  must(`insert into public.credit_ledger (user_id, amount, kind, note, stripe_ref, grant_ref) values ('${A}', -400, 'refund', 'Refunded', 'refund:re_1', 'cs_test_1')`);
  assert.equal(must(`select sum(amount) from public.credit_ledger where grant_ref = 'cs_test_1'`), "-400.00");
  assert.equal(must(as(A, "select public.account_summary() ->> 'balance'")), "590.00");
});
