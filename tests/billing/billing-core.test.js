// What Stripe's events do to the ledger (supabase/functions/_shared/billing-core.js),
// against fake events and a fake database with the ledger's UNIQUE stripe_ref.
// Also: the plans file the edge functions deploy is the app's, byte for byte.
import "../helpers/home.js";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { handleEvent, priceIndex, BillingError } from "../../supabase/functions/_shared/billing-core.js";
import { PLANS, PACKS, STARTER_CREDITS, CREDIT_USD, catalog } from "../../src/billing/plans.js";
import { STARTER_CREDITS as LEDGER_STARTER } from "../../src/billing/credits.js";
import { CREDIT_USD as MODELS_CREDIT_USD } from "../../src/agent/models.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const ENV = { STRIPE_PRICE_STARTER: "price_starter", STRIPE_PRICE_PRO: "price_pro", STRIPE_PRICE_PACK_1000: "price_p1000", STRIPE_PRICE_PACK_2600: "price_p2600" };
const USER = "00000000-0000-4000-8000-000000000001";

function fakeDb() {
  const ledger = [], subs = new Map(), customers = new Map([["cus_1", USER]]), charges = new Map([["ch_1", "cus_1"], ["ch_orphan", "cus_nobody"]]);
  return {
    ledger, subs,
    async customerOfCharge(id) { return charges.get(id) || null; },
    async userForCustomer(c) { return customers.get(c) || null; },
    async addCredits(row) {
      if (ledger.some((l) => l.stripe_ref === row.stripe_ref)) return { inserted: false };
      ledger.push(row);
      return { inserted: true };
    },
    async getSubscription(id) { return subs.get(id) || null; },
    async saveSubscription(row) { subs.set(row.id, row); },
  };
}
const prices = priceIndex(ENV);
const total = (db) => db.ledger.reduce((s, l) => s + l.amount, 0);

const checkout = (over = {}) => ({
  id: "evt_1", type: "checkout.session.completed", created: 1_800_000_000,
  data: { object: { id: "cs_test_1", mode: "payment", payment_status: "paid", customer: "cus_1", client_reference_id: USER, metadata: { user_id: USER, kind: "pack", key: "pack-1000" }, ...over } },
});
const invoice = (id, over = {}) => ({
  id: `evt_${id}`, type: "invoice.paid", created: 1_800_000_000,
  data: { object: { id, customer: "cus_1", amount_paid: 3000, billing_reason: "subscription_cycle", lines: { data: [{ price: { id: "price_pro" } }] }, ...over } },
});

test("one config: the owner's plans, packs and starter credits, mirrored for the edge functions", () => {
  assert.equal(readFileSync(path.join(ROOT, "supabase/functions/_shared/plans.js"), "utf8"), readFileSync(path.join(ROOT, "src/billing/plans.js"), "utf8"),
    "supabase/functions/_shared/plans.js must be a copy of src/billing/plans.js");
  assert.equal(STARTER_CREDITS, LEDGER_STARTER);
  assert.equal(CREDIT_USD, MODELS_CREDIT_USD);
  assert.equal(STARTER_CREDITS, 250);
  assert.deepEqual(PLANS.map((p) => [p.key, p.usd, p.credits]), [["starter", 10, 1000], ["pro", 30, 3300]]);
  assert.deepEqual(PACKS.map((p) => [p.key, p.usd, p.credits]), [["pack-1000", 10, 1000], ["pack-2600", 25, 2600]]);
  for (const o of [...PLANS, ...PACKS]) {
    const paidFor = Math.round(o.usd / CREDIT_USD);
    // At most 10% more credits than paid for, so every credit keeps a margin above 50% (models.js MARGIN is 60%).
    assert.ok(o.credits >= paidFor && o.credits <= paidFor * 1.1, `${o.key}: ${o.credits} credits for $${o.usd}`);
    assert.match(o.priceEnv, /^STRIPE_PRICE_[A-Z0-9_]+$/);
  }
  // The newest migration that sets the starter grant says STARTER_CREDITS; the applied ones stay as they were.
  const sql = readFileSync(path.join(ROOT, "supabase/migrations/20261129000000_starter_credits_250.sql"), "utf8");
  assert.match(sql, new RegExp(`select ${STARTER_CREDITS}::numeric`), "the sign-up grant is STARTER_CREDITS");
  assert.deepEqual(Object.keys(catalog()), ["plans", "packs", "creditUsd"]);
});

