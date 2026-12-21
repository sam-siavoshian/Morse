// Live test of the web adapter on the PROGRAM, not just one website: a real
// Chromium this test starts itself (Playwright's Chromium binary, run directly,
// the way a person's browser runs). The adapter gets only the browser's pid and
// finds the debugging endpoint on its own (here: the DevToolsActivePort file in
// the --user-data-dir on the command line).
//
// It proves, against the browser itself:
//   - every page is listed, the browser's own internal pages included, with
//     their windows;
//   - tabs and windows are opened, closed, focused, moved and sized through
//     program actions, each undone by revert (a tab Morse opened is closed);
//   - the browser's own settings page and new-tab page are changed by a CSS+JS
//     part (CSS reaching inside their web components) and changed back;
//   - a part scoped by URL is in a newly opened tab before that tab's first
//     script runs;
//   - password and payment pages are refused.
//
// Skips only when Chromium can't be found or can't start here.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { existsSync, promises as fs, readFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import * as web from "../../src/adapters/web/index.js";
import { BrowserConnection } from "../../src/adapters/web/transport.js";

const require = createRequire(import.meta.url);
const sleep = ms => new Promise(r => setTimeout(r, ms));

function chromiumPath() {
  if (process.env.MORSE_TEST_CHROMIUM && existsSync(process.env.MORSE_TEST_CHROMIUM)) return process.env.MORSE_TEST_CHROMIUM;
  for (const spec of ["playwright", "playwright-core", "/opt/node-tools/node_modules/playwright/index.js"]) {
    try { const p = require(spec).chromium.executablePath(); if (p && existsSync(p)) return p; } catch {}
  }
  return null;
}

async function until(fn, ms = 5000, step = 10) {
  const end = Date.now() + ms;
  for (;;) {
    let v; try { v = await fn(); } catch {}
    if (v || Date.now() > end) return v;
    await sleep(step);
  }
}

