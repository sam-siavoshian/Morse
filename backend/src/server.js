// The Morse Backend HTTP server: loopback + token on every request (auth.js),
// the management API, the per-feature event feed, and routing to features.
// The same code runs as `node backend/server.js` and inside the Docker image.
//
//   GET    /proof?n=<hex>              no token: { proof: HMAC(token, nonce + instance) }, so the
//                                       manager knows the server is its own before sending anything
//   GET    /health                     { ok, version, pid, uptimeMs, features, transcribe }
//   GET    /features                   every feature with state, routes, jobs, limits, lastError
//   PUT    /features/:id[?dryRun=1]    deploy { files } (dryRun: validate only)
//   DELETE /features/:id               unload; delete its code and all its data
//   GET    /features/:id/logs[?limit]  recent log lines
//   GET    /features/:id/jobs[?state]  its jobs
//   POST   /features/:id/db            { sql?, params?, limit? }: its database's schema, or one
//                                       read-only statement's rows (dbinspect.js)
//   GET    /features/:id/backups       its backups, newest first (backups.js)
//   POST   /features/:id/backups       make one now
//   POST   /features/:id/backups/:name/restore   put its code and data back as they were then
//   PUT    /keys                       { features: { id: { name: value } } }: the saved keys the
//                                       person allowed each feature, held in memory only
//   GET    /notifications[?since&wait] what features asked to show the person (ctx.notify):
//                                       long-poll JSON, each event's channel is the feature id
//   GET    /f/:id/_morse/events        pushes from ctx.push: long-poll JSON, or SSE
//   ANY    /f/:id/<path>               the feature's own routes

import http from "node:http";
import { promises as fs } from "node:fs";
import { Registry } from "./registry.js";
import { Scheduler } from "./scheduler.js";
import { ServerDb } from "./store.js";
import { guard, hostOk, originOk } from "./auth.js";
import crypto from "node:crypto";
import { transcribeStatus } from "./transcribe.js";
import { RESERVED_SEGMENT } from "./manifest.js";
import { inspectDb } from "./dbinspect.js";
import { NOTES_FEED } from "./registry.js";

export const VERSION = "2.1.3";
const MGMT_BODY_CAP = 32 * 1024 * 1024;
const KEYS_BODY_CAP = 1024 * 1024;
const MAX_WAIT_MS = 30_000;
const SSE_HEARTBEAT_MS = 15_000;
// Headers never forwarded to a feature: the token is the server's, not the feature's.
const STRIP_REQ_HEADERS = new Set(["authorization", "proxy-authorization"]);

