// The Morse account on the app's side: sign in by email code, the saved
// session, refresh and sign out; credits on the account; the service's
// account and billing methods. Against a stand-in for Supabase (a fake fetch).
import { home, tempDir } from "../helpers/home.js";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { promises as fs } from "node:fs";
import { createAccount, createRemoteCredits, accountCredits, accountMethods, safeUrl } from "../../src/account/index.js";
import { createCredits } from "../../src/billing/credits.js";
import { paths } from "../../src/shared/paths.js";
import { runOpenAI } from "../../src/agent/runners/openai.js";
import { creditsFor } from "../../src/agent/models.js";
import { PLANS, PACKS } from "../../src/billing/plans.js";
import { RPC } from "../../src/service/errors.js";
import { fakeSupabase, URL_, ANON } from "./fake-supabase.js";

const setup = (opts = {}) => {
  const fake = fakeSupabase(opts);
  const file = path.join(tempDir("morse-account-"), "account.json");
  const account = createAccount({ url: URL_, anonKey: ANON, file, fetch: fake.fetch, now: opts.now });
  return { fake, file, account };
};
const signIn = async ({ fake, account }, email = "ada@example.com") => {
  await account.sendCode(email);
  return account.verify(email, fake.lastCode);
};

test("the session file lives in Morse's home", () => {
  assert.equal(paths.account, path.join(home, "account.json"));
});

test("not set up: no SUPABASE_URL means signed out, and calls say why", async () => {
  const account = createAccount({ url: "", anonKey: "", file: path.join(tempDir(), "a.json") });
  assert.equal(account.configured, false);
  assert.deepEqual(await account.status(), { configured: false, signedIn: false, email: null, userId: null });
  await assert.rejects(account.sendCode("a@b.co"), /aren’t set up/);
});

test("sign in with an email code: the session is saved 0600, and survives a restart", async () => {
  const ctx = setup();
  const { fake, account, file } = ctx;
  await assert.rejects(account.sendCode("not an email"), /Use an email address/);
  await account.sendCode("Ada@Example.com ");
  assert.equal(fake.calls.at(-1).path, "/auth/v1/otp");
  assert.deepEqual(fake.calls.at(-1).body, { email: "ada@example.com", create_user: true });
  await assert.rejects(account.verify("ada@example.com", "12"), /6 digits/);
  await assert.rejects(account.verify("ada@example.com", "999999"), /didn’t work/);
  assert.equal((await account.status()).signedIn, false);

  const r = await account.verify("ada@example.com", fake.lastCode);
  assert.equal(r.signedIn, true);
  assert.equal(r.email, "ada@example.com");
  const saved = JSON.parse(await fs.readFile(file, "utf8"));
  assert.ok(saved.refreshToken && saved.accessToken && saved.expiresAt > Date.now());
  if (process.platform !== "win32") assert.equal((await fs.stat(file)).mode & 0o777, 0o600);

  const again = createAccount({ url: URL_, anonKey: ANON, file, fetch: fake.fetch });
  assert.deepEqual(await again.status(), { configured: true, signedIn: true, email: "ada@example.com", userId: r.userId });
});

test("an access token near its end is refreshed first; the rotated refresh token is saved", async () => {
  let t = Date.now();
  const ctx = setup({ now: () => t, ttl: 3600 });
  const { fake, account, file } = ctx;
  await signIn(ctx);
  const first = JSON.parse(await fs.readFile(file, "utf8"));

  await account.rpc("account_summary");
  assert.equal(fake.calls.filter((c) => c.path.startsWith("/auth/v1/token")).length, 0, "a fresh token is used as it is");

  t += 3600_000 - 30_000; // 30 s left: inside the refresh margin
  const [a, b] = await Promise.all([account.rpc("account_summary"), account.rpc("account_summary")]);
  assert.equal(a.balance, 100); assert.equal(b.balance, 100);
  assert.equal(fake.calls.filter((c) => c.path.startsWith("/auth/v1/token")).length, 1, "two calls at once refresh once");
  const second = JSON.parse(await fs.readFile(file, "utf8"));
  assert.notEqual(second.refreshToken, first.refreshToken);
  assert.ok(second.expiresAt > first.expiresAt);

  // Revoked early on the server: a 401 refreshes once and the call goes through.
  fake.expireAll();
  assert.equal((await account.rpc("account_summary")).balance, 100);
});