test("web adapter on the browser itself: pages, internal pages, tabs, windows, new tabs, undo", { timeout: 120000 }, async t => {
  const exe = chromiumPath();
  if (!exe) return t.skip("no Chromium binary here (playwright's Chromium isn't installed)");

  const site = http.createServer((q, s) => {
    s.writeHead(200, { "content-type": "text/html" });
    // The inline script runs before anything else on the page: it records
    // whether Morse's part was already there.
    s.end(`<!doctype html><title>Site ${q.url}</title><head><script>window.__sawPart = !!document.querySelector("style[data-morse-css]");</script></head><body><h1 id=h>Hello</h1></body>`);
  });
  await new Promise(r => site.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${site.address().port}`;

  const profile = await fs.mkdtemp(path.join(os.tmpdir(), "morse-program-"));
  const downloads = await fs.mkdtemp(path.join(os.tmpdir(), "morse-dl-"));
  // --no-sandbox: this test's own Chromium runs as root in a container, where
  // Chromium's sandbox can't start. Morse never adds or asks for it.
  const args = ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", `${origin}/start`];
  if (process.platform === "linux") args.unshift("--no-sandbox");
  // Windows runner: Chromium's network service sandbox fails there ("Network
  // service crashed or was terminated, restarting service", after an access
  // denied), and the navigation in flight is lost, so the first page stays "".
  // This test's own Chromium runs the network service unsandboxed there.
  if (process.platform === "win32") args.unshift("--disable-features=NetworkServiceSandbox");
  const proc = spawn(exe, args, { stdio: "ignore" });
  let exited = false;
  proc.on("exit", () => { exited = true; });
  const port = await until(() => !exited && readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").split("\n")[0], 20000, 20);
  if (!port) {
    proc.kill("SIGKILL"); site.close();
    await fs.rm(profile, { recursive: true, force: true });
    return t.skip("Chromium didn't start here");
  }

  const target = { id: "chromium", name: "Chromium", pid: proc.pid, platform: process.platform, kind: "browser", owner: { isCurrentUser: true }, window: null };
  let session;
  try {
    // (a closed tab is checked for every 10 ms instead of every 100 ms)
    session = await web.attach(target, { closePollMs: 10 });
    const pageOf = async url => (await session.pages()).pages.find(p => p.url.startsWith(url));
    const ev = async (page, expression) => {
      const r = await session.inspect({ what: "eval", page, expression });
      if (r.error) throw new Error(r.error);
      return r.value;
    };

    // ---- every page and window ----
    const first = await session.pages();
    const start = first.pages.find(p => p.url === `${origin}/start`);
    assert.ok(start, `the start page is listed: ${JSON.stringify(first.pages)}`);
    assert.equal(first.current, start.id, "the website is the current page");
    assert.ok(Number.isInteger(start.window), "pages carry their window");
    assert.ok(first.windows.some(w => w.id === start.window && w.bounds.width > 0), "windows are listed with bounds");

    // ---- a part scoped by URL, applied BEFORE the pages exist ----
    const settingsPart = await session.apply({
      kind: "web", id: "settings-look", deep: true,
      where: { url: "chrome://settings*" },
      css: "cr-toolbar { background-color: rgb(1, 2, 3) !important; }",
      js: "document.body.appendChild(morse.el('div', { id: 'morse-settings-note', textContent: 'Changed by Morse' }));",
    });
    const ntpPart = await session.apply({
      kind: "web", id: "ntp-look", deep: true,
      where: { url: ["chrome://new-tab-page*", "chrome://newtab*"] },
      css: "body { background-color: rgb(4, 5, 6) !important; }",
      js: "document.body.appendChild(morse.el('div', { id: 'morse-ntp-note', textContent: 'Changed by Morse' }));",
    });
    const sitePart = await session.apply({ kind: "web", id: "site-look", where: { url: `${origin}/*` }, css: "#h { color: rgb(7, 8, 9) !important; }" });
    assert.deepEqual(sitePart.handle.pages, [start.id], "applied to the matching page open now");
    // (the page's address is committed before its document has loaded: wait for #h, seen on Windows)
    assert.equal(await until(async () => (await session.inspect({ page: start.id, what: "computed", selector: "#h", props: ["color"] })).computed?.color, 10000), "rgb(7, 8, 9)");

    // ---- open the browser's own pages as tabs (program actions) ----
    const openSettings = await session.program({ kind: "open", url: "chrome://settings/" });
    assert.ok(openSettings.page && openSettings.handle, "open returns the new page and an undo handle");
    const openNtp = await session.program({ kind: "open", url: "chrome://newtab/" });
    const settings = await until(async () => { const p = (await session.pages()).pages.find(x => x.id === openSettings.page); return p?.url.startsWith("chrome://settings") && p; });
    assert.equal(settings.kind, "internal");
    assert.equal(settings.access, "write");
    const ntp = await until(async () => (await session.pages()).pages.find(x => x.id === openNtp.page && /new-tab-page|newtab/.test(x.url)));
    assert.ok(ntp, "the new-tab page is listed");

    // the settings page: the JS part ran there, the CSS reached inside its components
    assert.equal(await until(() => ev(settings.id, "!!document.getElementById('morse-settings-note')")), true, "JS part on chrome://settings");
    const toolbar = await until(async () => {
      const r = await session.inspect({ page: settings.id, what: "element", selector: "cr-toolbar", deep: true, fields: ["styles"] });
      return r.elements[0]?.styles["background-color"] === "rgb(1, 2, 3)" && r.elements[0];
    });
    assert.ok(toolbar, "CSS part inside the settings page's shadow DOM");
    // the new-tab page
    assert.equal(await until(() => ev(ntp.id, "!!document.getElementById('morse-ntp-note')")), true, "JS part on the new-tab page");
    assert.equal(await ev(ntp.id, "getComputedStyle(document.body).backgroundColor"), "rgb(4, 5, 6)", "CSS part on the new-tab page");

    // ---- a newly opened website tab has the part before its first script ----
    const openSite = await session.program({ kind: "open", url: `${origin}/second` });
    assert.equal(await until(() => ev(openSite.page, "document.readyState === 'complete' && window.__sawPart")), true, "the part was there before the page's own first script");
    assert.equal(await ev(openSite.page, "getComputedStyle(document.getElementById('h')).color"), "rgb(7, 8, 9)");
    // The page list says where a part runs now (Show me acts only there): the
    // site's tabs, never another site's; a tab that goes to another site drops it.
    const runningOn = async (id) => ((await session.pages()).pages.find((x) => x.id === id)?.running || []);
    assert.ok((await runningOn(openSite.page)).includes("site-look"));
    assert.ok(!(await runningOn(settings.id)).includes("site-look"), "not on the browser's own settings page");
    const away = `http://localhost:${site.address().port}/elsewhere`;
    const nav = await session.program({ kind: "navigate", page: openSite.page, url: away });
    assert.ok(await until(async () => (await session.pages()).pages.find((x) => x.id === openSite.page)?.url === away, 10000), "the tab went to another site");
    assert.ok(!(await runningOn(openSite.page)).includes("site-look"), "running there no more");
    await session.program({ kind: "undo", handle: nav.handle });
    assert.ok(await until(async () => (await runningOn(openSite.page)).includes("site-look"), 10000), "back on the site: running again");
    // ... and so does a tab the page opens itself (the person's own action, not Morse's)
    // (the test's own connection stands in for the person's click: a popup needs a user gesture)
    const person = await BrowserConnection.connect((await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()).webSocketDebuggerUrl);
    try {
      const ps = await person.attachToTarget(start.id);
      await ps.send("Runtime.evaluate", { expression: "window.open('/popup'), 1", userGesture: true });
    } finally { person.close(); }
    const popup = await until(async () => (await session.pages()).pages.find(p => p.url === `${origin}/popup`), 15000); // slower on the macOS runner
    assert.ok(popup, `the page's popup is listed: ${JSON.stringify((await session.pages()).pages.map(p => p.url))}`);
    // A same-origin popup keeps its first (blank) document's window, and the
    // browser runs new-document scripts only for that blank one; the part
    // follows into the page as soon as its document is there (not necessarily
    // before its first inline script).
    assert.equal(await until(async () => (await ev(popup.id, "getComputedStyle(document.getElementById('h')).color")) === "rgb(7, 8, 9)"), true, "a tab opened by the page gets the part");
    assert.equal(await ev(popup.id, "document.querySelectorAll('style[data-morse-css]').length"), 1, "once");
    await ev(popup.id, "window.close(), true");
    // ... and a tab the program's own UI opens (the person pressing Ctrl+T and
    // typing an address), which the channel hands over only once its document
    // exists: the test's own connection opens it the way the UI does.
    const person2 = await BrowserConnection.connect((await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()).webSocketDebuggerUrl);
    try {
      const { targetId } = await person2.root.send("Target.createTarget", { url: `${origin}/typed` });
      assert.equal(await until(async () => (await ev(targetId, "getComputedStyle(document.getElementById('h')).color")) === "rgb(7, 8, 9)"), true, "a tab the program's UI opened gets the part");
      await person2.root.send("Target.closeTarget", { targetId });
    } finally { person2.close(); }
    assert.ok(await until(async () => !(await session.pages()).pages.some(p => p.id === popup.id)), "a closed tab leaves the list");

    // ---- undo the internal-page parts, live and across reload ----
    await session.revert(settingsPart.handle);
    await session.revert(ntpPart.handle);
    assert.equal(await ev(settings.id, "!!document.getElementById('morse-settings-note')"), false);
    assert.notEqual((await session.inspect({ page: settings.id, what: "element", selector: "cr-toolbar", deep: true, fields: ["styles"] })).elements[0].styles["background-color"], "rgb(1, 2, 3)");
    assert.notEqual(await ev(ntp.id, "getComputedStyle(document.body).backgroundColor"), "rgb(4, 5, 6)");
    await session.program({ kind: "reload", page: settings.id });
    await until(() => ev(settings.id, "document.readyState === 'complete' && !!document.querySelector('settings-ui')"));
    assert.equal(await ev(settings.id, "!!document.getElementById('morse-settings-note') || !!globalThis.__morseKit?.ids().length"), false, "a reverted part doesn't come back on reload");

    // ---- password pages ----
    const pw = await session.program({ kind: "open", url: "chrome://password-manager/" });
    const pwPage = await until(async () => (await session.pages()).pages.find(x => x.id === pw.page && x.url.startsWith("chrome://password-manager")));
    assert.equal(pwPage.access, "none");
    await assert.rejects(session.inspect({ page: pw.page, what: "outline" }), /passwords/);
    await assert.rejects(session.apply({ kind: "web", where: { page: pw.page }, css: "body{}" }), /passwords/);
    await session.revert(pw.handle);
    await session.program({ kind: "navigate", page: settings.id, url: "chrome://settings/security" });
    const sec = await until(async () => (await session.pages()).pages.find(x => x.id === settings.id && x.url.includes("/security")));
    assert.equal(sec.access, "write");
    const cam = await session.program({ kind: "permission", origin, name: "camera" });
    assert.equal(cam.name, "camera");

    // ---- windows: a new one, move a tab into it, size it, undo ----
    const win = await session.program({ kind: "open", url: `${origin}/win`, window: "new" });
    assert.ok(Number.isInteger(win.window) && win.window !== start.window, "a new window");
    const moved = await session.program({ kind: "move", page: openSite.page, window: win.window });
    assert.equal(moved.window, win.window, "the tab is now in that window");
    const sized = await session.program({ kind: "window", window: win.window, bounds: { left: 40, top: 50, width: 640, height: 480 } });
    assert.deepEqual([sized.bounds.left, sized.bounds.top, sized.bounds.width, sized.bounds.height], [40, 50, 640, 480]);
    await session.revert(sized.handle);
    const back = (await session.pages()).windows.find(w => w.id === win.window).bounds;
    assert.deepEqual([back.width, back.height], [sized.before.width, sized.before.height], "undo restores the window's size");
    await session.program({ kind: "focus", page: start.id });

    // ---- downloads and a site permission (overrides for this connection) ----
    const dl = await session.program({ kind: "downloads", path: downloads });
    assert.equal(dl.behavior, "allow");
    assert.equal(await session.revert(dl.handle), true);
    const perm = await session.program({ kind: "permission", origin, name: "notifications", setting: "granted" });
    assert.equal(await ev(start.id, "Notification.permission"), "granted");
    await session.revert(perm.handle);
    assert.notEqual(await ev(start.id, "Notification.permission"), "granted", "undo takes the permission back");

    // ---- close: a tab Morse opened is closed on undo; a closed tab reopens on undo ----
    await session.revert(openNtp.handle);
    assert.ok(await until(async () => !(await session.pages()).pages.some(p => p.id === openNtp.page)), "undoing open closes the tab");
    const closed = await session.program({ kind: "close", page: moved.page });
    assert.ok(await until(async () => !(await session.pages()).pages.some(p => p.id === moved.page)));
    await session.revert(closed.handle);
    assert.ok(await until(async () => (await session.pages()).pages.some(p => p.url === `${origin}/second`)), "undoing close reopens the address");

    // ---- detach: every tab and window Morse opened is closed, every part gone ----
    // (the tab restored by undoing `close` stays: it stands for one of the
    // person's own tabs that Morse closed and gave back)
    await session.detach();
    session = null;
    const fresh = await web.attach(target);
    try {
      const left = (await until(async () => { const l = (await fresh.pages()).pages; return l.length === 2 && l; }, 15000)) || (await fresh.pages()).pages;
      assert.deepEqual(left.map(p => p.url).sort(), [`${origin}/second`, `${origin}/start`], `what is left: ${left.map(p => p.url)}`);
      assert.equal(await fresh.inspect({ what: "eval", expression: "typeof window.__morseKit + document.querySelectorAll('[data-morse-css]').length" }).then(r => r.value), "undefined0");
    } finally { await fresh.detach(); }
  } finally {
    if (session) await session.detach().catch(() => {});
    proc.kill("SIGKILL");
    site.close();
    // Wait for the browser to be gone (not a fixed 200 ms) before removing its profile.
    if (!exited) await new Promise(r => proc.once("exit", r));
    await fs.rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
    await fs.rm(downloads, { recursive: true, force: true }).catch(() => {});
  }
});
