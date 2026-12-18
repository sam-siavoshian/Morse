import test from "node:test";
import assert from "node:assert/strict";
import { validateSystemPart, computeTileBounds, parseAccelerator, attach as attachSystem } from "../../src/adapters/system/index.js";
import { stripAnsi, rewriteChunk, attach as attachPty } from "../../src/adapters/pty/index.js";
import { validatePart, adapterForPart } from "../../src/mods/schema.js";

test("Phase 2: system part validation, tiling math, and accelerator parsing", () => {
  assert.equal(validateSystemPart({ trigger: "hotkey", accelerator: "Cmd+Shift+K" }).ok, true);
  assert.equal(validateSystemPart({ trigger: "hotkey" }).ok, false);
  assert.equal(validateSystemPart({ action: "window.tile" }).ok, true);
  assert.equal(validatePart({ kind: "system", trigger: "clipboard" }).adapter, "system");
  assert.equal(adapterForPart({ kind: "system", trigger: "clipboard" }), "system");

  assert.deepEqual(computeTileBounds({ x: 0, y: 0, width: 1440, height: 900 }, "left"), { x: 0, y: 0, width: 720, height: 900 });
  assert.deepEqual(computeTileBounds({ x: 0, y: 0, width: 1440, height: 900 }, "right"), { x: 720, y: 0, width: 720, height: 900 });
  assert.deepEqual(parseAccelerator("Cmd+Shift+K"), { modifiers: ["meta", "shift"], key: "k" });
});

test("Phase 2: system adapter moves/tiles windows and reverts to original bounds", async () => {
  const calls = [];
  const sess = await attachSystem(
    { id: "notes", pid: 42, platform: "darwin" },
    {
      platform: "darwin",
      helperBin: "/fake/morse-system-mac",
      run: async (bin, args) => {
        calls.push([bin, ...args]);
        if (args[0] === "--windows") {
          return JSON.stringify({ ok: true, windows: [{ id: 101, pid: 42, owner: "Notes", bounds: { x: 50, y: 60, width: 500, height: 400 } }] });
        }
        return JSON.stringify({ ok: true });
      },
    },
  );
  const res = await sess.apply({ kind: "system", action: "window.tile", tile: "left", screen: { x: 0, y: 0, width: 1440, height: 900 } });
  assert.deepEqual(res.bounds, { x: 0, y: 0, width: 720, height: 900 });
  assert.ok(calls.some((c) => c[1] === "--set-window" && c[2] === "42" && c[5] === "720"));
  await sess.revert(res.handle);
  assert.ok(calls.some((c) => c[1] === "--set-window" && c[2] === "42" && c[3] === "50" && c[5] === "500"));
  await sess.detach();
});

test("Phase 2: PTY adapter strips ANSI, rewrites output, fires regex triggers, and reverts", async () => {
  assert.equal(stripAnsi("\x1b[32mhello\x1b[0m world"), "hello world");
  assert.equal(rewriteChunk("ERROR: disk", [{ re: /ERROR/g, replace: "WARN" }]), "WARN: disk");
  assert.equal(adapterForPart({ kind: "pty", match: "READY" }), "pty");

  const sess = await attachPty();
  const outputs = [];
  const matches = [];
  sess.on("output", (e) => outputs.push(e.text));
  sess.on("match", (e) => matches.push(e.text));
  const res = await sess.apply({
    kind: "pty",
    command: process.execPath,
    args: ["-e", "console.log('\\x1b[31mBUILD_OK\\x1b[0m')"],
    match: "BUILD_OK",
    replace: "DEPLOY_OK",
  });
  for (let i = 0; i < 40 && !outputs.length; i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(outputs.some((l) => l.includes("DEPLOY_OK")));
  await sess.revert(res.handle);
  await sess.detach();
});