test("a refresh token Supabase refuses signs the person out; offline keeps the session", async () => {
  let t = Date.now();
  const ctx = setup({ now: () => t });
  const { fake, account, file } = ctx;
  await signIn(ctx);
  t += 2 * 3600_000;
  fake.offline = true;
  await assert.rejects(account.rpc("account_summary"), /Can’t reach/);
  assert.equal((await account.status()).signedIn, true, "offline isn't signed out");
  fake.offline = false;
  fake.revokeRefresh();
  await assert.rejects(account.rpc("account_summary"), (e) => e.signedOut === true && /signed out/.test(e.message));
  assert.equal((await account.status()).signedIn, false);
  await assert.rejects(fs.stat(file), { code: "ENOENT" });
});

test("sign out ends the session on Supabase and removes the file", async () => {
  const ctx = setup();
  const { fake, account, file } = ctx;
  await signIn(ctx);
  await account.signOut();
  assert.ok(fake.calls.some((c) => c.path.startsWith("/auth/v1/logout")));
  assert.equal((await account.status()).signedIn, false);
  await assert.rejects(fs.stat(file), { code: "ENOENT" });
  await assert.rejects(account.rpc("account_summary"), /Sign in/);
  // Offline sign out still signs out here.
  await signIn(ctx);
  fake.offline = true;
  await account.signOut();
  assert.equal((await account.status()).signedIn, false);
});

test("credits on the account: get, charge through spend_credits, and out of credits", async () => {
  const ctx = setup();
  const { fake, account } = ctx;
  await signIn(ctx);
  const credits = createRemoteCredits(account);
  const got = await credits.get();
  assert.equal(got.balance, 100);
  assert.equal(got.spent, 0);
  assert.equal(got.history[0].kind, "grant");
  assert.equal(await credits.canSpend(), true);

  const usage = { inputTokens: 20_000, cachedTokens: 0, outputTokens: 2_000 };
  const want = creditsFor("gpt-6.2-sol", usage);
  const r = await credits.charge({ model: "gpt-6.2-sol", usage });
  assert.equal(r.charged, want);
  assert.equal(r.balance, Math.round((100 - want) * 100) / 100);
  const call = fake.calls.find((c) => c.path === "/rest/v1/rpc/spend_credits");
  assert.deepEqual(call.body, { amount: want, model: "gpt-6.2-sol", usage });
  assert.equal((await credits.get()).spent, want);

  await assert.rejects(credits.grant(500, "free"), /when you buy them/);
  await assert.rejects(credits.charge({ model: "nope", usage }), /Unknown model/);
  // Zero cost: nothing is sent.
  const before = fake.calls.length;
  assert.equal((await credits.charge({ model: "gpt-6-luna", usage: {} })).charged, 0);
  assert.equal(fake.calls.filter((c) => c.path === "/rest/v1/rpc/spend_credits").length, 1);
  assert.ok(fake.calls.length >= before);

  // Spend it all: the step that crosses zero is charged, the next is refused.
  const big = { inputTokens: 250_000, outputTokens: 100_000 };   // about 1,500 credits: one huge step, under the long-context line
  await credits.charge({ model: "gpt-6.2-astra", usage: big });
  assert.ok(fake.balance("ada@example.com") < 0);
  assert.equal(await credits.canSpend(), false);
  await assert.rejects(credits.charge({ model: "gpt-6-luna", usage: { inputTokens: 10 } }), /out of credits/);
});

test("the runner on account credits stops when the account is out", async () => {
  const ctx = setup();
  await signIn(ctx);
  const credits = createRemoteCredits(ctx.account);
  const model = async () => new Response(JSON.stringify({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "Done" }] }], usage: { input_tokens: 1000, output_tokens: 100 } }), { status: 200 });
  const res = await runOpenAI({ handlers: {}, workspace: tempDir(), briefing: "", request: "x", emit() {}, credits, fetch: model, apiKey: "k" });
  assert.ok(res.usage.credits > 0);
  assert.equal(ctx.fake.balance("ada@example.com"), Math.round((100 - res.usage.credits) * 100) / 100);
  ctx.fake.ledger.push({ user_id: [...ctx.fake.users.values()][0].id, amount: -1000, kind: "run" });
  const fresh = createRemoteCredits(ctx.account);
  await assert.rejects(runOpenAI({ handlers: {}, workspace: tempDir(), briefing: "", request: "x", emit() {}, credits: fresh, fetch: model, apiKey: "k" }), /out of credits/);
});

