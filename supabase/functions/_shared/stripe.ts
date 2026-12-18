// What the three functions share: Stripe and Supabase clients made from the
// function's secrets, the signed-in user from the request's JWT, and JSON
// replies. Runs on Supabase Edge Functions (Deno).
//
// Secrets (supabase secrets set …): STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET,
// STRIPE_PRICE_* (see plans.js), MORSE_RETURN_URL (optional). SUPABASE_URL,
// SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY are set by Supabase itself.

import Stripe from "npm:stripe@18.5.0";
import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2.49.4";
import { DEFAULT_RETURN_URL } from "./billing-core.js";

export const env = (k: string): string => {
  const v = Deno.env.get(k);
  if (!v) throw new Error(`The ${k} secret isn't set.`);
  return v;
};

export const stripe = () =>
  new Stripe(env("STRIPE_SECRET_KEY"), { httpClient: Stripe.createFetchHttpClient() });

/** Service role: bypasses RLS. Server-side only, never sent anywhere. */
export const admin = (): SupabaseClient =>
  createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });

/** The site Stripe sends the person back to (checkoutUrls adds /paid after paying). */
export const returnUrl = () => Deno.env.get("MORSE_RETURN_URL") || DEFAULT_RETURN_URL;

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** The signed-in user the request's Authorization header names, or null. */
export async function userOf(req: Request): Promise<{ id: string; email: string | null } | null> {
  const auth = req.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!token) return null;
  const { data, error } = await admin().auth.getUser(token);
  if (error || !data?.user) return null;
  return { id: data.user.id, email: data.user.email ?? null };
}

/** The person's Stripe customer: the one saved on their profile, or a new one saved there now. */
export async function customerFor(user: { id: string; email: string | null }): Promise<string> {
  const db = admin();
  const { data: profile, error } = await db.from("profiles").select("stripe_customer_id").eq("id", user.id).maybeSingle();
  if (error) throw error;
  if (profile?.stripe_customer_id) return profile.stripe_customer_id;
  const customer = await stripe().customers.create(
    { email: user.email ?? undefined, metadata: { user_id: user.id } },
    { idempotencyKey: `customer:${user.id}` },
  );
  const { error: saveError } = await db.from("profiles")
    .upsert({ id: user.id, email: user.email, stripe_customer_id: customer.id }, { onConflict: "id" });
  if (saveError) throw saveError;
  return customer.id;
}
