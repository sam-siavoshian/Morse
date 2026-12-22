// Live web-adapter test against a real Chromium (the same renderer protocol
// Electron exposes). Skips cleanly when playwright/Chromium aren't available.
//
// The browser is started on its own with --remote-debugging-port; the adapter
// is given only the browser's pid, and has to find the endpoint itself from the
// running process's command line, as it would for an app the person opened.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import http from "node:http";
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
const sleep = ms => new Promise(r => setTimeout(r, ms));

// The browser process: the one whose command line has our port and no --type.
// Read through Morse's own process listing, so it works on every OS.
function browserPid(port) {
  const row = createHost().process.listProcesses().find(p => p.cmd.includes(`--remote-debugging-port=${port}`) && !/\s"?--type=/.test(p.cmd));
  return row ? row.pid : null;
}

async function waitFor(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(10); }
  return fn();
}

test("web adapter: live attach, parts, revert, reload, backend, screenshot, detach", async t => {
  const chromium = loadChromium();
  if (!chromium) return t.skip("playwright/Chromium not available");

  const token = "tok-" + Math.random().toString(36).slice(2);
  const seen = [];
  const be = http.createServer((req, res) => {
    seen.push(req.url);
    if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401); return res.end("no"); }
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      const u = new URL(req.url, "http://x");
      if (u.pathname === "/f/f/_morse/events") {
        // a long-poll: hold the request a moment (the bridge waits up to 60 s),
        // then answer with what was asked
        return setTimeout(() => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ since: u.searchParams.get("since"), wait: u.searchParams.get("wait"), events: [{ n: 1 }] })); }, 200);
      }
      if (u.pathname === "/f/f/bytes") {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        return res.end(Buffer.from([...Buffer.concat(chunks)].reverse()));
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, path: req.url }));
    });
  });
  await new Promise(r => be.listen(0, "127.0.0.1", r));
  const backend = { url: `http://127.0.0.1:${be.address().port}`, token };

  const pages = {
    "/": "<!doctype html><title>App</title><script>window.morse={mine:true}</script><body><div id=app><h1 id=title>Hi</h1><div id=ad>AD</div><iframe id=fr src=/frame></iframe></div></body>",
    "/frame": "<!doctype html><body><div id=ad>FRAME</div></body>",
  };
  const app = http.createServer((q, s) => { s.writeHead(200, { "content-type": "text/html" }); s.end(pages[q.url] || ""); });
  await new Promise(r => app.listen(0, "127.0.0.1", r));
  const appUrl = `http://127.0.0.1:${app.address().port}/`;

  const PORT = 9400 + Math.floor(Math.random() * 90);
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), "morse-web-"));
  let ctx;
  try { ctx = await chromium.launchPersistentContext(profile, { headless: true, args: [`--remote-debugging-port=${PORT}`] }); }
  catch (e) { be.close(); app.close(); return t.skip("could not launch Chromium: " + e.message); }

  const page = ctx.pages()[0] || await ctx.newPage();
  await page.goto(appUrl);
  const pid = await waitFor(() => browserPid(PORT));
  const target = { id: "app", name: "App", pid, platform: process.platform, kind: "browser", owner: { isCurrentUser: true }, window: { title: "App - Chromium" } };
  const ev = async (s, expression) => (await s.inspect({ what: "eval", expression })).value;
  const display = async (s, sel = "#ad") => (await s.inspect({ what: "computed", selector: sel, props: ["display"] })).computed?.display;

  let session;
  try {
    assert.ok(pid, "found the browser process");
    const pr = await web.probe(target);
    assert.equal(pr.ok, true, `probe: ${pr.reason}`);
    assert.match(pr.reason, /remote-debugging-port/, "found the endpoint on the running command line");

    session = await web.attach(target);

    // inspect
    const outline = await session.inspect({ what: "outline", root: "#app", depth: 1 });
    assert.equal(outline.outline.id, "app");
    const els = await session.inspect({ selector: "#title", fields: ["text"] });
    assert.equal(els.elements[0].text, "Hi");
    const shot = await session.inspect({ what: "screenshot" });
    assert.equal(shot.mime, "image/png");
    assert.equal(Buffer.from(shot.base64, "base64").subarray(1, 4).toString(), "PNG");

    // the kit doesn't take the page's own `morse`
    assert.equal(await ev(session, "window.morse && window.morse.mine"), true);

    // css + js parts, then revert
    const css = await session.apply({ kind: "web", css: "#ad{display:none!important}" });
    assert.equal(await display(session), "none");
    const js = await session.apply({ kind: "web", js: "document.body.appendChild(morse.el('div',{id:'m-banner',textContent:'x'}))" });
    assert.equal(await ev(session, "!!document.getElementById('m-banner')"), true);
    assert.equal(await ev(session, "window.morse.mine"), true, "page's morse still intact");

    await session.revert(css.handle);
    assert.notEqual(await display(session), "none");
    await session.revert(js.handle);
    assert.equal(await ev(session, "!!document.getElementById('m-banner')"), false);

    // mod code that throws: rejected, and what it created before throwing is gone
    await assert.rejects(session.apply({ kind: "web", js: "document.body.appendChild(morse.el('i',{id:'half'})); throw new Error('boom')" }), /boom/);
    assert.equal(await ev(session, "!!document.getElementById('half')"), false, "a failed part leaves nothing behind");
    await assert.rejects(session.apply({ kind: "web", js: "this is not js(" }), /SyntaxError|Unexpected/);
    await assert.rejects(session.apply({ kind: "web", js: "return Promise.reject(new Error('later'))" }), /later/);

    // reload: a live part comes back; a reverted one does not; iframes untouched
    const kept = await session.apply({ kind: "web", css: "#title{visibility:hidden}" });
    const gone = await session.apply({ kind: "web", css: "#ad{color:rgb(1, 2, 3)}" });
    await session.revert(gone.handle);
    await page.reload();
    await page.waitForLoadState("load");
    assert.equal((await session.inspect({ what: "computed", selector: "#title", props: ["visibility"] })).computed.visibility, "hidden", "re-applied after reload");
    assert.notEqual((await session.inspect({ what: "computed", selector: "#ad", props: ["color"] })).computed.color, "rgb(1, 2, 3)", "reverted part stays reverted across reload");
    assert.equal(await ev(session, "document.getElementById('fr').contentDocument.querySelectorAll('[data-morse-css]').length"), 0, "parts run in the top frame only");

    // backend: only granted features, only under /f/<feature>/, token kept out
    const call = p => ev(session, `new Promise(r => { window.__morseBackendCall('f', ${JSON.stringify(p)}, {}).then(x => r({ ok: x.ok, body: x.body }), e => r({ error: e.message })); })`);
    assert.match((await call("rows")).error, /may not use/, "ungranted feature refused");
    const release = session.grantBackend("f", backend);
    assert.match((await call("rows")).error, /may not use/, "nor one that has no part on the page");
    await session.apply({ kind: "web", id: "rows", js: "morse.backend('f')" });
    const ok = await call("rows");
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(ok.body.path, "/f/f/rows");
    // the push feed: a long-poll with a query string, through the kit's API
    await session.apply({ kind: "web", id: "feed", js: "window.__feed = morse.backend('f').get('/_morse/events?since=4&wait=1000').then(r => r.body, e => ({ error: e.message }))" });
    const feed = (await session.inspect({ what: "eval", expression: "window.__feed" })).value;
    assert.deepEqual(feed, { since: "4", wait: "1000", events: [{ n: 1 }] });
    // bytes up and down: a Uint8Array body in, a Uint8Array answer out
    const bytes = (await session.inspect({ what: "eval", expression: "window.__morseBackendCall('f', 'bytes', { method: 'POST', body: new Uint8Array([1, 2, 3, 250]) }).then(r => ({ isBytes: r.body instanceof Uint8Array, data: Array.from(r.body), type: r.contentType }))" })).value;
    assert.deepEqual(bytes, { isBytes: true, data: [250, 3, 2, 1], type: "application/octet-stream" });
    assert.match((await call("../../features/evil")).error, /isn't allowed/);
    assert.match((await call("%2e%2e/%2e%2e/features")).error, /isn't allowed/);
    assert.match((await call("http://127.0.0.1:1/x")).error, /isn't allowed/);
    assert.ok(seen.every(u => u.startsWith("/f/f/")), `backend only ever saw feature paths: ${seen}`);
    assert.equal(await ev(session, `document.documentElement.outerHTML.includes(${JSON.stringify(token)})`), false);
    release();
    assert.match((await call("rows")).error, /may not use/, "release revokes");

    // detach leaves the page as found, now and after a reload (checked from
    // the test's own browser handle, not through Morse)
    await session.detach();
    session = null;
    assert.equal(await page.evaluate("typeof window.__morseKit + typeof window.__morseBackendCall + typeof window.__morseBackendBinding + document.querySelectorAll('[data-morse-css],[data-morse]').length"), "undefinedundefinedundefined0");
    await page.reload();
    await page.waitForLoadState("load");
    assert.equal(await page.evaluate("getComputedStyle(document.getElementById('title')).visibility + typeof window.__morseBackendCall"), "visibleundefined", "nothing survives detach + reload");
    const fresh = await web.attach(target);
    try {
      // closing the app ends the session with a "detached" event
      const detached = new Promise(r => fresh.on("detached", r));
      await ctx.close();
      ctx = null;
      // The 5 s limit is cleared once the event comes: left running, it kept
      // the test process open 5 s after the last test.
      let limit;
      const e = await Promise.race([detached, new Promise(r => { limit = setTimeout(() => r(null), 5000); })]).finally(() => clearTimeout(limit));
      assert.ok(e, "detached fired when the app went away");
    } finally { await fresh.detach().catch(() => {}); }
  } finally {
    if (session) await session.detach().catch(() => {});
    if (ctx) await ctx.close().catch(() => {});
    be.close(); app.close();
    await fs.rm(profile, { recursive: true, force: true });
  }
});

// A program that won't hand Morse its pages as they open (Target.setAutoAttach
// refused, as some embedders do): Morse attaches to each page itself straight
// away. It used to wait out a 1.5 s poll per page first, and up to 4 s for a
// page it opened, so attaching and applying took seconds instead of milliseconds.
test("web adapter: a program that won't hand over its pages doesn't make Morse wait", async t => {
  const chromium = loadChromium();
  if (!chromium) return t.skip("playwright/Chromium not available");
  const { BrowserConnection } = await import("../../src/adapters/web/transport.js");
  const app = http.createServer((q, s) => { s.writeHead(200, { "content-type": "text/html" }); s.end("<!doctype html><title>App</title><body><h1 id=title>Hi</h1></body>"); });
  await new Promise(r => app.listen(0, "127.0.0.1", r));
  const appUrl = `http://127.0.0.1:${app.address().port}/`;
  const PORT = 9400 + Math.floor(Math.random() * 90);
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), "morse-web-noauto-"));
  let ctx;
  try { ctx = await chromium.launchPersistentContext(profile, { headless: true, args: [`--remote-debugging-port=${PORT}`] }); }
  catch (e) { app.close(); return t.skip("could not launch Chromium: " + e.message); }
  // The same attach and apply twice: once as Chromium normally behaves, once
  // with Target.setAutoAttach refused. Attaching also lists processes, which
  // on Windows runs PowerShell and takes a second on its own, so the refused
  // run is compared with the normal one rather than with a fixed time.
  let refuse = false;
  const connect = BrowserConnection.connect;
  BrowserConnection.connect = async (...a) => {
    const conn = await connect.apply(BrowserConnection, a);
    const send = conn.root.send.bind(conn.root);
    conn.root.send = (method, ...rest) => refuse && method === "Target.setAutoAttach" ? Promise.reject(new Error("not supported")) : send(method, ...rest);
    return conn;
  };
  let session;
  try {
    const page = ctx.pages()[0] || await ctx.newPage();
    await page.goto(appUrl);
    const pid = await waitFor(() => browserPid(PORT));
    const target = { id: "app", name: "App", pid, platform: process.platform, kind: "browser", owner: { isCurrentUser: true }, window: { title: "App - Chromium" } };
    const run = async () => {
      const t0 = Date.now();
      session = await web.attach(target);
      const h = await session.apply({ kind: "web", css: "#title{color:rgb(1, 2, 3)}" });
      const took = Date.now() - t0;
      assert.equal((await session.inspect({ what: "computed", selector: "#title", props: ["color"] })).computed?.color, "rgb(1, 2, 3)", "the part reached the page");
      await session.revert(h.handle);
      await session.detach();
      session = null;
      return took;
    };
    const normal = await run();
    refuse = true;
    const refused = await run();
    assert.ok(refused < normal + 1000, `attach and apply took ${refused} ms with the pages kept back, ${normal} ms without (no fixed wait for a page the program won't hand over)`);
  } finally {
    BrowserConnection.connect = connect;
    await session?.detach().catch(() => {});
    await ctx.close().catch(() => {});
    app.close();
    await fs.rm(profile, { recursive: true, force: true }).catch(() => {});
  }
});

