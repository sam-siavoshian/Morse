// Live: what a web part's code throws after it was applied (in a listener, a
// timer, a watch callback, a promise nobody caught) is recorded against that
// part with the line in its own js, and read back with inspect({ what: "errors" }).
// The page's own errors are left alone. Skips without playwright/Chromium.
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
const browserPid = (port) => createHost().process.listProcesses().find((p) => p.cmd.includes(`--remote-debugging-port=${port}`) && !/\s"?--type=/.test(p.cmd))?.pid ?? null;
async function waitFor(fn, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(50); }
  return fn();
}

test("web adapter: a part's runtime errors come back with their line; the page's own don't", async (t) => {
  const chromium = loadChromium();
  if (!chromium) return t.skip("playwright/Chromium not available");
  const html = "<!doctype html><title>App</title><body><button id=b>Go</button><ul><li class=row>1</li></ul>" +
    "<script>setTimeout(() => { throw new Error('page own error'); }, 50)</script></body>";
  const app = http.createServer((q, s) => { s.writeHead(200, { "content-type": "text/html" }); s.end(html); });
  await new Promise((r) => app.listen(0, "127.0.0.1", r));
  const PORT = 9500 + Math.floor(Math.random() * 90);
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), "morse-web-err-"));
  let ctx;
  try { ctx = await chromium.launchPersistentContext(profile, { headless: true, args: [`--remote-debugging-port=${PORT}`] }); }
  catch (e) { app.close(); return t.skip("could not launch Chromium: " + e.message); }
  const page = ctx.pages()[0] || await ctx.newPage();
  await page.goto(`http://127.0.0.1:${app.address().port}/`);
  const pid = await waitFor(() => browserPid(PORT));
  const target = { id: "app", name: "App", pid, platform: process.platform, kind: "browser", owner: { isCurrentUser: true }, window: { title: "App" } };
  let session;
  try {
    session = await web.attach(target);
    // Line 2: a listener that throws. Line 3: a watch callback that throws.
    // Line 4: a timer that throws. Line 5: an async rejection nobody caught.
    const js = [
      "const btn = morse.$('#b');",
      "morse.on(btn, 'click', () => { undefinedThing.go(); });",
      "morse.watch('.row', (el) => { el.notAFunction(); });",
      "morse.setTimeout(() => { throw new Error('timer broke'); }, 10);",
      "morse.setTimeout(() => { Promise.reject(new Error('nobody caught me')); }, 10);",
    ].join("\n");
    const applied = await session.apply({ kind: "web", js });
    await page.click("#b");
    await sleep(400);
    const { errors } = await session.inspect({ what: "errors" });
    assert.equal(errors.length, 1, "one part with errors");
    const e = errors[0];
    assert.equal(e.part, applied.handle.ids[0]);
    const byLine = Object.fromEntries(e.errors.map((x) => [x.line, x.message]));
    assert.match(byLine[2] || "", /undefinedThing is not defined/, JSON.stringify(e.errors));
    assert.match(byLine[3] || "", /notAFunction is not a function/);
    assert.match(byLine[4] || "", /timer broke/);
    assert.match(byLine[5] || "", /nobody caught me/);
    assert.ok(!e.errors.some((x) => /page own error/.test(x.message)), "the page's own error isn't the part's");
    assert.equal(e.count, 4);

    // A part that throws as it is applied says which line.
    await assert.rejects(session.apply({ kind: "web", js: "const a = 1;\nnope();" }), /mod code threw at line 2 of its js: nope is not defined/);

    // Reverted: its errors go with it.
    await session.revert(applied.handle);
    assert.deepEqual((await session.inspect({ what: "errors" })).errors, []);
  } finally {
    await session?.detach().catch(() => {});
    await ctx.close().catch(() => {});
    app.close();
    await fs.rm(profile, { recursive: true, force: true }).catch(() => {});
  }
});
