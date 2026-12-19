// What a Stripe event does to the credit ledger and the subscriptions table.
// Plain JavaScript with no Deno, Stripe or Supabase imports, so the Node tests
// (tests/billing/billing-core.test.js) run it against fake events and a fake
// database, and the stripe-webhook function runs the same code.
//
//   const prices = priceIndex(env)              price id -> { kind, offer }, from the STRIPE_PRICE_* secrets
//   await handleEvent(event, { db, prices })    -> { action, reason?, ... }
//   planCheckoutRefusal(subscriptions)          -> words for the person, or null (create-checkout)
//   checkoutUrls(base)                          -> { success: <base>/paid, cancel: <base>/ } (create-checkout)
//
// db, the only way out (the webhook backs it with the service role):
//   userForCustomer(customerId)  -> user id or null      (profiles.stripe_customer_id)
//   addCredits(row)              -> { inserted }          insert into credit_ledger;
//                                   inserted: false when row.stripe_ref is already there
//   ledgerByRef(stripeRef)       -> the ledger row with that stripe_ref, or null
//   adjustedFor(grantRef)        -> the sum of the rows taken back from (or given back to) that grant
//   grantForCharge(chargeId)     -> { stripe_ref, user_id, credits, paid } for the grant a charge paid
//                                   for (paid: the charge's amount in cents), or null
//   recordReview(row)            -> { inserted }          a paid event Morse couldn't match (billing_review)
//   getSubscription(id)          -> row or null
//   saveSubscription(row)        -> void                  insert or update by id
//   customerOfCharge(chargeId)   -> customer id or null   (Stripe: the charge a refund or dispute is about)
//
// Idempotency: every ledger row from Stripe carries a stripe_ref, UNIQUE in
// credit_ledger (billing_review has its own). Stripe sends an event again when
// it isn't sure we got it; the second insert does nothing.
//
// What grants credits:
//   checkout.session.completed / .async_payment_succeeded, mode "payment",
//     paid, metadata.kind "pack": the pack's credits, once per Checkout Session.
//   invoice.paid for a plan's price, with money actually paid:
//     - billing_reason subscription_create or subscription_cycle: the plan's
//       monthly credits, once per invoice (so once each billing period);
//     - billing_reason subscription_update (a plan change, prorated): credits
//       in proportion to what was paid for the new plan's lines, never for
//       the old plan's (its unused time comes back as a negative line).
// What takes credits back, in proportion to what was paid:
//   refund.created / .updated: refunded amount / charge amount × the credits
//     that charge granted, never more than is left of them, once per refund.
//     A refund that fails afterwards gives its credits back, once.
//   charge.dispute.created: the same for the disputed amount; if the dispute
//     is won (charge.dispute.funds_reinstated) it is given back once.
//   The balance may go below zero; spending then stops until it is above zero.
// A payment it can't match (a price, amount, currency or reason this file
// doesn't expect) grants nothing and is recorded in billing_review for the
// owner, answered 200 so Stripe doesn't retry it forever (supabase/README.md).

import { PLANS, PACKS, packByKey } from "./plans.js";

export class BillingError extends Error {
  constructor(message, status = 500) { super(message); this.name = "BillingError"; this.status = status; }
}

/** price id -> { kind: "plan" | "pack", offer } from the secrets that hold them (env: { STRIPE_PRICE_PRO: "price_..." }). */
export function priceIndex(env = {}) {
  const get = typeof env === "function" ? env : (k) => env[k];
  const map = new Map();
  for (const offer of PLANS) { const id = get(offer.priceEnv); if (id) map.set(id, { kind: "plan", offer }); }
  for (const offer of PACKS) { const id = get(offer.priceEnv); if (id) map.set(id, { kind: "pack", offer }); }
  return map;
}

const idOf = (v) => (typeof v === "string" ? v : v && typeof v === "object" ? v.id || null : null);
const secs = (t) => (Number.isFinite(t) ? new Date(t * 1000).toISOString() : null);

// The price of an invoice line or a subscription item, across Stripe API versions
// (older: line.price; newer: line.pricing.price_details.price).
function priceOfLine(line) {
  return idOf(line?.price) || idOf(line?.pricing?.price_details?.price) || idOf(line?.plan) || null;
}

async function userFor({ db, customer, metadata }) {
  const fromCustomer = customer ? await db.userForCustomer(customer) : null;
  return fromCustomer || metadata?.user_id || null;
}

