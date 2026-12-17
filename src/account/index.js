// The account and billing methods of the service's JSON-RPC API.
//
//   account.status                 -> { configured, signedIn, email, plan, planName, status, renews, cancelAtPeriodEnd, balance, source }
//   account.sendCode { email }     -> { ok, email }
//   account.verify { email, code } -> account.status
//   account.signOut                -> { ok }
//   billing.plans                  -> { plans, packs, creditUsd }      (names, prices, credits; no price ids)
//   billing.checkout { kind, key } -> { url }   a Stripe Checkout page (https)
//   billing.portal                 -> { url }   Stripe's page for the plan
//
// Signing in or out broadcasts account.changed with the new status, and tells
// the usage reports (src/telemetry) who is signed in: identify(accountId) on
// sign-in, identify(null) on sign-out (docs/dev/analytics.md).

import { RpcError, RPC } from "../service/errors.js";
import { catalog, offerFor, planByKey } from "../billing/plans.js";
import { AccountError } from "./account.js";

export { createAccount, AccountError } from "./account.js";
export { createRemoteCredits, accountCredits } from "./credits.js";

const asRpc = (e) => {
  if (e instanceof RpcError) return e;
  if (e instanceof AccountError) {
    const bad = e.code === "bad_email" || e.code === "bad_code";
    return new RpcError(e.message, bad ? RPC.invalidParams : RPC.app, { code: e.code || undefined });
  }
  return new RpcError(e?.message || String(e), RPC.app);
};
const wrap = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { throw asRpc(e); } };

/** A URL the shell may open in the browser: https only. */
export function safeUrl(u) {
  try { const x = new URL(String(u)); return x.protocol === "https:" ? x.toString() : null; } catch { return null; }
}

export function accountMethods({ account, credits, broadcast = () => {}, log = () => {}, telemetry = null }) {
  const identify = (id) => { try { telemetry?.identify?.(id || null); } catch (e) { log("telemetry", e?.message || e); } };
  async function status() {
    const base = await account.status();
    const out = { configured: base.configured, signedIn: base.signedIn, email: base.email, plan: null, planName: null, status: null, renews: null, cancelAtPeriodEnd: false, balance: null, source: base.signedIn ? "account" : "local" };
    if (!base.signedIn) {
      const local = await credits.local?.get?.().catch(() => null);
      return { ...out, balance: local?.balance ?? null };
    }
    try {
      const s = await account.rpc("account_summary", {});
      const live = s?.plan && ["active", "trialing", "past_due"].includes(s.status);
      return {
        ...out,
        balance: Math.round(Number(s?.balance ?? 0) * 100) / 100,
        plan: live ? s.plan : null,
        planName: live ? planByKey(s.plan)?.name || s.plan : null,
        status: s?.status || null,
        renews: live ? s.current_period_end || null : null,
        cancelAtPeriodEnd: !!s?.cancel_at_period_end,
      };
    } catch (e) {
      log("account.status", e?.message || e);
      // Signed out by a refresh that failed: say so. Offline: what's known.
      if (e?.signedOut) return { ...out, signedIn: false, email: null, source: "local" };
      return { ...out, offline: true };
    }
  }

  const changed = async () => { const s = await status(); broadcast("account.changed", s); return s; };

  async function openable(fn, body) {
    if (!(await account.signedIn())) throw new RpcError("Sign in to your Morse account first.", RPC.app, { code: "signed_out" });
    let res;
    try { res = await account.invoke(fn, body); }
    catch (e) {
      // 503: payments aren't switched on yet on Morse's server. Its message
      // names server settings; the person gets plain words.
      if (e?.status === 503) throw new RpcError("Buying credits isn’t open yet. Your free credits work now.", RPC.app, { code: "not_on_sale" });
      throw e;
    }
    const url = safeUrl(res?.url);
    if (!url) throw new RpcError(res?.error || "Stripe didn’t return a page to open.", RPC.app);
    return { url };
  }

  return {
    "account.status": wrap(status),
    "account.sendCode": wrap(async (p) => account.sendCode(p?.email)),
    "account.verify": wrap(async (p) => { const r = await account.verify(p?.email, p?.code); identify(r?.userId); return changed(); }),
    "account.signOut": wrap(async () => { await account.signOut(); identify(null); await changed(); return { ok: true }; }),
    "billing.plans": () => catalog(),
    "billing.checkout": wrap(async (p) => {
      const kind = p?.kind, key = p?.key;
      if ((kind !== "plan" && kind !== "pack") || typeof key !== "string" || !offerFor(kind, key)) {
        throw new RpcError("kind must be \"plan\" or \"pack\", and key one of billing.plans", RPC.invalidParams);
      }
      return openable("create-checkout", { kind, key });
    }),
    "billing.portal": wrap(async () => openable("billing-portal", {})),
  };
}
