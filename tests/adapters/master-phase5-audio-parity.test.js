import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { availability, makeSpawnTap } from "../../src/audio/tap.js";
import { EventEmitter } from "node:events";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

test("Phase 5: Windows WASAPI Process Loopback and Linux PipeWire helpers exist and integrate with tap.js", async () => {
  assert.ok(existsSync(path.join(ROOT, "native/morse-media-win/main.cpp")));
  assert.ok(existsSync(path.join(ROOT, "native/morse-media-linux/main.c")));
  assert.ok(existsSync(path.join(ROOT, "native/morse-vmic-mac/MorseVirtualMic.c")));
  assert.ok(existsSync(path.join(ROOT, "native/morse-vmic-mac/Info.plist")));

  // Windows availability when helper binary exists & answers --check
  const winAvail = await availability({
    platform: "win32",
    winBin: path.join(ROOT, "native/morse-media-win/main.cpp"), // existsSync true in test
    run: async () => ({ stdout: JSON.stringify({ ok: true, wasapiLoopback: true }) }),
  });
  assert.equal(winAvail.ok, true);
  assert.equal(winAvail.backend, "wasapi-loopback");

  // Windows spawnTap passes --pid to helper binary
  const spawned = [];
  const spawnTap = makeSpawnTap({
    platform: "win32",
    bin: "morse-media-win.exe",
    start: (cmd, args) => {
      spawned.push([cmd, ...args]);
      return Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: { end: () => {} }, kill: () => {} });
    },
  });
  const tap = spawnTap([9001]);
  assert.deepEqual(spawned[0], ["morse-media-win.exe", "--pid", "9001"]);
  tap.stop();
});
