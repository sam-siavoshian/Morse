// What a Stripe event does to the credit ledger and the subscriptions table.
// Plain JavaScript with no Deno, Stripe or Supabase imports, so the Node tests
// (tests/billing/billing-core.test.js) run it against fake events and a fake
// database, and the stripe-webhook function runs the same code.
//
//   const prices = priceIndex(env)              price id -> { kind, offer }, from the STRIPE_PRICE_* secrets
//   await handleEvent(event, { db, prices })    -> { action, reason?, ... }
//
// db, the only way out (the webhook backs it with the service role):
//   userForCustomer(customerId)  -> user id or null      (profiles.stripe_customer_id)
//   addCredits(row)              -> { inserted }          insert into credit_ledger;
//                                   inserted: false when row.stripe_ref is already there
//   getSubscription(id)          -> row or null
//   saveSubscription(row)        -> void                  insert or update by id
//
// Idempotency: every grant carries the Stripe object's id as stripe_ref, which
// is UNIQUE in credit_ledger. Stripe sends an event again when it isn't sure
// we got it; the second insert does nothing.
//
// What grants credits:
//   checkout.session.completed / .async_payment_succeeded, mode "payment",
//     paid, metadata.kind "pack": the pack's credits, once per Checkout Session.
//   invoice.paid for a plan's price, with money actually paid: the plan's
//     monthly credits, once per invoice (so once each billing period).
// Anything else, or a price this file doesn't know, grants nothing.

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

async function onCheckout(session, { db }) {
  if (session.mode !== "payment") return { action: "ignored", reason: "not a one-off payment (plans are granted on invoice.paid)" };
  if (session.payment_status !== "paid") return { action: "ignored", reason: "not paid yet" };
  const meta = session.metadata || {};
  if (meta.kind !== "pack") return { action: "ignored", reason: "not a credit pack" };
  const pack = packByKey(meta.key);
  if (!pack) return { action: "ignored", reason: `unknown pack ${meta.key}` };
  const user = meta.user_id || session.client_reference_id || (await userFor({ db, customer: idOf(session.customer) }));
  if (!user) throw new BillingError(`Checkout Session ${session.id} has no user.`);
  return grant(db, { user_id: user, amount: pack.credits, kind: "purchase", note: pack.name, stripe_ref: session.id });
}

async function onInvoicePaid(invoice, { db, prices }) {
  if (!(invoice.amount_paid > 0)) return { action: "ignored", reason: "nothing was paid" };
  const lines = invoice.lines?.data || [];
  let plan = null;
  for (const line of lines) {
    const hit = prices.get(priceOfLine(line));
    if (hit?.kind === "plan") { plan = hit.offer; break; }
  }
  if (!plan) return { action: "ignored", reason: "unknown price" };
  const metadata = invoice.parent?.subscription_details?.metadata || invoice.subscription_details?.metadata || lines[0]?.metadata || {};
  const user = await userFor({ db, customer: idOf(invoice.customer), metadata });
  // Paid, but no account to put it in: fail, so Stripe sends it again and the
  // dashboard shows the failing event, rather than losing someone's credits.
  if (!user) throw new BillingError(`Invoice ${invoice.id} is for a customer with no Morse account.`);
  return grant(db, { user_id: user, amount: plan.credits, kind: "subscription", note: `${plan.name} plan`, stripe_ref: invoice.id });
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

export async function handleEvent(event, { db, prices = new Map() } = {}) {
  if (!event || typeof event !== "object" || !event.type) throw new BillingError("Not a Stripe event.", 400);
  const obj = event.data?.object || {};
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
      return onCheckout(obj, { db });
    case "invoice.paid":
      return onInvoicePaid(obj, { db, prices });
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
      return onSubscription(obj, event.type.endsWith(".deleted"), event.created, { db, prices });
    default:
      return { action: "ignored", reason: `not handled: ${event.type}` };
  }
}
