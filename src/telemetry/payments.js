// What the signed-in person paid Morse, reported once per payment, from their
// own rows of the credit ledger (row-level security lets the app read only
// those). Stripe's webhook writes a row for each pack bought, each month of a
// plan and each refund, so this covers payments made before this was here too.
//
//   const p = createPaymentReports({ account, telemetry })
//   await p.check()      read the ledger, report what hasn't been
//
// payment_received { kind, offer, amount_usd, credits, first_payment }
// payment_refunded { kind, offer, amount_usd, credits }
//
// Each event carries the payment's own time, and an id made from its ledger
// row, so the same payment seen again (another computer, a restart) is the
// same event to PostHog and counts once. amount_usd is the credits at the
// price of the plan or pack that gave them: a plan change is charged in
// proportion, and so are its credits. Nothing else in a row is sent.

import crypto from "node:crypto";
import { PACKS, PLANS } from "../billing/plans.js";

const QUERY = "select=id,amount,kind,note,created_at,stripe_ref,grant_ref&kind=in.(purchase,subscription,refund)&order=created_at.asc&limit=1000";
const round = (v) => Math.round(v * 100) / 100;

// The plan or pack a ledger row paid for (the webhook writes its name in the note).
function offerOf(row) {
  const note = String(row?.note || "");
  if (row?.kind === "purchase") { const o = PACKS.find((p) => note === p.name); return o && { kind: "pack", offer: o }; }
  if (row?.kind === "subscription") { const o = PLANS.find((p) => note.startsWith(`${p.name} plan`)); return o && { kind: "plan", offer: o }; }
  return null;
}

// A UUID that is always the same for the same ledger row.
export function paymentId(rowId) {
  const h = crypto.createHash("sha256").update(`morse-payment:${rowId}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function paymentEvents(rows) {
  const paid = new Map(); // stripe_ref -> its offer
  const out = [];
  let first = true;
  for (const row of Array.isArray(rows) ? rows : []) {
    const amount = Number(row?.amount);
    const at = new Date(row?.created_at);
    if (!Number.isFinite(amount) || row.id == null || Number.isNaN(at.getTime())) continue;
    const refund = row.kind === "refund";
    const o = refund ? paid.get(row.grant_ref) : offerOf(row);
    if (!o) continue;
    if (!refund && row.stripe_ref) paid.set(row.stripe_ref, o);
    const usd = round((Math.abs(amount) * o.offer.usd) / o.offer.credits);
    const base = { uuid: paymentId(row.id), at };
    if (!refund) {
      out.push({ ...base, event: "payment_received", props: { kind: o.kind, offer: o.offer.key, amount_usd: usd, credits: amount, first_payment: first } });
      first = false;
    } else {
      // A refund that didn't go through comes back as a positive row: it takes the refund back.
      out.push({ ...base, event: "payment_refunded", props: { kind: o.kind, offer: o.offer.key, amount_usd: amount < 0 ? usd : -usd, credits: Math.abs(amount) } });
    }
  }
  return out;
}

export function createPaymentReports({ account, telemetry, log = () => {} }) {
  const seen = new Set();
  let running = null;
  async function run() {
    if (!telemetry?.active || !telemetry.enabled) return 0;
    const s = await account?.status?.();
    if (!s?.signedIn || !s.userId) return 0;
    const rows = await account.select("credit_ledger", QUERY);
    // The person may have signed out, or in as someone else, while the rows came.
    if ((await account.status())?.userId !== s.userId || telemetry.distinctId !== s.userId) return 0;
    let n = 0;
    for (const p of paymentEvents(rows)) {
      if (seen.has(p.uuid)) continue;
      seen.add(p.uuid);
      telemetry.capture(p.event, p.props, { uuid: p.uuid, timestamp: p.at });
      n++;
    }
    return n;
  }
  return {
    check() {
      running ??= run().catch((e) => { log("payments", e?.message || e); return 0; }).finally(() => { running = null; });
      return running;
    },
  };
}
