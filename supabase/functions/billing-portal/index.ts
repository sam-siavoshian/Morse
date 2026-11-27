// POST with the person's Supabase JWT -> { url }: Stripe's Customer Portal,
// where they change or cancel their plan and see their invoices. Turn the
// portal on (and choose what it allows) in Stripe: Settings, Billing, Customer portal.

import { customerFor, json, returnUrl, stripe, userOf } from "../_shared/stripe.ts";

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "Use POST." }, 405);
  try {
    const user = await userOf(req);
    if (!user) return json({ error: "Sign in first." }, 401);
    const customer = await customerFor(user);
    const portal = await stripe().billingPortal.sessions.create({ customer, return_url: returnUrl() });
    return json({ url: portal.url });
  } catch (e) {
    console.error("billing-portal", e);
    return json({ error: "Couldn't open your plan's page. Try again." }, 500);
  }
});
