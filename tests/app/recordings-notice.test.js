// Someone who had Morse before it recorded its own windows is told 30 days
// ahead (docs/legal/privacy.md). The days count from when the notice was really
// on screen: never from a notification, which can be off or missed. The real
// shell against the in-process fake host and service (MORSE_FAKE: the shell
// starts that one itself, so the test starts none); then the built page in
// Chromium. A file of its own: main.js starts once per process.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { useTransport } from "../../app/host/electron.js";
import { createFakeHost } from "../../app/host/dev/fake-host.js";

const SOON = { past: true, timeout: 20_000 }; // other tests run beside this one
const HOME = mkdtempSync(path.join(os.tmpdir(), "mn-"));
process.env.MORSE_HOME = HOME;
process.env.MORSE_FAKE = "1";
process.env.POSTHOG_KEY = "phc_test_project_key";
process.env.POSTHOG_HOST = "http://127.0.0.1:1"; // nothing leaves this computer
delete process.env.MORSE_TELEMETRY;
delete process.env.DO_NOT_TRACK;
delete process.env.MORSE_UPDATE_URL;
const { cspFor } = await import("../../app/shell.js");
const { NOTICE_MS } = await import("../../src/telemetry/replay.js");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, what, ms = 15_000) => { for (const end = Date.now() + ms; ; await sleep(5)) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); } };
const host = createFakeHost({ hello: { userData: path.join(HOME, "profile"), argv: ["Morse", "--login"] } });
host.answers["app.frontmost"] = { pid: 4242, name: "Spotify", path: "/Applications/Spotify.app" };
useTransport(host.transport);
let started = false;
// However the tests end, the shell quits, and its service with it.
after(async () => {
  // Something still open after that must not keep the run waiting: it ends, as failed.
  setTimeout(() => { console.error("recordings-notice: something is still open"); process.exit(1); }, 30_000).unref();
  host.close();
  if (started) await until(() => host.exited !== null, "the shell to exit", 20_000);
  rmSync(HOME, { recursive: true, force: true });
});

test("the shell: nothing counts but the notice in the Morse window, while that window is on screen", { timeout: 60_000 }, async () => {
  const { paths } = await import("../../src/shared/paths.js");
  assert.ok(paths.socket.includes(path.basename(HOME)), `a home of its own, not ${paths.socket}`);
  // An old install.
  writeFileSync(path.join(HOME, "settings.json"), JSON.stringify({ loginSet: true }));
  utimesSync(path.join(HOME, "settings.json"), new Date(Date.now() - 86_400_000), new Date(Date.now() - 86_400_000));
  const kept = () => JSON.parse(readFileSync(path.join(HOME, "recordings.json"), "utf8"));

  started = true;
  await import("../../app/main.js");
  const overlay = (await host.waitFor("win.create", (p) => p.page === "overlay", SOON)).p.id;
  // The notification, which this person may have turned off, points to it and starts nothing.
  await until(() => { try { return kept().notified; } catch { return false; } }, "the notification noted");
  assert.equal(kept().from, undefined);

  const { accelerator } = (await host.waitFor("shortcut.register", undefined, SOON)).p;
  host.emit("shortcut", { accelerator });
  const bar = () => host.windows.get(overlay).sent.filter((m) => m.channel === "morse:replay").map((m) => m.payload);
  await until(() => host.windows.get(overlay).sent.some((m) => ["morse:open", "morse:session"].includes(m.channel) && m.payload.sessionId), "the bar with its session");
  assert.ok(!bar().some((p) => p.on), "nothing is recorded");
  host.ipc(overlay, "recordings:seen");
  await sleep(200);
  assert.equal(kept().from, undefined, "the bar's page can't say it was seen");

  host.ipc(overlay, "morse:settings", { page: "settings" });
  const id = (await host.waitFor("win.create", (p) => p.page === "settings", SOON)).p.id;
  const win = await until(() => host.windows.get(id), "the Morse window");
  host.ipc(id, "settings:ready");
  const said = () => win.sent.filter((m) => m.channel === "settings:state").at(-1)?.payload;
  await until(said, "its settings");
  assert.ok(Math.abs(Date.parse(said().recordingsFrom) - Date.now() - NOTICE_MS) < 60_000, "the notice, with the day it would begin");
  assert.equal(kept().from, undefined, "sent isn't seen");

  const now = Date.now();
  host.ipc(id, "recordings:seen");
  await until(() => kept().from, "it counted");
  assert.ok(Math.abs(Date.parse(kept().from) - now - NOTICE_MS) < 60_000, "30 days from then");
  const from = kept().from;
  await sleep(50);
  host.ipc(id, "recordings:seen");
  await sleep(200);
  assert.equal(kept().from, from, "once");
  assert.ok(!win.sent.some((m) => m.channel === "morse:replay" && m.payload.on), "and nothing is recorded before the day");
  const n = win.sent.filter((m) => m.channel === "settings:state").length;
  host.ipc(id, "settings:ready");
  await until(() => win.sent.filter((m) => m.channel === "settings:state").length > n, "its settings again");
  assert.equal(said().recordingsFrom, undefined, "told");
});

