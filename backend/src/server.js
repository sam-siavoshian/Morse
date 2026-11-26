// The Morse Backend HTTP server. 127.0.0.1 only, bearer token, strict
// loopback Host/Origin (see auth.js). Management API + feature routing. Same
// code whether it runs as a plain `node backend/server.js` process or inside
// the Docker image.

import http from "node:http";
import { promises as fs } from "node:fs";
import { Registry } from "./registry.js";
import { guard, corsHeaders, hostOk } from "./auth.js";
import { transcribeStatus } from "./transcribe.js";
import { validateManifest } from "./manifest.js";

export const VERSION = "2.0.0";
const MGMT_BODY_CAP = 32 * 1024 * 1024; // deploy bundles

export async function createServer(config) {
  await fs.mkdir(config.featuresDir, { recursive: true });
  await fs.mkdir(config.dataDir, { recursive: true });
  const registry = new Registry({
    featuresDir: config.featuresDir, dataDir: config.dataDir,
    secrets: config.secrets, transcribeCfg: config.transcribeCfg, env: config.env,
    log: config.log || (() => {}),
  });
  await registry.loadAll();
  const startedAt = Date.now();

  const server = http.createServer((req, res) => handle(req, res).catch((e) => sendJson(res, 500, { error: String(e?.message || e) })));

  async function handle(req, res) {
    const url = new URL(req.url, "http://127.0.0.1");
    const parts = url.pathname.split("/").filter(Boolean);

    // Preflight: answered on the loopback check alone (no auth header exists yet).
    if (req.method === "OPTIONS") {
      if (!hostOk(req)) return sendJson(res, 403, { error: "forbidden" });
      res.writeHead(204, corsHeaders(req)).end();
      return;
    }
    const denied = guard(req, config.token);
    if (denied) return sendJson(res, denied.status, denied.body, corsHeaders(req));
    const cors = corsHeaders(req);

    // GET /health
    if (req.method === "GET" && url.pathname === "/health") {
      return sendJson(res, 200, {
        ok: true, version: VERSION, uptimeMs: Date.now() - startedAt,
        features: registry.list().map((f) => ({ id: f.id, state: f.state })),
        transcribe: await transcribeStatus(config.transcribeCfg, config.env),
      }, cors);
    }

    // GET /features
    if (req.method === "GET" && url.pathname === "/features") return sendJson(res, 200, { features: registry.list() }, cors);

    // /features/:id ...
    if (parts[0] === "features" && parts[1]) {
      const id = parts[1];
      if (parts[2] === "logs" && req.method === "GET") {
        const logs = registry.logs(id);
        if (!logs) return sendJson(res, 404, { error: `no feature "${id}"` }, cors);
        return sendJson(res, 200, { id, logs }, cors);
      }
      if (parts.length === 2 && req.method === "PUT") {
        let body;
        try { body = await readBody(req, MGMT_BODY_CAP); } catch (e) { return sendJson(res, 413, { error: e.message }, cors); }
        let bundle; try { bundle = JSON.parse(body.toString("utf8") || "{}"); } catch { return sendJson(res, 400, { error: "body must be JSON" }, cors); }
        // Dry run: validate + return the permissions for the UI, without loading.
        if (url.searchParams.get("dryRun") === "1") {
          const v = validateManifest(bundle.files ? safeJson(bundle.files["feature.json"]) : bundle.manifest || {});
          return sendJson(res, v.ok ? 200 : 422, { ok: v.ok, errors: v.errors, permissions: v.permissions }, cors);
        }
        const out = await registry.deploy(id, bundle);
        return sendJson(res, out.ok ? 200 : 422, out, cors);
      }
      if (parts.length === 2 && req.method === "DELETE") {
        const ok = await registry.remove(id);
        return sendJson(res, ok ? 200 : 404, { ok, id }, cors);
      }
    }

    // ALL /f/:id/* → the feature's handler
    if (parts[0] === "f" && parts[1]) {
      const id = parts[1];
      const sup = registry.get(id);
      if (!sup) return sendJson(res, 404, { error: `no feature "${id}"` }, cors);
      const subPath = "/" + parts.slice(2).join("/");
      const limit = sup.manifest.limits.bodyBytes;
      let body;
      try { body = await readBody(req, limit); } catch (e) { return sendJson(res, 413, { error: e.message }, cors); }
      const ab = body.length ? body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) : null;
      const headers = {}; for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers[k] = v;
      const query = Object.fromEntries(url.searchParams);

      const sink = makeSink(res, cors);
      try {
        await sup.dispatch({ method: req.method, path: subPath, query, headers, body: ab }, sink);
      } catch (e) {
        if (!sink.sent) sendJson(res, e.httpStatus || 500, { error: String(e?.message || e) }, cors);
        else try { res.end(); } catch {}
      }
      return;
    }

    return sendJson(res, 404, { error: "not found" }, cors);
  }

  function listen() {
    return new Promise((resolve) => server.listen(config.port, config.host, () => resolve(server.address())));
  }
  async function close() { await registry.stopAll(); await new Promise((r) => server.close(r)); }

  return { server, registry, listen, close, config };
}

// Bridges the supervisor's streaming callbacks onto the Node response.
function makeSink(res, cors) {
  const sink = {
    sent: false,
    head(status, headers) { sink.sent = true; res.writeHead(status, { ...cors, ...lower(headers) }); },
    chunk(buf) { if (!sink.sent) { sink.sent = true; res.writeHead(200, cors); } res.write(buf); },
    end() { if (!sink.sent) { res.writeHead(204, cors); } res.end(); },
    full(status, headers, body) { sink.sent = true; res.writeHead(status, { ...cors, ...lower(headers) }); res.end(body || undefined); },
    error(e) { if (!sink.sent) { sink.sent = true; res.writeHead(500, { ...cors, "content-type": "application/json" }); res.end(JSON.stringify({ error: String(e?.message || e) })); } else try { res.end(); } catch {} },
  };
  return sink;
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let total = 0, over = false;
    req.on("data", (c) => {
      if (over) return;
      total += c.length;
      if (total > limit) { over = true; chunks.length = 0; req.resume(); reject(new Error(`body exceeds limit of ${limit} bytes`)); }
      else chunks.push(c);
    });
    req.on("end", () => { if (!over) resolve(Buffer.concat(chunks)); });
    req.on("error", (e) => { if (!over) reject(e); });
  });
}
function sendJson(res, status, obj, extra = {}) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": body.length, ...lower(extra) });
  res.end(body);
}
function lower(h = {}) { const o = {}; for (const [k, v] of Object.entries(h)) o[k.toLowerCase()] = v; return o; }
function safeJson(s) { try { return typeof s === "string" ? JSON.parse(s) : (s || {}); } catch { return {}; } }
