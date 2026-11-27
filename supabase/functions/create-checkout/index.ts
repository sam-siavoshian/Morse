// POST { kind: "plan" | "pack", key } with the person's Supabase JWT
//   -> { url }: a Stripe Checkout page for that plan (a monthly subscription)
//      or pack (a one-off payment). The app opens it in the browser.
//
// The price comes from the STRIPE_PRICE_* secret plans.js names for that key;
// the app only says which key. Metadata { user_id, kind, key } rides on the
// session (and on the subscription) so the webhook knows whose credits these are.

import { offerFor } from "../_shared/plans.js";
import { admin, customerFor, json, returnUrl, stripe, userOf } from "../_shared/stripe.ts";

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "Use POST." }, 405);
  try {
    const user = await userOf(req);
    if (!user) return json({ error: "Sign in first." }, 401);

    const body = await req.json().catch(() => ({}));
    const kind = body?.kind;
    const key = body?.key;
    const offer = typeof key === "string" ? offerFor(kind, key) : null;
    if (!offer) return json({ error: "Unknown plan or pack." }, 400);
    const price = Deno.env.get(offer.priceEnv);
    if (!price) return json({ error: `${offer.name} isn't on sale yet (${offer.priceEnv} isn't set).` }, 503);

    // A confirmed email, and at most a few payment pages an hour per person:
    // card testers open many (supabase/migrations/…_abuse_controls.sql).
    const { error: limited } = await admin().rpc("note_checkout_attempt", { uid: user.id });
    if (limited) {
      const msg = String(limited.message || "");
      if (msg.includes("too_many_checkouts")) return json({ error: "Too many payment pages opened. Try again in an hour." }, 429);
      if (msg.includes("email_not_confirmed")) return json({ error: "Confirm your email first: sign in with the code we sent." }, 403);
      throw limited;
    }

    const customer = await customerFor(user);
    const metadata = { user_id: user.id, kind, key };
    const base = returnUrl();
    const session = await stripe().checkout.sessions.create({
      mode: kind === "plan" ? "subscription" : "payment",
      customer,
      client_reference_id: user.id,
      line_items: [{ price, quantity: 1 }],
      metadata,
      ...(kind === "plan" ? { subscription_data: { metadata } } : { payment_intent_data: { metadata } }),
      // A page left open is no use to anyone after half an hour (Stripe's minimum).
      expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
      success_url: `${base}${base.includes("?") ? "&" : "?"}paid=1`,
      cancel_url: base,
    });
    if (!session.url) return json({ error: "Stripe didn't return a page to pay on." }, 502);
    return json({ url: session.url });
  } catch (e) {
    console.error("create-checkout", e);
    return json({ error: "Couldn't start the payment. Try again." }, 500);
  }
});
