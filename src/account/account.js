// The person's Morse account, on Supabase: sign in with a code sent by email,
// keep the session on this computer, and call Morse's database and functions
// as that person.
//
//   const account = createAccount({ url?, anonKey?, file?, fetch?, now? })
//   account.configured                     -> SUPABASE_URL and SUPABASE_ANON_KEY are set
//   await account.status()                 -> { configured, signedIn, email, userId }
//   await account.sendCode(email)          -> sends a one-time code (creates the account the first time)
//   await account.verify(email, code)      -> signs in; the session is saved
//   await account.providers()              -> ["google", "github"]: the ones Morse's server has on
//   await account.startProviderSignIn(p)   -> { url, done }: open url in the browser; done resolves
//                                             once the person signed in there (the session is saved)
//   await account.signOut()                -> the session is gone from this computer
//   await account.rpc(name, args)          -> a Postgres function, as this person
//   await account.select(table, query)     -> rows of a table, as this person (RLS applies)
//   await account.invoke(fn, body)         -> an edge function, as this person
//
// Plain fetch against Supabase's Auth (/auth/v1), REST (/rest/v1) and
// Functions (/functions/v1) endpoints. @supabase/supabase-js would do the
// same in more code than this file, with browser storage to stub out; these
// are five small HTTP calls.
//
// The session (refresh token, access token, its expiry) is kept at
// ~/.morse/account.json, mode 0600. An access token near its end is refreshed
// before use; Supabase rotates the refresh token each time, and the new one is
// saved. If Supabase says the refresh token is no good, the person is signed
// out. The anon key is public by design: it is what every client sends, and
// RLS decides what it can see.

import { promises as fs } from "node:fs";
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { paths } from "../shared/paths.js";

