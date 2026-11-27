// The hosted-models migration (supabase/migrations/20261128000100_hosted_models.sql)
// on a real Postgres, after the billing migration it builds on: only the
// service role runs the two functions, a step is charged once per step id,
// and suspension, account age and "has paid" come back as the server reads them.
//
// Needs Postgres's initdb/pg_ctl/psql (MORSE_PG_BIN points at them) and the
// billing branch's migration: in supabase/migrations once the branches are
// merged, or in the folder MORSE_BILLING_MIGRATIONS names. Skips, saying why,
// without either. The cluster setup is the billing branch's (tests/billing/sql.test.js).
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { existsSync, readdirSync, chownSync, mkdtempSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const MIGRATIONS = path.join(ROOT, "supabase", "migrations");
const OURS = "20261128000100_hosted_models.sql";
const made = [];
const tempDir = (p) => { const d = mkdtempSync(path.join(os.tmpdir(), p)); made.push(d); return d; };
process.on("exit", () => { for (const d of made) try { rmSync(d, { recursive: true, force: true }); } catch {} });

function migrations() {
  const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).map((f) => path.join(MIGRATIONS, f));
  const extra = process.env.MORSE_BILLING_MIGRATIONS;
  if (extra && existsSync(extra)) {
    for (const f of readdirSync(extra).filter((f) => f.endsWith(".sql"))) if (!files.some((x) => path.basename(x) === f)) files.push(path.join(extra, f));
  }
  return files.sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
}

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


test("the hosted-models migration: service role only, one charge per step, the account's state", async (t) => {
  if (process.platform === "win32") return t.skip("the throwaway Postgres cluster is set up for macOS and Linux");
  const files = migrations();
  if (!files.some((f) => /accounts_and_credits/.test(f))) return t.skip("the billing migration isn't here: merge the billing branch, or set MORSE_BILLING_MIGRATIONS to its supabase/migrations folder");
  const names = files.map((f) => path.basename(f));
  assert.ok(names.includes(OURS), "the hosted-models migration is there");
  for (const before of names.filter((n) => /accounts_and_credits|abuse_controls/.test(n))) assert.ok(names.indexOf(before) < names.indexOf(OURS), `${before} runs before ${OURS}`);
  const bin = findPg();
  if (!bin) return t.skip("Postgres isn't installed here (set MORSE_PG_BIN to its bin folder)");
  const pg = cluster(bin);
  if (pg.skip) return t.skip(pg.skip);
  t.after(() => pg.stop());
  const { psql } = pg;
  const must = (sql) => { const r = psql(sql); assert.ok(r.ok, `${sql}\n${r.err}`); return r.out; };
  const fails = (sql, re) => { const r = psql(sql); assert.ok(!r.ok, `should fail: ${sql}\n${r.out}`); if (re) assert.match(r.err, re, sql); return r.err; };

  must(SUPABASE_STANDIN);
  for (const f of files) { const r = psql(null, { file: f }); assert.ok(r.ok, `${path.basename(f)}: ${r.err}`); }

  const A = "00000000-0000-4000-8000-00000000000a", B = "00000000-0000-4000-8000-00000000000b", NOBODY = "00000000-0000-4000-8000-0000000000ff";
  const service = (sql) => `begin; set local role service_role; ${sql}; commit;`;
  const user = (uid, sql) => `begin; set local role authenticated; set local request.jwt.claim.sub = '${uid}'; ${sql}; commit;`;
  const anon = (sql) => `begin; set local role anon; ${sql}; commit;`;
  const state = (uid) => JSON.parse(must(service(`select public.cloud_account_state('${uid}')`)));
  const charge = (uid, amount, id) => JSON.parse(must(service(`select public.charge_credits('${uid}', ${amount}, 'gpt-6-luna', '{"inputTokens": 1000}'::jsonb, '${id}')`)));

  must(`insert into auth.users (id, email, email_confirmed_at) values ('${A}', 'a@example.com', now()), ('${B}', 'b@example.com', now())`);

  // Only the service role runs them: not the app, signed in or not.
  for (const who of [anon, (s) => user(A, s)]) {
    fails(who(`select public.cloud_account_state('${A}')`), /permission denied/);
    fails(who(`select public.charge_credits('${A}', 1, 'm', null, 'x')`), /permission denied/);
  }

  // A new account: 250 starter credits, not suspended, made just now, never paid.
  let s = state(A);
  assert.deepEqual([s.exists, Number(s.balance), s.suspended, s.paid], [true, 250, false, false]);
  assert.ok(Date.now() - Date.parse(s.created_at) < 60_000);
  assert.equal(state(NOBODY).exists, false);

  // One charge per step id, however often it's sent.
  assert.deepEqual(charge(A, 12.345, `step:${A}:run1:0`), { balance: 237.65, charged: 12.35, duplicate: false });
  assert.deepEqual(charge(A, 12.345, `step:${A}:run1:0`), { balance: 237.65, charged: 12.35, duplicate: true });
  assert.deepEqual(charge(A, 99, `step:${A}:run1:0`), { balance: 237.65, charged: 12.35, duplicate: true });
  assert.equal(must(`select count(*) from public.credit_ledger where request_id = 'step:${A}:run1:0'`), "1");
  assert.equal(must(`select amount || ' ' || kind || ' ' || model from public.credit_ledger where request_id = 'step:${A}:run1:0'`), "-12.35 run gpt-6-luna");
  // A step that ran is charged even past zero; the server refuses the next one.
  assert.equal(charge(A, 250, `step:${A}:run1:1`).balance, -12.35);
  assert.equal(Number(state(A).balance), -12.35);
  // A free step isn't written; bad calls are refused.
  assert.equal(charge(A, 0, `step:${A}:run1:2`).charged, 0);
  assert.equal(must(`select count(*) from public.credit_ledger where request_id = 'step:${A}:run1:2'`), "0");
  for (const bad of [[A, -1, "x"], [A, 5001, "y"], [A, 1, ""]]) fails(service(`select public.charge_credits('${bad[0]}', ${bad[1]}, 'm', null, '${bad[2]}')`), /below zero|too large|step id/);
  fails(service(`select public.charge_credits('${A}', 1, 'm', '[1]'::jsonb, 'z')`), /small JSON object/);
  // B's balance is untouched.
  assert.equal(Number(state(B).balance), 250);

  // Paying shows up; suspension shows up; the user sees their own flag but can't lift it.
  must(`insert into public.credit_ledger (user_id, amount, kind, stripe_ref) values ('${B}', 1000, 'purchase', 'cs_test_9')`);
  assert.equal(state(B).paid, true);
  must(`update public.profiles set suspended = true, suspended_reason = 'abuse', suspended_at = now() where id = '${A}'`);
  assert.equal(state(A).suspended, true);
  assert.equal(must(user(A, "select suspended from public.profiles")), "t");
  fails(user(A, `update public.profiles set suspended = false`), /permission denied/);
  // The app's own spend_credits still can't write a request_id: it never takes one.
  assert.equal(must(`select count(*) from public.credit_ledger where request_id is not null and kind <> 'run'`), "0");
});
