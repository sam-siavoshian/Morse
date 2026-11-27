// Stripe calls this for every event it is set to send (see supabase/README.md).
// It checks Stripe's signature with STRIPE_WEBHOOK_SECRET, then hands the
// event to billing-core.js, which decides what goes in the ledger and the
// subscriptions table. The database is reached with the service role, here
// only. Deploy it with --no-verify-jwt: Stripe has no Supabase JWT; the
// signature is what proves the call is Stripe's.
//
// 200: done, or nothing to do. 400: not signed by Stripe. 500: try again
// later (Stripe retries for up to 3 days).

import Stripe from "npm:stripe@17.7.0";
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
    console.log("stripe-webhook", event.type, event.id, result.action, result.reason ?? "");
    return json({ received: true, action: result.action });
  } catch (e) {
    const status = e instanceof BillingError ? e.status : 500;
    console.error("stripe-webhook", event.type, event.id, (e as Error)?.message || e);
    return json({ error: (e as Error)?.message || "Failed." }, status);
  }
});
