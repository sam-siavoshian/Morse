// Morse's account database, as the server sees it: with the service role key,
// through two Postgres functions that only the service role may run
// (supabase/migrations/20261128000100_hosted_models.sql).
//
//   const accounts = createAccounts({ url, serviceKey, fetch? })
//   await accounts.state(userId)
//     -> { exists, balance, suspended, createdAt (ms), paid }
//   await accounts.charge({ userId, amount, model, usage, requestId })
//     -> { balance, charged, duplicate }     once per requestId, however often it's called
//
// Supabase's newer secret keys (sb_secret_…) aren't JWTs and go in `apikey`
// only; an older service_role JWT also goes in Authorization.

import { refuse } from "./errors.js";

export function createAccounts({ url, serviceKey, fetch: f = globalThis.fetch, timeoutMs = 10_000 }) {
  if (!url || !serviceKey) throw new Error("createAccounts needs the Supabase URL and service key.");
  const base = url.replace(/\/+$/, "");
  const headers = {
    apikey: serviceKey,
    ...(serviceKey.startsWith("eyJ") ? { authorization: `Bearer ${serviceKey}` } : {}),
    "content-type": "application/json",
  };

  async function rpc(name, args, { tries = 1 } = {}) {
    let last;
    for (let i = 0; i < tries; i++) {
      if (i) await new Promise((r) => setTimeout(r, 200 * 2 ** i));
      try {
        const res = await f(`${base}/rest/v1/rpc/${name}`, {
          method: "POST", headers, body: JSON.stringify(args), signal: AbortSignal.timeout(timeoutMs),
        });
        const text = await res.text();
        if (res.ok) return text ? JSON.parse(text) : null;
        last = new Error(`Supabase ${name} answered ${res.status}`);
        last.status = res.status;
        if (res.status < 500 && res.status !== 429) break;  // a bad call won't get better
      } catch (e) { last = e; }
    }
    throw last;
  }

  return {
    async state(userId) {
      let s;
      try { s = await rpc("cloud_account_state", { p_user_id: userId }, { tries: 2 }); }
      catch { throw refuse.accountsDown(); }
      return {
        exists: !!s?.exists,
        balance: Number(s?.balance ?? 0),
        suspended: !!s?.suspended,
        createdAt: s?.created_at ? Date.parse(s.created_at) : null,
        paid: !!s?.paid,
      };
    },

    // Retried a few times: the model step already happened and cost Morse money.
    async charge({ userId, amount, model, usage, requestId }) {
      const s = await rpc("charge_credits", {
        p_user_id: userId, p_amount: amount, p_model: model, p_usage: usage, p_request_id: requestId,
      }, { tries: 4 });
      return { balance: Number(s?.balance ?? 0), charged: Number(s?.charged ?? 0), duplicate: !!s?.duplicate };
    },
  };
}

export default createAccounts;
