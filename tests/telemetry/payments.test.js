// Payments, read from the person's own ledger rows and reported once each.
import test from "node:test";
import assert from "node:assert/strict";
import { createPaymentReports, paymentEvents } from "../../src/telemetry/payments.js";
import { accountMethods } from "../../src/account/index.js";
import { fakeWire, telemetryOn } from "./wire.js";

const USER = "11111111-2222-4333-8444-555555555555";
const ROWS = [
  { id: 1, amount: 1000, kind: "purchase", note: "1,000 credits", created_at: "2026-12-01T10:00:00Z", stripe_ref: "cs_1" },
  { id: 2, amount: 3300, kind: "subscription", note: "Pro plan", created_at: "2026-12-05T10:00:00Z", stripe_ref: "in_1" },
  { id: 3, amount: 1650, kind: "subscription", note: "Pro plan (change)", created_at: "2026-12-06T10:00:00Z", stripe_ref: "in_2" },
  { id: 4, amount: -500, kind: "refund", note: "Refunded", created_at: "2026-12-07T10:00:00Z", stripe_ref: "refund:re_1", grant_ref: "cs_1" },
  { id: 5, amount: 9, kind: "purchase", note: "something else", created_at: "2026-12-08T10:00:00Z", stripe_ref: "cs_2" },
];
const accountOn = (rows = ROWS, extra = {}) => ({
  status: async () => ({ configured: true, signedIn: true, email: "a@b.co", userId: USER }),
  rpc: async () => ({ balance: 10, plan: "pro", status: "active" }),
  select: async () => rows, ...extra,
});

test("ledger rows as payments: dollars, the offer, the first one, refunds", () => {
  const got = paymentEvents(ROWS);
  assert.deepEqual(got.map((e) => [e.event, e.props.kind, e.props.offer, e.props.amount_usd, e.props.first_payment]), [
    ["payment_received", "pack", "pack-1000", 10, true],
    ["payment_received", "plan", "pro", 30, false],
    ["payment_received", "plan", "pro", 15, false],
    ["payment_refunded", "pack", "pack-1000", 5, undefined],
  ]);
  assert.deepEqual(paymentEvents(ROWS).map((e) => e.uuid), got.map((e) => e.uuid), "the same payment always has the same id");
  assert.equal(new Set(got.map((e) => e.uuid)).size, 4);
});

test("each payment goes out once, at its own time, under the account, with the plan on what follows", async () => {
  const wire = fakeWire();
  const telemetry = telemetryOn(wire, { flushAt: 1000 });
  telemetry.identify(USER);
  const reports = createPaymentReports({ account: accountOn(), telemetry });
  assert.equal(await reports.check(), 4);
  assert.equal(await reports.check(), 0);
  telemetry.setPlan("pro");
  telemetry.capture("checkout_opened", { kind: "pack", offer: "pack-2600", price_usd: 25 });
  await telemetry.shutdown();
  const paid = wire.named("payment_received");
  assert.equal(paid.length, 3);
  assert.equal(paid[0].distinct_id, USER);
  assert.equal(new Date(paid[0].timestamp).toISOString(), "2026-12-01T10:00:00.000Z");
  assert.equal(paid[0].uuid, paymentEvents(ROWS)[0].uuid);
  assert.equal(paid[0].properties.$set, undefined, "an old payment doesn't say how the person is set up now");
  assert.equal(wire.named("checkout_opened")[0].properties.$set.plan, "pro");
  assert.ok(!wire.rawText().includes("a@b.co") && !wire.rawText().includes("cs_1"), "no email, no Stripe id");
});

test("signed out, switched off, or someone else signed in meanwhile: nothing", async () => {
  const wire = fakeWire();
  const telemetry = telemetryOn(wire, { flushAt: 1000 });
  assert.equal(await createPaymentReports({ account: accountOn(ROWS, { status: async () => ({ signedIn: false }) }), telemetry }).check(), 0);
  assert.equal(await createPaymentReports({ account: accountOn(), telemetry }).check(), 0, "reports aren't under this account");
  telemetry.identify(USER);
  telemetry.setEnabled(false);
  assert.equal(await createPaymentReports({ account: accountOn(), telemetry }).check(), 0);
  await telemetry.shutdown();
  assert.equal(wire.requests.length, 0);
});

test("signing in, opening the pay page and signing out are reported", async () => {
  const wire = fakeWire();
  const telemetry = telemetryOn(wire, { flushAt: 1000 });
  const account = accountOn([], { verify: async () => ({ userId: USER }), signOut: async () => {}, signedIn: async () => true, invoke: async () => ({ url: "https://checkout.stripe.com/x" }) });
  const m = accountMethods({ account, credits: {}, telemetry });
  await m["account.verify"]({ email: "a@b.co", code: "123456" });
  await m["billing.checkout"]({ kind: "plan", key: "starter" });
  await m["account.signOut"]();
  await telemetry.shutdown();
  assert.equal(wire.named("signed_in")[0].properties.method, "email");
  assert.equal(wire.named("signed_in")[0].distinct_id, USER);
  assert.equal(wire.named("signed_in")[0].properties.plan, "pro");
  assert.deepEqual([wire.named("checkout_opened")[0].properties.offer, wire.named("checkout_opened")[0].properties.price_usd], ["starter", 10]);
  assert.equal(wire.named("signed_out")[0].distinct_id, USER);
});
