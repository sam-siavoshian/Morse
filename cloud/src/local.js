// The server on this computer: the same handler behind node:http, with the
// store in memory. For development and for tests (the app's cloud runner and
// the end-to-end run talk to this).
//
//   const server = await startLocal({ handler, port?, host? })   -> { url, close() }
//   node cloud/src/local.js      reads OPENAI_API_KEY (and ABLITERATION_API_KEY, optional), SUPABASE_URL,
//                                SUPABASE_SERVICE_ROLE_KEY and SUPABASE_JWT_SECRET
//                                (or uses JWKS), listens on MORSE_CLOUD_PORT (8787)
//
// A request becomes a Function URL event: method, path, headers (lowercase),
// source IP, and the body as base64 (as Lambda does for a binary body).

import http from "node:http";
import { fileURLToPath } from "node:url";

export function toEvent(req, body) {
  const url = new URL(req.url, "http://local");
  return {
    version: "2.0",
    rawPath: url.pathname,
    rawQueryString: url.search.slice(1),
    headers: Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v.join(",") : v])),
    requestContext: { http: { method: req.method, path: url.pathname, sourceIp: req.socket.remoteAddress } },
    body: body.length ? body.toString("base64") : "",
    isBase64Encoded: true,
  };
}

export function startLocal({ handler, port = 0, host = "127.0.0.1", maxBytes = 8_000_000 }) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    let size = 0, over = false;
    req.on("data", (c) => { size += c.length; if (size > maxBytes) over = true; else chunks.push(c); });
    req.on("end", async () => {
      // Lambda refuses a body over 6 MB before the function runs; so does this.
      if (over) { res.writeHead(413, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { code: "too_large", message: "This request has grown too large to send. Start a new request." } })); return; }
      try {
        const out = await handler(toEvent(req, Buffer.concat(chunks)));
        res.writeHead(out.statusCode || 200, out.headers || {});
        res.end(out.isBase64Encoded ? Buffer.from(out.body || "", "base64") : out.body || "");
      } catch (e) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "server", message: "Something went wrong on Morse's server. Try again." } }));
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(port, host, () => {
      const { port: p } = server.address();
      resolve({ url: `http://${host}:${p}`, server, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) });
    });
  });
}

// node cloud/src/local.js
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { createHandler } = await import("./handler.js");
  const { loadLimits } = await import("./config.js");
  const { createMemoryStore } = await import("./store/memory.js");
  const { createVerifier } = await import("./jwt.js");
  const { createAccounts } = await import("./supabase.js");
  const { createResponder } = await import("./openai.js");
  const { createLog } = await import("./log.js");
  const env = process.env;
  const supabaseUrl = (env.SUPABASE_URL || "").replace(/\/+$/, "");
  const handler = createHandler({
    limits: loadLimits(env.MORSE_LIMITS),
    store: createMemoryStore(),
    verify: createVerifier(env.SUPABASE_JWT_SECRET ? { secret: env.SUPABASE_JWT_SECRET } : { jwksUrl: `${supabaseUrl}/auth/v1/.well-known/jwks.json` }),
    accounts: createAccounts({ url: supabaseUrl, serviceKey: env.SUPABASE_SERVICE_ROLE_KEY }),
    respond: createResponder({ apiKey: env.OPENAI_API_KEY, baseUrl: env.MORSE_OPENAI_URL || undefined }),
    responders: env.ABLITERATION_API_KEY ? { abliteration: createResponder({ apiKey: env.ABLITERATION_API_KEY, baseUrl: env.MORSE_ABLITERATION_URL || "https://api.abliteration.ai/v1" }) } : {},
    log: createLog({ metrics: false }),
  });
  const s = await startLocal({ handler, port: Number(env.MORSE_CLOUD_PORT || 8787) });
  console.log(`Morse's server is listening at ${s.url}. Point the app at it with MORSE_CLOUD_URL=${s.url}`);
}