export async function createServer(config) {
  const rawLog = config.log || (() => {});
  // Nothing this server writes down carries a key (registry.redact).
  const log = (line) => rawLog(registry ? registry.redact(String(line)) : String(line));
  let registry = null;
  await fs.mkdir(config.featuresDir, { recursive: true });
  const db = new ServerDb(config.dataDir);
  const waiters = new Map(); // feature id -> Set<fn(event)>
  const notify = (id, ev) => { for (const fn of waiters.get(id) || []) fn(ev); };
  const listen = (id, fn) => {
    if (!waiters.has(id)) waiters.set(id, new Set());
    waiters.get(id).add(fn);
    return () => { waiters.get(id)?.delete(fn); };
  };
  let scheduler;
  registry = new Registry({
    featuresDir: config.featuresDir, dataDir: config.dataDir, db,
    secrets: config.secrets, transcribeCfg: config.transcribeCfg, env: config.env, log, lookup: config.lookup,
    restartBackoffMs: config.restartBackoffMs,
    onPush: notify, onJobsChanged: () => scheduler?.wake(),
  });
  scheduler = new Scheduler({ db, registry, log, retryBaseMs: config.jobRetryBaseMs });
  await registry.loadAll();
  scheduler.start();
  const startedAt = Date.now();

  const server = http.createServer((req, res) => {
    res.on("error", () => {});
    handle(req, res).catch((e) => {
      log(`request failed: ${e?.stack || e}`);
      if (!res.headersSent) sendJson(res, 500, { error: String(e?.message || e) });
      else res.destroy();
    });
  });

  const wsSockets = new Set();

  // Native RFC 6455 WebSocket endpoint at `/f/<id>/_morse/ws` for low-latency
  // bidirectional push & RPC without external dependencies.
  server.on("upgrade", (req, socket) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    // The token comes in the Authorization header only, as on every other
    // route: never in the URL, where logs, proxies and history would keep it.
    // Morse's own clients connect from Node, which can send the header.
    const denied = guard(req, config.token);
    const parts = url.pathname.split("/").filter(Boolean);
    if (denied || parts[0] !== "f" || !parts[1] || parts[2] !== RESERVED_SEGMENT || parts[3] !== "ws") {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const id = parts[1];
    const sup = registry.get(id);
    const key = req.headers["sec-websocket-key"];
    if (!sup || !key) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const accept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    wsSockets.add(socket);
    socket.once("close", () => wsSockets.delete(socket));
    const sendWs = (obj) => {
      if (socket.destroyed) return;
      try { socket.write(encodeWsText(JSON.stringify(obj))); } catch {}
    };
    const channels = url.searchParams.get("channel") ? url.searchParams.get("channel").split(",").filter(Boolean) : null;
    const off = listen(id, (ev) => {
      if (!channels || channels.includes(ev.channel)) sendWs({ type: "event", event: ev });
    });
    let rxBuf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      rxBuf = Buffer.concat([rxBuf, chunk]);
      while (rxBuf.length >= 2) {
        const parsed = decodeWsFrame(rxBuf);
        if (!parsed) break;
        rxBuf = rxBuf.subarray(parsed.consumed);
        if (parsed.opcode === 0x8) { socket.end(); return; }
        if (parsed.opcode === 0x9) { socket.write(encodeWsFrame(0xA, parsed.payload)); continue; }
        if (parsed.opcode !== 0x1) continue;
        let msg = null;
        try { msg = JSON.parse(parsed.payload.toString("utf8")); } catch {}
        if (!msg) continue;
        if (msg.type === "ping") { sendWs({ type: "pong", t: Date.now() }); continue; }
        if (msg.type === "invoke" && typeof msg.path === "string") {
          const rid = msg.rid ?? null;
          const bodyBuf = msg.body == null ? null : Buffer.from(typeof msg.body === "string" ? msg.body : JSON.stringify(msg.body), "utf8");
          const chunks = [];
          let status = 200;
          const sink = {
            sent: false,
            head(st) { status = st; sink.sent = true; },
            chunk(b) { chunks.push(Buffer.from(b)); },
            end() { sendWs({ type: "reply", rid, status, body: Buffer.concat(chunks).toString("utf8") }); },
            full(st, _h, b) { status = st; sink.sent = true; sendWs({ type: "reply", rid, status, body: b ? Buffer.from(b).toString("utf8") : "" }); },
            abort() { sendWs({ type: "reply", rid, status: 500, error: "aborted" }); },
          };
          const ab = bodyBuf ? bodyBuf.buffer.slice(bodyBuf.byteOffset, bodyBuf.byteOffset + bodyBuf.byteLength) : null;
          sup.dispatch({ method: String(msg.method || "GET").toUpperCase(), path: msg.path, query: msg.query || {}, headers: msg.headers || {}, body: ab }, sink)
            .done.catch((e) => { if (!sink.sent) sendWs({ type: "reply", rid, status: e.httpStatus || 500, error: String(e?.message || e) }); });
        }
      }
    });
    const cleanup = () => { off(); };
    socket.on("close", cleanup);
    socket.on("error", cleanup);
  });

  async function handle(req, res) {
    // The one route without the token: proof that this server holds it,
    // HMAC(token, "morse-proof:" + nonce + ":" + instance), for the manager
    // to check before it sends the token or any key (src/backend/index.js proven).
    if (req.method === "GET" && req.url.startsWith("/proof?")) {
      if (!hostOk(req) || !originOk(req)) { req.resume(); return sendJson(res, 403, { error: "forbidden" }); }
      const n = new URL(req.url, "http://127.0.0.1").searchParams.get("n") || "";
      if (!/^[0-9a-f]{32,128}$/.test(n)) return sendJson(res, 400, { error: "n must be 32 to 128 hex characters" });
      return sendJson(res, 200, { proof: crypto.createHmac("sha256", config.token).update(`morse-proof:${n}:${config.instance}`).digest("hex") });
    }
    const denied = guard(req, config.token);
    if (denied) { req.resume(); return sendJson(res, denied.status, { error: denied.error }); }
    const url = new URL(req.url, "http://127.0.0.1");
    const parts = url.pathname.split("/").filter(Boolean);
    const q = url.searchParams;

    if (req.method === "GET" && url.pathname === "/health") {
      return sendJson(res, 200, {
        ok: true, version: VERSION, build: process.env.MORSE_BACKEND_BUILD || null, pid: process.pid, uptimeMs: Date.now() - startedAt,
        features: registry.list().map((f) => ({ id: f.id, state: f.state })),
        transcribe: await transcribeStatus(config.transcribeCfg, config.env),
      });
    }
    if (req.method === "GET" && url.pathname === "/features") return sendJson(res, 200, { features: registry.list() });
    if (req.method === "GET" && url.pathname === "/notifications") return events(req, res, NOTES_FEED, q);
    if (req.method === "PUT" && url.pathname === "/keys") {
      let body;
      try { body = JSON.parse((await readBody(req, KEYS_BODY_CAP)).toString("utf8")); }
      catch (e) { return sendJson(res, e.status || 400, { ok: false, error: e.status ? e.message : "body must be JSON" }); }
      const n = registry.setKeys(body?.features);
      if (n == null) return sendJson(res, 400, { ok: false, error: "features must be { id: { name: value } }" });
      // What each feature may run and use here, sent with its keys.
      if (body?.grants !== undefined && registry.setGrants(body.grants) == null) return sendJson(res, 400, { ok: false, error: "grants must be { id: { commands, paths, packages } }" });
      return sendJson(res, 200, { ok: true, features: n });
    }

    if (parts[0] === "features" && parts[1]) {
      const id = parts[1];
      const sup = registry.get(id);
      if (parts.length === 2 && req.method === "PUT") {
        let bundle;
        try { bundle = JSON.parse((await readBody(req, MGMT_BODY_CAP)).toString("utf8")); }
        catch (e) { return sendJson(res, e.status || 400, { ok: false, errors: [e.status ? e.message : "body must be JSON"] }); }
        if (q.get("dryRun") === "1") {
          const v = registry.validate(id, bundle);
          return sendJson(res, v.ok ? 200 : 422, { ok: v.ok, errors: v.errors, permissions: v.permissions });
        }
        const out = await registry.deploy(id, bundle);
        return sendJson(res, out.ok ? 200 : 422, out);
      }
      if (parts.length === 2 && req.method === "DELETE") {
        const ok = await registry.remove(id);
        return sendJson(res, ok ? 200 : 404, { ok, id });
      }
      if (parts.length === 3 && req.method === "GET" && (parts[2] === "logs" || parts[2] === "jobs")) {
        if (!sup) return sendJson(res, 404, { error: `no feature "${id}"` });
        const limit = Math.max(1, Math.min(500, Number(q.get("limit")) || 100));
        if (parts[2] === "logs") return sendJson(res, 200, { id, logs: sup.logs.slice(-limit) });
        return sendText(res, 200, `{"id":${JSON.stringify(id)},"jobs":${db.listJobsJson(id, { state: q.get("state"), limit })}}`);
      }
      if (parts[2] === "backups") {
        req.resume();
        try {
          if (parts.length === 3 && req.method === "GET") {
            if (!sup) return sendJson(res, 404, { error: `no feature "${id}"` });
            return sendJson(res, 200, { id, backups: await registry.backupsOf(id) });
          }
          if (parts.length === 3 && req.method === "POST") return sendJson(res, 200, { ok: true, backup: await registry.backupNow(id) });
          if (parts.length === 5 && req.method === "POST" && parts[4] === "restore") {
            const out = await registry.restore(id, decodeURIComponent(parts[3]));
            return sendJson(res, out.ok ? 200 : 500, out);
          }
        } catch (e) { return sendJson(res, e.status || 500, { ok: false, error: e.message }); }
        return sendJson(res, 404, { error: "not found" });
      }
      if (parts.length === 3 && req.method === "POST" && parts[2] === "db") {
        if (!sup) { req.resume(); return sendJson(res, 404, { error: `no feature "${id}"` }); }
        let body;
        try { body = JSON.parse((await readBody(req, KEYS_BODY_CAP)).toString("utf8") || "{}"); }
        catch (e) { return sendJson(res, e.status || 400, { ok: false, error: e.status ? e.message : "body must be JSON" }); }
        if (!sup.manifest.database) return sendJson(res, 404, { ok: false, error: `feature "${id}" has no database: add "database": true (or { "migrations": "migrations" }) to its feature.json` });
        const out = await inspectDb(sup.deps.dbFile, { sql: body?.sql ?? null, params: body?.params || [], limit: body?.limit });
        return sendJson(res, out.ok ? 200 : 400, { id, ...out });
      }
      return sendJson(res, 404, { error: "not found" });
    }

    if (parts[0] === "f" && parts[1]) {
      const id = parts[1];
      const sup = registry.get(id);
      if (!sup) { req.resume(); return sendJson(res, 404, { error: `no feature "${id}"` }); }
      if (parts[2] === RESERVED_SEGMENT) {
        if (parts[3] === "events" && parts.length === 4 && req.method === "GET") return events(req, res, id, q);
        return sendJson(res, 404, { error: "not found" });
      }
      return forward(req, res, sup, "/" + parts.slice(2).join("/"), q);
    }
    return sendJson(res, 404, { error: "not found" });
  }

  async function forward(req, res, sup, subPath, q) {
    let body;
    try { body = await readBody(req, sup.manifest.limits.bodyBytes); }
    catch (e) { return sendJson(res, e.status || 400, { error: e.message }); }
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) if (!STRIP_REQ_HEADERS.has(k)) headers[k] = Array.isArray(v) ? v.join(", ") : v;
    const ab = body.length ? body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) : null;
    const sink = makeSink(res);
    const { rid, done } = sup.dispatch({ method: req.method, path: subPath, query: Object.fromEntries(q), headers, body: ab }, sink);
    res.on("close", () => { if (!res.writableFinished && rid != null) sup.cancel(rid); });
    try { await done; }
    catch (e) { if (!sink.sent) sendJson(res, e.httpStatus || 500, { error: String(e?.message || e) }); }
  }

  // Pushes from ctx.push. JSON long-poll by default (works through any
  // request/response client, including the web adapter's bridge); SSE when the
  // client asks for text/event-stream.
  //   ?since=<seq>|latest  resume after this seq (default 0: every retained event)
  //   ?wait=<ms>           long-poll: wait up to this long for a new event (max 30000)
  //   ?channel=a,b         only these channels
  function events(req, res, id, q) {
    const channels = q.get("channel") ? q.get("channel").split(",").filter(Boolean) : null;
    const lastEventId = req.headers["last-event-id"];
    const sinceRaw = q.get("since") ?? lastEventId ?? "0";
    let since = sinceRaw === "latest" ? db.eventHead(id) : Math.max(0, Math.floor(Number(sinceRaw) || 0));

    if (String(req.headers.accept || "").includes("text/event-stream")) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "x-accel-buffering": "no" });
      res.write("retry: 2000\n\n");
      const flush = () => {
        for (;;) {
          const { text, last } = db.eventsText(id, since, channels, { format: "sse" });
          if (text) res.write(text);
          if (last === since) return;
          since = last;
        }
      };
      flush();
      const off = listen(id, () => flush());
      const beat = setInterval(() => res.write(": keep-alive\n\n"), SSE_HEARTBEAT_MS);
      res.on("close", () => { off(); clearInterval(beat); });
      return;
    }

    const wait = Math.max(0, Math.min(MAX_WAIT_MS, Number(q.get("wait")) || 0));
    const answer = () => sendEvents(res, db.eventsText(id, since, channels));
    const first = db.eventsText(id, since, channels);
    if (first.count || !wait) return sendEvents(res, first);
    since = first.last;
    let off = null, timer = null;
    const finish = () => { if (res.writableEnded) return; off(); clearTimeout(timer); answer(); };
    off = listen(id, (ev) => { if (!channels || channels.includes(ev.channel)) finish(); });
    timer = setTimeout(finish, wait);
    res.on("close", () => { off(); clearTimeout(timer); });
  }

  function listenOn() {
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(config.port, config.host, () => { server.off("error", reject); resolve(server.address()); });
    });
  }
  // Daily backups: checked every hour (registry.dailyBackups makes one only
  // where the newest is a day old and the data changed since).
  const backupTimer = config.backupCheckMs === 0 ? null : setInterval(() => { registry.dailyBackups().catch((e) => log(`daily backups: ${e.message}`)); }, config.backupCheckMs || 3_600_000);
  backupTimer?.unref?.();

  async function close() {
    clearInterval(backupTimer);
    const jobs = scheduler.stop();
    await registry.stopAll();
    await jobs;
    for (const s of wsSockets) { try { s.destroy(); } catch {} }
    wsSockets.clear();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(() => r()));
    db.close();
  }

  return { server, registry, db, scheduler, listen: listenOn, close, config };
}

