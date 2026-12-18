// A stand-in for Supabase's Auth, REST and Functions endpoints, as a fetch.
// It keeps users, sessions and a ledger in memory, and does what the real
// migration does on the parts the app uses: the starter credits on sign-up,
// account_summary(), spend_credits() refusing at zero, and RLS (each request
// sees only its own user's rows).

import { createHash } from "node:crypto";

export const URL_ = "https://proj.supabase.example";
export const ANON = "anon-key-public";

export function fakeSupabase({ now = () => Date.now(), ttl = 3600 } = {}) {
  const users = new Map();          // email -> { id, email }
  const codes = new Map();          // email -> code
  const access = new Map();         // access token -> { userId, exp }
  const refresh = new Map();        // refresh token -> userId (one use each)
  const ledger = [];                // { user_id, amount, kind, model, usage, note, created_at }
  const subs = new Map();           // user id -> { plan, status, current_period_end }
  const calls = [];
  const pkce = new Map();           // auth code -> { challenge, email }: what the provider's page hands back
  const userFor = (email) => {
    if (!users.has(email)) {
      const user = { id: `00000000-0000-4000-8000-${String(users.size + 1).padStart(12, "0")}`, email };
      users.set(email, user);
      ledger.push({ user_id: user.id, amount: 100, kind: "grant", note: "Starter credits", created_at: new Date(now()).toISOString() });
    }
    return users.get(email);
  };
  let n = 0;
  const tok = (p) => `${p}-${++n}`;

  const reply = (status, body) => new Response(body === undefined ? "" : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const session = (user) => {
    const a = tok("access"), r = tok("refresh");
    access.set(a, { userId: user.id, exp: now() + ttl * 1000 });
    refresh.set(r, user.id);
    return { access_token: a, refresh_token: r, expires_in: ttl, expires_at: Math.floor((now() + ttl * 1000) / 1000), token_type: "bearer", user: { id: user.id, email: user.email } };
  };
  const balance = (uid) => Math.round(ledger.filter((l) => l.user_id === uid).reduce((s, l) => s + l.amount, 0) * 100) / 100;

  async function fetch(url, init = {}) {
    const u = new URL(url);
    const headers = Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method || "GET", path: u.pathname + u.search, body, auth: headers.authorization });
    if (fake.offline) throw new TypeError("fetch failed");
    if (headers.apikey !== ANON) return reply(401, { message: "Invalid API key" });
    const bearer = (headers.authorization || "").replace(/^Bearer /, "");
    const who = () => { const a = access.get(bearer); return a && a.exp > now() ? a.userId : null; };

    if (u.pathname === "/auth/v1/otp") {
      const code = String(100000 + n++);
      codes.set(body.email, code);
      fake.lastCode = code;
      if (!users.has(body.email) && body.create_user) {
        const user = { id: `00000000-0000-4000-8000-${String(users.size + 1).padStart(12, "0")}`, email: body.email };
        users.set(body.email, user);
        ledger.push({ user_id: user.id, amount: 100, kind: "grant", note: "Starter credits", created_at: new Date(now()).toISOString() });
      }
      return reply(200, {});
    }
    if (u.pathname === "/auth/v1/settings") {
      return reply(200, { external: { email: true, google: fake.providers.includes("google"), github: fake.providers.includes("github"), apple: false, phone: false } });
    }
    if (u.pathname === "/auth/v1/token" && u.searchParams.get("grant_type") === "pkce") {
      if (fake.pkceGate) await fake.pkceGate; // a slow exchange, for races
      const flow = pkce.get(body.auth_code);
      pkce.delete(body.auth_code);   // one use
      const challenge = createHash("sha256").update(String(body.code_verifier || "")).digest("base64url");
      if (!flow || flow.challenge !== challenge) return reply(400, { error_code: "flow_state_not_found", msg: "invalid flow state, no valid flow state found" });
      return reply(200, session(userFor(flow.email)));
    }
    if (u.pathname === "/auth/v1/verify") {
      if (body.type !== "email" || codes.get(body.email) !== body.token) return reply(403, { code: 403, error_code: "otp_expired", msg: "Token has expired or is invalid" });
      codes.delete(body.email);
      return reply(200, session(users.get(body.email)));
    }
    if (u.pathname === "/auth/v1/token" && u.searchParams.get("grant_type") === "refresh_token") {
      const uid = refresh.get(body.refresh_token);
      if (!uid) return reply(400, { error: "invalid_grant", error_description: "Invalid Refresh Token: Refresh Token Not Found" });
      refresh.delete(body.refresh_token); // rotated
      return reply(200, session([...users.values()].find((x) => x.id === uid)));
    }
    if (u.pathname === "/auth/v1/logout") { access.delete(bearer); return reply(204); }

    const uid = who();
    if (!uid) return reply(401, { code: "PGRST301", message: "JWT expired" });
    if (u.pathname === "/rest/v1/rpc/account_summary") {
      const s = subs.get(uid);
      const spent = -ledger.filter((l) => l.user_id === uid && l.kind === "run").reduce((a, l) => a + l.amount, 0);
      return reply(200, { balance: balance(uid), spent: Math.round(spent * 100) / 100, plan: s?.plan ?? null, status: s?.status ?? null, current_period_end: s?.current_period_end ?? null, cancel_at_period_end: false });
    }
    if (u.pathname === "/rest/v1/rpc/spend_credits") {
      if (!(body.amount > 0) || body.amount > 5000) return reply(400, { code: "22023", message: "The amount must be above zero." });
      const b = balance(uid);
      if (b <= 0) return reply(400, { code: "P0001", message: "out_of_credits", hint: "You're out of credits." });
      ledger.push({ user_id: uid, amount: -body.amount, kind: "run", model: body.model, usage: body.usage, created_at: new Date(now()).toISOString() });
      return reply(200, Math.round((b - body.amount) * 100) / 100);
    }
    if (u.pathname === "/rest/v1/credit_ledger") {
      return reply(200, ledger.filter((l) => l.user_id === uid).slice().reverse().slice(0, 50));
    }
    if (u.pathname === "/functions/v1/create-checkout") {
      if (!["plan", "pack"].includes(body.kind)) return reply(400, { error: "Unknown plan or pack." });
      if (fake.notOnSale) return reply(503, { error: "1,000 credits isn't on sale yet (STRIPE_PRICE_PACK_1000 isn't set)." });
      return reply(200, { url: `https://checkout.stripe.com/c/pay/cs_test_${body.key}` });
    }
    if (u.pathname === "/functions/v1/billing-portal") return reply(200, { url: fake.portalUrl || "https://billing.stripe.com/p/session/test_1" });
    return reply(404, { message: `no route ${u.pathname}` });
  }

  const fake = {
    fetch, calls, users, ledger, subs, access, refresh, offline: false, lastCode: null, portalUrl: null, notOnSale: false, providers: [], pkceGate: null,
    /** What the person's browser does on the provider's page: an auth code for this authorize URL's challenge. */
    providerCode(authorizeUrl, email) {
      const q = new URL(authorizeUrl).searchParams;
      const code = tok("pkce-code");
      pkce.set(code, { challenge: q.get("code_challenge"), email });
      return code;
    },
    balance: (email) => balance(users.get(email).id),
    expireAll: () => { for (const v of access.values()) v.exp = 0; },
    revokeRefresh: () => refresh.clear(),
  };
  return fake;
}
