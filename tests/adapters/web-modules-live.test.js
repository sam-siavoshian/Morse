// web_modules for real: the web adapter reads a running page's own JavaScript
// over the debugging port, read-only. A webpack app lists its modules (as
// Spotify does: the lyrics request, its host constant, its query key); any
// other page is searched script by script, with pauses skipped so a
// `debugger;` in the app can't stop it. Skips cleanly without Chromium.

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(50); }
  return fn();
}
function browserPid(port) {
  const row = createHost().process.listProcesses().find((p) => p.cmd.includes(`--remote-debugging-port=${port}`) && !/\s"?--type=/.test(p.cmd));
  return row ? row.pid : null;
}

// A page shaped like a webpack app: a chunk array whose modules mirror Spotify's lyrics code.
const WEBPACK = `<!doctype html><title>App</title><script>
self.webpackChunkclient_web = self.webpackChunkclient_web || [];
self.webpackChunkclient_web.push([[1], {
  59429: function (e, t, n) { n.d(t, { Hj: () => r }); const r = "https://spclient.wg.spotify.com/color-lyrics/v2"; },
  71139: function (e, t, n) { t.useLyricsAvailability = (uri) => useQuery(["useLyricsAvailability", uri], () => n(52968).z(uri)); },
  52968: function (e, t, n) { t.z = (gid) => builder.build().withHost(n(59429).XE).withPath("/track/" + gid).send(); window.__ran = (window.__ran || 0) + 1; },
}]);
window.__webpack_modules__ = { 1: function () { return "MARKER_IN_WEBPACK_MODULES"; }, 77: function () { return "${"a".repeat(40000)}b"; } };
</script><body>app</body>`;
// A page that isn't webpack: two plain scripts, one with a debugger statement.
const PLAIN = `<!doctype html><title>Plain</title><script>function lyricsHost(){ return "https://example.test/lyrics/v2"; }</script>
<script>function later(){ debugger; return 1 } setTimeout(() => { try { later(); window.__alive = true; } catch {} }, 50);</script><body>plain</body>`;

test("web_modules: finds the app's modules and reads one, read-only; falls back to scripts without stopping the app", async (t) => {
  const chromium = loadChromium();
  if (!chromium) return t.skip("playwright/Chromium not available");
  const app = http.createServer((q, s) => { s.writeHead(200, { "content-type": "text/html" }); s.end(q.url === "/plain" ? PLAIN : WEBPACK); });
  await new Promise((r) => app.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${app.address().port}`;
  const PORT = 9500 + Math.floor(Math.random() * 90);
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), "morse-webmod-"));
  let ctx;
  try { ctx = await chromium.launchPersistentContext(profile, { headless: true, args: [`--remote-debugging-port=${PORT}`] }); }
  catch (e) { app.close(); return t.skip("could not launch Chromium: " + e.message); }
  const page = ctx.pages()[0] || await ctx.newPage();
  await page.goto(`${base}/`);
  const pid = await waitFor(() => browserPid(PORT));
  const target = { id: "app", name: "App", pid, platform: process.platform, kind: "browser", owner: { isCurrentUser: true }, window: { title: "App - Chromium" } };
  let session;
  try {
    // The script search's 250 ms wait after turning the debugger on is cut to
    // 0: Chromium lists a page's scripts before it answers Debugger.enable.
    session = await web.attach(target, { scriptsSettleMs: 0 });

    // Search: the lyrics host constant and the query key, with excerpts.
    const found = await session.inspect({ what: "modules", query: "color-lyrics/v2" });
    assert.equal(found.webpack, true);
    assert.deepEqual(found.matches.map((m) => m.module), ["59429"]);
    assert.match(found.matches[0].excerpts[0], /spclient\.wg\.spotify\.com\/color-lyrics\/v2/);
    assert.ok(found.modules >= 4, "modules from webpackChunk* and __webpack_modules__ both");
    const key = await session.inspect({ what: "modules", query: "useLyricsAvailability\\\",\\s*uri", regex: true });
    assert.deepEqual(key.matches.map((m) => m.module), ["71139"]);
    assert.equal((await session.inspect({ what: "modules", query: "MARKER_IN_WEBPACK_MODULES" })).matches[0].module, "1");
    assert.equal((await session.inspect({ what: "modules", query: "BUILDER.BUILD", caseSensitive: true })).matches.length, 0);
    assert.equal((await session.inspect({ what: "modules", query: "BUILDER.BUILD" })).matches[0].module, "52968", "case-insensitive by default");

    // Read one module, in bounded pieces.
    const mod = await session.inspect({ what: "modules", module: "52968" });
    assert.match(mod.source, /withHost\(n\(59429\)\.XE\)/);
    assert.equal(mod.more, false);
    const tail = await session.inspect({ what: "modules", module: "52968", offset: 10 });
    assert.equal(tail.source, mod.source.slice(10));
    assert.equal((await session.inspect({ what: "modules", module: "nope" })).found, false);

    // Read-only: nothing ran.
    assert.equal(await page.evaluate(() => window.__ran ?? 0), 0, "reading a module never runs it");
    // Bad input is a plain error.
    assert.match((await session.inspect({ what: "modules" })).error, /needs `query`/);
    assert.match((await session.inspect({ what: "modules", query: "(", regex: true })).error, /not a valid regex/);

    // A pattern that backtracks for ever: stopped by Morse, and neither the app nor Morse hangs.
    let ticks = 0;
    const tick = setInterval(() => { ticks++; }, 50);
    const t0 = Date.now();
    const slow = await session.inspect({ what: "modules", query: "(a+)+$", regex: true });
    const took = Date.now() - t0;
    clearInterval(tick);
    assert.equal(slow.error, web.TOO_SLOW);
    assert.ok(took < 2500, `stopped in ${took} ms`);
    assert.ok(ticks >= 5, `Morse's own timers kept running (${ticks})`);
    const t1 = Date.now();
    assert.equal(await page.evaluate(() => 1 + 1), 2);
    assert.ok(Date.now() - t1 < 1000, "the app's page answers at once: the pattern never ran there");
    assert.equal(await page.evaluate(() => window.__ran || 0), 0, "and no module ran");
    // An ordinary pattern still finds what it should.
    const ok = await session.inspect({ what: "modules", query: "color-lyrics/v\\d", regex: true });
    assert.equal(ok.matches[0].module, "59429");

    // Not webpack: script by script, with a debugger statement in the page that must not stop it.
    await page.goto(`${base}/plain`);
    // (up to 300 ms for the page's own timer to hit its debugger statement)
    await waitFor(() => page.evaluate(() => window.__alive === true), 300);
    const plain = await session.inspect({ what: "modules", query: "example.test/lyrics" });
    assert.equal(plain.webpack, false);
    assert.equal(plain.matches.length, 1);
    assert.match(plain.matches[0].excerpts[0], /lyricsHost/);
    const src = await session.inspect({ what: "modules", module: plain.matches[0].script });
    assert.match(src.source, /function lyricsHost/);
    // A pattern on plain scripts is matched by Morse too, with the same limit.
    assert.match((await session.inspect({ what: "modules", query: "example\\.test/lyrics/v\\d", regex: true })).matches[0].excerpts[0], /lyricsHost/);
    await page.evaluate(() => { window.__alive = false; setTimeout(() => { (function later() { debugger; })(); window.__alive = true; }, 0); });
    await waitFor(() => page.evaluate(() => window.__alive), 300);
    assert.equal(await page.evaluate(() => window.__alive), true, "the page keeps running: the debugger was turned off after");
  } finally {
    await session?.detach?.().catch(() => {});
    await ctx.close().catch(() => {});
    app.close();
  }
});

test("a pattern runs only in Morse's vm, with a time limit; a catastrophic one is stopped", () => {
  const t0 = Date.now();
  // A 250 ms limit instead of the default 1 s; the first test runs the default, in Morse's worker.
  assert.throws(() => web.regexScan(`${"a".repeat(30000)}b`, { query: "(a+)+$", excerpt: 10 }, { timeoutMs: 250 }), (e) => e.code === "too_slow" && e.message === web.TOO_SLOW);
  assert.ok(Date.now() - t0 < 2500);
  assert.deepEqual(web.regexScan("x color-lyrics/v2 y", { query: "color-lyrics/v\\d", excerpt: 2 }), { out: ["x color-lyrics/v2 y"], total: 1 });
  // A source longer than the scan limit is searched only up to it.
  assert.equal(web.regexScan(`${"z".repeat(500000)}NEEDLE`, { query: "NEEDLE", excerpt: 0 }).total, 0);
});

test("modules query checks: bounded, and a regex must parse", () => {
  assert.match(web.moduleQuery({}).error, /needs `query`/);
  assert.match(web.moduleQuery({ query: "[", regex: true }).error, /not a valid regex/);
  const q = web.moduleQuery({ query: "x".repeat(900), limit: 999, offset: -5 });
  assert.equal(q.query.length, 500);
  assert.equal(q.limit, 50);
  assert.equal(q.offset, 0);
  assert.equal(web.moduleQuery({ module: 7 }).module, "7");
  const { out, total } = web.excerpts("a lyric b lyric c lyric d lyric", /lyric/g, 2);
  assert.equal(total, 4);
  assert.equal(out.length, 3, "at most 3 excerpts");
  assert.equal(out[0], "a lyric b");
});