// An app Morse has just reopened with a debugging port answers before it has
// opened its first page. The page that comes next is the one the person looks
// at, and Morse's changes go on it (before, every change failed with "this
// program shows no page right now", seen on the macOS runner).
test("web adapter: connected before the app opened any page, it works on the first page that opens", async t => {
  const chromium = loadChromium();
  if (!chromium) return t.skip("playwright/Chromium not available");
  const app = http.createServer((_q, s) => { s.writeHead(200, { "content-type": "text/html" }); s.end("<!doctype html><title>Late</title><div id=ad>AD</div>"); });
  await new Promise(r => app.listen(0, "127.0.0.1", r));
  const PORT = 9500 + Math.floor(Math.random() * 90);
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), "morse-web-late-"));
  let ctx, session;
  try {
    try { ctx = await chromium.launchPersistentContext(profile, { headless: true, args: [`--remote-debugging-port=${PORT}`] }); }
    catch (e) { return t.skip("could not launch Chromium: " + e.message); }
    for (const p of ctx.pages()) await p.close();
    const pid = await waitFor(() => browserPid(PORT));
    assert.ok(pid, "found the browser process");
    const target = { id: "late", name: "Late", pid, platform: process.platform, kind: "browser", owner: { isCurrentUser: true } };
    session = await web.attach(target, { endpoint: { port: PORT } });
    assert.equal((await session.pages()).current, null, "no page yet");

    const page = await ctx.newPage();
    await page.goto(`http://127.0.0.1:${app.address().port}/`);
    const computed = await waitFor(() => session.inspect({ what: "computed", selector: "#ad", props: ["display"] }).catch(() => null));
    assert.equal(computed?.computed?.display, "block", "Morse reads the page that opened");
    await session.apply({ kind: "web", css: "#ad{display:none!important}" });
    assert.equal(await page.evaluate("getComputedStyle(document.getElementById('ad')).display"), "none", "and changes it");
  } finally {
    if (session) await session.detach().catch(() => {});
    if (ctx) await ctx.close().catch(() => {});
    app.close();
    await fs.rm(profile, { recursive: true, force: true });
  }
});