// ---- the page ------------------------------------------------------------------
const UI = path.join(import.meta.dirname, "../../app/ui");
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
let pw = null;
try { pw = createRequire(import.meta.url)("playwright"); } catch {}

function bridge() {
  if (window.top !== window) return;
  const ls = {};
  window.__sent = [];
  window.__focus = true;
  document.hasFocus = () => window.__focus;
  window.morse = {
    platform: "darwin",
    on(c, f) { (ls[c] ||= []).push(f); return () => { ls[c] = ls[c].filter((x) => x !== f); }; },
    send(c, p) { window.__sent.push([c, p]); },
    invoke(c, p) { window.__sent.push([c, p]); return Promise.resolve(c === "settings:set" ? p : {}); },
  };
  window.__emit = (c, p) => (ls[c] || []).forEach((f) => f(p));
}

test("the page: seen once the whole notice was in front of the person for 3 seconds; the switch beside it works", { timeout: 90_000 }, async (t) => {
  if (!pw) return t.skip("playwright not available");
  const browser = await pw.chromium.launch({ timeout: 15_000 });
  try {
    const p = await (await browser.newContext({ viewport: { width: 720, height: 600 } })).newPage();
    await p.route("**/*", (r) => {
      const name = new URL(r.request().url()).pathname.slice(1);
      return TYPES[path.extname(name)] ? r.fulfill({ contentType: TYPES[path.extname(name)], headers: { "content-security-policy": cspFor(`/${name}`) }, body: readFileSync(path.join(UI, name)) }) : r.fulfill({ status: 404, body: "" });
    });
    await p.addInitScript(bridge);
    await p.goto("http://morse.test/settings.html?theme=light&page=settings");
    await p.waitForFunction(() => window.__sent.some(([c]) => c === "settings:ready"));
    const emit = (c, x) => p.evaluate(([a, b]) => window.__emit(a, b), [c, x]);
    const seen = () => p.evaluate(() => window.__sent.filter(([c]) => c === "recordings:seen").length);
    const focus = (on) => p.evaluate((v) => { window.__focus = v; window.dispatchEvent(new Event(v ? "focus" : "blur")); }, on);
    const notice = p.locator('[data-morse="recordings-notice"]');

    await emit("settings:state", { loginSet: true });
    await sleep(3500);
    assert.deepEqual([await notice.count(), await seen()], [0, 0], "nobody to tell: no notice");

    await focus(false); // behind another window
    await emit("settings:state", { loginSet: true, recordingsFrom: "2027-01-21T12:00:00.000Z" });
    await notice.waitFor();
    await sleep(3500);
    assert.equal(await seen(), 0, "the window isn't the one the person is in");
    await focus(true);
    await sleep(1500);
    await focus(false); // gone again before they could read it
    await sleep(2500);
    assert.equal(await seen(), 0);
    await focus(true);
    await p.waitForFunction(() => window.__sent.some(([c]) => c === "recordings:seen"), null, { timeout: 6000 });
    await sleep(3500);
    assert.equal(await seen(), 1, "once");

    await emit("settings:state", { loginSet: true }); // the shell has counted it
    assert.match(await notice.innerText(), /From Jan 21, Morse records its own windows[\s\S]*words are hidden/, "it stays while the window is open");
    await notice.getByRole("switch", { name: "Share usage and crash reports" }).click();
    await notice.getByText("Morse won’t record its own windows").waitFor();
    assert.deepEqual(await p.evaluate(() => window.__sent.filter(([c]) => c === "settings:set")), [["settings:set", { telemetry: false }]]);
  } finally { await browser.close(); }
});
