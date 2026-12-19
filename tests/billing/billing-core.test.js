// What Stripe's events do to the ledger (supabase/functions/_shared/billing-core.js),
// against fake events and a fake database with the ledger's UNIQUE stripe_ref.
// Also: the plans file the edge functions deploy is the app's, byte for byte.
import "../helpers/home.js";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { handleEvent, priceIndex, BillingError, planCheckoutRefusal, checkoutUrls } from "../../supabase/functions/_shared/billing-core.js";
import { PLANS, PACKS, STARTER_CREDITS, CREDIT_USD, catalog } from "../../src/billing/plans.js";
import { STARTER_CREDITS as LEDGER_STARTER } from "../../src/billing/credits.js";
import { CREDIT_USD as MODELS_CREDIT_USD } from "../../src/agent/models.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const ENV = { STRIPE_PRICE_STARTER: "price_starter", STRIPE_PRICE_PRO: "price_pro", STRIPE_PRICE_PACK_1000: "price_p1000", STRIPE_PRICE_PACK_2600: "price_p2600" };
const USER = "00000000-0000-4000-8000-000000000001";

// charges: id -> { customer, grant (the stripe_ref it paid for), paid (cents) }
function fakeDb() {
  const ledger = [], subs = new Map(), reviews = [], customers = new Map([["cus_1", USER]]);
  const charges = new Map([
    ["ch_1", { customer: "cus_1", grant: "cs_test_1", paid: 1000 }],
    ["ch_pro", { customer: "cus_1", grant: "in_pro", paid: 3000 }],
    ["ch_big", { customer: "cus_1", grant: "cs_big", paid: 2500 }],
    ["ch_nogrant", { customer: "cus_1", grant: null, paid: 500 }],
    ["ch_orphan", { customer: "cus_nobody", grant: null, paid: 500 }],
  ]);
  return {
    ledger, subs, reviews,
    async customerOfCharge(id) { return charges.get(id)?.customer || null; },
    async userForCustomer(c) { return customers.get(c) || null; },
    async addCredits(row) {
      if (ledger.some((l) => l.stripe_ref === row.stripe_ref)) return { inserted: false };
      ledger.push(row);
      return { inserted: true };
    },
    async ledgerByRef(ref) { return ledger.find((l) => l.stripe_ref === ref) || null; },
    async adjustedFor(ref) { return ledger.filter((l) => l.grant_ref === ref).reduce((sum, l) => sum + l.amount, 0); },
    async grantForCharge(id) {
      const c = charges.get(id);
      const row = c?.grant && ledger.find((l) => l.stripe_ref === c.grant);
      return row ? { stripe_ref: c.grant, user_id: row.user_id, credits: row.amount, paid: c.paid } : null;
    },
    async recordReview(row) {
      if (reviews.some((r) => r.stripe_ref === row.stripe_ref)) return { inserted: false };
      reviews.push(row);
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
    { metadata: { user_id: USER, kind: "bonus", key: "pack-1000" } },
  ]) assert.equal((await handleEvent(checkout(over), { db, prices })).action, "ignored", JSON.stringify(over));
  // Paid for a pack Morse doesn't sell: nothing granted, kept for the owner.
  assert.equal((await handleEvent(checkout({ metadata: { user_id: USER, kind: "pack", key: "pack-1000000" } }), { db, prices })).action, "review");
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

test("money paid for something Morse can't match grants nothing and is kept for the owner, once; nothing paid is just ignored", async () => {
  const db = fakeDb();
  const r = await handleEvent(invoice("in_x", { lines: { data: [{ price: { id: "price_someone_elses" } }] } }), { db, prices });
  assert.equal(r.action, "review");
  assert.equal((await handleEvent(invoice("in_y", { lines: { data: [{ price: { id: "price_p1000" } }] } }), { db, prices })).action, "review", "a pack price on an invoice");
  assert.equal((await handleEvent(invoice("in_v", { currency: "eur" }), { db, prices })).action, "review");
  assert.equal((await handleEvent(invoice("in_z", { amount_paid: 0 }), { db, prices })).reason, "nothing was paid");
  // Price ids not set at all (the owner forgot a secret): every paid invoice is kept, not lost.
  assert.equal((await handleEvent(invoice("in_w"), { db, prices: priceIndex({}) })).action, "review");
  // Stripe sending the same event again keeps one row.
  await handleEvent(invoice("in_x", { lines: { data: [{ price: { id: "price_someone_elses" } }] } }), { db, prices });
  assert.equal(db.ledger.length, 0);
  assert.deepEqual(db.reviews.map((x) => x.stripe_ref), ["invoice.paid:in_x", "invoice.paid:in_y", "invoice.paid:in_v", "invoice.paid:in_w"]);
  assert.deepEqual({ ...db.reviews[0], reason: undefined }, {
    stripe_ref: "invoice.paid:in_x", event_id: "evt_in_x", event_type: "invoice.paid", object_id: "in_x", customer: "cus_1",
    amount_cents: 3000, currency: null, user_id: USER, reason: undefined,
  });
  // A pack session paid at another price, or in another currency.
  await handleEvent(checkout({ amount_subtotal: 100 }), { db, prices });
  await handleEvent(checkout({ id: "cs_eur", amount_subtotal: 1000, currency: "eur" }), { db, prices });
  assert.equal(db.reviews.length, 6);
  assert.equal(db.ledger.length, 0);
});

test("a plan change pays credits for the money collected for the new plan only, never a full month or the old plan's", async () => {
  const db = fakeDb();
  // Starter → Pro mid-month: Pro's remaining time is $20, Starter's unused time comes back as -$5, $15 is collected.
  // The unused Starter time already earned its credits, so only the $15 buys Pro credits.
  const change = (id, lines, over = {}) => invoice(id, { billing_reason: "subscription_update", amount_paid: 1500, lines: { data: lines }, ...over });
  const r = await handleEvent(change("in_up", [{ price: { id: "price_starter" }, amount: -500 }, { price: { id: "price_pro" }, amount: 2000 }]), { db, prices });
  assert.equal(r.action, "granted");
  assert.equal(r.amount, 1650, "$15 collected at Pro's rate (3,300 for $30), not the $20 line");
  assert.deepEqual(db.ledger.at(-1), { user_id: USER, amount: 1650, kind: "subscription", note: "Pro plan (change)", stripe_ref: "in_up" });
  // The old plan's line first changes nothing.
  await handleEvent(change("in_up2", [{ price: { id: "price_pro" }, amount: 2000 }, { price: { id: "price_starter" }, amount: -500 }]), { db, prices });
  assert.equal(db.ledger.at(-1).amount, 1650);
  // Tax collected buys nothing.
  await handleEvent(change("in_tax", [{ price: { id: "price_pro" }, amount: 2000 }], { amount_paid: 2200, tax: 200 }), { db, prices });
  assert.equal(db.ledger.at(-1).amount, 2200, "$20 before tax");
  // A customer balance that paid part of it isn't money collected.
  await handleEvent(change("in_bal", [{ price: { id: "price_pro" }, amount: 2000 }], { amount_paid: 500 }), { db, prices });
  assert.equal(db.ledger.at(-1).amount, 550);
  // Nothing paid for the new plan: nothing.
  assert.equal((await handleEvent(change("in_none", [{ price: { id: "price_pro" }, amount: -1500 }, { price: { id: "price_starter" }, amount: 0 }]), { db, prices })).action, "ignored");
  // A downgrade that leaves a credit on the customer's Stripe balance: no credits move, the owner sees it.
  const down = await handleEvent(change("in_down", [{ price: { id: "price_pro" }, amount: -1500 }, { price: { id: "price_starter" }, amount: 500 }], { amount_paid: 0, total: -1000 }), { db, prices });
  assert.equal(down.action, "review");
  assert.match(db.reviews.at(-1).reason, /credit on the customer's Stripe balance/);
  // Never more than a month of the new plan.
  await handleEvent(change("in_odd", [{ price: { id: "price_pro" }, amount: 9000 }], { amount_paid: 9000 }), { db, prices });
  assert.equal(db.ledger.at(-1).amount, 3300);
  // A new month charged at something other than the plan's price (a coupon), or for a reason it doesn't know: kept for the owner.
  assert.equal((await handleEvent(invoice("in_coupon", { lines: { data: [{ price: { id: "price_pro" }, amount: 1500 }] } }), { db, prices })).action, "review");
  assert.equal((await handleEvent(invoice("in_manual", { billing_reason: "manual" }), { db, prices })).action, "review");
  assert.equal((await handleEvent(invoice("in_ok", { lines: { data: [{ price: { id: "price_pro" }, amount: 3000 }] } }), { db, prices })).amount, 3300);
  // A new month whose line says the price but whose money doesn't: a balance or discount paid part of it.
  assert.equal((await handleEvent(invoice("in_part", { amount_paid: 2000, lines: { data: [{ price: { id: "price_pro" }, amount: 3000 }] } }), { db, prices })).action, "review");
  // With tax on top: the plan's price before tax is what counts.
  assert.equal((await handleEvent(invoice("in_taxed", { amount_paid: 3240, total_taxes: [{ amount: 240 }], lines: { data: [{ price: { id: "price_pro" }, amount: 3000 }] } }), { db, prices })).amount, 3300);
  assert.equal((await handleEvent(invoice("in_short", { amount_paid: 3000, tax: 240, lines: { data: [{ price: { id: "price_pro" }, amount: 3000 }] } }), { db, prices })).action, "review");
});

test("one plan per person: a second plan checkout is refused while one is live", () => {
  assert.equal(planCheckoutRefusal([]), null);
  assert.equal(planCheckoutRefusal(null), null);
  assert.equal(planCheckoutRefusal([{ status: "canceled" }, { status: "incomplete_expired" }]), null);
  for (const status of ["active", "trialing", "past_due", "unpaid"]) {
    assert.match(planCheckoutRefusal([{ status: "canceled" }, { status }]), /already have a plan.*Manage plan/, status);
  }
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
  assert.equal((await handleEvent(checkout({ amount_subtotal: 100 }), { db, prices })).action, "review");
  assert.equal((await handleEvent(checkout({ amount_subtotal: 1000, currency: "eur" }), { db, prices })).action, "review");
  assert.equal((await handleEvent(checkout({ id: "cs_ok", amount_subtotal: 1000, currency: "usd" }), { db, prices })).action, "granted");
  assert.equal(total(db), 1000);
});

test("refunds and disputes take back the same share of the credits that payment granted, once each; a won dispute gives them back", async () => {
  const db = fakeDb();
  await handleEvent(checkout(), { db, prices });
  const refund = (id, amount, over = {}) => ({ id: `evt_${id}`, type: "refund.created", data: { object: { id, amount, currency: "usd", charge: "ch_1", status: "succeeded", ...over } } });
  assert.equal((await handleEvent(refund("re_1", 400), { db, prices })).action, "granted");
  assert.equal((await handleEvent(refund("re_1", 400), { db, prices })).action, "duplicate");
  assert.equal((await handleEvent({ ...refund("re_1", 400), type: "refund.updated" }, { db, prices })).action, "duplicate");
  assert.equal(total(db), 600);
  const dispute = (type) => ({ id: "evt_d", type, data: { object: { id: "dp_1", amount: 600, currency: "usd", charge: "ch_1" } } });
  await handleEvent(dispute("charge.dispute.created"), { db, prices });
  await handleEvent(dispute("charge.dispute.created"), { db, prices });
  assert.equal(total(db), 0);
  await handleEvent(dispute("charge.dispute.funds_reinstated"), { db, prices });
  assert.equal(total(db), 600);
  assert.deepEqual(db.ledger.filter((l) => l.kind === "refund").map((l) => [l.stripe_ref, l.amount, l.grant_ref]), [["refund:re_1", -400, "cs_test_1"], ["dispute:dp_1", -600, "cs_test_1"], ["dispute-won:dp_1", 600, "cs_test_1"]]);
});

test("a refunded Pro month or 2,600 pack takes back all its credits, not just its price in cents; partial refunds add up and stop at the grant", async () => {
  const db = fakeDb();
  await handleEvent(invoice("in_pro", { billing_reason: "subscription_create" }), { db, prices });
  await handleEvent(checkout({ id: "cs_big", metadata: { user_id: USER, kind: "pack", key: "pack-2600" } }), { db, prices });
  assert.equal(total(db), 5900);
  const refund = (id, amount, charge, over = {}) => ({ id: `evt_${id}`, type: "refund.created", data: { object: { id, amount, currency: "usd", charge, status: "succeeded", ...over } } });
  // $25 back on the 2,600 pack: all 2,600 credits (the old 1-cent-per-credit took only 2,500).
  assert.equal((await handleEvent(refund("re_big", 2500, "ch_big"), { db, prices })).amount, -2600);
  // Pro, refunded in two halves: 1,650 each, then nothing is left to take.
  assert.equal((await handleEvent(refund("re_a", 1500, "ch_pro"), { db, prices })).amount, -1650);
  assert.equal((await handleEvent(refund("re_b", 1500, "ch_pro"), { db, prices })).amount, -1650);
  assert.equal((await handleEvent(refund("re_c", 100, "ch_pro"), { db, prices })).action, "ignored");
  assert.equal(total(db), 0);
  // A refund that fails afterwards gives its credits back, once.
  const failed = { ...refund("re_a", 1500, "ch_pro", { status: "failed" }), type: "refund.updated" };
  assert.equal((await handleEvent(failed, { db, prices })).amount, 1650);
  assert.equal((await handleEvent(failed, { db, prices })).action, "duplicate");
  assert.equal((await handleEvent({ ...refund("re_never", 100, "ch_pro", { status: "canceled" }), type: "refund.updated" }, { db, prices })).action, "ignored", "nothing was taken for it");
  assert.equal(total(db), 1650);
  // Money back on a charge that granted nothing: kept for the owner. No account at all: Stripe tries again.
  assert.equal((await handleEvent(refund("re_x", 500, "ch_nogrant"), { db, prices })).action, "review");
  await assert.rejects(handleEvent(refund("re_y", 100, "ch_orphan"), { db, prices }), BillingError);
});

test("after paying, Stripe sends people to the site's /paid page; after cancelling, back to the site", () => {
  assert.deepEqual(checkoutUrls(undefined), { success: "https://trymorse.xyz/paid", cancel: "https://trymorse.xyz/" });
  assert.deepEqual(checkoutUrls("https://morse.example/"), { success: "https://morse.example/paid", cancel: "https://morse.example/" });
  assert.deepEqual(checkoutUrls("https://morse.example/app//"), { success: "https://morse.example/app/paid", cancel: "https://morse.example/app/" });
  const src = readFileSync(path.join(ROOT, "supabase/functions/create-checkout/index.ts"), "utf8");
  assert.match(src, /success_url: urls\.success/);
  assert.doesNotMatch(src, /paid=1/);
});

test("checkout goes through Managed Payments and asks for the terms, as the owner chose", () => {
  const src = readFileSync(path.join(ROOT, "supabase/functions/create-checkout/index.ts"), "utf8");
  for (const want of [/managed_payments: \{ enabled: true \}/, /consent_collection: \{ terms_of_service: "required" \}/, /billing_address_collection: "auto"/, /planCheckoutRefusal\(subs\)/, /portal: true \}, 409/]) assert.match(src, want);
  // Stripe is the merchant of record and refuses these on a Managed Payments session.
  for (const refused of [/automatic_tax:/, /customer_update:/, /tax_id_collection:/, /payment_method_types:/, /invoice_creation:/]) assert.doesNotMatch(src, refused);
});

test("every function uses one Stripe SDK, on an API version Managed Payments accepts", () => {
  const fns = ["supabase/functions/_shared/stripe.ts", "supabase/functions/stripe-webhook/index.ts"];
  const pins = fns.map((f) => readFileSync(path.join(ROOT, f), "utf8").match(/npm:stripe@(\d+)\.(\d+)\.(\d+)/));
  for (const [i, m] of pins.entries()) assert.ok(m, `${fns[i]} pins npm:stripe@x.y.z`);
  assert.equal(new Set(pins.map((m) => m[0])).size, 1, "one version everywhere");
  // stripe-node 18 is the first on the basil API (2025-03-31.basil), the oldest Managed Payments takes.
  assert.ok(Number(pins[0][1]) >= 18, `stripe@${pins[0][1]} is older than basil`);
});

test("a refund on a plan finds its invoice through the invoice payment, not charge.invoice (gone in basil)", () => {
  const src = readFileSync(path.join(ROOT, "supabase/functions/stripe-webhook/index.ts"), "utf8");
  assert.match(src, /invoicePayments\.list\(\{ payment: \{ type: "payment_intent", payment_intent: pi \}/);
  assert.doesNotMatch(src, /charge\.invoice\b(?! away)/);
  assert.match(src, /checkout\.sessions\.list\(\{ payment_intent: pi/, "a pack's refund still finds its Checkout Session");
});