// Bridges the supervisor's response calls onto the Node response.
function makeSink(res) {
  const sink = {
    sent: false,
    head(status, headers) { res.writeHead(status, clean(headers)); sink.sent = true; res.flushHeaders(); },
    chunk(buf) { if (!sink.sent) { res.writeHead(200); sink.sent = true; } res.write(buf); },
    end() { if (!sink.sent) { res.writeHead(204); sink.sent = true; } res.end(); },
    full(status, headers, body) {
      const h = clean(headers);
      if (body) h["content-length"] = body.length;
      res.writeHead(status, h); sink.sent = true; res.end(body || undefined);
    },
    // The response had started and cannot be completed: cut it off.
    abort() { res.destroy(); },
  };
  return sink;
}
function clean(h) {
  const o = {};
  for (const [k, v] of Object.entries(h && typeof h === "object" ? h : {})) {
    const key = String(k).toLowerCase();
    if (key === "content-length" || key === "transfer-encoding" || key === "connection") continue;
    o[key] = String(v);
  }
  return o;
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const tooBig = () => Object.assign(new Error(`body exceeds this endpoint's limit of ${limit} bytes`), { status: 413 });
    if (Number(req.headers["content-length"]) > limit) { req.resume(); return reject(tooBig()); }
    const chunks = []; let total = 0, over = false;
    req.on("data", (c) => {
      if (over) return;
      total += c.length;
      if (total > limit) { over = true; chunks.length = 0; reject(tooBig()); }
      else chunks.push(c);
    });
    req.on("end", () => { if (!over) resolve(Buffer.concat(chunks)); });
    req.on("error", (e) => { if (!over) reject(e); });
  });
}

