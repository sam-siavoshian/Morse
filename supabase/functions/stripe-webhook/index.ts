// Stripe calls this for every event it is set to send (see supabase/README.md).
// It checks Stripe's signature with STRIPE_WEBHOOK_SECRET, then hands the
// event to billing-core.js, which decides what goes in the ledger and the
// subscriptions table. The database is reached with the service role, here
// only. Deploy it with --no-verify-jwt: Stripe has no Supabase JWT; the
// signature is what proves the call is Stripe's.
//
// 200: done, nothing to do, or kept in billing_review for the owner. 400: not
// signed by Stripe. 500: try again later (Stripe retries for up to 3 days).

import Stripe from "npm:stripe@18.5.0";
import { BillingError, handleEvent, priceIndex } from "../_shared/billing-core.js";
import { admin, env, json, stripe } from "../_shared/stripe.ts";

const crypto = Stripe.createSubtleCryptoProvider();

function database() {
  const db = admin();
  const ok = <T>({ data, error }: { data: T; error: unknown }) => { if (error) throw error; return data; };
  return {
    async userForCustomer(customer: string) {
      const row = ok(await db.from("profiles").select("id").eq("stripe_customer_id", customer).maybeSingle()) as { id: string } | null;
      return row?.id ?? null;
    },
    async addCredits(row: Record<string, unknown>) {
      // ignoreDuplicates: a stripe_ref already there inserts nothing and returns no row.
      const rows = ok(await db.from("credit_ledger").upsert(row, { onConflict: "stripe_ref", ignoreDuplicates: true }).select("id")) as unknown[];
      return { inserted: rows.length > 0 };
    },
    async ledgerByRef(ref: string) {
      return ok(await db.from("credit_ledger").select("user_id, amount, grant_ref").eq("stripe_ref", ref).maybeSingle());
    },
    // What has been taken back from (or given back to) one grant so far.
    async adjustedFor(grantRef: string) {
      const rows = ok(await db.from("credit_ledger").select("amount").eq("grant_ref", grantRef)) as { amount: number }[];
      return rows.reduce((sum, r) => sum + Number(r.amount), 0);
    },
    // The grant a charge paid for: a plan's invoice, or a pack's Checkout Session,
    // both found by the charge's payment intent (API 2025-03-31.basil took
    // charge.invoice away; the invoice is now on its invoice payment).
    // paid: the charge's amount in cents, tax included.
    async grantForCharge(chargeId: string) {
      const charge = await stripe().charges.retrieve(chargeId);
      const pi = typeof charge.payment_intent === "string" ? charge.payment_intent : charge.payment_intent?.id;
      let ref: string | null = null;
      if (pi) {
        const paid = (await stripe().invoicePayments.list({ payment: { type: "payment_intent", payment_intent: pi }, limit: 1 })).data[0];
        ref = paid ? (typeof paid.invoice === "string" ? paid.invoice : paid.invoice?.id ?? null) : null;
        if (!ref) ref = (await stripe().checkout.sessions.list({ payment_intent: pi, limit: 1 })).data[0]?.id ?? null;
      }
      if (!ref) return null;
      const row = ok(await db.from("credit_ledger").select("user_id, amount").eq("stripe_ref", ref).maybeSingle()) as { user_id: string; amount: number } | null;
      if (!row || !(Number(row.amount) > 0)) return null;
      return { stripe_ref: ref, user_id: row.user_id, credits: Number(row.amount), paid: charge.amount };
    },
    // A paid event that couldn't be matched: kept once for the owner (supabase/README.md).
    async recordReview(row: Record<string, unknown>) {
      const rows = ok(await db.from("billing_review").upsert(row, { onConflict: "stripe_ref", ignoreDuplicates: true }).select("id")) as unknown[];
      return { inserted: rows.length > 0 };
    },
    async getSubscription(id: string) {
      return ok(await db.from("subscriptions").select("*").eq("id", id).maybeSingle());
    },
    async saveSubscription(row: Record<string, unknown>) {
      ok(await db.from("subscriptions").upsert({ ...row, updated_at: new Date().toISOString() }, { onConflict: "id" }));
    },
    // A refund or a dispute names only its charge; the charge names the customer.
    async customerOfCharge(chargeId: string) {
      const charge = await stripe().charges.retrieve(chargeId);
      return typeof charge.customer === "string" ? charge.customer : charge.customer?.id ?? null;
    },
  };
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "Use POST." }, 405);
  const signature = req.headers.get("stripe-signature");
  if (!signature) return json({ error: "No Stripe signature." }, 400);
  const body = await req.text();

  let event: Stripe.Event;
  try {
    event = await stripe().webhooks.constructEventAsync(body, signature, env("STRIPE_WEBHOOK_SECRET"), undefined, crypto);
  } catch (e) {
    console.error("stripe-webhook: bad signature", (e as Error)?.message);
    return json({ error: "Bad signature." }, 400);
  }

  try {
    const result = await handleEvent(event, { db: database(), prices: priceIndex((k: string) => Deno.env.get(k)) });
    // Money that didn't turn into credits: an error in the logs, and a row in billing_review.
    if (result.action === "review") console.error("stripe-webhook REVIEW", event.type, event.id, result.reason);
    else console.log("stripe-webhook", event.type, event.id, result.action, result.reason ?? "");
    return json({ received: true, action: result.action });
  } catch (e) {
    const status = e instanceof BillingError ? e.status : 500;
    console.error("stripe-webhook", event.type, event.id, (e as Error)?.message || e);
    return json({ error: (e as Error)?.message || "Failed." }, status);
  }
});
