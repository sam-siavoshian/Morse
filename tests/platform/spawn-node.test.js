// src/shared/spawn-node.js and everything that starts Node through it: on a
// Mac, inside the app, through the host's launcher (which checks Node's
// signature before it runs; app/host/src/launch.rs); everywhere else, this Node.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LAUNCH_FLAG, launchEnv, nodeCommand, nodeLauncher, spawnNode } from "../../src/shared/spawn-node.js";
import { npmCommand } from "../../src/shared/npm.js";
import { reaCommand } from "../../src/rea/provision.js";
import { serverPid, killAndWait } from "../../src/backend/index.js";
import { spawnDaemon } from "../../app/shell.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..", "..");
const L = "/Applications/Morse.app/Contents/MacOS/morse-host";
const MAC = { env: { MORSE_NODE_LAUNCHER: L }, platform: "darwin" };

test("the launcher: only on a Mac, only an absolute path the app gave", () => {
  assert.equal(nodeLauncher(MAC), L);
  assert.equal(nodeLauncher({ env: {}, platform: "darwin" }), null, "the npm CLI outside the app, tests");
  assert.equal(nodeLauncher({ env: { MORSE_NODE_LAUNCHER: "morse-host" }, platform: "darwin" }), null);
  assert.equal(nodeLauncher({ env: { MORSE_NODE_LAUNCHER: "" }, platform: "darwin" }), null);
  for (const platform of ["win32", "linux"]) assert.equal(nodeLauncher({ env: { MORSE_NODE_LAUNCHER: L }, platform }), null, platform);
});

test("nodeCommand: through the launcher (disclaimed when asked), else this Node exactly as before", () => {
  assert.deepEqual(nodeCommand(["a.js", "--x"], MAC), { command: L, args: [LAUNCH_FLAG, "--", "a.js", "--x"] });
  assert.deepEqual(nodeCommand(["npm-cli.js", "ci"], { ...MAC, disclaim: true }), { command: L, args: [LAUNCH_FLAG, "--disclaim", "--", "npm-cli.js", "ci"] });
  for (const o of [{ env: {}, platform: "darwin" }, { env: { MORSE_NODE_LAUNCHER: L }, platform: "linux" }]) {
    assert.deepEqual(nodeCommand(["a.js"], { ...o, execPath: "/n/bin/node" }), { command: "/n/bin/node", args: ["a.js"] });
    assert.deepEqual(nodeCommand(["a.js"], { ...o, execPath: "/n/bin/node", disclaim: true }), { command: "/n/bin/node", args: ["a.js"] });
  }
  assert.equal(LAUNCH_FLAG, "--morse-node-launch", "the flag app/host/src/launch.rs reads");
});

test("launchEnv: a development launcher's MORSE_DATA_DIR / MORSE_NODE go along, never over the caller's", () => {
  const env = { MORSE_NODE_LAUNCHER: L, MORSE_DATA_DIR: "/d", MORSE_NODE: "/n" };
  assert.deepEqual(launchEnv({ PATH: "/bin" }, { env, platform: "darwin" }), { PATH: "/bin", MORSE_DATA_DIR: "/d", MORSE_NODE: "/n" });
  assert.deepEqual(launchEnv({ MORSE_DATA_DIR: "/mine" }, { env, platform: "darwin" }), { MORSE_DATA_DIR: "/mine", MORSE_NODE: "/n" });
  assert.deepEqual(launchEnv({ PATH: "/bin" }, { env: { MORSE_DATA_DIR: "/d" }, platform: "darwin" }), { PATH: "/bin" }, "no launcher, nothing added");
  assert.equal(launchEnv(undefined, { env, platform: "darwin" }), undefined);
});

test("spawnNode: spawn's options, the launcher's command", () => {
  const calls = [];
  const spawnImpl = (c, a, o) => { calls.push([c, a, o]); return { pid: 1 }; };
  spawnNode(["s.js"], { stdio: "ignore", env: { A: "1" } }, { ...MAC, disclaim: true, spawnImpl });
  assert.deepEqual(calls[0], [L, [LAUNCH_FLAG, "--disclaim", "--", "s.js"], { stdio: "ignore", env: { A: "1" } }]);
  spawnNode(["s.js"], { stdio: "ignore" }, { env: { B: "2" }, platform: "linux", spawnImpl });
  assert.deepEqual(calls[1], [process.execPath, ["s.js"], { stdio: "ignore", env: { B: "2" } }]);
});

test("the shell's service: through the launcher, with Morse's permissions (not disclaimed), detached", () => {
  const calls = [];
  const spawnImpl = (c, a, o) => { calls.push([c, a, o]); return { unref() { calls.push("unref"); } }; };
  spawnDaemon({ ...MAC, spawnImpl });
  assert.equal(calls[0][0], L);
  assert.deepEqual(calls[0][1], [LAUNCH_FLAG, "--", path.join(ROOT, "src", "service", "index.js")]);
  assert.equal(calls[0][2].detached, true);
  assert.equal(calls[1], "unref");
  spawnDaemon({ env: {}, platform: "darwin", spawnImpl });
  assert.equal(calls[2][0], process.execPath, "outside the app: this Node");
});