async function grant(db, row) {
  const { inserted } = await db.addCredits(row);
  return inserted ? { action: "granted", amount: row.amount, user_id: row.user_id, stripe_ref: row.stripe_ref } : { action: "duplicate", stripe_ref: row.stripe_ref };
}

const cents = (offer) => Math.round(offer.usd * 100);
// Credits to the cent: the ledger keeps two decimals.
const round2 = (n) => Math.round(n * 100) / 100;

/**
 * A paid event Morse couldn't match: nothing is granted, and it is kept in
 * billing_review (once per event and object) for the owner to settle by hand.
 */
async function review(db, event, obj, reason, extra = {}) {
  if (typeof db.recordReview === "function") {
    await db.recordReview({
      stripe_ref: `${event.type}:${obj.id || event.id}`,
      event_id: event.id || null,
      event_type: event.type,
      object_id: obj.id || null,
      customer: idOf(obj.customer),
      amount_cents: Number.isFinite(extra.amount) ? extra.amount : null,
      currency: obj.currency ? String(obj.currency).toLowerCase() : null,
      user_id: extra.user || null,
      reason,
    });
  }
  return { action: "review", reason };
}

/**
 * Where Stripe sends the person back: after paying, the site's /paid page
 * ("Payment received, your credits are on the way"); after cancelling, the
 * return page itself. base: MORSE_RETURN_URL, or the site.
 */
export function checkoutUrls(base) {
  const root = String(base || DEFAULT_RETURN_URL).replace(/\/+$/, "");
  return { success: `${root}/paid`, cancel: `${root}/` };
}
export const DEFAULT_RETURN_URL = "https://trymorse.xyz";

/** Subscription states that mean the person already has a plan. */
export const LIVE_SUBSCRIPTION = ["active", "trialing", "past_due", "unpaid"];

/**
 * create-checkout: a second plan is refused, so nobody pays for two. Returns
 * the words to show, or null when a plan checkout may start.
 */
export function planCheckoutRefusal(subscriptions) {
  const live = (Array.isArray(subscriptions) ? subscriptions : []).some((s) => LIVE_SUBSCRIPTION.includes(String(s?.status)));
  return live ? "You already have a plan. Change or cancel it with Manage plan." : null;
}

async function onCheckout(session, event, { db }) {
  if (session.mode !== "payment") return { action: "ignored", reason: "not a one-off payment (plans are granted on invoice.paid)" };
  if (session.payment_status !== "paid") return { action: "ignored", reason: "not paid yet" };
  const meta = session.metadata || {};
  if (meta.kind !== "pack") return { action: "ignored", reason: "not a credit pack" };
  const user = meta.user_id || session.client_reference_id || (await userFor({ db, customer: idOf(session.customer) }));
  const paid = Number.isFinite(session.amount_subtotal) ? session.amount_subtotal : null;
  const pack = packByKey(meta.key);
  // Paid, but not for a pack as Morse sells it: nothing granted, kept for the owner.
  if (!pack) return review(db, event, session, `paid for an unknown pack "${meta.key}"`, { amount: paid, user });
  // The pack's price is what was charged before tax. A session made some other
  // way (a payment link, a hand-made session) with pack metadata but another
  // price grants nothing.
  if (paid != null && paid !== cents(pack)) {
    return review(db, event, session, `paid ${paid} cents, but ${pack.key} costs ${cents(pack)}`, { amount: paid, user });
  }
  if (session.currency && String(session.currency).toLowerCase() !== "usd") return review(db, event, session, `paid in ${session.currency}, not usd`, { amount: paid, user });
  if (!user) throw new BillingError(`Checkout Session ${session.id} has no user.`);
  return grant(db, { user_id: user, amount: pack.credits, kind: "purchase", note: pack.name, stripe_ref: session.id });
}

// The money actually collected for an invoice, before tax: what credits may
// be granted against. A customer balance or a discount that paid part of it
// isn't money Morse received for this invoice.
function collectedBeforeTax(invoice) {
  const sum = (list) => (Array.isArray(list) ? list.reduce((n, t) => n + (Number(t?.amount) || 0), 0) : 0);
  const tax = Number.isFinite(invoice.tax) ? invoice.tax : sum(invoice.total_taxes) || sum(invoice.total_tax_amounts);
  return Math.max(0, (Number(invoice.amount_paid) || 0) - tax);
}