test("one place picks the credits: the account when signed in, this computer's ledger when not", async () => {
  const ctx = setup();
  const local = createCredits({ file: path.join(tempDir(), "c.json"), starter: 40 });
  const credits = accountCredits({ account: ctx.account, local });
  assert.equal(await credits.source(), "local");
  assert.equal((await credits.get()).balance, 40);
  assert.equal((await credits.get()).needsSignIn, true, "accounts set up, signed out: this computer's credits can't run Morse's models");
  await credits.charge({ model: "gpt-6-luna", usage: { inputTokens: 1_000_000 } });
  assert.ok((await local.get()).balance < 40);

  await signIn(ctx);
  assert.equal(await credits.source(), "account");
  assert.equal((await credits.get()).balance, 100);
  assert.equal((await credits.get()).needsSignIn, undefined);
  const localBefore = (await local.get()).balance;
  await credits.charge({ model: "gpt-6-luna", usage: { inputTokens: 1_000_000 } });
  assert.equal((await local.get()).balance, localBefore, "the local ledger isn't touched while signed in");
  assert.ok(ctx.fake.balance("ada@example.com") < 100);

  await ctx.account.signOut();
  assert.equal(await credits.source(), "local");
  // Not set up at all: always local.
  const none = accountCredits({ account: createAccount({ url: "", anonKey: "", file: path.join(tempDir(), "x.json") }), local });
  assert.equal(await none.source(), "local");
  assert.equal((await none.get()).needsSignIn, undefined, "a developer's copy (no accounts) spends this computer's credits as before");
});

