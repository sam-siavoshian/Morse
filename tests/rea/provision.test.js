// Locating REA, the MCP entry for the agent, and ensureRea's readiness report.
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { createRequire } from "node:module";

import { reaCommand, localReaScript, REA_PIN, ensureRea, withNodeOnPath } from "../../src/rea/provision.js";

const installed = (() => { try { createRequire(import.meta.url).resolve("rea-agents/package.json"); return true; } catch { return false; } })();

test("the local REA is found from Morse's own location, whatever the daemon's cwd", { skip: !installed && "rea-agents (a devDependency: bun install) is not installed" }, async () => {
  const elsewhere = await fs.mkdtemp(path.join(os.tmpdir(), "morse-cwd-"));
  try {
    const local = localReaScript({ cwd: elsewhere });
    assert.ok(local, "resolved although cwd has no node_modules");
    assert.match(local.version, /^\d+\.\d+\.\d+/);
    const cmd = reaCommand(["mcp"], { cwd: elsewhere });
    assert.equal(cmd.source, "local");
    assert.deepEqual(cmd.args, [local.script, "mcp"]);
    assert.equal(cmd.command, process.execPath);
  } finally { await fs.rm(elsewhere, { recursive: true, force: true }); }
});

test("without a local install, REA runs through the npx beside this Node, pinned, without a shell", async () => {
  // The Morse app's own Node.js keeps npm beside it: <prefix>/bin/node and
  // <prefix>/lib/node_modules/npm (macOS, Linux), <dir>/node.exe and <dir>/node_modules/npm (Windows).
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morse-runtime-"));
  try {
    for (const [exe, npx] of [["bin/node", "lib/node_modules/npm/bin/npx-cli.js"], ["win/node.exe", "win/node_modules/npm/bin/npx-cli.js"]]) {
      await fs.mkdir(path.dirname(path.join(dir, npx)), { recursive: true });
      await fs.writeFile(path.join(dir, npx), "");
      const execPath = path.join(dir, exe);
      const cmd = reaCommand(["doctor", "--json"], { local: null, execPath, env: { PATH: "/usr/bin", HOME: "/h" } });
      assert.equal(cmd.command, execPath, "run with this Node, not a shell or a .cmd");
      assert.deepEqual(cmd.args, [path.join(dir, npx), "--yes", `rea-agents@${REA_PIN}`, "doctor", "--json"]);
      assert.equal(cmd.source, "npx");
      // REA's launcher is `#!/usr/bin/env node`: this Node has to be the `node` on its PATH.
      assert.deepEqual(cmd.env, { PATH: [path.dirname(execPath), "/usr/bin"].join(path.delimiter), HOME: "/h" });
    }
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
  assert.match(REA_PIN, /^\d+\.\d+\.\d+$/, "an exact version, never a range");
});

test("withNodeOnPath puts this Node's folder first once, whatever case the PATH key has", () => {
  assert.deepEqual(withNodeOnPath({ Path: "C:\\Windows;C:\\rt", X: "1" }, "C:\\rt\\node.exe", path.win32), { Path: "C:\\rt;C:\\Windows", X: "1" });
  assert.deepEqual(withNodeOnPath({ PATH: "/a:/rt/bin::/b" }, "/rt/bin/node", path.posix), { PATH: "/rt/bin:/a:/b" });
  assert.deepEqual(withNodeOnPath({}, "/rt/bin/node", path.posix), { PATH: "/rt/bin" });
});

test("a Node without npm beside it falls back to npx on PATH, still pinned", () => {
  const cmd = reaCommand(["mcp"], { local: null, execPath: path.join(os.tmpdir(), "no-such-node", "bin", "node") });
  assert.deepEqual([cmd.command, cmd.args, cmd.source], ["npx", ["--yes", `rea-agents@${REA_PIN}`, "mcp"], "npx"]);
});

test("the pinned REA is the version the repository develops against", async () => {
  const root = JSON.parse(await fs.readFile(new URL("../../package.json", import.meta.url), "utf8"));
  assert.equal(root.devDependencies?.["rea-agents"], REA_PIN, "package.json devDependencies pins rea-agents to REA_PIN");
  assert.equal(root.optionalDependencies?.["rea-agents"], undefined, "rea-agents isn't installed with Morse any more");
});

// A stand-in for `rea doctor --json`: prints a report shaped like REA 6.10's
// and exits 1 (unhealthy), as the real one does without a decompiler.
async function fakeDoctor(report, exitCode = 1) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morse-doctor-"));
  const script = path.join(dir, "doctor.mjs");
  await fs.writeFile(script, `process.stdout.write("rea: starting\\n" + ${JSON.stringify(JSON.stringify(report))}); process.exit(${exitCode});`);
  return { dir, cmd: { command: process.execPath, args: [script], source: "local", version: "6.10.1" } };
}

const REPORT = {
  healthy: false,
  identity: { cli_package_version: "6.10.1" },
  scope_checks: [
    { name: "node", ok: true, detail: "22.0.0" },
    { name: "hopper", ok: false, classification: "missing_analysis_engine", remediation: "Run rea setup to install Hopper, or set HOPPER_LAUNCHER_PATH." },
  ],
  providerInspections: [
    { id: "ghidra", available: true, checks: [{ name: "configuration", ok: true, detail: "/opt/ghidra" }] },
    { id: "ida", available: false, checks: [{ name: "configuration", ok: false, detail: "not configured", remediation: "Set REA_IDA_MCP_CONFIG." }] },
  ],
};

test("ensureRea reads an unhealthy doctor's report from stdout despite the non-zero exit", async () => {
  const { dir, cmd } = await fakeDoctor(REPORT);
  try {
    const r = await ensureRea({ cmd });
    assert.equal(r.available, true);
    assert.equal(r.healthy, false);
    assert.equal(r.version, "6.10.1");
    assert.deepEqual(r.engines, ["ghidra"]);
    assert.equal(r.staticOnly, false);
    assert.equal(r.providers.ghidra.available, true);
    assert.equal(r.providers.hopper.available, false);
    assert.ok(r.diagnostics.includes("ida: Set REA_IDA_MCP_CONFIG."));
    assert.equal(r.diagnostics.some(d => /No decompiler/.test(d)), false);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("ensureRea with no decompiler says so", async () => {
  const { dir, cmd } = await fakeDoctor({ ...REPORT, providerInspections: [] });
  try {
    const r = await ensureRea({ cmd });
    assert.equal(r.staticOnly, true);
    assert.match(r.diagnostics[0], /No decompiler is set up/);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("ensureRea when doctor can't run: unavailable, with a reason", async () => {
  const r = await ensureRea({ cmd: { command: "/nonexistent/rea", args: [], source: "local", version: null } });
  assert.equal(r.available, false);
  assert.match(r.diagnostics[0], /rea doctor` failed/);
  const npx = await ensureRea({ cmd: { command: "/nonexistent/npx", args: [], source: "npx", version: null } });
  assert.match(npx.diagnostics[0], /isn't installed locally/);
});

test("ensureRea against the installed REA", { skip: !installed && "rea-agents (a devDependency: bun install) is not installed" }, async () => {
  const r = await ensureRea({ timeoutMs: 60000 });
  assert.equal(r.available, true, r.diagnostics?.[0]);
  assert.match(r.version, /^\d+\.\d+\.\d+/);
  assert.ok("ghidra" in r.providers);
  assert.equal(typeof r.staticOnly, "boolean");
});
