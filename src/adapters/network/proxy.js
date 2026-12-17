// Universal OS Network Interception Proxy (HTTP / HTTPS TLS MITM / WebSocket / HTML Injection / Backend Bridge).
//
// Solves Safari, Apple SIP web views, and native app REST/GraphQL/WebSocket APIs
// purely at the OS network substrate with zero per-app extensions.
//
// Safety invariant: banking, payment, password manager, and auth/passkey hosts
// are ALWAYS passed through untouched at raw TCP tunnel level (never decrypted or rewritten).

import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { globToRegExp } from "../web/pages.js";
import { issueLeafCert } from "./ca.js";

// Hard-coded safety deny list: never intercept or rewrite credentials, payments, or banking.
const PROTECTED_HOST_RE = /(?:^|\.)(?:1password|bitwarden|lastpass|dashlane|keepersecurity|stripe|paypal|braintreegateway|adyen|checkout|chase|bankofamerica|wellsfargo|citibank|capitalone|americanexpress|plaid|appleid\.apple|idmsa\.apple|accounts\.google|login\.microsoftonline|auth0|okta)\./i;
const PROTECTED_PATH_RE = /\/(?:checkout|payment|billing|login|signin|oauth|passkey|password|wallet|2fa|mfa)(?:\/|$|\?)/i;

export function isProtectedTarget(host = "", url = "") {
  const h = String(host || "").toLowerCase();
  if (PROTECTED_HOST_RE.test(h)) return true;
  if (PROTECTED_PATH_RE.test(String(url || ""))) return true;
  return false;
}

export function matchNetworkRule(rule, { method = "GET", url = "" }) {
  if (!rule || typeof rule !== "object") return false;
  if (rule.method && String(rule.method).toUpperCase() !== String(method).toUpperCase()) return false;
  if (!rule.urlPattern || rule.urlPattern === "*") return true;
  try { return globToRegExp(String(rule.urlPattern)).test(String(url)); }
  catch { return String(url).includes(String(rule.urlPattern)); }
}

/** Inject CSS and/or JS cleanly into an HTML response (for Safari & native web views). */
export function injectIntoHtml(html, { css = "", js = "", partId = "morse" } = {}) {
  let out = String(html ?? "");
  let snippet = "";
  if (css) snippet += `<style data-morse-net="${partId}">${css}</style>`;
  if (js) {
    snippet += `<script data-morse-net="${partId}">(function(){try{${js}\n}catch(e){console.error('[morse]',e);}})();</script>`;
  }
  if (!snippet) return out;
  if (/<\/head>/i.test(out)) return out.replace(/<\/head>/i, `${snippet}</head>`);
  if (/<\/body>/i.test(out)) return out.replace(/<\/body>/i, `${snippet}</body>`);
  return out + snippet;
}

