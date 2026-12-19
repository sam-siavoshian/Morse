// GET /v1/usage: what the app's usage meter shows. Today's credits against the
// day limit that applies to the account, and when that day starts again. It
// reads what the step checks read, so the meter and the refusal agree.
import test from "node:test";
import assert from "node:assert/strict";
import { setup, event, stepBody, parse, toolAnswer, usage, hsToken, USER } from "./helpers.js";

const big = () => toolAnswer("report", {}, "c1", usage(200_000, 0));   // 5 credits a step
const limits = { user: { dailyCredits: { paid: 12, freeOnly: 6, newAccount: 9 }, maxCreditsPerRequest: 10_000 } };
const read = (rig, over = {}) => rig.handle(event({ path: "/v1/usage", method: "GET", ...over }));

test("usage: today's credits against the day limit, and when the day starts again (UTC)", async () => {
  const rig = setup({ limits, accounts: { balance: 1000, paid: true }, answers: big });
  rig.now.set(Date.parse("2026-12-18T21:30:00Z"));
  const token = hsToken({ exp: Math.floor(rig.now() / 1000) + 3600 });
  let res = await read(rig, { token });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.headers["cache-control"], "no-store");
  assert.deepEqual(parse(res), { today: { used: 0, limit: 12, kind: "paid", resetsAt: "2026-12-19T00:00:00.000Z" } });

  for (let i = 0; i < 2; i++) assert.equal((await rig.handle(event({ body: stepBody({ step: i }), token }))).statusCode, 200);
  res = await read(rig, { token });
  assert.deepEqual(parse(res).today, { used: 10, limit: 12, kind: "paid", resetsAt: "2026-12-19T00:00:00.000Z" });

  // The next day (UTC) it starts again, as the step check does.
  rig.now.set(Date.parse("2026-12-19T00:00:01Z"));
  res = await read(rig, { token: hsToken({ exp: Math.floor(rig.now() / 1000) + 3600 }) });
  assert.deepEqual(parse(res).today, { used: 0, limit: 12, kind: "paid", resetsAt: "2026-12-20T00:00:00.000Z" });
});

test("usage: the limit is the one the step check uses (free credits only, a new account)", async () => {
  const free = setup({ limits, accounts: { balance: 1000, paid: false } });
  assert.deepEqual({ ...parse(await read(free)).today, resetsAt: null }, { used: 0, limit: 6, kind: "freeOnly", resetsAt: null });

  const fresh = setup({ limits, accounts: { balance: 1000, paid: true, createdAt: Date.now() - 3_600_000 } });
  assert.deepEqual({ ...parse(await read(fresh)).today, resetsAt: null }, { used: 0, limit: 9, kind: "newAccount", resetsAt: null });
});

test("usage: reading it spends nothing and starts no request", async () => {
  const rig = setup({ limits, accounts: { balance: 1000, paid: true } });
  for (let i = 0; i < 3; i++) assert.equal((await read(rig)).statusCode, 200);
  assert.equal(rig.accounts.calls.charge, 0);
  assert.equal(rig.respond.bodies.length, 0);
  assert.equal(await rig.store.get(`slot#${USER}#0`), null);
});

test("usage: sign-in required, GET only, a missing account, accounts down, and its own rate", async () => {
  const rig = setup({ limits: { ...limits, user: { ...limits.user, usagePerMinute: 2 } } });
  assert.equal((await read(rig, { token: null })).statusCode, 401);
  assert.equal((await read(rig, { token: "not-a-token" })).statusCode, 401);
  assert.equal((await read(rig, { method: "POST", body: {} })).statusCode, 405);

  assert.equal((await read(rig)).statusCode, 200);
  assert.equal((await read(rig)).statusCode, 200);
  const lookups = rig.accounts.calls.state;
  const over = await read(rig);
  assert.equal(rig.accounts.calls.state, lookups, "refused before the account lookup");
  assert.equal(over.statusCode, 429);
  assert.equal(parse(over).error.code, "usage_rate");
  assert.equal(over.headers["retry-after"], "60");
  // The next minute it answers again.
  rig.now.advance(60_000);
  assert.equal((await read(rig)).statusCode, 200);

  rig.accounts.user(USER).exists = false;
  rig.now.advance(60_000);
  assert.equal(parse(await read(rig)).error.code, "no_account");

  rig.accounts.down = true;
  const down = await read(rig);
  assert.ok(down.statusCode >= 500, down.body);
  assert.equal(parse(down).error.code, "accounts_down");
});
