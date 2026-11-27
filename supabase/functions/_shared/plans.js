// What Morse sells: monthly plans and one-off credit packs. 1 credit = $0.01.
//
// THIS IS THE ONE PLACE PLANS AND PACKS ARE DEFINED. The edge functions use a
// copy at supabase/functions/_shared/plans.js (Supabase deploys only what is
// under supabase/functions); a test fails when the two differ, so edit this
// file and copy it over.
//
// PLACEHOLDERS the owner sets before charging anyone:
//   - the names, prices and credit amounts below;
//   - one Stripe Price per plan (recurring, monthly) and per pack (one-off),
//     created in the Stripe dashboard. Their ids are NOT in the repo: each
//     entry names the edge-function secret that holds its id (`priceEnv`),
//     set with `supabase secrets set STRIPE_PRICE_STARTER=price_...`.
//
// The owner's prices. Starter and the 1,000 pack give exactly what they cost.
// Pro and the 2,600 pack give more credits than their price (3,300 for $30,
// 2,600 for $25): a credit there earns $0.0091 and $0.0096, so the margin on
// those credits is about 56% and 58% instead of 60% (src/agent/models.js).
//
// Plan credits you don't use carry over one month, up to one month's worth;
// pack credits never expire. NOT ENFORCED YET: the ledger is one balance, so
// the Stripe webhook can't tell plan credits from pack or starter credits, and
// grants each paid month in full. Enforcing it needs the ledger to keep plan
// credits apart (docs/pricing.md).
//
// No imports: this file is loaded by Node (the app) and by Deno (the edge
// functions) as it is.

export const CREDIT_USD = 0.01;

/** Credits a new account starts with, granted once, server-side (see the migration). Same as STARTER_CREDITS in credits.js. */
export const STARTER_CREDITS = 250;

// usd: the monthly price. credits: what each paid month adds to the balance.
export const PLANS = [
  { key: "starter", name: "Starter", usd: 10, credits: 1000, priceEnv: "STRIPE_PRICE_STARTER" },
  { key: "pro", name: "Pro", usd: 30, credits: 3300, priceEnv: "STRIPE_PRICE_PRO" },
];

// usd: the one-off price. credits: what it adds.
export const PACKS = [
  { key: "pack-1000", name: "1,000 credits", usd: 10, credits: 1000, priceEnv: "STRIPE_PRICE_PACK_1000" },
  { key: "pack-2600", name: "2,600 credits", usd: 25, credits: 2600, priceEnv: "STRIPE_PRICE_PACK_2600" },
];

export function planByKey(key) { return PLANS.find((p) => p.key === key) || null; }
export function packByKey(key) { return PACKS.find((p) => p.key === key) || null; }

/** A plan or pack by kind ("plan" | "pack") and key, or null. */
export function offerFor(kind, key) {
  if (kind === "plan") return planByKey(key);
  if (kind === "pack") return packByKey(key);
  return null;
}

/** What the app shows: names, prices and credits, never a price id. */
export function catalog() {
  const strip = ({ priceEnv: _p, ...rest }) => rest;
  return { plans: PLANS.map(strip), packs: PACKS.map(strip), creditUsd: CREDIT_USD };
}
