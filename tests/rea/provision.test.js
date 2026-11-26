// Locating REA, the MCP entry for the agent, and ensureRea's readiness report.
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { createRequire } from "node:module";

import { reaCommand, reaMcpConfig, localReaScript, REA_PIN, ensureRea } from "../../src/rea/provision.js";

const installed = (() => { try { createRequire(import.meta.url).resolve("rea-agents/package.json"); return true; } catch { return false; } })();

test("the local REA is found from Morse's own location, whatever the daemon's cwd", { skip: !installed && "rea-agents (optional dependency) is not installed" }, async () => {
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

test("without a local install the command is the pinned npx package", () => {
  const cmd = reaCommand(["doctor", "--json"], { local: null });
  assert.deepEqual([cmd.command, cmd.args, cmd.source], ["npx", ["-y", `rea-agents@${REA_PIN}`, "doctor", "--json"], "npx"]);
});

test("reaMcpConfig forwards REA's settings and what a child needs to run, nothing else", () => {
  const cfg = reaMcpConfig({ env: { GHIDRA_INSTALL_DIR: "/g", PATH: "/bin", HOME: "/home/u", ANTHROPIC_API_KEY: "sk-secret", GITHUB_TOKEN: "t" } });
  assert.deepEqual(cfg.env, { GHIDRA_INSTALL_DIR: "/g", PATH: "/bin", HOME: "/home/u" });
  assert.ok(cfg.command && Array.isArray(cfg.args) && cfg.args.at(-1) === "mcp");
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

test("ensureRea against the installed REA", { skip: !installed && "rea-agents (optional dependency) is not installed" }, async () => {
  const r = await ensureRea({ timeoutMs: 60000 });
  assert.equal(r.available, true, r.diagnostics?.[0]);
  assert.match(r.version, /^\d+\.\d+\.\d+/);
  assert.ok("ghidra" in r.providers);
  assert.equal(typeof r.staticOnly, "boolean");
});