test("a pack purchase grants its credits once, even when Stripe sends the event again", async () => {
  const db = fakeDb();
  const first = await handleEvent(checkout(), { db, prices });
  assert.equal(first.action, "granted");
  assert.deepEqual(db.ledger, [{ user_id: USER, amount: 1000, kind: "purchase", note: "1,000 credits", stripe_ref: "cs_test_1" }]);
  assert.equal((await handleEvent(checkout(), { db, prices })).action, "duplicate");
  assert.equal((await handleEvent({ ...checkout(), type: "checkout.session.async_payment_succeeded" }, { db, prices })).action, "duplicate");
  assert.equal(total(db), 1000);
  // Another purchase is another Checkout Session.
  await handleEvent(checkout({ id: "cs_test_2", metadata: { user_id: USER, kind: "pack", key: "pack-2600" } }), { db, prices });
  assert.equal(total(db), 3600);
});

test("checkout events that aren't a paid pack grant nothing", async () => {
  const db = fakeDb();
  for (const over of [
    { payment_status: "unpaid" },
    { mode: "subscription", metadata: { user_id: USER, kind: "plan", key: "pro" } },
    { metadata: { user_id: USER, kind: "pack", key: "pack-1000000" } },
    { metadata: { user_id: USER, kind: "bonus", key: "pack-1000" } },
  ]) assert.equal((await handleEvent(checkout(over), { db, prices })).action, "ignored", JSON.stringify(over));
  assert.equal(db.ledger.length, 0);
  await assert.rejects(handleEvent(checkout({ customer: "cus_unknown", client_reference_id: null, metadata: { kind: "pack", key: "pack-1000" } }), { db, prices }), BillingError);
});

test("invoice.paid grants the plan's credits each period, once per invoice", async () => {
  const db = fakeDb();
  assert.equal((await handleEvent(invoice("in_1", { billing_reason: "subscription_create" }), { db, prices })).action, "granted");
  assert.equal((await handleEvent(invoice("in_1"), { db, prices })).action, "duplicate");
  assert.equal((await handleEvent(invoice("in_2"), { db, prices })).action, "granted");
  assert.deepEqual(db.ledger.map((l) => [l.stripe_ref, l.amount, l.kind]), [["in_1", 3300, "subscription"], ["in_2", 3300, "subscription"]]);
  // Newer Stripe API versions put the price under pricing.price_details.
  await handleEvent(invoice("in_3", { lines: { data: [{ pricing: { price_details: { price: "price_starter" } } }] } }), { db, prices });
  assert.equal(db.ledger.at(-1).amount, 1000);
  // A customer not on a profile yet: found by the subscription's metadata.
  await handleEvent(invoice("in_4", { customer: "cus_new", parent: { subscription_details: { metadata: { user_id: USER } } } }), { db, prices });
  assert.equal(db.ledger.at(-1).user_id, USER);
  // Nobody to give it to: an error, so Stripe tries again.
  await assert.rejects(handleEvent(invoice("in_5", { customer: "cus_new" }), { db, prices }), BillingError);
});

test("an unknown price, a pack price on an invoice, or nothing paid grants nothing", async () => {
  const db = fakeDb();
  assert.equal((await handleEvent(invoice("in_x", { lines: { data: [{ price: { id: "price_someone_elses" } }] } }), { db, prices })).reason, "unknown price");
  assert.equal((await handleEvent(invoice("in_y", { lines: { data: [{ price: { id: "price_p1000" } }] } }), { db, prices })).action, "ignored");
  assert.equal((await handleEvent(invoice("in_z", { amount_paid: 0 }), { db, prices })).reason, "nothing was paid");
  // Price ids not set at all: nothing is a known price.
  assert.equal((await handleEvent(invoice("in_w"), { db, prices: priceIndex({}) })).action, "ignored");
  assert.equal(db.ledger.length, 0);
});

