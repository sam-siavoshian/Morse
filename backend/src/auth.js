// Who may talk to the Morse Backend: a client on this machine that holds the
// per-install bearer token. Three checks, all on every request:
//
//  1. Host must be a loopback name. The server binds 127.0.0.1 (the container
//     publishes only on the host's 127.0.0.1), and a page that points its own
//     domain at 127.0.0.1 (DNS rebinding) still sends its own Host, so it is
//     refused here.
//  2. Origin, when a browser sends one, must be loopback too. Nothing in Morse
//     calls this server from a browser page (the web adapter calls it from
//     Node, see src/adapters/web/backend-bridge.js), so the server sends no
//     CORS headers at all: a page on any origin cannot read a response, and a
//     cross-origin request with an Authorization header fails its preflight.
//  3. Authorization: Bearer <token>, compared in constant time. This is the
//     real gate; 1 and 2 stop a browser from being used to reach it.

import crypto from "node:crypto";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

export function hostOk(req) {
  const host = String(req.headers.host || "").toLowerCase();
  const name = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0];
  return LOOPBACK.has(name);
}

export function originOk(req) {
  const origin = req.headers.origin;
  if (origin == null) return true;
  try {
    const u = new URL(origin);
    return (u.protocol === "http:" || u.protocol === "https:") && LOOPBACK.has(u.hostname);
  } catch { return false; }
}

const sha256 = (s) => crypto.createHash("sha256").update(s).digest();
let known = { token: null, digest: null }; // the server's token hashes the same every time
export function tokenOk(req, token) {
  const m = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(String(req.headers.authorization || ""));
  if (!m || !token) return false;
  const t = String(token);
  if (known.token !== t) known = { token: t, digest: sha256(t) };
  return crypto.timingSafeEqual(sha256(m[1]), known.digest);
}

// null when the request may proceed, else { status, error }.
export function guard(req, token) {
  if (!hostOk(req)) return { status: 403, error: "forbidden: Host is not a loopback name" };
  if (!originOk(req)) return { status: 403, error: "forbidden: Origin is not loopback" };
  if (!tokenOk(req, token)) return { status: 401, error: "unauthorized: missing or wrong bearer token" };
  return null;
}