test("npm and npx: disclaimed through the launcher, this Node's own npm-cli.js", () => {
  const execPath = "/rt/node-v24/bin/node";
  const exists = (p) => p === path.resolve("/rt/node-v24/lib/node_modules/npm/bin/npm-cli.js");
  const viaLauncher = npmCommand("npm", ["ci"], { execPath, exists, ...MAC });
  assert.deepEqual(viaLauncher, { command: L, args: [LAUNCH_FLAG, "--disclaim", "--", path.resolve("/rt/node-v24/lib/node_modules/npm/bin/npm-cli.js"), "ci"] });
  assert.deepEqual(npmCommand("npm", ["ci"], { execPath, exists, env: {}, platform: "darwin" }), { command: execPath, args: [path.resolve("/rt/node-v24/lib/node_modules/npm/bin/npm-cli.js"), "ci"] });
  assert.equal(npmCommand("npm", [], { execPath, exists: () => false, ...MAC }), null, "no npm beside this Node: none");
});

test("REA: its local script and the npx fallback both run disclaimed through the launcher", () => {
  const launcher = { env: { MORSE_NODE_LAUNCHER: L, MORSE_DATA_DIR: "/d" }, platform: "darwin" };
  const local = reaCommand(["mcp"], { local: { script: "/m/rea.js", version: "6" }, env: { PATH: "/bin" }, launcher });
  assert.deepEqual([local.command, local.args, local.source], [L, [LAUNCH_FLAG, "--disclaim", "--", "/m/rea.js", "mcp"], "local"]);
  assert.equal(local.env.MORSE_DATA_DIR, "/d");
  const plain = reaCommand(["mcp"], { local: { script: "/m/rea.js", version: "6" }, env: { PATH: "/bin" }, execPath: "/n/node", launcher: { env: {}, platform: "darwin" } });
  assert.deepEqual([plain.command, plain.args], ["/n/node", ["/m/rea.js", "mcp"]]);
  const dir = mkdtempSync(path.join(os.tmpdir(), "morse-rea-npx-"));
  try {
    const npx = path.join(dir, "lib", "node_modules", "npm", "bin");
    mkdirSync(npx, { recursive: true });
    writeFileSync(path.join(npx, "npx-cli.js"), "");
    const viaNpx = reaCommand(["doctor"], { local: null, env: { PATH: "/bin" }, execPath: path.join(dir, "bin", "node"), launcher });
    assert.equal(viaNpx.command, L);
    assert.deepEqual(viaNpx.args.slice(0, 4), [LAUNCH_FLAG, "--disclaim", "--", path.join(npx, "npx-cli.js")]);
    assert.equal(viaNpx.source, "npx");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the backend: its own pid is the one it announced (the launcher's child), and a stuck one is killed itself", async () => {
  assert.equal(serverPid({ pid: 4242 }, { pid: 17 }), 4242);
  for (const bad of [null, {}, { pid: "4242" }, { pid: 1 }, { pid: 1.5 }]) assert.equal(serverPid(bad, { pid: 17 }), 17);
  const killed = [];
  const child = Object.assign(new (await import("node:events")).EventEmitter(), {
    pid: 17, exitCode: null, signalCode: null,
    kill(sig) { killed.push(["child", sig]); if (sig === "SIGKILL") setImmediate(() => this.emit("exit")); },
  });
  await killAndWait(child, 4242, { kill: (pid, sig) => killed.push([pid, sig]), graceMs: 5 });
  assert.deepEqual(killed, [["child", "SIGTERM"], [4242, "SIGKILL"], ["child", "SIGKILL"]]);
});

// A stand-in launcher: records what it was asked, then runs Node with what follows `--`.
function fakeLauncher(dir, { node = process.execPath, swap = null } = {}) {
  const f = path.join(dir, "launcher");
  const log = path.join(dir, "launched.log");
  writeFileSync(f, `#!/bin/bash\nprintf '%s\\n' "$@" >> ${JSON.stringify(log)}\nwhile [ "$1" != "--" ]; do shift; done; shift\n${swap ? `exec ${JSON.stringify(node)} ${JSON.stringify(swap)}` : `exec ${JSON.stringify(node)} "$@"`}\n`);
  chmodSync(f, 0o755);
  return { f, log };
}

test("a real child through a launcher: its output, its exit code", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "morse-launch-"));
  try {
    const { f, log } = fakeLauncher(dir);
    const child = spawnNode(["-e", "console.log('hello from node'); process.exit(7)"], { stdio: ["ignore", "pipe", "inherit"] }, { env: { ...process.env, MORSE_NODE_LAUNCHER: f }, platform: "darwin", disclaim: true });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    const code = await new Promise((r) => child.on("exit", r));
    assert.equal(out, "hello from node\n");
    assert.equal(code, 7);
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n").slice(0, 3), [LAUNCH_FLAG, "--disclaim", "--"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the CLI starts the service through the launcher it's given", { skip: process.platform !== "darwin" }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "morse-cli-launch-"));
  const home = path.join(dir, "home");
  mkdirSync(home);
  const { f, log } = fakeLauncher(dir, { swap: path.join(ROOT, "tests", "service", "fixtures", "fake-daemon.js") });
  const env = { ...process.env, MORSE_HOME: home, MORSE_NODE_LAUNCHER: f, FORCE_COLOR: "0" };
  const cli = path.join(ROOT, "src", "service", "cli.js");
  try {
    const r = await new Promise((resolve) => {
      const c = spawn(process.execPath, [cli, "start"], { env });
      let out = "";
      c.stdout.on("data", (d) => (out += d));
      c.on("close", (code) => resolve({ code, out }));
    });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Morse is running/);
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), [LAUNCH_FLAG, "--", path.join(ROOT, "src", "service", "index.js")]);
  } finally {
    spawnSync(process.execPath, [cli, "stop"], { env, timeout: 20_000 });
    rmSync(dir, { recursive: true, force: true });
  }
});