async function onInvoicePaid(invoice, event, { db, prices }) {
  const lines = invoice.lines?.data || [];
  if (!(invoice.amount_paid > 0)) {
    // A downgrade: Stripe pays nothing now and leaves a credit on the customer's
    // balance for the old plan's unused time. No credits move, but the owner sees it.
    const credited = invoice.billing_reason === "subscription_update" && lines.some((l) => Number(l.amount) < 0 && prices.get(priceOfLine(l))?.kind === "plan");
    if (credited) {
      const user = await userFor({ db, customer: idOf(invoice.customer), metadata: invoice.parent?.subscription_details?.metadata || invoice.subscription_details?.metadata || {} });
      return review(db, event, invoice, "a plan change left a credit on the customer's Stripe balance; credits already granted were kept", { amount: invoice.total, user });
    }
    return { action: "ignored", reason: "nothing was paid" };
  }
  const metadata = invoice.parent?.subscription_details?.metadata || invoice.subscription_details?.metadata || lines[0]?.metadata || {};
  const user = await userFor({ db, customer: idOf(invoice.customer), metadata });
  const later = (reason) => review(db, event, invoice, reason, { amount: invoice.amount_paid, user });
  if (invoice.currency && String(invoice.currency).toLowerCase() !== "usd") return later(`paid in ${invoice.currency}, not usd`);
  const planLines = [];
  for (const line of lines) {
    const hit = prices.get(priceOfLine(line));
    if (hit?.kind === "plan") planLines.push({ line, plan: hit.offer });
  }
  if (!planLines.length) return later("a paid invoice with no Morse plan price on it");
  // Paid, but no account to put it in: fail, so Stripe sends it again and the
  // dashboard shows the failing event, rather than losing someone's credits.
  if (!user) throw new BillingError(`Invoice ${invoice.id} is for a customer with no Morse account.`);

  const reason = invoice.billing_reason;
  if (reason === "subscription_create" || reason === "subscription_cycle") {
    // A new plan or a new month: the plan's monthly credits, for the plan's price.
    const { line, plan } = planLines.find((x) => !(Number(x.line.amount) < 0)) || planLines[0];
    if (Number.isFinite(line.amount) && line.amount !== cents(plan)) return later(`${plan.key} was charged ${line.amount} cents, not ${cents(plan)}`);
    // The line says the price; the money collected (before tax) has to say it too.
    const collected = collectedBeforeTax(invoice);
    if (collected < cents(plan)) return later(`${plan.key} collected ${collected} cents before tax, not ${cents(plan)} (a balance or discount paid part of it)`);
    return grant(db, { user_id: user, amount: plan.credits, kind: "subscription", note: `${plan.name} plan`, stripe_ref: invoice.id });
  }
  if (reason === "subscription_update") {
    // A plan change: Stripe charges the new plan's remaining time (positive
    // lines) and credits the old plan's unused time (negative lines). Credits
    // follow only what was paid for the new plan, at its own rate.
    const paidLines = planLines.filter((x) => Number(x.line.amount) > 0);
    if (!paidLines.length) return { action: "ignored", reason: "nothing paid for a plan" };
    const plan = paidLines.at(-1).plan;
    let credits = 0;
    for (const { line, plan: p } of paidLines) credits += (Number(line.amount) * p.credits) / cents(p);
    // Never more than the money collected (before tax) buys at the new plan's rate,
    // and never more than one month of it.
    const byMoney = (collectedBeforeTax(invoice) * plan.credits) / cents(plan);
    credits = round2(Math.min(credits, byMoney, plan.credits));
    if (!(credits > 0)) return { action: "ignored", reason: "nothing paid for a plan" };
    return grant(db, { user_id: user, amount: credits, kind: "subscription", note: `${plan.name} plan (change)`, stripe_ref: invoice.id });
  }
  return later(`a paid plan invoice for "${reason || "no reason"}"`);
}

async function onSubscription(sub, deleted, eventCreated, { db, prices }) {
  const item = sub.items?.data?.[0];
  const priceId = priceOfLine(item);
  const hit = prices.get(priceId);
  const user = await userFor({ db, customer: idOf(sub.customer), metadata: sub.metadata });
  if (!user) throw new BillingError(`Subscription ${sub.id} is for a customer with no Morse account.`);
  // Stripe doesn't promise order: an older event never overwrites a newer one.
  const existing = await db.getSubscription(sub.id);
  if (existing?.event_at && eventCreated && new Date(existing.event_at) > new Date(secs(eventCreated))) return { action: "ignored", reason: "older than what is saved" };
  const row = {
    id: sub.id,
    user_id: user,
    status: deleted ? "canceled" : String(sub.status || "unknown"),
    plan: hit?.kind === "plan" ? hit.offer.key : null,
    price_id: priceId,
    current_period_end: secs(sub.current_period_end ?? item?.current_period_end),
    cancel_at_period_end: !!sub.cancel_at_period_end,
    event_at: secs(eventCreated) || new Date().toISOString(),
  };
  await db.saveSubscription(row);
  return { action: "saved", subscription: row };
}

