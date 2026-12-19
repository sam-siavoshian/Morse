// Morse as an app Morse can change (src/targets/self.js): one fixed target,
// what can change it and what can't, and how its own processes are told apart.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import { SELF_ID, SELF_KIND, isMorseItself, isMorseProcess, isSelfTarget, selfCapabilities, selfTarget } from "../../src/targets/self.js";

const withEnv = async (vars, fn) => {
  const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) { if (v == null) delete process.env[k]; else process.env[k] = v; }
  try { return await fn(); } finally { for (const [k, v] of Object.entries(old)) { if (v == null) delete process.env[k]; else process.env[k] = v; } }
};

test("Morse's target: always the same id, kind morse, this process's pid without a host", async () => {
  await withEnv({ MORSE_HOST_PID: null, MORSE_HOST_EXE: null, MORSE_NODE_LAUNCHER: null }, () => {
    const t = selfTarget({ version: "2.1.0" });
    assert.equal(t.id, SELF_ID);
    assert.equal(t.kind, SELF_KIND);
    assert.equal(t.name, "Morse");
    assert.equal(t.pid, process.pid);
    assert.deepEqual(t.pids, [process.pid]);
    assert.equal(t.exe, process.execPath);
    assert.equal(t.version, "2.1.0");
    assert.equal(t.window, null);
    assert.ok(isSelfTarget(t));
    assert.equal(selfTarget().version, null);
  });
});

test("with the native host, Morse's pid is the host's (it draws the windows) and both pids are Morse's", async () => {
  await withEnv({ MORSE_HOST_PID: "77", MORSE_HOST_EXE: "/Applications/Morse.app/Contents/MacOS/Morse" }, () => {
    const t = selfTarget();
    assert.equal(t.pid, 77);
    assert.deepEqual(t.pids, [77, process.pid]);
    assert.equal(t.exe, "/Applications/Morse.app/Contents/MacOS/Morse");
    if (process.platform === "darwin") assert.equal(t.bundle, "/Applications/Morse.app");
    assert.ok(isMorseProcess({ pid: 77 }));
    assert.ok(isMorseProcess({ pid: process.pid }));
    assert.ok(!isMorseProcess({ pid: 78 }));
  });
  // A host pid that isn't a positive whole number is ignored.
  for (const bad of ["0", "-3", "abc", "1.5", ""]) {
    await withEnv({ MORSE_HOST_PID: bad }, () => assert.equal(selfTarget().pid, process.pid, bad));
  }
});

test("isSelfTarget wants both the id and the kind: an app named morse is not Morse", () => {
  assert.ok(isSelfTarget({ id: "morse", kind: "morse" }));
  for (const t of [null, undefined, "morse", { id: "morse" }, { kind: "morse" }, { id: "morse", kind: "electron" }, { id: "app:morse", kind: "morse" }]) {
    assert.equal(isSelfTarget(t), false, JSON.stringify(t));
  }
});

test("what can change Morse: self, ui overlays and os; never web or native into its processes", () => {
  for (const platform of ["darwin", "win32", "linux"]) {
    const c = selfCapabilities(platform);
    assert.equal(c.self.ok, true);
    assert.equal(c.ui.ok, true);
    assert.equal(c.os.ok, true);
    assert.equal(c.web.ok, false);
    assert.equal(c.native.ok, false);
    assert.match(c.native.reason, /keys and your OKs/);
    assert.match(c.ui.reason, /never reads or presses/);
  }
});

test("isMorseItself: only in the built app, the executable itself or one inside its bundle or folder", () => {
  const exe = "/Applications/Morse.app/Contents/MacOS/Morse";
  assert.equal(isMorseItself(exe, exe, true, ""), true);
  assert.equal(isMorseItself("/Applications/Morse.app/Contents/Frameworks/Helper.app/Contents/MacOS/Helper", exe, true, ""), true);
  assert.equal(isMorseItself("/Applications/Slack.app/Contents/MacOS/Slack", exe, true, ""), false);
  // Not packaged (development): nothing counts, so a dev's own node isn't "Morse".
  assert.equal(isMorseItself(exe, exe, false, ""), false);
  assert.equal(isMorseItself(null, exe, true, ""), false);
  // The host's own path counts too.
  const node = path.join("/opt", "morse-node", "bin", "node");
  assert.equal(isMorseItself("/Applications/Morse.app/Contents/MacOS/Morse", node, true, exe), true);
  // A sibling folder with a shared prefix is not inside.
  assert.equal(isMorseItself("/opt/morse-node-evil/bin/x", node, true, ""), false);
});
