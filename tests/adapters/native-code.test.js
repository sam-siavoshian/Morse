// The native path end to end on a program nobody told Morse about: compile the
// tally fixture, strip it, and — through the agent's own tool handlers — find
// the function behind its "price" command from the string it prints, read it,
// find the function it calls to compute the price, map that into the running
// process, call it, observe it, change what it returns and revert.
//
// Runs once on Morse's quick index (needs only Frida and a C compiler) and once
// on REA with its decompiler when one is set up (GHIDRA_INSTALL_DIR etc.;
// `morse doctor` reports it). Uses the adapter's spawn path, as the other live
// native test does.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadFrida } from "../../src/adapters/native/session.js";
import { ensureRea, localReaScript } from "../../src/rea/provision.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHILD = path.join(HERE, "helpers", "native-code-child.mjs");
const SRC = path.join(HERE, "fixtures", "tally.c");

function haveCC() { try { execFileSync("cc", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } }

async function build() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morse-tally-"));
  const exe = path.join(dir, "tally");
  execFileSync("cc", ["-O2", "-o", exe, SRC]);
  execFileSync("strip", process.platform === "darwin" ? [exe] : ["-s", exe]);
  return { dir, exe };
}

function runChild(exe, engine, timeout) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [CHILD, exe, engine], { timeout, maxBuffer: 8 << 20 }, (err, stdout, stderr) => {
      const line = String(stdout).split("\n").find(l => l.startsWith("RESULT "));
      if (!line) return reject(Object.assign(err || new Error("no result"), { stdout, stderr }));
      resolve(JSON.parse(line.slice(7)));
    });
  });
}

function check(r) {
  assert.ok(!r.error, "child error: " + r.error);
  assert.equal(r.before, "price: 900", "the program's own behaviour");
  assert.equal(r.found.length, 1, "one function prints the price");
  assert.equal(r.found[0].why.string, "price: %d\n");
  assert.ok(r.resolved.target.kind === "offset" && /^0x[0-9a-f]+$/.test(r.resolved.offset), "resolved to a module offset");
  assert.equal(BigInt(r.resolved.runtime) - BigInt(r.resolved.base), BigInt(r.resolved.offset), "runtime = base + offset");
  assert.equal(r.called, 750, "native_call ran the discount: 1000 − 25%");
  assert.deepEqual(r.observed.filter(Boolean), [{ cents: 2000, percent: 10 }, { ret: 1800 }], "the observe hook saw the command's call");
  assert.equal(r.triggerPending, true, "a `when` call waits for its trigger");
  assert.deepEqual(r.triggered.filter(Boolean), [{ call: "result", value: 250, n: 1 }], "and ran on the thread that entered the command");
  assert.equal(r.changed, "price: 1000", "the replace part changed the behaviour");
  assert.equal(r.restored, "price: 900", "revert restored it");
  assert.equal(r.words, "words: 3", "the rest of the program is untouched");
}

test("native code path on a stripped program: quick index → resolve → call / observe / replace → revert", async t => {
  if (!(await loadFrida({ install: false }))) return t.skip("frida not installed");
  if (!haveCC()) return t.skip("no C compiler");
  if (process.platform === "win32") return t.skip("the test program is built with cc and strip, as on Linux and macOS");
  const { dir, exe } = await build();
  try {
    const r = await runChild(exe, "quick", 90000);
    if (r.skip) return t.skip(r.skip);
    check(r);
    assert.equal(r.callees.find(c => !c.thunk).address, r.resolved.offset, "the callee in a PIE is at its own offset");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("native code path with REA's decompiler: pseudocode of the function, then the same changes", async t => {
  if (!(await loadFrida({ install: false }))) return t.skip("frida not installed");
  if (!haveCC()) return t.skip("no C compiler");
  if (!localReaScript()) return t.skip("rea-agents is not installed");
  const rea = await ensureRea({ timeoutMs: 60000 });
  if (!rea.engines?.length) return t.skip("no decompiler is set up for REA (see `morse doctor`)");
  if (process.platform === "win32") return t.skip("the test program is built with cc and strip, as on Linux and macOS");
  const { dir, exe } = await build();
  try {
    const r = await runChild(exe, "rea", 600000);
    if (r.skip) return t.skip(r.skip);
    check(r);
    assert.match(r.pseudocode, /\/\s*100/, "the decompiled function shows the percentage arithmetic");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
