// web_endpoints and web_theme for real: a running Chromium page whose own code
// calls a REST API (with a bearer token), a GraphQL operation and a WebSocket,
// drawn with CSS variables. The web adapter hears every call grouped by
// pattern, with shapes and the function that sent it, and never a value; and
// it reads the page's look back with the variables behind each colour.
// Skips cleanly without Chromium.

import "../helpers/home.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import http from "node:http";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import * as web from "../../src/adapters/web/index.js";
import { createHost } from "../../src/targets/index.js";

const require = createRequire(import.meta.url);
function loadChromium() {
  for (const spec of ["playwright", "playwright-core", "/opt/node-tools/node_modules/playwright/index.js"]) {
    try { return require(spec).chromium; } catch {}
  }
  return null;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(25); }
  return fn();
}
function browserPid(port) {
  const row = createHost().process.listProcesses().find((p) => p.cmd.includes(`--remote-debugging-port=${port}`) && !/\s"?--type=/.test(p.cmd));
  return row ? row.pid : null;
}

const SECRET = "tok_SECRET_value_123";
const PAGE = `<!doctype html><html data-theme="dark"><head><title>Chat</title><style>
:root { --bg-base: #121212; --text-base: #ffffff; --text-subdued: #a7a7a7; --accent: #1ed760; --radius-md: 8px; --font-ui: "Inter", system-ui, sans-serif; }
body { margin: 0; background: var(--bg-base); color: var(--text-base); font: 14px/20px var(--font-ui); }
.sidebar { width: 240px; height: 100vh; background: #181818; padding: 12px; }
.row { color: var(--text-subdued); padding: 8px 12px; border-radius: var(--radius-md); }
.btn-primary { background: var(--accent); color: #000; border: 0; border-radius: 500px; padding: 8px 32px; font-weight: 700; }
</style></head><body>
<nav class="sidebar"><ul><li class="row">General</li><li class="row">Random</li><li class="row">Music</li></ul>
<button class="btn-primary" data-testid="send">Send</button><input placeholder="Message"></nav>
<script>
async function loadChannel(id) {
  const r = await fetch("/api/v2/channels/" + id + "/messages?limit=50&cursor=x", { headers: { authorization: "Bearer ${SECRET}", "x-client-version": "4.2" } });
  return r.json();
}
async function sendMessage(id, text) {
  return fetch("/api/v2/channels/" + id + "/messages", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer ${SECRET}" }, body: JSON.stringify({ text, mentions: [], replyTo: null }) });
}
async function searchUsers(q) {
  return fetch("/graphql", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ operationName: "SearchUsers", query: "query SearchUsers($q: String!) { users(q: $q) { id } }", variables: { q } }) });
}
function openLive() { const ws = new WebSocket("ws://" + location.host + "/live"); ws.onopen = () => ws.send(JSON.stringify({ type: "subscribe", channel: "c1" })); window.__ws = ws; }
window.app = { loadChannel, sendMessage, searchUsers, openLive };
fetch("/api/v2/me");
</script></body></html>`;

function wsAccept(req, socket) {
  const key = req.headers["sec-websocket-key"];
  const accept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const payload = Buffer.from(JSON.stringify({ type: "message", channel: "c1", message: { id: 9, text: "hi there", at: "2026-12-20T10:00:00Z" } }));
  socket.write(Buffer.concat([Buffer.from([0x81, payload.length]), payload]));
}

test("web_endpoints hears the app's API by pattern, with shapes and callers and no values; web_theme reads its look", async (t) => {
  const chromium = loadChromium();
  if (!chromium) return t.skip("playwright/Chromium not available");
  const app = http.createServer((q, s) => {
    const json = (v, code = 200) => { s.writeHead(code, { "content-type": "application/json" }); s.end(JSON.stringify(v)); };
    if (q.url === "/") { s.writeHead(200, { "content-type": "text/html" }); return s.end(PAGE); }
    if (q.url === "/api/v2/me") return json({ id: "U1", name: "Sam", email: "private@example.com" });
    if (q.url.startsWith("/api/v2/channels/") && q.method === "GET") return json({ messages: [{ id: 1, text: "private words", author: { id: "U2", name: "Ana" }, at: "2026-12-20T09:00:00Z", reactions: [] }], next: null });
    if (q.url.startsWith("/api/v2/channels/")) return json({ ok: true, id: 7 }, 201);
    if (q.url === "/graphql") return json({ data: { users: [{ id: "U3" }] } });
    s.writeHead(404); s.end();
  });
  app.on("upgrade", wsAccept);
  await new Promise((r) => app.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${app.address().port}`;
  const PORT = 9600 + Math.floor(Math.random() * 90);
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), "morse-endpoints-"));
  let ctx;
  try { ctx = await chromium.launchPersistentContext(profile, { headless: true, args: [`--remote-debugging-port=${PORT}`], viewport: { width: 1000, height: 700 } }); }
  catch (e) { app.close(); return t.skip("could not launch Chromium: " + e.message); }
  const page = ctx.pages()[0] || await ctx.newPage();
  await page.goto(`${base}/`);
  await page.waitForFunction(() => performance.getEntriesByType("resource").some((e) => e.name.endsWith("/api/v2/me")));
  const pid = await waitFor(() => browserPid(PORT));
  const target = { id: "chat", name: "Chat", pid, platform: process.platform, kind: "browser", owner: { isCurrentUser: true }, window: { title: "Chat - Chromium" } };
  let session;
  try {
    session = await web.attach(target, {});

    // First ask: listening starts; what the page fetched before shows as URLs.
    const first = await session.inspect({ what: "endpoints" });
    assert.deepEqual(first.endpoints, []);
    assert.ok(first.earlier.some((e) => e.url === `${base}/api/v2/me`), `the request made before Morse listened is listed: ${JSON.stringify(first.earlier)}`);
    assert.match(first.note, /Listening/);

    // The app does things.
    await page.evaluate(async () => {
      await window.app.loadChannel("C01ABC2DEF3");
      await window.app.loadChannel("C09ZZZ8YYY7");
      await window.app.sendMessage("C01ABC2DEF3", "hello");
      await window.app.searchUsers("an");
      window.app.openLive();
    });
    const got = await waitFor(async () => {
      const r = await session.inspect({ what: "endpoints" });
      const ws = r.endpoints.find((e) => e.method === "WS");
      return ws?.messages?.received && r.endpoints.find((e) => e.method === "GET" && e.response?.json) ? r : null;
    }, 6000);
    assert.ok(got, "every call was heard");
    const all = JSON.stringify(got);

    // Two channel loads with different ids are one endpoint.
    const list = got.endpoints.find((e) => e.method === "GET" && e.url === `${base}/api/v2/channels/:id/messages`);
    assert.ok(list, `the GET is grouped by pattern: ${got.endpoints.map((e) => `${e.method} ${e.url}`).join(", ")}`);
    assert.equal(list.calls, 2);
    assert.deepEqual(list.query, ["cursor", "limit"]);
    assert.deepEqual(list.auth, ["bearer"]);
    assert.ok(list.headers.includes("x-client-version"));
    assert.deepEqual(list.status, { 200: 2 });
    assert.deepEqual(list.response.json, { messages: [{ id: "integer", text: "string", author: { id: "string", name: "string" }, at: "date", reactions: [] }], next: "null" });
    assert.equal(list.sentBy[0][0].fn, "loadChannel", "the function in the app's code that sent it");
    assert.equal(list.sentBy[0][0].script, "/");

    const post = got.endpoints.find((e) => e.method === "POST" && e.url.endsWith("/api/v2/channels/:id/messages"));
    assert.deepEqual(post.request.json, { text: "string", mentions: [], replyTo: "null" });
    assert.deepEqual(post.status, { 201: 1 });
    assert.equal(post.sentBy[0][0].fn, "sendMessage");

    const gql = got.endpoints.find((e) => e.url === `${base}/graphql`);
    assert.equal(gql.operation, "SearchUsers", "GraphQL calls are told apart by operation");

    const ws = got.endpoints.find((e) => e.method === "WS");
    assert.equal(ws.url, `ws://127.0.0.1:${app.address().port}/live`);
    assert.deepEqual(ws.messages.sent, { type: "string", channel: "string" });
    assert.deepEqual(ws.messages.received, { type: "string", channel: "string", message: { id: "integer", text: "string", at: "date" } });
    assert.equal(ws.sentBy[0][0].fn, "openLive");

    // No value ever: not the token, not a message, not an email.
    for (const v of [SECRET, "private words", "private@example.com", "hello", "hi there", "C01ABC2DEF3"]) assert.ok(!all.includes(v), `"${v}" must not appear`);

    // Filter and reset.
    const only = await session.inspect({ what: "endpoints", filter: "graphql" });
    assert.equal(only.endpoints.length, 1);
    const cleared = await session.inspect({ what: "endpoints", reset: true });
    assert.equal(cleared.endpoints.length, 0);

    // The look.
    const { theme } = await session.inspect({ what: "theme" });
    assert.equal(theme.scheme.mode, "dark");
    assert.ok(theme.scheme.hints.includes("html[data-theme=dark]"));
    assert.equal(theme.vars.colors["--accent"], "#1ed760");
    assert.equal(theme.vars.fonts["--font-ui"], '"Inter", system-ui, sans-serif');
    assert.equal(theme.vars.sizes["--radius-md"], "8px");
    const subdued = theme.colors.text.find((c) => c.value === "rgb(167, 167, 167)");
    assert.deepEqual(subdued?.vars, ["--text-subdued"], "a colour the page uses comes with the variable that holds it");
    assert.ok(theme.colors.accents.some((c) => c.vars?.includes("--accent")));
    const btn = theme.controls.button[0];
    assert.equal(btn.classes, "btn-primary");
    assert.equal(btn.testid, "send");
    assert.equal(btn.style.radius, "500px");
    assert.equal(theme.controls.row[0].classes, "row");
    assert.equal(theme.controls.row[0].count, 3);
    assert.ok(theme.radii.includes("8px"));
    assert.match(theme.css, /var\(--/);
    assert.match(theme.css, /btn-primary/);
    // Read-only: the page is as it was.
    assert.equal(await page.evaluate(() => document.body.querySelectorAll("span").length), 0);

    // Narrowed to one area.
    const side = (await session.inspect({ what: "theme", root: ".sidebar" })).theme;
    assert.ok(side.colors.surfaces.some((c) => c.value === "rgb(24, 24, 24)"));
  } finally {
    await session?.detach().catch(() => {});
    await ctx.close().catch(() => {});
    app.close();
    await fs.rm(profile, { recursive: true, force: true }).catch(() => {});
  }
});
