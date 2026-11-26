// Live web-adapter test against a real Chromium renderer (Electron isn't
// installed here, so we exercise the web adapter against Chromium — the same CDP
// renderer surface Electron exposes). Skips cleanly if playwright/Chromium
// aren't available.
//
// Proves: discover endpoint, attach to an already-running renderer, inspect,
// apply a CSS and a JS part through the tracked kit, revert them, re-apply
// across a reload, and morse.backend() routing with the token kept out of the
// page.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import * as web from "../../src/adapters/web/index.js";

const require = createRequire(import.meta.url);
function loadChromium() {
  for (const spec of ["playwright", "playwright-core", "/opt/node-tools/node_modules/playwright/index.js"]) {
    try { return require(spec).chromium; } catch {}
  }
  return null;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

test("web adapter: attach a running Chromium renderer, apply/revert css+js, backend, reload", async t => {
  const chromium = loadChromium();
  if (!chromium) return t.skip("playwright/Chromium not available");

  const token = "tok-" + Math.random().toString(36).slice(2);
  const be = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401); return res.end("no"); }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });
  await new Promise(r => be.listen(0, "127.0.0.1", r));
  const beUrl = `http://127.0.0.1:${be.address().port}`;

  const html = "<!doctype html><title>App</title><body><div id=app><h1 id=title>Hi</h1><div id=ad>AD</div></div></body>";
  const app = http.createServer((q, s) => { s.writeHead(200, { "content-type": "text/html" }); s.end(html); });
  await new Promise(r => app.listen(0, "127.0.0.1", r));
  const appUrl = `http://127.0.0.1:${app.address().port}/`;

  const PORT = 9400 + Math.floor(Math.random() * 90);
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), "morse-web-"));
  let ctx;
  try { ctx = await chromium.launchPersistentContext(profile, { headless: true, args: [`--remote-debugging-port=${PORT}`] }); }
  catch (e) { be.close(); app.close(); return t.skip("could not launch Chromium: " + e.message); }

  const page = ctx.pages()[0] || await ctx.newPage();
  await page.goto(appUrl);
  await sleep(300);

  const target = { id: "app", name: "App", pid: 1, platform: "linux", kind: "browser", owner: { uid: process.getuid?.(), isCurrentUser: true } };
  const session = await web.attach(target, { endpoint: { port: PORT }, backend: { url: beUrl, token } });

  try {
    const outline = await session.inspect({ what: "outline", root: "#app", depth: 1 });
    assert.ok(outline.outline, "DOM outline");

    const css = await session.apply({ kind: "css", css: "#ad{display:none!important}" });
    assert.equal((await session.inspect({ what: "computed", selector: "#ad", props: ["display"] })).computed.display, "none");

    const js = await session.apply({ kind: "js", js: "document.body.appendChild(morse.el('div',{id:'m-banner',textContent:'x'}))" });
    assert.equal((await session.inspect({ what: "eval", expression: "!!document.getElementById('m-banner')" })).value, true);

    // backend routing; token stays in Node
    const r = await session.inspect({ what: "eval", expression: "morse.backend('f').get('rows').then(x=>x.ok)" });
    assert.equal(r.value, true, "backend routed through adapter");
    const leak = await session.inspect({ what: "eval", expression: `document.documentElement.outerHTML.includes(${JSON.stringify(token)})` });
    assert.equal(leak.value, false, "token never in the page");

    await session.revert(css.handle);
    assert.notEqual((await session.inspect({ what: "computed", selector: "#ad", props: ["display"] })).computed.display, "none");
    await session.revert(js.handle);
    assert.equal((await session.inspect({ what: "eval", expression: "!!document.getElementById('m-banner')" })).value, false);

    // survive a reload
    await session.apply({ kind: "css", id: "keep", css: "#title{visibility:hidden}" });
    await page.reload();
    await sleep(500);
    assert.equal((await session.inspect({ what: "computed", selector: "#title", props: ["visibility"] })).computed.visibility, "hidden", "re-applied after reload");
  } finally {
    await session.detach();
    await ctx.close();
    be.close(); app.close();
    await fs.rm(profile, { recursive: true, force: true });
  }
});