test("subscription events keep the subscriptions table in step, newest wins", async () => {
  const db = fakeDb();
  const sub = (type, created, over = {}) => ({ id: `evt_${created}`, type, created, data: { object: {
    id: "sub_1", customer: "cus_1", status: "active", cancel_at_period_end: false,
    items: { data: [{ price: { id: "price_pro" }, current_period_end: 1_802_592_000 }] }, ...over } } });
  let r = await handleEvent(sub("customer.subscription.created", 100), { db, prices });
  assert.equal(r.action, "saved");
  assert.deepEqual({ ...db.subs.get("sub_1"), event_at: undefined }, {
    id: "sub_1", user_id: USER, status: "active", plan: "pro", price_id: "price_pro",
    current_period_end: new Date(1_802_592_000 * 1000).toISOString(), cancel_at_period_end: false, event_at: undefined,
  });
  await handleEvent(sub("customer.subscription.updated", 300, { cancel_at_period_end: true }), { db, prices });
  assert.equal(db.subs.get("sub_1").cancel_at_period_end, true);
  r = await handleEvent(sub("customer.subscription.updated", 200, { status: "past_due" }), { db, prices });
  assert.equal(r.action, "ignored", "an older event arriving late changes nothing");
  assert.equal(db.subs.get("sub_1").status, "active");
  await handleEvent(sub("customer.subscription.deleted", 400), { db, prices });
  assert.equal(db.subs.get("sub_1").status, "canceled");
  assert.equal(db.ledger.length, 0, "subscription events never grant credits");
});

test("events it doesn't handle are ignored, and garbage is refused", async () => {
  const db = fakeDb();
  assert.equal((await handleEvent({ type: "charge.refunded", data: { object: {} } }, { db, prices })).action, "ignored");
  await assert.rejects(handleEvent(null, { db, prices }), (e) => e.status === 400);
});

test("a pack session whose price isn't the pack's grants nothing", async () => {
  const db = fakeDb();
  assert.equal((await handleEvent(checkout({ amount_subtotal: 100 }), { db, prices })).action, "ignored");
  assert.equal((await handleEvent(checkout({ amount_subtotal: 1000, currency: "eur" }), { db, prices })).action, "ignored");
  assert.equal((await handleEvent(checkout({ id: "cs_ok", amount_subtotal: 1000, currency: "usd" }), { db, prices })).action, "granted");
  assert.equal(total(db), 1000);
});

test("refunds and disputes take the credits back, once each; a won dispute gives them back", async () => {
  const db = fakeDb();
  await handleEvent(checkout(), { db, prices });
  const refund = (id, amount, over = {}) => ({ id: `evt_${id}`, type: "refund.created", data: { object: { id, amount, currency: "usd", charge: "ch_1", status: "succeeded", ...over } } });
  assert.equal((await handleEvent(refund("re_1", 400), { db, prices })).action, "granted");
  assert.equal((await handleEvent(refund("re_1", 400), { db, prices })).action, "duplicate");
  assert.equal((await handleEvent({ ...refund("re_1", 400), type: "refund.updated" }, { db, prices })).action, "duplicate");
  assert.equal((await handleEvent(refund("re_2", 100, { status: "failed" }), { db, prices })).action, "ignored");
  assert.equal(total(db), 600);
  const dispute = (type) => ({ id: "evt_d", type, data: { object: { id: "dp_1", amount: 600, currency: "usd", charge: "ch_1" } } });
  await handleEvent(dispute("charge.dispute.created"), { db, prices });
  await handleEvent(dispute("charge.dispute.created"), { db, prices });
  assert.equal(total(db), 0);
  await handleEvent(dispute("charge.dispute.funds_reinstated"), { db, prices });
  assert.equal(total(db), 600);
  assert.deepEqual(db.ledger.filter((l) => l.kind === "refund").map((l) => l.stripe_ref), ["refund:re_1", "dispute:dp_1", "dispute-won:dp_1"]);
  // No account to take them from: Stripe should send it again, so it fails.
  await assert.rejects(handleEvent(refund("re_3", 100, { charge: "ch_orphan" }), { db, prices }), BillingError);
});
