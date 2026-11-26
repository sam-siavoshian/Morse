// Provisioning: command resolution, the MCP server entry, and (when REA is
// installed) ensureRea's readiness report.
import { test } from "node:test";
import assert from "node:assert/strict";

import { reaCommand, reaMcpConfig, localReaScript, REA_PIN, REA_ENV_KEYS, ensureRea } from "../../src/rea/provision.js";

test("localReaScript resolves the installed rea-agents bin", () => {
  const local = localReaScript();
  // In this repo rea-agents is an installed optionalDependency.
  if (local) {
    assert.match(local.script, /rea/);
    assert.match(local.version, /^\d+\.\d+\.\d+/);
  }
});

test("reaCommand uses the local install when present, else npx", () => {
  const cmd = reaCommand(["mcp"]);
  assert.ok(cmd.command);
  assert.deepEqual(cmd.args.slice(-1), ["mcp"]);
  assert.ok(["local", "npx"].includes(cmd.source));
  if (cmd.source === "npx") assert.ok(cmd.args.includes(`rea-agents@${REA_PIN}`));
});

test("reaMcpConfig forwards only the REA-relevant env keys", () => {
  const cfg = reaMcpConfig({ env: { GHIDRA_INSTALL_DIR: "/g", SECRET: "nope", PATH: "/bin" } });
  assert.ok(cfg.command && Array.isArray(cfg.args));
  assert.equal(cfg.env.GHIDRA_INSTALL_DIR, "/g");
  assert.equal(cfg.env.SECRET, undefined);
  assert.ok(REA_ENV_KEYS.includes("GHIDRA_INSTALL_DIR"));
});

test("ensureRea reports version and providers (skips if REA can't run)", async () => {
  const r = await ensureRea({ timeoutMs: 60000 });
  if (!r.available) {
    assert.ok(r.diagnostics.length, "a diagnostic explains why REA is unavailable");
    return;
  }
  assert.match(r.version, /^\d+\.\d+\.\d+/);
  assert.ok("ghidra" in r.providers, "providers report decompile engines");
  assert.equal(typeof r.providers.objdump.available, "boolean");
  assert.equal(typeof r.staticOnly, "boolean");
});
