// Checks a Supabase access token (a JWT) with node:crypto, no packages.
//
//   const verify = createVerifier({ secret?, jwksUrl?, issuer?, audience?, fetch?, now? })
//   await verify(token) -> { userId, email, role, exp }     or throws refuse.signIn()
//
// Two ways, set at deploy time:
//   secret   the project's JWT secret (HS256; Supabase's older projects)
//   jwksUrl  the project's public keys, https://<ref>.supabase.co/auth/v1/.well-known/jwks.json
//            (ES256 / RS256 / EdDSA; Supabase's signing keys). Cached for ten
//            minutes; an unknown key id fetches them again, at most once a minute.
// Both may be set during a key rotation: a token is checked against whichever
// matches its `alg`.
//
// Checked: the signature, alg (never "none"), exp and nbf (30 s leeway), aud
// ("authenticated"), iss when set, role "authenticated", and a uuid in sub.

import crypto from "node:crypto";
import { refuse } from "./errors.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LEEWAY_S = 30;
const JWKS_TTL_MS = 10 * 60_000;
const JWKS_RETRY_MS = 60_000;

const b64 = (s) => Buffer.from(s, "base64url");
const json = (s) => JSON.parse(b64(s).toString("utf8"));

const ASYM = {
  RS256: { hash: "sha256" },
  ES256: { hash: "sha256", dsaEncoding: "ieee-p1363" },
  EdDSA: { hash: null },
};

export function createVerifier({
  secret, jwksUrl, issuer, audience = "authenticated", fetch: f = globalThis.fetch, now = () => Date.now(),
} = {}) {
  if (!secret && !jwksUrl) throw new Error("Set a JWT secret or a JWKS URL to check sign-ins.");
  let keys = null;           // Map kid -> KeyObject
  let fetchedAt = 0;
  let loading = null;

  async function loadKeys(force) {
    if (!jwksUrl) return new Map();
    const age = now() - fetchedAt;
    if (keys && !force && age < JWKS_TTL_MS) return keys;
    if (keys && force && age < JWKS_RETRY_MS) return keys;
    loading ??= (async () => {
      try {
        const res = await f(jwksUrl, { signal: AbortSignal.timeout(5000) });
        if (!res.ok) throw new Error(`JWKS answered ${res.status}`);
        const body = await res.json();
        const next = new Map();
        for (const jwk of body?.keys || []) {
          try { next.set(jwk.kid || "", crypto.createPublicKey({ key: jwk, format: "jwk" })); } catch {}
        }
        keys = next;
        fetchedAt = now();
        return keys;
      } finally { loading = null; }
    })();
    try { return await loading; } catch (e) { if (keys) return keys; throw e; }
  }

  function checkSignature(alg, key, data, sig) {
    if (alg === "HS256") {
      if (!secret) return false;
      const want = crypto.createHmac("sha256", secret).update(data).digest();
      return want.length === sig.length && crypto.timingSafeEqual(want, sig);
    }
    const a = ASYM[alg];
    if (!a || !key) return false;
    try {
      return crypto.verify(a.hash, Buffer.from(data), a.dsaEncoding ? { key, dsaEncoding: a.dsaEncoding } : key, sig);
    } catch { return false; }
  }

  return async function verify(token) {
    if (typeof token !== "string" || token.length > 8192) throw refuse.signIn();
    const parts = token.split(".");
    if (parts.length !== 3) throw refuse.signIn();
    let header, claims;
    try { header = json(parts[0]); claims = json(parts[1]); } catch { throw refuse.signIn(); }
    const alg = header?.alg;
    if (alg !== "HS256" && !ASYM[alg]) throw refuse.signIn();
    const data = `${parts[0]}.${parts[1]}`;
    const sig = b64(parts[2]);

    let ok = false;
    if (alg === "HS256") ok = checkSignature(alg, null, data, sig);
    else {
      let set;
      try { set = await loadKeys(false); } catch { throw refuse.signIn(); }
      let key = set.get(header.kid || "");
      if (!key) { try { set = await loadKeys(true); } catch {} key = set?.get(header.kid || ""); }
      ok = checkSignature(alg, key, data, sig);
    }
    if (!ok) throw refuse.signIn();

    const t = Math.floor(now() / 1000);
    if (!Number.isFinite(claims.exp) || claims.exp + LEEWAY_S < t) throw refuse.signIn();
    if (Number.isFinite(claims.nbf) && claims.nbf - LEEWAY_S > t) throw refuse.signIn();
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (audience && !aud.includes(audience)) throw refuse.signIn();
    if (issuer && claims.iss !== issuer) throw refuse.signIn();
    if (claims.role !== "authenticated") throw refuse.signIn();
    if (typeof claims.sub !== "string" || !UUID.test(claims.sub)) throw refuse.signIn();
    return { userId: claims.sub.toLowerCase(), email: claims.email || null, role: claims.role, exp: claims.exp };
  };
}

export default createVerifier;