function sendJson(res, status, obj) { sendText(res, status, JSON.stringify(obj)); }
function sendText(res, status, text) {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text) });
  res.end(text);
}
// { events, next } from ServerDb.eventsText, the same bytes JSON.stringify writes.
function sendEvents(res, { text, last }) { sendText(res, 200, `{"events":[${text}],"next":${last}}`); }

// Minimal RFC 6455 WebSocket frame codec (server -> client unmasked; client -> server masked).
function encodeWsFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || "");
  const len = data.length;
  let hdr;
  if (len < 126) {
    hdr = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    hdr = Buffer.alloc(4);
    hdr[0] = 0x80 | opcode;
    hdr[1] = 126;
    hdr.writeUInt16BE(len, 2);
  } else {
    hdr = Buffer.alloc(10);
    hdr[0] = 0x80 | opcode;
    hdr[1] = 127;
    hdr.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([hdr, data]);
}
function encodeWsText(str) { return encodeWsFrame(0x1, Buffer.from(String(str), "utf8")); }

function decodeWsFrame(buf) {
  if (buf.length < 2) return null;
  const opcode = buf[0] & 0x0f;
  const masked = (buf[1] & 0x80) !== 0;
  let len = buf[1] & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buf.length < 4) return null;
    len = buf.readUInt16BE(2);
    offset = 4;
  } else if (len === 127) {
    if (buf.length < 10) return null;
    len = Number(buf.readBigUInt64BE(2));
    offset = 10;
  }
  const maskLen = masked ? 4 : 0;
  if (buf.length < offset + maskLen + len) return null;
  const payload = Buffer.alloc(len);
  if (masked) {
    const mask = buf.subarray(offset, offset + 4);
    offset += 4;
    for (let i = 0; i < len; i++) payload[i] = buf[offset + i] ^ mask[i & 3];
  } else {
    buf.copy(payload, 0, offset, offset + len);
  }
  return { opcode, payload, consumed: offset + len };
}
