// Morse is killed while a view of its is in a real Mac app: the app goes on,
// and nothing of Morse's is left in its window. Frida frees the script's
// functions then, so none may be in the app's hands any more: not as what a
// button does, not in the main thread's queue, not on its stack. Up to 2.1.26
// each of these took the app down.
// Skips without Frida, a compiler, or leave to attach.

import "../helpers/home.js";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadFrida } from "../../src/adapters/native/session.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ENTITLED = '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>com.apple.security.get-task-allow</key><true/></dict></plist>';

let dir, exe;
after(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });
function build() {
  if (exe) return exe;
  dir = mkdtempSync(path.join(os.tmpdir(), "morse-press-"));
  const out = path.join(dir, "press"), plist = path.join(dir, "e.plist");
  execFileSync("cc", ["-fobjc-arc", "-framework", "AppKit", "-Wl,-export_dynamic", "-o", out, path.join(HERE, "fixtures", "appkit-press.m")], { stdio: "ignore" });
  // As Morse signs its own copy of an app (src/targets/shadow.js).
  writeFileSync(plist, ENTITLED);
  execFileSync("codesign", ["--force", "--sign", "-", "--entitlements", plist, out], { stdio: "ignore" });
  return (exe = out);
}
function start(cmd, args) {
  const p = spawn(cmd, args, { stdio: ["pipe", "pipe", "inherit"] }), o = { pid: p.pid, out: "", ended: null };
  p.stdout.on("data", (d) => { o.out += d; });
  p.stdin.on("error", () => {});
  p.on("error", (e) => { o.ended = e.message; });
  p.on("exit", (code, signal) => { o.ended = signal || `exit ${code}`; });
  o.tell = (line) => { if (!o.ended) p.stdin.write(line + "\n"); };
  o.kill = () => { if (!o.ended && p.pid > 1) p.kill("SIGKILL"); };
  o.says = async (re, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end && !o.ended && !re.test(o.out); ) await sleep(20); return re.test(o.out); };
  return o;
}
const call = (name) => `new NativeFunction(Module.findGlobalExportByName("${name}"), "void", [])();`;

function killed(name, does, scene, { quits = false, at = "toolbar" } = {}) {
  test(`native view, Morse killed: ${name}`, { timeout: 90000 }, async (t) => {
    if (process.platform !== "darwin") return t.skip("AppKit");
    if (!(await loadFrida({ install: false }))) return t.skip("frida not installed");
    try { build(); } catch { return t.skip("no compiler"); }
    const app = start(exe, []);
    let morse;
    const others = [], another = () => { const m = start(process.execPath, [path.join(HERE, "helpers", "native-unload-child.mjs"), String(app.pid), does, at]); others.push(m); return m; };
    const now = (what) => `${what}: ${app.ended || "the app runs"}, it said ${app.out.trim().replace(/\n/g, ", ")}`;
    try {
      assert.ok(await app.says(/READY/), now("the test app didn't start"));
      morse = another();
      assert.ok(await morse.says(/APPLIED|SKIP/), `Morse didn't put its button in: ${morse.ended}`);
      if (/SKIP/.test(morse.out)) return t.skip(morse.out.trim());
      await scene(app, morse, now, another);
      if (quits) return;
      app.tell("press");
      assert.ok(await app.says(/NO BUTTON/, 5000), now("the button isn't gone"));
      app.tell("look");
      assert.ok(await app.says(/VIEWS 1\n/, 5000), now("the row isn't as it was"));
    } finally { app.kill(); morse?.kill(); for (const m of others) m.kill(); }
  });
}

