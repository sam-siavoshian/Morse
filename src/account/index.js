// The account and billing methods of the service's JSON-RPC API.
//
//   account.status                 -> { configured, signedIn, email, plan, planName, status, renews, cancelAtPeriodEnd, balance, source }
//   account.sendCode { email }     -> { ok, email }
//   account.verify { email, code } -> account.status
//   account.signOut                -> { ok }
//   account.providerStart { provider } -> { url, id }   sign in with Google or GitHub: open url
//                                    in the browser (the shell does), then
//   account.providerWait { id }    -> account.status, once the person signed in there (or an error)
//   account.providerCancel         -> { ok }   stop waiting on the browser
//   billing.plans                  -> { plans, packs, creditUsd }      (names, prices, credits; no price ids)
//   billing.checkout { kind, key } -> { url }   a Stripe Checkout page (https)
//   billing.portal                 -> { url }   Stripe's page for the plan
//
// Signing in or out broadcasts account.changed with the new status, and tells
// the usage reports (src/telemetry) who is signed in: identify(accountId) on
// sign-in, identify(null) on sign-out (docs/dev/analytics.md).

import { randomUUID } from "node:crypto";
import { RpcError, RPC } from "../service/errors.js";
import { catalog, offerFor, planByKey } from "../billing/plans.js";
import { AccountError } from "./account.js";
import { createPaymentReports } from "../telemetry/payments.js";

export { createAccount, AccountError } from "./account.js";
export { createRemoteCredits, accountCredits } from "./credits.js";

const asRpc = (e) => {
  if (e instanceof RpcError) return e;
  if (e instanceof AccountError) {
    const bad = e.code === "bad_email" || e.code === "bad_code" || e.code === "bad_provider";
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
  const payments = createPaymentReports({ account, telemetry, log });
  const report = (event, props) => { try { telemetry?.capture?.(event, props); } catch (e) { log("telemetry", e?.message || e); } };
  let provider = null; // the provider the sign-in waiting on the browser is with

  // What the usage reports say about the account: its plan, and what it paid.
  async function status() {
    const s = await readStatus();
    if (s.signedIn && !s.offline) {
      telemetry?.setPlan?.(s.plan || "free");
      payments.check();
    }
    return s;
  }
  async function readStatus() {
    const base = await account.status();
    const providers = base.configured && !base.signedIn ? await account.providers?.().catch(() => []) ?? [] : [];
    const out = { configured: base.configured, signedIn: base.signedIn, email: base.email, providers, plan: null, planName: null, status: null, renews: null, cancelAtPeriodEnd: false, balance: null, source: base.signedIn ? "account" : "local" };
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

  // The one provider sign-in waiting on the browser.
  let flow = null;

  return {
    "account.status": wrap(status),
    "account.providerStart": wrap(async (p) => {
      const name = typeof p?.provider === "string" ? p.provider : "";
      const { url, done } = await account.startProviderSignIn(name);
      provider = name;
      const id = randomUUID();
      flow = { id, done };
      done.catch(() => {}).finally(() => { if (flow?.id === id) flow = null; });
      return { url, id };
    }),
    "account.providerWait": wrap(async (p) => {
      if (!flow || flow.id !== p?.id) throw new RpcError("That sign-in isn’t waiting anymore. Start again.", RPC.invalidParams);
      const r = await flow.done;
      identify(r?.userId);
      const s = await changed();
      report("signed_in", { method: provider });
      return s;
    }),
    "account.providerCancel": wrap(async () => account.cancelProviderSignIn()),
    "account.sendCode": wrap(async (p) => account.sendCode(p?.email)),
    "account.verify": wrap(async (p) => { const r = await account.verify(p?.email, p?.code); identify(r?.userId); const s = await changed(); report("signed_in", { method: "email" }); return s; }),
    "account.signOut": wrap(async () => { await account.signOut(); report("signed_out"); identify(null); await changed(); return { ok: true }; }),
    "billing.plans": () => catalog(),
    "billing.checkout": wrap(async (p) => {
      const kind = p?.kind, key = p?.key;
      if ((kind !== "plan" && kind !== "pack") || typeof key !== "string" || !offerFor(kind, key)) {
        throw new RpcError("kind must be \"plan\" or \"pack\", and key one of billing.plans", RPC.invalidParams);
      }
      const page = await openable("create-checkout", { kind, key });
      report("checkout_opened", { kind, offer: key, price_usd: offerFor(kind, key).usd });
      return page;
    }),
    "billing.portal": wrap(async () => { const page = await openable("billing-portal", {}); report("plan_page_opened"); return page; }),
  };
}
