// Live test of the runtime "program" capability a SAVED feature may use through
// Morse (src/adapters/web/program-bridge.js, kit.js morse.program). A real
// Chromium this test starts itself (Playwright's Chromium, run directly, the
// way a person's browser runs); the adapter gets only the browser's pid.
//
// It proves, against the browser itself:
//   - a mod's own page code (a web part that declared `program`) calls
//     morse.program.tabs.list() and gets the open tabs (id/title/url/windowId,
//     and nothing else — no page content), opens a tab, focuses it, and closes
//     it; closing a tab it did NOT open is refused;
//   - the capability is tied to a secret token Morse mints: a part without
//     `program` has no morse.program; a plain page (not from the mod) has no
//     __morseProgramCall at all; a bogus token, or an action the grant didn't
//     include, is refused;
//   - the grant is gone after the part is reverted (as a mod is reverted) and
//     after its release is called;
//   - the program's password/security pages are never listed to a feature.
//
// Skips cleanly when Chromium can't be found or can't start here.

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

test("web program capability: a saved feature lists, opens, focuses and closes tabs; page scripts can't", { timeout: 120000 }, async t => {
  const exe = chromiumPath();
  if (!exe) return t.skip("no Chromium binary here (playwright's Chromium isn't installed)");

  const site = http.createServer((q, s) => {
    s.writeHead(200, { "content-type": "text/html" });
    s.end(`<!doctype html><title>Site ${q.url}</title><body><h1 id=h>Hello</h1></body>`);
  });
  await new Promise(r => site.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${site.address().port}`;

  const profile = await fs.mkdtemp(path.join(os.tmpdir(), "morse-prog-cap-"));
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
    const ev = async (page, expression) => {
      const r = await session.inspect({ what: "eval", page, expression });
      if (r.error) throw new Error(r.error);
      return r.value;
    };
    const pagesNow = async () => (await session.pages()).pages;

    // Chromium writes its DevTools port while it is still opening its first
    // tab, so on a busy machine the start page can be listed a moment later.
    const start = await until(async () => (await pagesNow()).find(p => p.url === `${origin}/start`));
    assert.ok(start, `the start page is listed: ${JSON.stringify(await pagesNow())}`);

    // Two more tabs the person has open, so the feature's tab list isn't trivial.
    const t1 = await session.program({ kind: "open", url: `${origin}/a` });
    const t2 = await session.program({ kind: "open", url: `${origin}/b` });
    await until(async () => (await pagesNow()).filter(p => /\/a$|\/b$/.test(p.url)).length === 2);

    // ---- a web part that DECLARES the program capability (what the AI saves) ----
    // Its own code uses morse.program on a click, recording DATA results only.
    const js = `
      const log = (window.__mp = { });
      const openStep = async () => {
        try {
          log.list = await morse.program.tabs.list();
          log.opened = await morse.program.tabs.open(${JSON.stringify(origin + "/opened")});
          log.focused = await morse.program.tabs.focus(log.opened.id);
        } catch (e) { log.openError = e.message; }
        log.openDone = true;
      };
      const closeStep = async () => {
        try {
          log.closed = await morse.program.tabs.close(log.opened.id);
          log.closeOther = await morse.program.tabs.close(${JSON.stringify(t1.page)}).catch(e => ({ error: e.message }));
        } catch (e) { log.closeError = e.message; }
        log.closeDone = true;
      };
      document.body.appendChild(morse.el('button', { id: 'mp-open', onclick: openStep }));
      document.body.appendChild(morse.el('button', { id: 'mp-close', onclick: closeStep }));
      window.__hasProgram = (typeof morse.program === 'object' && typeof morse.program.tabs.list === 'function');
    `;
    const feature = await session.apply({ kind: "web", id: "tab-saver", program: ["tabs.list", "tabs.open", "tabs.close", "tabs.focus"], js });
    assert.deepEqual(feature.handle.programActions, ["tabs.list", "tabs.open", "tabs.close", "tabs.focus"], "the handle records the granted capability");
    assert.equal(await ev(start.id, "window.__hasProgram"), true, "mod code sees morse.program");
    // No global `morse`, and the capability token never reaches a page global.
    assert.equal(await ev(start.id, "typeof window.morse"), "undefined", "no global morse in the page");

    // The person clicks the feature's "save/open" button (a real gesture).
    await ev(start.id, "document.getElementById('mp-open').click(), 'clicked'");
    const opened = await until(async () => { const r = await ev(start.id, "window.__mp && window.__mp.openDone ? JSON.stringify(window.__mp) : ''"); return r && JSON.parse(r); }, 15000);
    assert.ok(opened, "the feature's open step finished");
    assert.ok(!opened.openError, `open step ran without error: ${opened.openError}`);

    // list: the open tabs, as id/title/url/windowId — and NOTHING else.
    assert.ok(Array.isArray(opened.list), "tabs.list returned an array");
    const urls = opened.list.map(x => x.url).sort();
    assert.ok(urls.includes(`${origin}/start`) && urls.includes(`${origin}/a`) && urls.includes(`${origin}/b`), `list has the open tabs: ${urls}`);
    for (const tab of opened.list) assert.deepEqual(Object.keys(tab).sort(), ["id", "title", "url", "windowId"], "a tab carries only id/title/url/windowId (no page content)");

    // open: a real new tab, verified independently through the adapter.
    assert.ok(opened.opened && opened.opened.id, "tabs.open returned the new tab");
    assert.ok(await until(async () => (await pagesNow()).some(p => p.id === opened.opened.id && p.url === `${origin}/opened`)), "the opened tab is really there");
    assert.equal(opened.focused && opened.focused.focused, true, "tabs.focus worked");

    // close: the tab it opened is gone; a tab it did NOT open is refused.
    await ev(start.id, "document.getElementById('mp-close').click(), 'clicked'");
    const closed = await until(async () => { const r = await ev(start.id, "window.__mp && window.__mp.closeDone ? JSON.stringify(window.__mp) : ''"); return r && JSON.parse(r); }, 15000);
    assert.ok(!closed.closeError, `close step ran without error: ${closed.closeError}`);
    assert.equal(closed.closed && closed.closed.closed, true, "tabs.close closed its own tab");
    assert.ok(await until(async () => !(await pagesNow()).some(p => p.id === opened.opened.id)), "the feature's tab is closed");
    assert.match(closed.closeOther.error || "", /only.*opened/i, "a feature can't close a tab it didn't open");
    assert.ok((await pagesNow()).some(p => p.id === t1.page), "the tab it tried to close is still open");

    // ---- the token is the gate: direct binding calls, grant/action/revoke ----
    const callTok = async (tok, action, a) => (await session.inspect({ what: "eval", page: start.id,
      expression: `window.__morseProgramCall(${JSON.stringify(tok)}, ${JSON.stringify(action)}, ${JSON.stringify(a || {})}).then(r => ({ r }), e => ({ error: e.message }))` })).value;

    const g = session.grantProgram(["tabs.list"]);
    await session.apply({ kind: "web", id: "cap-direct", program: ["tabs.list"], programToken: g.token, js: "window.__cap = 1;" });
    assert.ok(Array.isArray((await callTok(g.token, "tabs.list")).r.tabs), "a valid token lists tabs");
    assert.match((await callTok(g.token, "tabs.open", { url: origin })).error || "", /wasn't granted/, "an action the grant didn't include is refused");
    assert.match((await callTok("deadbeefdeadbeef", "tabs.list")).error || "", /no program capability/, "a bogus token gets nothing");
    g.release();
    assert.match((await callTok(g.token, "tabs.list")).error || "", /no program capability/, "release revokes the token");

    // ---- revert revokes (as a mod is reverted) ----
    const g3 = session.grantProgram(["tabs.list"]);
    const cap3 = await session.apply({ kind: "web", id: "cap-revert", program: ["tabs.list"], programToken: g3.token, js: "window.__cap3 = 1;" });
    assert.ok(Array.isArray((await callTok(g3.token, "tabs.list")).r.tabs), "works before revert");
    await session.revert(cap3.handle);
    assert.match((await callTok(g3.token, "tabs.list")).error || "", /no program capability/, "reverting the part revoked its grant");

    // ---- a web part WITHOUT the declaration has no morse.program ----
    await session.apply({ kind: "web", id: "no-prog", js: "window.__np = typeof morse.program;" });
    assert.equal(await ev(start.id, "window.__np"), "undefined", "an undeclared part has no morse.program");

    // ---- a plain page (no part from the mod) can't reach the capability ----
    const plain = await session.program({ kind: "open", url: `${origin}/plain` });
    await until(async () => (await pagesNow()).some(p => p.id === plain.page && p.url === `${origin}/plain`));
    assert.equal(await ev(plain.page, "typeof window.__morseProgramCall + typeof window.morse"), "undefinedundefined", "a plain page has no program binding and no morse");

    // ---- the program's sensitive pages are never listed to a feature ----
    const pw = await session.program({ kind: "open", url: "chrome://password-manager/" });
    await until(async () => (await pagesNow()).some(p => p.id === pw.page && p.url.startsWith("chrome://password-manager")));
    const g4 = session.grantProgram(["tabs.list"]);
    await session.apply({ kind: "web", id: "cap-pw", program: ["tabs.list"], programToken: g4.token, js: "window.__cap4 = 1;" });
    const listed = (await callTok(g4.token, "tabs.list")).r.tabs.map(x => x.url);
    assert.ok(!listed.some(u => u.startsWith("chrome://password-manager")), "the password page is not listed to a feature");
    g4.release();

    // ---- detach leaves nothing behind (checked from a raw connection, not a
    // fresh Morse attach, which would re-install the shim) ----
    await session.revert(feature.handle);
    await session.detach();
    session = null;
    const raw = await BrowserConnection.connect((await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()).webSocketDebuggerUrl);
    try {
      const ps = await raw.attachToTarget(start.id);
      const left = (await ps.send("Runtime.evaluate", { expression: "typeof window.__morseProgramCall + typeof window.__morseProgramBinding + typeof window.__morseKit", returnByValue: true })).result.value;
      assert.equal(left, "undefinedundefinedundefined", "the program call, its binding and the kit are gone after detach");
    } finally { raw.close(); }
  } finally {
    if (session) await session.detach().catch(() => {});
    proc.kill("SIGKILL");
    site.close();
    // Wait for the browser to be gone (not a fixed 200 ms) before removing its profile.
    if (!exited) await new Promise(r => proc.once("exit", r));
    await fs.rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});
