// Credits on the person's Morse account, with the same shape as the local
// ledger (src/billing/credits.js), and the one place that picks between them.
//
//   createRemoteCredits(account, { url?, fetch? })  the balance view + spend_credits();
//                                         url: Morse's server (MORSE_CLOUD_URL), for today's usage
//   accountCredits({ account, local })    signed in: the account's credits;
//                                         signed out: the ledger on this computer
//                                         (get() says needsSignIn when accounts are
//                                         set up: that balance can't run Morse's models)
//
// Remote: get() reads account_summary(), the last runs and, from Morse's server
// (GET /v1/usage), today's usage against the day limit: { used, limit, resetsAt },
// what the app's usage meter shows. The server's answer is the one its step
// check uses. When it can't be read, the last answer for the same day stands in,
// and with none, get() has no `today` (the meter hides; nothing else waits on it).
// canSpend() asks the
// balance (or uses the one the last charge returned, if it's fresh); charge()
// computes the step's cost here (src/agent/models.js) and calls
// spend_credits(amount, model, usage), which refuses when the balance is
// already at zero. grant() isn't allowed from the app: credits are added by
// Stripe's webhook and the sign-up trigger, on the server.

import { creditsFor, modelById } from "../agent/models.js";
import { AccountError } from "./account.js";

const OUT = "You're out of credits. Add credits in Morse's settings to keep going.";
const round = (v) => Math.round(Number(v) * 100) / 100;
const FRESH_MS = 30_000;
const USAGE_TIMEOUT_MS = 5_000;

// The server's answer, checked: numbers that can be shown, a time that parses.
function usageFrom(t) {
  const used = Number(t?.used), limit = Number(t?.limit), resetsAt = Date.parse(t?.resetsAt);
  if (!Number.isFinite(used) || used < 0 || !Number.isFinite(limit) || limit <= 0 || !Number.isFinite(resetsAt)) return null;
  return { used: round(used), limit: round(limit), resetsAt: new Date(resetsAt).toISOString() };
}

export function createRemoteCredits(account, { now = () => Date.now(), url, fetch: f = globalThis.fetch } = {}) {
  let known = null; // { balance, at } from the last charge or read
  let lastToday = null; // the last usage the server gave, for when it can't be read

  async function today() {
    const base = (url ?? process.env.MORSE_CLOUD_URL ?? "").replace(/\/+$/, "");
    if (!base || typeof account.accessToken !== "function") return null;
    try {
      const token = await account.accessToken();
      const res = await f(`${base}/v1/usage`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(USAGE_TIMEOUT_MS) });
      const t = res.ok ? usageFrom((await res.json())?.today) : null;
      if (t) lastToday = t;
      else if (!res.ok) await res.body?.cancel?.().catch(() => {});
    } catch {}
    // A day that's over says nothing about today.
    return lastToday && Date.parse(lastToday.resetsAt) > now() ? lastToday : null;
  }

  async function summary() {
    const s = await account.rpc("account_summary", {});
    const balance = round(s?.balance ?? 0);
    known = { balance, at: now() };
    return { ...s, balance, spent: round(s?.spent ?? 0) };
  }

  return {
    remote: true,
    async get() {
      const [s, rows, t] = await Promise.all([
        summary(),
        account.select("credit_ledger", "select=amount,kind,model,note,created_at&order=created_at.desc&limit=50").catch(() => []),
        today(),
      ]);
      const history = (Array.isArray(rows) ? rows : []).reverse().map((r) => ({
        at: Date.parse(r.created_at) || null, kind: r.kind, amount: round(r.amount),
        ...(r.model ? { model: r.model } : {}), ...(r.note ? { note: r.note } : {}),
      }));
      return { balance: s.balance, spent: s.spent, history, account: true, ...(t ? { today: t } : {}) };
    },
    async canSpend() {
      if (known && now() - known.at < FRESH_MS) return known.balance > 0;
      return (await summary()).balance > 0;
    },
    async charge({ model, usage } = {}) {
      if (!modelById(model)) throw new Error(`Unknown model ${model}.`);
      const charged = creditsFor(model, usage);
      if (!(charged > 0)) return { charged: 0, balance: known?.balance ?? (await summary()).balance };
      const u = usage && typeof usage === "object" ? {
        inputTokens: usage.inputTokens || 0, cachedTokens: usage.cachedTokens || 0, outputTokens: usage.outputTokens || 0,
      } : null;
      let balance;
      try { balance = round(await account.rpc("spend_credits", { amount: charged, model, usage: u })); }
      catch (e) {
        if (e instanceof AccountError && /out_of_credits/.test(e.message)) { known = { balance: 0, at: now() }; throw Object.assign(new Error(OUT), { code: "out_of_credits" }); }
        throw e;
      }
      known = { balance, at: now() };
      return { charged, balance };
    },
    async grant() {
      throw new Error("Credits on your account are added when you buy them, not by the app.");
    },
  };
}

// The one place the choice is made. Every call asks again, so signing in or
// out takes effect on the next step without restarting anything.
export function accountCredits({ account, local, remote = account ? createRemoteCredits(account) : null }) {
  const pick = async () => (account && remote && (await account.signedIn()) ? remote : local);
  return {
    async source() { return (await pick()) === local ? "local" : "account"; },
    // Accounts set up but signed out: this computer's credits can't be spent on
    // Morse's models, so the balance is marked, and the app asks to sign in instead.
    async get() {
      const p = await pick();
      const r = await p.get();
      return p === local && account?.configured ? { ...r, needsSignIn: true } : r;
    },
    async canSpend() { return (await pick()).canSpend(); },
    async charge(args) { return (await pick()).charge(args); },
    async grant(amount, note) { return (await pick()).grant(amount, note); },
    local, remote,
  };
}
