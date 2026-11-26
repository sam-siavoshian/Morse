// Why a random web page in the user's browser can't drive this server:
//
//  1. It binds 127.0.0.1 only (see server.js) — not reachable off-box.
//  2. The Host header must be a loopback name. An attacker who points
//     evil.example.com at 127.0.0.1 (DNS rebinding) still sends
//     "Host: evil.example.com", which we reject. So only real loopback
//     clients get through.
//  3. Every data path requires the per-install bearer token, which is a
//     secret a foreign web page cannot read. This is the real gate.
//  4. CORS response headers are added only once that token has been verified,
//     so even if a page could reach the port it could not read a response.
//
// Preflight (OPTIONS) carries no Authorization header by design, so it is
// answered on the loopback-Host check alone; the actual request it clears
// still needs the token.

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export function hostOk(req) {
  const host = (req.headers.host || "").toLowerCase();
  if (!host) return false;
  const name = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0];
  return LOOPBACK_HOSTS.has(name);
}

// Origin, when present, must also be loopback. (Non-browser clients send none.)
export function originOk(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const u = new URL(origin);
    const name = u.hostname;
    return LOOPBACK_HOSTS.has(name) || LOOPBACK_HOSTS.has(`[${name}]`);
  } catch { return false; }
}

export function tokenOk(req, token) {
  const h = req.headers.authorization || "";
  const m = /^Bearer\s+(.+)$/i.exec(h);
  if (!m) return false;
  return timingSafeEqual(m[1], token);
}

export function corsHeaders(req) {
  const origin = req.headers.origin;
  const h = {
    "access-control-allow-origin": origin || "*",
    "access-control-allow-methods": "GET,POST,PUT,DELETE,PATCH,OPTIONS",
    "access-control-allow-headers": "authorization,content-type,x-morse-feature",
    "access-control-max-age": "600",
    vary: "Origin",
  };
  return h;
}

// Returns null when the request may proceed, else { status, body } to send.
export function guard(req, token) {
  if (!hostOk(req)) return { status: 403, body: { error: "forbidden: non-loopback Host (possible DNS rebinding)" } };
  if (!originOk(req)) return { status: 403, body: { error: "forbidden: non-loopback Origin" } };
  if (req.method === "OPTIONS") return null; // handled as preflight by the server
  if (!tokenOk(req, token)) return { status: 401, body: { error: "unauthorized: missing or bad bearer token" } };
  return null;
}

function timingSafeEqual(a, b) {
  const ba = Buffer.from(String(a)), bb = Buffer.from(String(b));
  if (ba.length !== bb.length) { // still compare to avoid early-out leak
    let x = 0; for (let i = 0; i < Math.max(ba.length, bb.length); i++) x |= (ba[i] || 0) ^ (bb[i] || 0); return false;
  }
  let x = 0; for (let i = 0; i < ba.length; i++) x |= ba[i] ^ bb[i];
  return x === 0;
}
