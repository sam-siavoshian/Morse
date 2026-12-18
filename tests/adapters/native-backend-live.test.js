// Live proof of the native backend channel: compile a small C program, start the
// real Morse Backend (process mode) with a tiny feature that stores and returns
// data, attach the native adapter to the program (spawn path — attaching to a
// running pid is blocked in some containers' ptrace setups, so this exercises
// spawn, as the other native live tests do), apply a native part whose injected
// code calls morse.backend(feature) to POST then GET the data (JSON and binary),
// assert it round-tripped, then revert and assert the channel is gone.
//
// The cycle runs in a child process (native-backend-child.mjs) because Frida
// keeps the event loop alive. Skips cleanly when Frida, a C compiler, or a
// usable Frida session is missing — the same conditions as native-live.test.js.
//
// This test sets its own MORSE_HOME via tests/helpers/home.js (imported first),
// so the real ~/.morse is never touched.

import { home } from "../helpers/home.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadFrida } from "../../src/adapters/native/session.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHILD = path.join(HERE, "helpers", "native-backend-child.mjs");
// A program that just stays alive (the adapter spawns it and we instrument it).
const C_SRC = `#include <unistd.h>
int main(void){ for(;;){ usleep(120000); } return 0; }`;

function haveCC() { try { execFileSync("cc", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } }

test("native adapter: injected code reaches the Morse Backend, and revert takes the channel away", async (t) => {
  if (!(await loadFrida({ install: false }))) return t.skip("frida not installed");
  if (!haveCC()) return t.skip("no C compiler");

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morse-native-backend-"));
  const src = path.join(dir, "t.c"), exe = path.join(dir, "t");
  try {
    await fs.writeFile(src, C_SRC);
    execFileSync("cc", ["-O1", "-o", exe, src]);

    // SIGKILL on timeout: a node process hosting Frida can outlive SIGTERM, and
    // then this test would hang until the file's own limit.
    const { stdout, killed } = await new Promise((resolve, reject) => {
      execFile("node", [CHILD, exe], { timeout: 90000, killSignal: "SIGKILL", env: { ...process.env, MORSE_HOME: home } },
        (err, stdout, stderr) => (err?.killed && !stdout ? resolve({ stdout: "", killed: true }) : err && !stdout ? reject(Object.assign(err, { stderr })) : resolve({ stdout })));
    });
    // Seen on GitHub's macOS runners: Frida can't instrument any process as the
    // runner user there, and an attempt can hang instead of failing.
    if (killed && process.platform === "darwin") return t.skip("Frida didn't finish instrumenting the program within 90s on this Mac");
    assert.ok(!killed, "the child finished within 90s");
    const line = stdout.split("\n").find((l) => l.startsWith("RESULT "));
    assert.ok(line, "child reported a result\n" + stdout);
    const r = JSON.parse(line.slice("RESULT ".length));
    if (r.skip) return t.skip(r.skip);
    assert.ok(!r.error, "child error: " + r.error);

    assert.equal(r.wrote, true, "injected code POSTed to the backend (200, stored)");
    assert.equal(r.read, true, "injected code GET read its own value back through the channel");
    assert.equal(r.storedForReal, true, "the data really reached the backend (read back host-side)");
    assert.equal(r.blobRoundTrip, true, "a binary body round-tripped as raw bytes both ways");
    assert.equal(r.ungrantedRefused, true, "a feature the mod did not declare is refused");
    assert.equal(r.channelGoneAfterRevert, true, "after revert, the channel is gone (calls refused)");
    assert.equal(r.noInjectedErrors, true, "no errors reported from inside the target");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
