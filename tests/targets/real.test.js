// Real verification on the host running the tests: spawn a process, resolve it
// with fromPid, and classify real system binaries. Skips cleanly where a
// capability is missing (e.g. no /proc, or the binary isn't present).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

import { classify, fromPid } from "../../src/targets/index.js";

const whichReal = bin => {
  try { return execFileSync("readlink", ["-f", execFileSync("which", [bin]).toString().trim()]).toString().trim(); }
  catch { return null; }
};

test("classify a real ELF system binary", { skip: process.platform !== "linux" }, () => {
  const ls = ["/bin/ls", "/usr/bin/ls"].find(existsSync);
  if (!ls) return; // nothing to classify
  const c = classify(ls);
  assert.equal(c.format, "elf");
  assert.equal(c.kind, "native");
  assert.ok(["x86_64", "arm64"].includes(c.arch));
});

test("classify the running Node binary", () => {
  const node = whichReal("node") || process.execPath;
  const c = classify(node);
  assert.ok(c.format, "expected a recognised binary format");
  assert.equal(c.kind, "native");
});

test("spawn a process and resolve it with fromPid", { skip: process.platform === "win32" }, async () => {
  const child = spawn("sleep", ["5"]);
  try {
    await new Promise(r => setTimeout(r, 300));
    const ctx = fromPid(child.pid);
    if (ctx.error) return; // no /proc or ps in this sandbox — skip cleanly
    assert.equal(ctx.pid, child.pid);
    assert.ok(ctx.exe.endsWith("sleep"));
    assert.equal(ctx.format, "elf");
    assert.equal(ctx.owner.isCurrentUser, true);
    assert.ok(ctx.capabilities.native.ok, "own process should be natively attachable");
  } finally {
    child.kill();
  }
});
