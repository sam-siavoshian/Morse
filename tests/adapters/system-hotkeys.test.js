import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { acceleratorToNative, attach as attachSystem } from "../../src/adapters/system/index.js";

test("Phase 6: acceleratorToNative maps human shortcuts to real macOS, Windows, and Linux keycodes", () => {
  const mac = acceleratorToNative("Cmd+Shift+K", "darwin");
  assert.equal(mac.keyCode, 40); // kVK_ANSI_K
  assert.equal(mac.modMask, 0x120000); // Command | Shift

  const win = acceleratorToNative("Ctrl+Alt+F5", "win32");
  assert.equal(win.keyCode, 0x74); // VK_F5
  assert.equal(win.modMask, 0x0003); // MOD_ALT | MOD_CONTROL

  const lin = acceleratorToNative("Ctrl+Space", "linux");
  assert.equal(lin.keyCode, 0x20);
  assert.equal(lin.modMask, 0x04);
});

test("Phase 6: system adapter passes real mapped CGKeyCode and modMask to macOS helper", async () => {
  const spawned = [];
  const sess = await attachSystem({ pid: 100, platform: "darwin" }, {
    platform: "darwin",
    helperBin: "/fake/morse-system",
    spawn: (bin, args) => {
      spawned.push([bin, ...args]);
      return Object.assign(new EventEmitter(), { stdout: new EventEmitter(), kill: () => {} });
    },
  });
  const res = await sess.apply({ kind: "system", trigger: "hotkey", accelerator: "Cmd+Shift+K" });
  assert.equal(res.keyCode, 40);
  assert.equal(res.modMask, 0x120000);
  assert.deepEqual(spawned[0], ["/fake/morse-system", "--hotkey", "40", String(0x120000)]);
  await sess.detach();
});
