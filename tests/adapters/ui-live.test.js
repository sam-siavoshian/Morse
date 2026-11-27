// Live ui-adapter tests on a real Linux desktop: the AT-SPI accessibility tree
// and X11, on unrelated apps nothing in Morse knows about. Chromium (Playwright's
// build, started with accessibility on) is one of them, just another app; a GTK
// calculator (galculator) and a GTK text editor (mousepad) are the others.
//
// Skips with a reason when there is no X display, no xdotool, no python3 with
// pyatspi, no accessibility bus, or the app isn't installed. Setting up a
// desktop that runs them: docs/dev/testing.md ("The ui path on Linux").

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import http from "node:http";
import path from "node:path";
import * as ax from "../../src/adapters/ui/ax.js";
import * as ui from "../../src/adapters/ui/index.js";
import { fromPid, frontmost } from "../../src/targets/index.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const has = (bin) => { try { return !!execFileSync("/bin/sh", ["-c", `command -v ${bin}`], { encoding: "utf8" }).trim(); } catch { return false; } };
const xdo = (...args) => { try { return execFileSync("xdotool", args, { encoding: "utf8" }).trim(); } catch { return ""; } };

async function waitFor(fn, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(150);
  }
}

async function desktopReason() {
  if (process.platform !== "linux") return "not Linux";
  if (!process.env.DISPLAY) return "no X display (see docs/dev/testing.md)";
  if (!has("xdotool")) return "xdotool not installed";
  if (!(await ax.atspiPython())) return "no python3 with pyatspi";
  const rows = await ax.linuxReadiness();
  const bus = rows.find((r) => r.label === "accessibility");
  if (bus?.ok !== true) return `accessibility bus not ready: ${bus?.text}`;
  return null;
}

function chromiumExe() {
  const require = createRequire(import.meta.url);
  for (const spec of ["playwright", "playwright-core", "/opt/node-tools/node_modules/playwright/index.js"]) {
    try { const p = require(spec).chromium.executablePath(); if (p && existsSync(p)) return p; } catch {}
  }
  return null;
}

// Start an app the way the person would; the test gets its TargetContext from the pid.
async function launch(t, file, args, { ready, env }) {
  const child = spawn(file, args, { stdio: "ignore", detached: false, env: env ? { ...process.env, ...env } : process.env });
  t.after(() => { try { child.kill("SIGKILL"); } catch {} });
  const ok = await waitFor(async () => {
    const r = await ax.readTree({ pid: child.pid, platform: "linux" });
    return r.ok && ready(r.tree) ? r.tree : null;
  }, 30000);
  if (!ok) throw new Error(`${path.basename(file)} never showed up on the accessibility bus`);
  xdo("search", "--sync", "--onlyvisible", "--pid", String(child.pid));
  const target = fromPid(child.pid);
  assert.ok(!target.error, target.error);
  return { child, target };
}

const PAGE = (`<!doctype html><title>Sign in</title>
<label>Name <input id=n aria-label="Name"></label>
<label>Password <input type=password aria-label="Password" value="hunter2-secret"></label>
<button onclick="document.title='Signed in as '+document.getElementById('n').value">Sign in</button>`);

