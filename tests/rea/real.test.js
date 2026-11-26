// Real REA, end to end. Skips cleanly when REA can't be resolved/run, so CI
// without REA stays green. When REA is present it builds a real dossier for the
// demo Electron app and a real ELF.
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { promises as fs, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { ensureRea } from "../../src/rea/provision.js";
import { buildDossier } from "../../src/rea/dossier.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

let reaOk = null;
async function reaReady() {
  if (reaOk == null) { const r = await ensureRea({ timeoutMs: 60000 }); reaOk = r.available; }
  return reaOk;
}

async function tmpHome() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morse-real-"));
  process.env.MORSE_HOME = dir;
  return dir;
}

test("real REA: dossier for the demo Electron app", async (t) => {
  if (!(await reaReady())) return t.skip("REA not available");
  await tmpHome();
  const appDir = path.join(repoRoot, "demo", "electron-app");
  if (!existsSync(appDir)) return t.skip("demo/electron-app missing");
  const target = {
    id: "demo.tunes", name: "Tunes", kind: "electron", version: "1.4.2",
    exe: path.join(appDir, "main.js"), bundle: null, format: null, arch: null,
    platform: "linux", runtimes: [{ type: "electron" }],
  };
  const d = await buildDossier(target, { depth: 4, cache: false });
  assert.ok(d.js, "JS section built");
  const nodeCount = Object.values(d.js.nodeKinds || {}).reduce((a, b) => a + b, 0);
  assert.ok(nodeCount > 0, "the JS application graph has nodes");
  assert.ok(d.components.find(c => c.type === "js-app"));
});

test("real REA: dossier for a real ELF (hardening + imports)", async (t) => {
  if (!(await reaReady())) return t.skip("REA not available");
  await tmpHome();
  const ls = ["/bin/ls", "/usr/bin/ls"].find(existsSync);
  if (!ls) return t.skip("no ls binary");
  const target = {
    id: "bin.ls", name: "ls", kind: "native", version: "0",
    exe: ls, bundle: null, format: "elf", arch: "x86_64", platform: "linux",
    runtimes: [{ type: "native-elf" }],
  };
  const d = await buildDossier(target, { depth: 2, cache: false });
  assert.ok(d.native, "native section built");
  // Hardening is built-in static analysis and is recovered whenever REA can
  // read the file — as it is locally. The dossier is best-effort by contract:
  // if a REA call can't recover a fact it records an honest limit rather than
  // throwing. Accept either, but never a silent gap.
  if (d.native.hardening) {
    assert.ok(d.native.hardening.pie !== undefined, "hardening has real fields");
  } else {
    assert.ok(
      d.limits.some(l => /inspect_binary_hardening/.test(l)),
      "hardening missing without a recorded limit: " + JSON.stringify(d.limits),
    );
  }
  // Either a provider is present (candidates) or an honest limit is recorded.
  if (!d.native.candidates.length) {
    assert.ok(d.limits.some(l => /decompilation provider/.test(l)));
  }
});
