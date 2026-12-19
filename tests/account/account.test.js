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

test("today's usage comes from Morse's server with the session's token; a bad or missing answer keeps the last one for the same day", async () => {
  let t = Date.parse("2026-12-18T21:00:00Z");
  const ctx = setup({ now: () => t });
  await signIn(ctx);
  const sent = [];
  let answer = () => new Response(JSON.stringify({ today: { used: 50, limit: 200, kind: "freeOnly", resetsAt: "2026-12-19T00:00:00.000Z" } }), { status: 200 });
  const cloud = async (url, init) => { sent.push({ url, init }); return answer(); };
  const credits = createRemoteCredits(ctx.account, { url: "https://api.example.test/", fetch: cloud, now: () => t });

  let got = await credits.get();
  assert.deepEqual(got.today, { used: 50, limit: 200, resetsAt: "2026-12-19T00:00:00.000Z" });
  assert.equal(got.balance, 100);
  assert.equal(sent[0].url, "https://api.example.test/v1/usage");
  assert.equal(sent[0].init.headers.authorization, `Bearer ${await ctx.account.accessToken()}`);
  assert.ok(sent[0].init.signal instanceof AbortSignal);

  // The server is down, says no, or answers nonsense: the last answer for today stands in.
  for (const bad of [
    () => { throw new TypeError("fetch failed"); },
    () => new Response(JSON.stringify({ error: { code: "usage_rate" } }), { status: 429 }),
    () => new Response("not json", { status: 200 }),
    () => new Response(JSON.stringify({ today: { used: -1, limit: 200, resetsAt: "2026-12-19T00:00:00Z" } }), { status: 200 }),
    () => new Response(JSON.stringify({ today: { used: 1, limit: 0, resetsAt: "2026-12-19T00:00:00Z" } }), { status: 200 }),
    () => new Response(JSON.stringify({ today: { used: 1, limit: 200, resetsAt: "soon" } }), { status: 200 }),
  ]) {
    answer = bad;
    got = await credits.get();
    assert.equal(got.balance, 100);
    assert.deepEqual(got.today, { used: 50, limit: 200, resetsAt: "2026-12-19T00:00:00.000Z" });
  }
  // Once that day is over, an old answer says nothing: no usage rather than a wrong one.
  t = Date.parse("2026-12-19T00:00:01Z");
  assert.equal((await credits.get()).today, undefined);

  // No server set up: no call, no usage, the balance as before.
  const none = createRemoteCredits(ctx.account, { url: "", fetch: async () => { throw new Error("called"); } });
  const saved = process.env.MORSE_CLOUD_URL;
  delete process.env.MORSE_CLOUD_URL;
  try { got = await none.get(); } finally { if (saved !== undefined) process.env.MORSE_CLOUD_URL = saved; }
  assert.equal(got.today, undefined);
  assert.equal(got.balance, 100);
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

// ---------------------------------------------------------------- Google, GitHub, Apple (in the browser)

// The browser coming back to Morse's one-time page. The real fetch: the page is a real server on 127.0.0.1.
const browserBack = (authorizeUrl, query) => {
  const back = new URL(new URL(authorizeUrl).searchParams.get("redirect_to"));
  for (const [k, v] of Object.entries(query)) back.searchParams.set(k, v);
  return globalThis.fetch(back);
};

test("providers: only the ones the server has on, asked once in a while; none when not set up or offline", async () => {
  let t = 0;
  const ctx = setup({ now: () => t });
  assert.deepEqual(await ctx.account.providers(), []);
  ctx.fake.providers = ["google", "github"];
  assert.deepEqual(await ctx.account.providers(), [], "remembered for a while");
  t += 11 * 60_000;
  assert.deepEqual(await ctx.account.providers(), ["google", "github"]);
  ctx.fake.offline = true; t += 11 * 60_000;
  assert.deepEqual(await ctx.account.providers(), ["google", "github"], "offline: the last list known");
  const off = createAccount({ url: "", anonKey: "", file: path.join(tempDir(), "a.json") });
  assert.deepEqual(await off.providers(), []);
});

test("sign in with Google: PKCE through a one-time page on 127.0.0.1, the session saved", async () => {
  const ctx = setup();
  ctx.fake.providers = ["google"];
  const { url, done } = await ctx.account.startProviderSignIn("google");
  const q = new URL(url).searchParams;
  assert.equal(new URL(url).origin + new URL(url).pathname, `${URL_}/auth/v1/authorize`);
  assert.equal(q.get("provider"), "google");
  assert.equal(q.get("code_challenge_method"), "s256");
  assert.match(q.get("code_challenge"), /^[A-Za-z0-9_-]{43}$/);
  const back = new URL(q.get("redirect_to"));
  assert.equal(back.hostname, "127.0.0.1", "loopback only");
  assert.match(back.pathname, /^\/morse-sign-in\/[0-9a-f]{32}$/, "a path no one can guess");

  // Anything but that page, or another method, gets nothing.
  assert.equal((await globalThis.fetch(new URL("/", back))).status, 404);
  assert.equal((await globalThis.fetch(new URL("/morse-sign-in/0000", back))).status, 404);
  assert.equal((await globalThis.fetch(back, { method: "POST" })).status, 404);

  const res = await browserBack(url, { code: ctx.fake.providerCode(url, "ada@gmail.com") });
  assert.equal(res.status, 200);
  const page = await res.text();
  assert.match(page, /You’re signed in to Morse/);
  assert.doesNotMatch(page, /<script/i, "the page runs nothing");
  assert.match(res.headers.get("content-security-policy"), /default-src 'none'/);
  const r = await done;
  assert.equal(r.signedIn, true);
  assert.equal(r.email, "ada@gmail.com");
  assert.deepEqual(await ctx.account.status(), { configured: true, signedIn: true, email: "ada@gmail.com", userId: r.userId });
  const saved = JSON.parse(await fs.readFile(ctx.file, "utf8"));
  assert.equal(saved.email, "ada@gmail.com");
  // The page is gone once used.
  await assert.rejects(globalThis.fetch(back));
});

test("sign in with a provider: a code without this computer's verifier is refused; errors, cancel and a second start end the wait", async () => {
  const ctx = setup();
  ctx.fake.providers = ["google", "github"];

  // A code made for another flow (someone else's challenge): the exchange fails, nobody is signed in.
  const a = await ctx.account.startProviderSignIn("google");
  const other = await ctx.account.startProviderSignIn("github"); // replaces the first
  await assert.rejects(a.done, /started again/);
  const res = await browserBack(other.url, { code: ctx.fake.providerCode(a.url, "mallory@example.com") });
  assert.equal(res.status, 400);
  assert.match(await res.text(), /couldn’t sign you in/);
  await assert.rejects(other.done, (e) => e.code === "provider_failed");
  assert.equal((await ctx.account.status()).signedIn, false);

  // The provider said no: its words, escaped, on the page and in the error.
  const b = await ctx.account.startProviderSignIn("google");
  const page = await (await browserBack(b.url, { error: "access_denied", error_description: "<b>denied</b>" })).text();
  assert.match(page, /&lt;b&gt;denied&lt;\/b&gt;/);
  assert.doesNotMatch(page, /<b>denied/);
  await assert.rejects(b.done, /denied/);

  // Cancel, and too long.
  const c = await ctx.account.startProviderSignIn("google");
  ctx.account.cancelProviderSignIn();
  await assert.rejects(c.done, (e) => e.code === "cancelled");
  const d = await ctx.account.startProviderSignIn("google", { waitMs: 50 });
  await assert.rejects(d.done, (e) => e.code === "timeout");

  // Not on, or not a provider at all.
  const googleOnly = setup();
  googleOnly.fake.providers = ["google"];
  await assert.rejects(googleOnly.account.startProviderSignIn("github"), (e) => e.code === "provider_off");
  await assert.rejects(ctx.account.startProviderSignIn("myspace"), (e) => e.code === "bad_provider");
});

test("sign in with a provider: one code per flow; a cancel before the exchange ends signs nobody in; once saving, it finishes", async () => {
  const ctx = setup();
  ctx.fake.providers = ["google"];

  // A second hit while the first code is being swapped (a retry, a prefetch) gets 409 and changes nothing.
  let open;
  ctx.fake.pkceGate = new Promise((r) => { open = r; });
  const a = await ctx.account.startProviderSignIn("google");
  const code = ctx.fake.providerCode(a.url, "ada@gmail.com");
  const first = browserBack(a.url, { code });
  await new Promise((r) => setTimeout(r, 30));
  const second = await browserBack(a.url, { code });
  assert.equal(second.status, 409);
  open();
  assert.equal((await first).status, 200);
  assert.equal((await a.done).signedIn, true, "the first one signs in; the second didn't spoil it");
  await ctx.account.signOut();

  // Cancelled while the exchange is in flight: not signed in, and the page says so.
  ctx.fake.pkceGate = new Promise((r) => { open = r; });
  const b = await ctx.account.startProviderSignIn("google");
  const pending = browserBack(b.url, { code: ctx.fake.providerCode(b.url, "ada@gmail.com") });
  await new Promise((r) => setTimeout(r, 30));
  ctx.account.cancelProviderSignIn();
  await assert.rejects(b.done, (e) => e.code === "cancelled");
  open();
  const page = await pending;
  assert.equal(page.status, 400);
  assert.match(await page.text(), /stopped in Morse/);
  assert.equal((await ctx.account.status()).signedIn, false, "a cancelled sign-in saves nothing");
  ctx.fake.pkceGate = null;

  // A sign-out right after a provider sign-in (signOut waits for any save in flight): signed out.
  const c = await ctx.account.startProviderSignIn("google");
  const landing = browserBack(c.url, { code: ctx.fake.providerCode(c.url, "ada@gmail.com") });
  await c.done;
  await ctx.account.signOut();
  await landing;
  assert.equal((await ctx.account.status()).signedIn, false);
});

test("the service's provider methods: start, wait (signed in, account.changed), cancel; the status lists providers when signed out", async () => {
  const ctx = setup();
  ctx.fake.providers = ["google"];
  const local = createCredits({ file: path.join(tempDir(), "c.json"), starter: 0 });
  const sent = [];
  const ids = [];
  const m = accountMethods({ account: ctx.account, credits: accountCredits({ account: ctx.account, local }), broadcast: (k, p) => sent.push([k, p]), telemetry: { identify: (id) => ids.push(id) } });
  assert.deepEqual((await m["account.status"]()).providers, ["google"]);
  await assert.rejects(m["account.providerStart"]({ provider: "nope" }), (e) => e.code === RPC.invalidParams);
  await assert.rejects(m["account.providerWait"]({ id: "x" }), (e) => e.code === RPC.invalidParams);

  const { url, id } = await m["account.providerStart"]({ provider: "google" });
  const waiting = m["account.providerWait"]({ id });
  await browserBack(url, { code: ctx.fake.providerCode(url, "ada@gmail.com") });
  const s = await waiting;
  assert.equal(s.signedIn, true); assert.equal(s.email, "ada@gmail.com"); assert.equal(s.balance, 100, "a new account's starter credits");
  assert.deepEqual(s.providers, [], "signed in: nothing to offer");
  assert.equal(sent.at(-1)[0], "account.changed");
  assert.ok(ids.at(-1));

  const again = await m["account.providerStart"]({ provider: "google" });
  const w = m["account.providerWait"]({ id: again.id });
  await m["account.providerCancel"]();
  await assert.rejects(w, /cancelled/);
});