// The page comes from a local server, so nothing secret is in its address.
async function serve(t) {
  const server = http.createServer((_req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end(PAGE); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}/`;
}

test("ui adapter, live: Chromium's toolbar and tabs, a pressed toolbar button, typing, and password fields left alone", async (t) => {
  const why = await desktopReason();
  if (why) return t.skip(why);
  const exe = chromiumExe();
  if (!exe) return t.skip("playwright/Chromium not available");
  const dir = mkdtempSync(path.join(os.tmpdir(), "morse-ui-live-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { target } = await launch(t, exe, ["--no-sandbox", "--force-renderer-accessibility", "--no-first-run", "--no-default-browser-check",
    "--test-type", `--user-data-dir=${dir}`, "--window-position=40,40", "--window-size=1100,760", await serve(t)],
  { ready: (tree) => ax.findNodes(tree, "Sign in", { role: "push button" }).length > 0 });

  const session = await ui.attach(target);
  t.after(() => session.detach());

  // Read: the toolbar and the tab strip, from the app's own accessibility tree.
  const find = async (text, role) => (await session.inspect({ what: "find", text, role })).matches;
  for (const name of ["Back", "Reload", "New Tab"]) assert.ok((await find(name, "push button")).length, `toolbar button ${name}`);
  assert.equal((await find("Address and search bar", "entry")).length, 1);
  const tabs = async () => (await find("", "page tab")).filter((n) => n.states?.includes("showing")).length;
  assert.equal(await tabs(), 1);

  // The window, its bounds, and whether it's in front.
  const b = await session.inspect({ what: "bounds" });
  assert.equal(b.ok, true);
  assert.ok(b.bounds.width >= 900 && b.bounds.height >= 600, JSON.stringify(b.bounds));
  await session.focusWindow();
  assert.equal((await session.inspect({ what: "bounds" })).frontmost, true);
  const front = frontmost();
  assert.equal(front.pid, target.pid, "targets.frontmost() names the app whose window is in front");
  assert.deepEqual(front.window.bounds, b.bounds);

  // Password fields: marked, never read.
  const tree = await session.inspect({ what: "tree" });
  assert.ok(!JSON.stringify(tree).includes("hunter2-secret"), "a password field's value never leaves the app");
  const pw = (await find("Password", "password text"))[0];
  assert.ok(pw?.secret, "the password field is marked secret");
  await assert.rejects(session.apply({ kind: "ui", automation: { kind: "setValue", selector: "Password", role: "password text", value: "x" } }), /password/);
  await assert.rejects(session.apply({ kind: "ui", automation: { kind: "type", selector: "Password", role: "password text", value: "x" } }), /password/);

  // Type into a field (real keystrokes) and press the page's button.
  await session.apply({ kind: "ui", automation: { kind: "type", selector: "Name", role: "entry", value: "Ada" } });
  await session.apply({ kind: "ui", automation: { kind: "press", selector: "Sign in", role: "push button" } });
  assert.ok(await waitFor(async () => /Signed in as Ada/.test(xdo("getwindowname", xdo("getactivewindow")))), "the page saw the typed name");

  // Press a toolbar button through the accessibility layer: a new tab opens.
  const press = await session.apply({ kind: "ui", automation: { kind: "press", selector: "New Tab", role: "push button" } });
  assert.equal(press.handle.oneShot, true);
  assert.ok(await waitFor(async () => (await tabs()) === 2), "New Tab opened a tab");

  // A key combination goes to the app: ctrl+w closes that tab again.
  await session.apply({ kind: "ui", automation: { kind: "key", selector: "Address and search bar", value: "ctrl+w" } });
  assert.ok(await waitFor(async () => (await tabs()) === 1), "ctrl+w closed it");

  // An overlay part whose button opens a tab, clicked as the shell reports it.
  const events = [];
  session.on("overlay", (e) => events.push(e));
  const clicks = [];
  session.on("click", (e) => clicks.push(e));
  const { handle } = await session.apply({ kind: "ui", overlay: { anchor: "bottom-right", width: 200, elements: [
    { type: "button", id: "new-tab", label: "New tab", onClick: { kind: "press", selector: "New Tab", role: "push button" } }] } });
  assert.equal(events[0].visible, true);
  assert.equal(events[0].overlay.elements[0].key, "new-tab");
  assert.equal(events[0].frontmost, true);
  assert.ok(events[0].region.x > b.bounds.x && events[0].region.y > b.bounds.y, "the part sits inside the window");
  const r = await session.click(handle.id, "new-tab");
  assert.deepEqual(r, { ok: true, ran: 1 });
  assert.equal(clicks[0].ok, true);
  assert.ok(await waitFor(async () => (await tabs()) === 2), "the part's click opened a tab");
  await session.revert(handle);
  assert.equal(events.at(-1).visible, false);

  // A screenshot of the window, through X11.
  if (has("import")) {
    const shot = await session.inspect({ what: "screenshot" });
    assert.equal(Buffer.from(shot.base64, "base64").subarray(1, 4).toString(), "PNG");
  }
});

test("ui adapter, live: a GTK calculator's buttons", async (t) => {
  const why = await desktopReason();
  if (why) return t.skip(why);
  if (!has("galculator")) return t.skip("galculator not installed (apt install galculator)");
  const { target } = await launch(t, "galculator", [], { ready: (tree) => ax.findNodes(tree, "7").length > 0 });
  const session = await ui.attach(target);
  t.after(() => session.detach());
  const display = async () => {
    const tr = await session.inspect({ what: "tree" });
    let v = null;
    (function walk(n) { if (v == null && n.role === "text" && n.value != null) v = n.value.trim(); n.children.forEach(walk); })(tr.tree);
    return v;
  };
  for (const key of ["C", "4", "2"]) await session.apply({ kind: "ui", automation: { kind: "press", selector: key, role: "toggle button" } });
  assert.ok(await waitFor(async () => (await display()) === "42"), `display shows 42, got ${await display()}`);
  const b = await session.inspect({ what: "bounds" });
  assert.equal(b.ok, true);
  assert.ok(b.bounds.width > 100);
});

test("ui adapter, live: a GTK text editor's menu and text", async (t) => {
  const why = await desktopReason();
  if (why) return t.skip(why);
  if (!has("mousepad")) return t.skip("mousepad not installed (apt install mousepad)");
  // Its own settings and session folders, as Chromium gets its own profile: the
  // test ends mousepad with SIGKILL, and a mousepad that finds the session it
  // left behind opens a "restore the previous session?" question, not the editor.
  const home = mkdtempSync(path.join(os.tmpdir(), "morse-ui-mousepad-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { GSETTINGS_BACKEND: "memory" };
  for (const v of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) env[v] = path.join(home, v.toLowerCase());
  const { target } = await launch(t, "mousepad", ["--disable-server"], { env, ready: (tree) => ax.findNodes(tree, "", { role: "text" }).length > 0 });
  const session = await ui.attach(target);
  t.after(() => session.detach());
  const text = async () => (await session.inspect({ what: "find", text: "", role: "text" })).matches[0]?.value ?? "";

  // setValue through the accessibility layer, and its revert.
  const set = await session.apply({ kind: "ui", automation: { kind: "setValue", selector: "", role: "text", value: "first" } });
  assert.ok(await waitFor(async () => (await text()) === "first"));
  // Real keystrokes into the focused text.
  await session.apply({ kind: "ui", automation: { kind: "focus", selector: "", role: "text" } });
  await session.apply({ kind: "ui", automation: { kind: "key", value: "ctrl+End" } });
  await session.apply({ kind: "ui", automation: { kind: "type", value: " and typed" } });
  assert.ok(await waitFor(async () => (await text()) === "first and typed"), `got ${await text()}`);
  await session.revert(set.handle);
  assert.ok(await waitFor(async () => (await text()) === ""), "revert put the old text back");

  // A menu opens when pressed.
  await session.apply({ kind: "ui", automation: { kind: "press", selector: "Search", role: "menu" } });
  assert.ok(await waitFor(async () => (await session.inspect({ what: "find", text: "Find", role: "menu item" })).matches.some((m) => m.states?.includes("showing"))), "the Search menu opened");
  await session.apply({ kind: "ui", automation: { kind: "key", value: "Escape" } });
});
