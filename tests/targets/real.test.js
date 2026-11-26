// The real host, on the machine running the tests: real ps, /proc and binaries.
// Each test says why when it skips; none passes by returning early.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { classify, fromPid, list, createHost } from "../../src/targets/index.js";
import { readAsarFile } from "../../src/targets/bundle.js";

const posix = process.platform !== "win32";
const nodeArch = process.arch;

test("classify the running Node binary", () => {
  const c = classify(process.execPath);
  assert.equal(c.format, { linux: "elf", darwin: "macho", win32: "pe" }[process.platform]);
  assert.ok(c.arch === nodeArch || c.arch === "universal", `arch ${c.arch} vs process.arch ${nodeArch}`);
  assert.equal(c.kind, "native");
});

test("a spawned process resolves through the real process table", { skip: !posix && "needs ps" }, async () => {
  const child = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 10000)"], { stdio: "ignore" });
  try {
    await new Promise(r => setTimeout(r, 200));
    const ctx = fromPid(child.pid);
    assert.equal(ctx.error, undefined, ctx.error);
    assert.ok(ctx.pids.includes(child.pid));
    assert.equal(ctx.exe, classify(process.execPath).exe);
    assert.equal(ctx.owner.uid, process.getuid());
    assert.equal(ctx.owner.isCurrentUser, true);
    assert.equal(ctx.capabilities.native.ok, true);
    // list() sees it too (Morse's own pid is left out, the child isn't).
    const entry = list().find(t => t.pids.includes(child.pid));
    assert.ok(entry, "the child shows up in list()");
    assert.equal(list().some(t => t.pid === process.pid), false, "Morse doesn't list itself as its own app");
  } finally {
    child.kill();
  }
});

test("fromPid for a pid that doesn't exist", () => {
  assert.match(fromPid(2 ** 22 + 12345).error, /no running process/);
});

test("the real shell-out captures stderr only when asked", { skip: !posix && "uses sh" }, () => {
  const host = createHost();
  assert.equal(host.run("sh", ["-c", "echo out; echo err >&2; exit 3"]), null);
  assert.equal(host.run("sh", ["-c", "echo out; echo err >&2; exit 3"], { all: true }), "out\nerr\n");
  assert.equal(host.run("definitely-not-a-program-morse", []), null);
});

// The Electron shipped with the desktop shell carries a real asar.
const realAsar = fileURLToPath(new URL("../../app/node_modules/electron/dist/resources/default_app.asar", import.meta.url));
test("readAsarFile reads a file out of a real Electron asar", { skip: !existsSync(realAsar) && "app/ dependencies not installed" }, () => {
  const pkg = JSON.parse(readAsarFile(createHost(), realAsar, "package.json").toString("utf8"));
  assert.equal(pkg.main, "main.js");
  assert.equal(readAsarFile(createHost(), realAsar, "no-such-file.json"), null);
});
