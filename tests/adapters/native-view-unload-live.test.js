// Morse is killed while a view of its is in a real Mac app: the app goes on,
// and nothing of Morse's is left in its window. Frida frees the script's
// functions then, and up to 2.1.26 the next press of the button ran one of
// them and took the app down. Skips without Frida, a compiler, or leave to attach.

import "../helpers/home.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadFrida } from "../../src/adapters/native/session.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ENTITLED = '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>com.apple.security.get-task-allow</key><true/></dict></plist>';

function start(cmd, args) {
  const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "inherit"] }), o = { pid: p.pid, out: "", ended: null };
  p.stdout.on("data", (d) => { o.out += d; });
  p.on("error", (e) => { o.ended = e.message; });
  p.on("exit", (code, signal) => { o.ended = signal || `exit ${code}`; });
  o.signal = (s) => { if (!o.ended && p.pid > 1) p.kill(s); };
  o.says = async (re, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end && !o.ended && !re.test(o.out); ) await sleep(20); return re.test(o.out); };
  return o;
}

for (const [when, ms] of [["and nothing is running", 0], ["while a press is running", 800]]) {
  test(`native view: Morse is killed ${when}: the app goes on, without the view`, { timeout: 60000 }, async (t) => {
    if (process.platform !== "darwin") return t.skip("AppKit");
    if (!(await loadFrida({ install: false }))) return t.skip("frida not installed");
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morse-press-")), exe = path.join(dir, "press"), plist = path.join(dir, "e.plist");
    let app, morse;
    try {
      try { execFileSync("cc", ["-fobjc-arc", "-framework", "AppKit", "-o", exe, path.join(HERE, "fixtures", "appkit-press.m")], { stdio: "ignore" }); } catch { return t.skip("no compiler"); }
      // As Morse signs its own copy of an app (src/targets/shadow.js).
      await fs.writeFile(plist, ENTITLED);
      execFileSync("codesign", ["--force", "--sign", "-", "--entitlements", plist, exe], { stdio: "ignore" });
      app = start(exe, []);
      assert.ok(await app.says(/READY/), `the test app started: ${app.ended}`);
      morse = start(process.execPath, [path.join(HERE, "helpers", "native-unload-child.mjs"), String(app.pid), String(ms)]);
      assert.ok(await morse.says(/APPLIED|SKIP/), `Morse put its button in: ${morse.ended}`);
      if (/SKIP/.test(morse.out)) return t.skip(morse.out.trim());
      app.signal("SIGUSR1");
      if (!ms) assert.ok(await app.says(/PRESSED/), "the button works");
      else await sleep(200);
      morse.signal("SIGKILL");
      await sleep(1000 + ms);
      app.signal("SIGUSR1");
      assert.ok(await app.says(/NO BUTTON/, 5000), `the button is gone and the app runs: ${app.ended || "running"}, ${app.out}`);
      app.signal("SIGUSR2");
      assert.ok(await app.says(/VIEWS 1\n/, 5000), app.out);
    } finally {
      app?.signal("SIGKILL"); morse?.signal("SIGKILL");
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
}