async function userOfCharge(db, chargeId) {
  if (!chargeId || typeof db.customerOfCharge !== "function") return null;
  const customer = await db.customerOfCharge(chargeId);
  return customer ? db.userForCustomer(customer) : null;
}

/**
 * Take back credits for `amount` cents of a charge (a refund or a dispute):
 * the same share of the credits that charge granted, never more than is left
 * of that grant after earlier refunds and disputes.
 */
async function takeBack(db, event, obj, { ref, note, amount }) {
  const chargeId = idOf(obj.charge);
  const g = chargeId && typeof db.grantForCharge === "function" ? await db.grantForCharge(chargeId) : null;
  if (!g) {
    const user = await userOfCharge(db, chargeId);
    if (!user) throw new BillingError(`${obj.id} is for a charge with no Morse account.`);
    return review(db, event, obj, "money went back on a charge Morse has no grant for", { amount, user });
  }
  if (!(g.paid > 0)) return review(db, event, obj, "the charge's amount is unknown", { amount, user: g.user_id });
  const left = g.credits + (await db.adjustedFor(g.stripe_ref));
  const share = round2((g.credits * amount) / g.paid);
  const credits = round2(Math.min(share, left));
  if (!(credits > 0)) return { action: "ignored", reason: "nothing left of that grant to take back" };
  return grant(db, { user_id: g.user_id, amount: -credits, kind: "refund", note, stripe_ref: ref, grant_ref: g.stripe_ref });
}

/** Give back what an earlier row took (a refund that failed, a dispute that was won), once. */
async function giveBack(db, { takenRef, ref, note }) {
  const taken = await db.ledgerByRef(takenRef);
  if (!taken || !(Number(taken.amount) < 0)) return { action: "ignored", reason: "nothing was taken back" };
  return grant(db, { user_id: taken.user_id, amount: -Number(taken.amount), kind: "refund", note, stripe_ref: ref, grant_ref: taken.grant_ref ?? null });
}

async function onRefund(refund, event, { db }) {
  if (refund.status === "failed" || refund.status === "canceled") {
    return giveBack(db, { takenRef: `refund:${refund.id}`, ref: `refund-failed:${refund.id}`, note: "Refund didn't go through" });
  }
  const amount = Math.round(Number(refund.amount) || 0);
  if (!(amount > 0)) return { action: "ignored", reason: "nothing refunded" };
  return takeBack(db, event, refund, { ref: `refund:${refund.id}`, note: "Refunded", amount });
}

async function onDispute(dispute, reinstated, event, { db }) {
  if (reinstated) return giveBack(db, { takenRef: `dispute:${dispute.id}`, ref: `dispute-won:${dispute.id}`, note: "Dispute won" });
  const amount = Math.round(Number(dispute.amount) || 0);
  if (!(amount > 0)) return { action: "ignored", reason: "nothing disputed" };
  return takeBack(db, event, dispute, { ref: `dispute:${dispute.id}`, note: "Disputed payment", amount });
}

/**
 * @param {any} event a verified Stripe event
 * @param {{ db?: any, prices?: Map<string, { kind: string, offer: any }> }} [ctx]
 * @returns {Promise<{ action: string, reason?: string, [k: string]: any }>}
 */
export async function handleEvent(event, { db, prices = new Map() } = {}) {
  if (!event || typeof event !== "object" || !event.type) throw new BillingError("Not a Stripe event.", 400);
  const obj = event.data?.object || {};
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
      return onCheckout(obj, event, { db });
    case "invoice.paid":
      return onInvoicePaid(obj, event, { db, prices });
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
      return onSubscription(obj, event.type.endsWith(".deleted"), event.created, { db, prices });
    case "refund.created":
    case "refund.updated":
      return onRefund(obj, event, { db });
    case "charge.dispute.created":
      return onDispute(obj, false, event, { db });
    case "charge.dispute.funds_reinstated":
      return onDispute(obj, true, event, { db });
    default:
      return { action: "ignored", reason: `not handled: ${event.type}` };
  }
}