export class AccountError extends Error {
  constructor(message, { status = 0, code = "", signedOut = false } = {}) {
    super(message);
    this.name = "AccountError";
    this.status = status;
    this.code = code;
    this.signedOut = signedOut;
  }
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** The sign-in providers Morse knows how to offer, in the order it shows them. */
export const PROVIDERS = ["google", "github"];
const PROVIDERS_FRESH_MS = 10 * 60_000;
const PROVIDER_WAIT_MS = 5 * 60_000;     // the browser step: long enough to make a password, not forever
const b64url = (buf) => buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const escapeHtml = (t) => String(t).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// The page the browser lands on after the provider: plain, no scripts, nothing loaded.
function landingPage(ok, detail) {
  const title = ok ? "You’re signed in to Morse" : "Morse couldn’t sign you in";
  const body = ok ? "You can close this tab and go back to Morse." : `${escapeHtml(detail)} Go back to Morse and try again.`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{font:16px/1.5 -apple-system,system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;background:#f4f4f5;color:#18181b}
main{max-width:28rem;padding:2rem}h1{font-size:1.25rem;margin:0 0 .5rem}p{margin:0;color:#52525b}
@media (prefers-color-scheme:dark){body{background:#0b0b0c;color:#fafafa}p{color:#a1a1aa}}</style></head>
<body><main><h1>${title}</h1><p>${body}</p></main></body></html>`;
}
const EARLY_MS = 60_000; // refresh this long before the access token ends

export function createAccount({
  url = process.env.SUPABASE_URL,
  anonKey = process.env.SUPABASE_ANON_KEY,
  file = paths.account,
  fetch: f = globalThis.fetch,
  now = () => Date.now(),
} = {}) {
  const base = (url || "").replace(/\/+$/, "");
  const configured = !!(base && anonKey);
  let cache;            // the saved session, undefined until read
  let refreshing = null;
  let providersKnown = null;   // { list, at }
  let pending = null;          // the provider sign-in waiting on the browser: { close }
  let saving = null;           // a provider sign-in's session being saved

  const notSetUp = () => new AccountError("Accounts aren’t set up in this copy of Morse (SUPABASE_URL and SUPABASE_ANON_KEY aren’t set).", { code: "not_configured" });

  async function load() {
    if (cache !== undefined) return cache;
    try {
      const raw = JSON.parse(await fs.readFile(file, "utf8"));
      cache = raw && typeof raw.refreshToken === "string" ? raw : null;
    } catch { cache = null; }
    return cache;
  }

  async function save(session) {
    cache = session;
    if (!session) { await fs.rm(file, { force: true }); return; }
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
    await fs.writeFile(tmp, JSON.stringify(session, null, 2), { mode: 0o600 });
    await fs.rename(tmp, file);
  }

  // One call to Supabase. Its errors come back as { error, error_description,
  // msg, message, code }, depending on which service answered.
  async function request(pathname, { method = "POST", body, token, headers = {} } = {}) {
    if (!configured) throw notSetUp();
    let res;
    try {
      res = await f(`${base}${pathname}`, {
        method,
        headers: {
          apikey: anonKey,
          authorization: `Bearer ${token || anonKey}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...headers,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch (e) {
      throw new AccountError("Can’t reach Morse’s account service. Check your connection and try again.", { code: "offline" });
    }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch {}
    if (!res.ok) {
      const message = data?.error_description || data?.msg || data?.message || data?.error || `HTTP ${res.status}`;
      throw new AccountError(String(message), { status: res.status, code: String(data?.error_code || data?.code || data?.error || "") });
    }
    return data;
  }

  function fromAuth(data, email) {
    if (!data?.access_token || !data?.refresh_token) throw new AccountError("Supabase didn’t return a session.");
    const expiresAt = Number.isFinite(data.expires_at) ? data.expires_at * 1000 : now() + (Number(data.expires_in) || 3600) * 1000;
    return {
      email: data.user?.email || email || null,
      userId: data.user?.id || null,
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt,
    };
  }

  async function refresh(session) {
    refreshing ??= (async () => {
      try {
        const data = await request("/auth/v1/token?grant_type=refresh_token", { body: { refresh_token: session.refreshToken } });
        const next = fromAuth(data, session.email);
        await save(next);
        return next;
      } catch (e) {
        // 400/401: the refresh token was revoked, used up or expired. Anything
        // else (offline, 5xx) keeps the session for the next try.
        if (e instanceof AccountError && (e.status === 400 || e.status === 401 || e.status === 403)) {
          await save(null);
          throw new AccountError("You were signed out. Sign in again in Morse’s settings.", { status: e.status, code: "signed_out", signedOut: true });
        }
        throw e;
      } finally { refreshing = null; }
    })();
    return refreshing;
  }

  /** The providers Morse's server has switched on (its Auth settings), asked at most every 10 minutes. */
  async function providers() {
    if (!configured) return [];
    if (providersKnown && now() - providersKnown.at < PROVIDERS_FRESH_MS) return providersKnown.list;
    try {
      const s = await request("/auth/v1/settings", { method: "GET" });
      const list = PROVIDERS.filter((p) => s?.external?.[p] === true);
      providersKnown = { list, at: now() };
      return list;
    } catch {
      return providersKnown?.list || [];
    }
  }

  /** A current access token for the signed-in person, refreshed when near its end. */
  async function accessToken() {
    if (!configured) throw notSetUp();
    const session = await load();
    if (!session) throw new AccountError("Sign in to your Morse account first.", { code: "signed_out", signedOut: true });
    if (session.accessToken && session.expiresAt - EARLY_MS > now()) return session.accessToken;
    return (await refresh(session)).accessToken;
  }

  // As the person; on a 401 (a token revoked early), refresh once and try again.
  async function asUser(pathname, opts = {}) {
    const token = await accessToken();
    try { return await request(pathname, { ...opts, token }); }
    catch (e) {
      if (!(e instanceof AccountError) || e.status !== 401) throw e;
      const s = await load();
      if (!s) throw e;
      const next = await refresh(s);
      return request(pathname, { ...opts, token: next.accessToken });
    }
  }

  return {
    get configured() { return configured; },
    get file() { return file; },

    async status() {
      const s = configured ? await load() : null;
      return { configured, signedIn: !!s, email: s?.email || null, userId: s?.userId || null };
    },

    async signedIn() { return configured && !!(await load()); },

    async sendCode(email) {
      const e = String(email || "").trim().toLowerCase();
      if (!EMAIL.test(e)) throw new AccountError("Use an email address, like you@example.com.", { code: "bad_email" });
      await request("/auth/v1/otp", { body: { email: e, create_user: true } });
      return { ok: true, email: e };
    },

    async verify(email, code) {
      const e = String(email || "").trim().toLowerCase();
      const c = String(code || "").replace(/\s+/g, "");
      if (!EMAIL.test(e)) throw new AccountError("Use an email address, like you@example.com.", { code: "bad_email" });
      if (!/^\d{6,10}$/.test(c)) throw new AccountError("The code is the 6 digits in the email.", { code: "bad_code" });
      let data;
      try { data = await request("/auth/v1/verify", { body: { type: "email", email: e, token: c } }); }
      catch (err) {
        if (err instanceof AccountError && (err.status === 400 || err.status === 401 || err.status === 403)) {
          throw new AccountError("That code didn’t work. Check it, or send a new one.", { status: err.status, code: "bad_code" });
        }
        throw err;
      }
      const session = fromAuth(data, e);
      await save(session);
      return { signedIn: true, email: session.email, userId: session.userId };
    },

    providers,

    /**
     * Sign in with Google or GitHub, in the browser. The desktop-app way
     * (RFC 8252 and PKCE): a one-time page on 127.0.0.1 at a random port and
     * path takes the browser back, and only this process holds the verifier
     * that turns the code it brings into a session. One at a time: starting
     * another ends the one before.
     */
    async startProviderSignIn(provider, { waitMs = PROVIDER_WAIT_MS } = {}) {
      if (!configured) throw notSetUp();
      if (!PROVIDERS.includes(provider)) throw new AccountError("Pick Google or GitHub.", { code: "bad_provider" });
      if (!(await providers()).includes(provider)) throw new AccountError("That way to sign in isn’t switched on yet. Use your email.", { code: "provider_off" });
      pending?.close(new AccountError("Sign-in started again.", { code: "replaced" }));

      const verifier = b64url(randomBytes(32));
      const challenge = b64url(createHash("sha256").update(verifier).digest());
      const route = `/morse-sign-in/${randomBytes(16).toString("hex")}`;
      const server = createServer();
      let settle;
      const done = new Promise((resolve, reject) => { settle = { resolve, reject }; });
      done.catch(() => {}); // it may end before anyone waits on it; whoever does still sees how
      let over = false;
      let busy = false; // a code arrived and is being swapped: one code per flow
      let finishing = false; // the session is being saved: a late cancel or timeout no longer stops it
      const close = (err, value) => {
        if (over) return;
        over = true;
        clearTimeout(timer);
        server.close();
        // Idle ones only: a browser tab waiting on the exchange still gets its page.
        server.closeIdleConnections?.();
        if (pending?.close === stop) pending = null;
        if (err) settle.reject(err); else settle.resolve(value);
      };
      // Cancel, replace and timeout stop the flow only until the session is being saved.
      const stop = (err) => { if (!finishing) close(err); };
      const timer = setTimeout(() => stop(new AccountError("Sign-in took too long. Try again.", { code: "timeout" })), waitMs);
      timer.unref?.();
      pending = { close: stop };

      server.on("request", async (req, res) => {
        const send = (status, html) => { res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'", connection: "close" }); res.end(html); };
        let u;
        try { u = new URL(req.url || "/", "http://127.0.0.1"); } catch { send(400, ""); return; }
        if (req.method !== "GET" || u.pathname !== route || over) { send(404, ""); return; }
        // A second hit (a browser retry or prefetch) doesn't race the first.
        if (busy) { send(409, landingPage(false, "This sign-in is already being finished. Go back to Morse.")); return; }
        busy = true;
        const code = u.searchParams.get("code");
        const failed = u.searchParams.get("error_description") || u.searchParams.get("error");
        if (!code) {
          const message = failed ? String(failed).slice(0, 300) : "The sign-in page didn’t send Morse a code.";
          send(400, landingPage(false, message));
          close(new AccountError(message, { code: "provider_failed" }));
          return;
        }
        try {
          const data = await request("/auth/v1/token?grant_type=pkce", { body: { auth_code: code, code_verifier: verifier } });
          const session = fromAuth(data);
          // Cancelled, timed out or replaced while the code was being swapped: not signed in.
          if (over) { send(400, landingPage(false, "This sign-in was stopped in Morse. Start again there.")); return; }
          finishing = true;
          saving = save(session);
          await saving;
          send(200, landingPage(true));
          close(null, { signedIn: true, email: session.email, userId: session.userId });
        } catch (e) {
          send(400, landingPage(false, "The sign-in didn’t go through."));
          close(e instanceof AccountError ? new AccountError("The sign-in didn’t go through. Try again.", { status: e.status, code: "provider_failed" }) : e);
        }
      });
      await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
      const back = `http://127.0.0.1:${server.address().port}${route}`;
      const q = new URLSearchParams({ provider, redirect_to: back, code_challenge: challenge, code_challenge_method: "s256" });
      return { url: `${base}/auth/v1/authorize?${q}`, done };
    },

    /** Stop waiting on the browser (the person pressed Cancel). */
    cancelProviderSignIn() { pending?.close(new AccountError("Sign-in cancelled.", { code: "cancelled" })); return { ok: true }; },

    async signOut() {
      // A sign-in that's being saved finishes first, so it can't land after this.
      pending?.close(new AccountError("Signed out.", { code: "cancelled" }));
      await saving?.catch(() => {});
      const s = await load();
      if (s && configured) {
        // Ends the session on Supabase too, when it can be reached. Signing
        // out on this computer doesn't wait for it.
        try { await request("/auth/v1/logout?scope=local", { token: s.accessToken }); } catch {}
      }
      await save(null);
      return { ok: true };
    },

    rpc: (name, args = {}) => asUser(`/rest/v1/rpc/${encodeURIComponent(name)}`, { body: args }),
    select: (table, query = "") => asUser(`/rest/v1/${encodeURIComponent(table)}${query ? `?${query}` : ""}`, { method: "GET" }),
    invoke: (fn, body = {}) => asUser(`/functions/v1/${encodeURIComponent(fn)}`, { body }),
    accessToken,
  };
}