function forwardUpstream(parsed, { method, headers, body, upstreamTls = {} }) {
  return new Promise((resolve, reject) => {
    const isHttps = parsed.protocol === "https:";
    const mod = isHttps ? https : http;
    const req = mod.request({
      hostname: parsed.hostname,
      port: parsed.port || (isHttps ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method,
      headers,
      ...(isHttps ? upstreamTls : {}),
    }, (up) => {
      const chunks = [];
      up.on("data", (c) => chunks.push(c));
      up.on("end", () => resolve({ status: up.statusCode || 200, headers: up.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    if (body && body.length) req.write(body);
    req.end();
  });
}

export async function createNetworkProxy({
  host = "127.0.0.1",
  port = 0,
  backendEndpoint = null,
  ca = null,
  mitm = !!ca,
  upstreamTls = {},
  onWsChunk = null,
} = {}) {
  const rules = new Map(); // id -> rule
  const leafCache = new Map(); // hostname -> Promise<{ key, cert }>
  const activeSockets = new Set();

  function trackSocket(s) {
    activeSockets.add(s);
    s.once("close", () => activeSockets.delete(s));
  }

  async function getLeaf(hostname) {
    let p = leafCache.get(hostname);
    if (!p) {
      p = issueLeafCert(hostname, ca);
      leafCache.set(hostname, p);
      p.catch(() => leafCache.delete(hostname));
    }
    return p;
  }

  async function handleHttpRequest(req, res, { scheme = "http", defaultHost = "127.0.0.1" } = {}) {
    try {
      const rawUrl = req.url || "/";
      const fullUrl = /^https?:\/\//i.test(rawUrl)
        ? rawUrl
        : `${scheme}://${req.headers.host || defaultHost}${rawUrl.startsWith("/") ? rawUrl : "/" + rawUrl}`;
      const parsed = new URL(fullUrl);

      // Same-origin virtual bridge `/_morse_net/<feature>/<path>` -> local Morse Backend
      if (parsed.pathname.startsWith("/_morse_net/")) {
        const ep = typeof backendEndpoint === "function" ? await backendEndpoint() : backendEndpoint;
        if (!ep?.url || !ep?.token) {
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Morse Backend not connected" }));
          return;
        }
        const rest = parsed.pathname.slice("/_morse_net/".length);
        const slash = rest.indexOf("/");
        const feature = slash >= 0 ? rest.slice(0, slash) : rest;
        const fpath = slash >= 0 ? rest.slice(slash) : "/";
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const upstream = await fetch(`${ep.url.replace(/\/+$/, "")}/f/${encodeURIComponent(feature)}${fpath}${parsed.search}`, {
          method: req.method,
          headers: { authorization: `Bearer ${ep.token}`, ...(req.headers["content-type"] ? { "content-type": req.headers["content-type"] } : {}) },
          body: req.method === "GET" || req.method === "HEAD" ? undefined : Buffer.concat(chunks),
        });
        const buf = Buffer.from(await upstream.arrayBuffer());
        res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") || "application/json" });
        res.end(buf);
        return;
      }

      // Safety stop: protected hosts/paths pass straight through untouched.
      const protectedReq = isProtectedTarget(parsed.hostname, fullUrl);
      const activeRules = protectedReq ? [] : [...rules.values()].filter((r) => matchNetworkRule(r, { method: req.method, url: fullUrl }));

      for (const r of activeRules) {
        if (r.block) {
          res.writeHead(403, { "content-type": "text/plain" });
          res.end("Blocked by Morse network rule");
          return;
        }
        if (r.mock) {
          const body = typeof r.mock.body === "string" ? r.mock.body : JSON.stringify(r.mock.body ?? {});
          res.writeHead(r.mock.status || 200, { "content-type": "application/json", ...(r.mock.headers || {}) });
          res.end(body);
          return;
        }
      }

      const reqChunks = [];
      for await (const c of req) reqChunks.push(c);
      const reqBody = req.method === "GET" || req.method === "HEAD" ? null : Buffer.concat(reqChunks);
      const fwdHeaders = { ...req.headers };
      delete fwdHeaders["proxy-connection"];
      delete fwdHeaders["accept-encoding"]; // plain text so HTML/JSON rewrites are clean
      fwdHeaders.host = parsed.host;

      const up = await forwardUpstream(parsed, { method: req.method, headers: fwdHeaders, body: reqBody, upstreamTls });
      let bodyBuf = up.body;
      const outHeaders = {};
      for (const [k, v] of Object.entries(up.headers || {})) {
        if (v !== undefined && !["content-encoding", "content-length", "transfer-encoding"].includes(k.toLowerCase())) {
          outHeaders[k] = v;
        }
      }
      const ctype = String(outHeaders["content-type"] || "");

      for (const r of activeRules) {
        if (r.headers && typeof r.headers === "object") Object.assign(outHeaders, r.headers);
        if ((r.css || r.js) && /text\/html/i.test(ctype)) {
          bodyBuf = Buffer.from(injectIntoHtml(bodyBuf.toString("utf8"), { css: r.css, js: r.js, partId: r.id }), "utf8");
        }
        if (typeof r.replaceFrom === "string" && typeof r.replaceTo === "string") {
          bodyBuf = Buffer.from(bodyBuf.toString("utf8").replaceAll(r.replaceFrom, r.replaceTo), "utf8");
        }
      }
      outHeaders["content-length"] = String(bodyBuf.length);
      res.writeHead(up.status, outHeaders);
      res.end(bodyBuf);
    } catch (e) {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "text/plain" });
        res.end(`Morse proxy error: ${e.message}`);
      }
    }
  }

  // Upgrade: websocket tunnel (with optional frame/chunk tap for non-protected hosts)
  function attachUpgradeHandler(srv, { isHttps, defaultHostFn }) {
    srv.on("upgrade", (req, clientSocket, head) => {
      trackSocket(clientSocket);
      const hostHdr = req.headers.host || defaultHostFn(clientSocket) || "127.0.0.1";
      const [h, p] = String(hostHdr).split(":");
      const targetPort = Number(p) || (isHttps ? 443 : 80);
      const protectedHost = isProtectedTarget(h, req.url || "");
      const upstream = isHttps
        ? tls.connect({ host: h, port: targetPort, servername: h, ...upstreamTls })
        : net.connect(targetPort, h);
      trackSocket(upstream);
      upstream.once(isHttps ? "secureConnect" : "connect", () => {
        let reqLines = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
        for (const [k, v] of Object.entries(req.headers)) {
          if (v !== undefined) reqLines += `${k}: ${Array.isArray(v) ? v.join(", ") : v}\r\n`;
        }
        reqLines += "\r\n";
        upstream.write(reqLines);
        if (head?.length) upstream.write(head);
        upstream.on("data", (chunk) => {
          const out = !protectedHost && typeof onWsChunk === "function" ? (onWsChunk("server", chunk, { host: h, url: req.url }) ?? chunk) : chunk;
          clientSocket.write(out);
        });
        clientSocket.on("data", (chunk) => {
          const out = !protectedHost && typeof onWsChunk === "function" ? (onWsChunk("client", chunk, { host: h, url: req.url }) ?? chunk) : chunk;
          upstream.write(out);
        });
      });
      upstream.on("error", () => { try { clientSocket.destroy(); } catch {} });
      clientSocket.on("error", () => { try { upstream.destroy(); } catch {} });
    });
  }

  const server = http.createServer((req, res) => handleHttpRequest(req, res, { scheme: "http" }));
  attachUpgradeHandler(server, { isHttps: false, defaultHostFn: () => "127.0.0.1" });

  // Internal HTTP parser server for decrypted HTTPS TLS MITM streams
  const mitmServer = http.createServer((req, res) => {
    const targetHost = req.socket?.__morseTargetHost || req.headers.host || "127.0.0.1";
    return handleHttpRequest(req, res, { scheme: "https", defaultHost: targetHost });
  });
  attachUpgradeHandler(mitmServer, { isHttps: true, defaultHostFn: (s) => s?.__morseTargetHost });

  // HTTPS CONNECT: protected hosts ALWAYS pass through raw TCP untouched;
  // normal hosts terminate TLS with cached per-host leaf cert when mitm + ca are enabled.
  server.on("connect", async (req, clientSocket, head) => {
    trackSocket(clientSocket);
    const [targetHost, targetPortStr] = String(req.url || "").split(":");
    const targetPort = Number(targetPortStr) || 443;

    const rawTunnel = () => {
      const upstream = net.connect(targetPort, targetHost, () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head?.length) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      trackSocket(upstream);
      upstream.on("error", () => { try { clientSocket.end(); } catch {} });
      clientSocket.on("error", () => { try { upstream.destroy(); } catch {} });
    };

    // Never decrypt banking, payments, password managers, or auth/OAuth hosts!
    if (!mitm || !ca || isProtectedTarget(targetHost, `https://${targetHost}:${targetPort}/`)) {
      rawTunnel();
      return;
    }

    try {
      const leaf = await getLeaf(targetHost);
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      const tlsSock = new tls.TLSSocket(clientSocket, {
        isServer: true,
        key: leaf.key,
        cert: leaf.cert,
        ca: ca.cert,
      });
      tlsSock.__morseTargetHost = targetPort === 443 ? targetHost : `${targetHost}:${targetPort}`;
      trackSocket(tlsSock);
      tlsSock.on("error", () => { try { tlsSock.destroy(); } catch {} });
      mitmServer.emit("connection", tlsSock);
      if (head?.length) tlsSock.unshift(head);
    } catch {
      rawTunnel();
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const addr = server.address();

  return {
    host,
    port: addr.port,
    url: `http://${host}:${addr.port}`,
    mitm: !!(mitm && ca),
    addRule(id, rule) { rules.set(id, { ...rule, id }); },
    removeRule(id) { return rules.delete(id); },
    listRules() { return [...rules.values()]; },
    close: () => new Promise((resolve) => {
      for (const s of activeSockets) { try { s.destroy(); } catch {} }
      activeSockets.clear();
      mitmServer.closeAllConnections?.();
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

export default { isProtectedTarget, matchNetworkRule, injectIntoHtml, createNetworkProxy };
