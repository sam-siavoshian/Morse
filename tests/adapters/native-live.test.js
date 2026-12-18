// Live native-adapter test: compile a stripped C program, then (in a child
// process, because Frida keeps the event loop alive) run the adapter cycle
// probe → inspect → observe → replace → revert → detach and assert behaviour
// changed and returned to normal.
//
// Skips cleanly when a capability is missing: no Frida, no C compiler, or no
// usable Frida session here. Uses the adapter's spawn path (the same
// Interceptor hooking as attach) because attaching to an already-running
// process times out in some containers' ptrace setups. The attach-to-running
// path itself is therefore not exercised here.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadFrida } from "../../src/adapters/native/session.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHILD = path.join(HERE, "helpers", "native-live-child.mjs");
const C_SRC = `#include <stdio.h>
#include <unistd.h>
__attribute__((noinline)) int compute_total(int base, int qty){volatile int b=base,q=qty;return b*q;}
int main(void){setvbuf(stdout,NULL,_IONBF,0);int t=0;while(1){int q=(t%5)+1;printf("[t] qty=%d total=$%d\\n",q,compute_total(19,q));t++;usleep(120000);}}`;

function haveCC() { try { execFileSync("cc", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } }

test("native adapter: observe → replace → revert on a stripped process", async t => {
  if (!(await loadFrida({ install: false }))) return t.skip("frida not installed");
  if (!haveCC()) return t.skip("no C compiler");
  // The signature below is compute_total's x86-64 bytes, and the checks read an ELF header.
  if (process.platform !== "linux" || process.arch !== "x64") return t.skip("an x86-64 Linux test program (tests/platform covers attach on macOS)");

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morse-native-"));
  const src = path.join(dir, "t.c"), exe = path.join(dir, "t");
  try {
    await fs.writeFile(src, C_SRC);
    execFileSync("cc", ["-O1", "-o", exe, src]);
    execFileSync("strip", [exe]);

    const { stdout } = await new Promise((resolve, reject) => {
      execFile("node", [CHILD, exe], { timeout: 45000 }, (err, stdout, stderr) => err && !stdout ? reject(Object.assign(err, { stderr })) : resolve({ stdout }));
    });
    const line = stdout.split("\n").find(l => l.startsWith("RESULT "));
    assert.ok(line, "child reported a result\n" + stdout);
    const r = JSON.parse(line.slice("RESULT ".length));
    if (r.skip) return t.skip(r.skip);
    assert.ok(!r.error, "child error: " + r.error);
    assert.ok(r.modules > 0, "inspect listed modules");
    assert.equal(r.magic, "7f454c46", "inspect read returned the module's ELF header");
    assert.ok(r.observed > 0, "observe hook on a signature (IDA-style wildcard) fired");
    assert.equal(r.observeStopped, true, "revert stopped the observe hook");
    assert.equal(r.exportFired, true, "export targets resolve, globally and by module");
    assert.match(r.missingExport || "", /export not found/, "a missing export is a clear error");
    assert.equal(r.advFired, true, "advanced instrumentation script ran (emitted taps)");
    assert.equal(r.advStopped, true, "advanced cleanup stopped it on revert");
    assert.equal(r.discounted, true, "replace changed behaviour (qty=3 → $45)");
    assert.equal(r.restored, true, "revert restored $57");
    assert.equal(r.detachedEvents, 1, "detached fires exactly once, even on a second detach()");
    assert.equal(r.spawnedEnded, true, "a process the adapter spawned is ended on detach");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