test("the account and billing methods: status, send code, verify, checkout, portal, sign out", async () => {
  const ctx = setup();
  const local = createCredits({ file: path.join(tempDir(), "c.json"), starter: 100 });
  const sent = [];
  const m = accountMethods({ account: ctx.account, credits: accountCredits({ account: ctx.account, local }), broadcast: (k, p) => sent.push([k, p]) });

  let s = await m["account.status"]();
  assert.equal(s.configured, true); assert.equal(s.signedIn, false); assert.equal(s.balance, 100); assert.equal(s.source, "local");
  await assert.rejects(m["account.sendCode"]({ email: "nope" }), (e) => e.code === RPC.invalidParams);
  await assert.rejects(m["billing.checkout"]({ kind: "pack", key: "pack-1000" }), /Sign in/);

  assert.deepEqual(await m["account.sendCode"]({ email: "ada@example.com" }), { ok: true, email: "ada@example.com" });
  await assert.rejects(m["account.verify"]({ email: "ada@example.com", code: "000000" }), (e) => e.code === RPC.invalidParams && /didn’t work/.test(e.message));
  s = await m["account.verify"]({ email: "ada@example.com", code: ctx.fake.lastCode });
  assert.equal(s.signedIn, true); assert.equal(s.email, "ada@example.com"); assert.equal(s.balance, 100); assert.equal(s.plan, null);
  assert.equal(sent.at(-1)[0], "account.changed");

  // A plan on the account shows by name with its renewal.
  ctx.fake.subs.set(s.userId ?? [...ctx.fake.users.values()][0].id, { plan: "pro", status: "active", current_period_end: "2026-12-27T00:00:00Z" });
  s = await m["account.status"]();
  assert.equal(s.plan, "pro"); assert.equal(s.planName, "Pro"); assert.equal(s.renews, "2026-12-27T00:00:00Z");

  const plans = m["billing.plans"]();
  assert.deepEqual(plans.plans.map((p) => p.key), PLANS.map((p) => p.key));
  assert.deepEqual(plans.packs.map((p) => p.key), PACKS.map((p) => p.key));
  assert.ok(!JSON.stringify(plans).includes("priceEnv"), "no price ids or their names go to the app");

  assert.match((await m["billing.checkout"]({ kind: "pack", key: "pack-1000" })).url, /^https:\/\/checkout\.stripe\.com\//);
  assert.deepEqual(ctx.fake.calls.at(-1).body, { kind: "pack", key: "pack-1000" });
  assert.match((await m["billing.checkout"]({ kind: "plan", key: "pro" })).url, /cs_test_pro/);
  await assert.rejects(m["billing.checkout"]({ kind: "plan", key: "gold" }), (e) => e.code === RPC.invalidParams);
  await assert.rejects(m["billing.checkout"]({ kind: "bonus", key: "pro" }), (e) => e.code === RPC.invalidParams);
  // Payments not switched on yet on the server: plain words, no server setting names.
  ctx.fake.notOnSale = true;
  await assert.rejects(m["billing.checkout"]({ kind: "pack", key: "pack-1000" }), (e) => /isn’t open yet/.test(e.message) && !/STRIPE/.test(e.message));
  ctx.fake.notOnSale = false;
  assert.match((await m["billing.portal"]()).url, /^https:\/\/billing\.stripe\.com\//);
  ctx.fake.portalUrl = "http://evil.example/";
  await assert.rejects(m["billing.portal"](), /didn’t return a page/);

  // Offline: still signed in, balance unknown.
  ctx.fake.offline = true;
  s = await m["account.status"]();
  assert.equal(s.signedIn, true); assert.equal(s.offline, true); assert.equal(s.balance, null);
  ctx.fake.offline = false;

  assert.deepEqual(await m["account.signOut"](), { ok: true });
  assert.equal((await m["account.status"]()).signedIn, false);
  assert.equal(sent.at(-1)[1].signedIn, false);
});

test("usage reports follow the account: identify(accountId) on sign-in, identify(null) on sign-out", async () => {
  const ctx = setup();
  const local = createCredits({ file: path.join(tempDir(), "c.json"), starter: 100 });
  const ids = [];
  const telemetry = { identify: (id) => ids.push(id) };
  const m = accountMethods({ account: ctx.account, credits: accountCredits({ account: ctx.account, local }), telemetry });
  await m["account.sendCode"]({ email: "ada@example.com" });
  await assert.rejects(m["account.verify"]({ email: "ada@example.com", code: "000000" }));
  assert.deepEqual(ids, [], "a wrong code identifies nobody");
  await m["account.verify"]({ email: "ada@example.com", code: ctx.fake.lastCode });
  const userId = (await ctx.account.status()).userId;
  assert.ok(userId);
  assert.deepEqual(ids, [userId]);
  await m["account.signOut"]();
  assert.deepEqual(ids, [userId, null]);
});

test("only https pages open", () => {
  assert.equal(safeUrl("https://checkout.stripe.com/x"), "https://checkout.stripe.com/x");
  for (const u of ["http://checkout.stripe.com/x", "file:///etc/passwd", "javascript:alert(1)", "", null]) assert.equal(safeUrl(u), null, String(u));
});

test("the service: account methods over the socket, and runs charged to the account once signed in", async (t) => {
  const { createService } = await import("../../src/service/service.js");
  const { createSettings } = await import("../../src/service/settings.js");
  const { createClient } = await import("../../src/service/client.js");
  const { fakeComposition } = await import("../service/fakes.js");
  const dir = tempDir("morse-svc-account-");
  const ctx = setup();
  const local = createCredits({ file: path.join(dir, "credits.json"), starter: 100 });
  const service = await createService({
    composition: fakeComposition({ dir }), socketPath: path.join(dir, "s.sock"), workRoot: path.join(dir, "work"),
    settings: createSettings({ file: path.join(dir, "settings.json") }), credits: local, account: ctx.account, watchInterval: 60_000,
  });
  await service.start();
  const client = createClient({ socketPath: path.join(dir, "s.sock") });
  await client.open();
  await client.call("subscribe");
  const notes = [];
  client.on((m, p) => notes.push([m, p]));
  t.after(async () => { client.close(); await service.stop(); });

  assert.equal((await client.call("account.status")).signedIn, false);
  assert.equal((await client.call("credits.get")).balance, 100);
  await assert.rejects(client.call("account.verify", { email: "ada@example.com", code: "x" }), (e) => e.code === RPC.invalidParams);
  await client.call("account.sendCode", { email: "ada@example.com" });
  const s = await client.call("account.verify", { email: "ada@example.com", code: ctx.fake.lastCode });
  assert.equal(s.signedIn, true);
  for (let i = 0; i < 50 && !notes.some(([m]) => m === "account.changed"); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(notes.some(([m, p]) => m === "account.changed" && p.signedIn), "the shell hears about it");
  const got = await client.call("credits.get");
  assert.equal(got.balance, 100); assert.equal(got.account, true);
  assert.deepEqual(Object.keys((await client.call("billing.plans"))).sort(), ["creditUsd", "packs", "plans"]);
  assert.match((await client.call("billing.checkout", { kind: "pack", key: "pack-2600" })).url, /^https:/);
  await client.call("account.signOut");
  assert.equal((await client.call("credits.get")).account, undefined, "signed out: this computer's ledger again");
});