killed("nothing is running", "", async (app, morse, now) => {
  app.tell("press");
  assert.ok(await app.says(/PRESS/), now("no button"));
  morse.kill();
  await sleep(1000);
});
killed("the view is in the title bar", "", async (app, morse, now) => {
  app.tell("press");
  app.tell("look");
  assert.ok(await app.says(/PRESS[^]*VIEWS 2\n/), now("no button"));
  morse.kill();
  await sleep(1000);
}, { at: "title bar" });
killed("a press is running", "var end = Date.now() + 800; while (Date.now() < end) {}", async (app, morse) => {
  app.tell("press");
  await sleep(200);
  morse.kill();
  await sleep(1800);
});
killed("a press comes in just then, and its answer is due when the main thread is busy", call("press_slow"), async (app, morse, now) => {
  app.tell("race");
  assert.ok(await app.says(/ARMED/), now("not ready"));
  morse.kill();
  assert.ok(await app.says(/PRESS/, 8000), now("the press didn't come in"));
  await sleep(3000);
});
killed("a press comes in just then and opens a dialog", call("press_dialog"), async (app, morse, now) => {
  app.tell("race");
  assert.ok(await app.says(/ARMED/), now("not ready"));
  morse.kill();
  assert.ok(await app.says(/PRESS/, 8000), now("the press didn't come in"));
  await sleep(1000);
  app.tell("close"); // the dialog, if the press still opened one
  await sleep(800);
});
killed("a dialog of a press is open", call("press_dialog"), async (app, morse, now) => {
  app.tell("press");
  assert.ok(await app.says(/DIALOG/), now("no dialog"));
  morse.kill();
  await sleep(1000);
  app.tell("close");
  assert.ok(await app.says(/CLOSED/, 5000), now("the dialog didn't close"));
  await sleep(800);
});
// Morse waits for the app only so long: with no limit, Undo and quitting hung until the dialog was closed.
for (const [what, line] of [["Undo", "undo"], ["quitting Morse", "leave"]]) killed(`a dialog of a press is open for 10 s and more, and ${what} doesn't wait for it`, call("press_dialog"), async (app, morse, now) => {
  app.tell("press");
  assert.ok(await app.says(/DIALOG/), now("no dialog"));
  const open = Date.now();
  morse.tell(line);
  const left = await morse.says(/LEFT/, 18000);
  await sleep(Math.max(0, open + 10500 - Date.now()));
  assert.doesNotMatch(app.out, /CLOSED/, "it was open all the time");
  app.tell("close");
  assert.ok(await app.says(/CLOSED/, 5000), now("the dialog didn't close"));
  assert.ok(left, "Morse hangs for as long as the dialog is open");
  await sleep(2500);
  morse.kill();
  await sleep(1000);
});
killed("the view was still to be put in", "", async (app, morse, now) => {
  app.tell("block 3");
  assert.ok(await app.says(/BLOCKED/), now("not busy"));
  morse.tell("another");
  await sleep(600);
  morse.kill();
  assert.ok(await app.says(/FREE/, 8000), now("still busy"));
  await sleep(1000);
});
killed("the app can still quit, while the end waits for its main thread", "", async (app, morse, now) => {
  app.tell("block 2");
  assert.ok(await app.says(/BLOCKED/), now("not busy"));
  app.tell("exit");
  await sleep(200);
  morse.kill();
  assert.ok(await app.says(/FREE/, 8000), now("still busy"));
  for (let i = 0; i < 150 && !app.ended; i++) await sleep(20);
  assert.equal(app.ended, "exit 0", now("it hangs"));
}, { quits: true });
killed("the main thread was busy for longer than Morse waits, first with Morse there", "", async (app, morse, now) => {
  app.tell("block 8");
  assert.ok(await app.says(/BLOCKED/), now("not busy"));
  morse.tell("late");
  assert.ok(await app.says(/FREE/, 12000), now("still busy"));
  app.tell("look");
  assert.ok(await app.says(/VIEWS 2\n/, 5000), now("it didn't go on"));
  morse.kill();
  await sleep(1000);
});
// Two of Frida in the app at once: it dies when the second goes (src/adapters/native/apart.js).
for (const wait of [0, 300]) killed(`the main thread hangs, and Morse is back after ${wait} ms`, "", async (app, morse, now, another) => {
  app.tell("block 4");
  assert.ok(await app.says(/BLOCKED/), now("not busy"));
  await sleep(200);
  morse.kill();
  await sleep(wait);
  const next = another();
  assert.ok(await next.says(/APPLIED/), `Morse didn't come back: ${next.ended} ${next.out}`);
  app.tell("look");
  assert.ok(await app.says(/VIEWS 2\n/, 5000), now("not one button"));
  next.kill();
  await sleep(1500);
});
killed("Morse itself left the app and came back at once, while the main thread hung", "", async (app, morse, now) => {
  app.tell("block 4");
  assert.ok(await app.says(/BLOCKED/), now("not busy"));
  morse.tell("again");
  assert.ok(await morse.says(/AGAIN/, 25000), `Morse didn't come back: ${morse.ended}`);
  app.tell("look");
  assert.ok(await app.says(/VIEWS 2\n/, 5000), now("not one button"));
  morse.kill();
  await sleep(1500);
});
