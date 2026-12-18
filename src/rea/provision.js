// Locate REA (the pinned rea-agents) and report its readiness: version, where
// it resolved from, and which analysis providers are present. Morse never
// auto-installs an analysis engine — it reports what's there and gives a clear
// diagnostic for what isn't.
//
//   reaCommand()     → { command, args, env, source }  how to run `rea <cmd>`
//   ensureRea()      → { available, version, source, providers, engines,
//                        diagnostics }                 (runs `rea doctor --json`)

import { createRequire } from "node:module";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { npmCommand } from "../shared/npm.js";
import { launchEnv, nodeCommand } from "../shared/spawn-node.js";

const execFileP = promisify(execFile);

// The version Morse runs. Prefer the locally installed one (a development
// checkout pins the same version as a devDependency); npx runs exactly this.
export const REA_PIN = "6.10.1";

// The local rea-agents install ({ script, version }), or null. Resolved from
// Morse's own location first — a global `npm i -g morse-cli` keeps rea-agents
// in Morse's node_modules, not wherever the daemon was started — then from
// `cwd`.
export function localReaScript({ cwd = process.cwd(), from = [fileURLToPath(import.meta.url), path.join(cwd, "noop.js")] } = {}) {
  for (const base of from) {
    try {
      const require = createRequire(base);
      const pkgPath = require.resolve("rea-agents/package.json");
      const pkg = require(pkgPath);
      const binRel = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.rea || pkg.bin?.["rea-agents"];
      if (binRel) return { script: path.join(path.dirname(pkgPath), binRel), version: pkg.version || null };
    } catch { /* try the next base */ }
  }
  return null;
}

// How to run REA with a given subcommand argv, never through a shell:
//   1. a local install (a development checkout, where it's a devDependency):
//      its script, with this Node;
//   2. the npx beside this Node (the Morse app's own Node.js keeps npm, see
//      src/shared/npm.js): `node npx-cli.js --yes rea-agents@<pin>`, the
//      version pinned exactly, its dependencies checked against
//      rea-agents' own npm-shrinkwrap.json;
//   3. `npx` on PATH (a Node.js installed without npm beside it). Not on
//      Windows, where npx is npx.cmd and needs a shell: there it's 2 or nothing.
// Spawn it with the returned `env`: in 2, REA's own launcher starts with
// `#!/usr/bin/env node`, and the Morse app's Node isn't on the person's PATH,
// so its folder goes first on the PATH here.
// In the app on a Mac, 1 and 2 go through Morse's launcher, disclaimed: REA
// and what it starts run without Morse's permissions (src/shared/spawn-node.js).
// `launcher`: where to look for the launcher (process.env / process.platform).
export function reaCommand(subArgs = ["mcp"], { cwd = process.cwd(), env = process.env, execPath = process.execPath, local = localReaScript({ cwd }), launcher = { env: process.env, platform: process.platform } } = {}) {
  if (local) {
    const cmd = nodeCommand([local.script, ...subArgs], { disclaim: true, execPath, ...launcher });
    return { ...cmd, env: launchEnv(env, launcher), source: "local", version: local.version };
  }
  const pinned = ["--yes", `rea-agents@${REA_PIN}`, ...subArgs];
  const npx = npmCommand("npx", pinned, { execPath, ...launcher });
  if (npx) return { ...npx, env: launchEnv(withNodeOnPath(env, execPath), launcher), source: "npx", version: null };
  return { command: "npx", args: pinned, env, source: "npx", version: null };
}

// env with this Node's folder first on PATH (whatever case Windows gave the key).
export function withNodeOnPath(env, execPath, p = path) {
  const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH") || "PATH";
  const dir = p.dirname(execPath);
  const rest = (env[key] || "").split(p.delimiter).filter((d) => d && d !== dir);
  return { ...env, [key]: [dir, ...rest].join(p.delimiter) };
}

// Environment variables REA reads to find optional analysis engines. Morse
// never sets them itself.
export const REA_ENV_KEYS = [
  "GHIDRA_INSTALL_DIR", "HOPPER_LAUNCHER_PATH", "REA_IDA_MCP_CONFIG",
  "REA_KUNA_COMMAND", "REA_JADX_MCP_JAR", "REA_PWNTOOLS_PYTHON", "REA_RIZIN_COMMAND",
  "GHIDRA_MAXMEM", "REA_GHIDRA_STARTUP_TIMEOUT_MS", "REA_GHIDRA_DECOMPILE_TIMEOUT_SECONDS",
  "JAVA_HOME",
  // Not REA settings, but what a Node/npx child needs to run at all.
  "PATH", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TMPDIR", "TEMP", "TMP", "SystemRoot",
];

// Is a tool on PATH? (objdump / rizin, which REA shells to.)
function onPath(bin) {
  try {
    const finder = process.platform === "win32" ? "where" : "which";
    const out = execFileSync(finder, [bin], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim();
    return out ? out.split(/\r?\n/)[0] : null;
  } catch { return null; }
}

// Run `rea doctor --json` and report readiness. Bounded, never installs.
// `cmd` overrides how doctor is run ({ command, args, source, version }).
export async function ensureRea({ cwd = process.cwd(), env = process.env, timeoutMs = 60000, cmd = reaCommand(["doctor", "--json"], { cwd, env }) } = {}) {
  let doctor = null, error = null;
  try {
    const { stdout } = await execFileP(cmd.command, cmd.args, { env: cmd.env || env, cwd, timeout: timeoutMs, maxBuffer: 16 << 20, windowsHide: true });
    doctor = parseDoctor(stdout);
  } catch (e) {
    // `rea doctor` exits non-zero when unhealthy but still prints the JSON
    // report to stdout; use it rather than treating this as a hard failure.
    error = e;
    if (e.stdout) { try { doctor = parseDoctor(e.stdout); error = null; } catch {} }
  }

  if (!doctor) {
    return {
      available: false,
      source: cmd.source,
      version: cmd.version || REA_PIN,
      providers: {},
      engines: [],
      diagnostics: [cmd.source === "npx"
        ? `REA isn't installed locally. Morse will fetch rea-agents@${REA_PIN} via npx on first use; that needs network and npm. (${error?.message || "doctor failed"})`
        : `REA is installed but \`rea doctor\` failed: ${error?.message || "unknown error"}.`],
    };
  }

  const engines = mapEngines(doctor);
  const objdump = onPath("objdump");
  const rizin = (env.REA_RIZIN_COMMAND && onPath(env.REA_RIZIN_COMMAND)) || onPath("rizin") || onPath("rz-bin");
  const providers = {};
  for (const e of engines) providers[e.id] = { available: e.available, detail: e.detail, remediation: e.remediation };
  providers.objdump = { available: !!objdump, detail: objdump || "objdump not on PATH" };
  providers.rizin = { available: !!rizin, detail: rizin || "rizin not on PATH" };

  const present = engines.filter(e => e.available).map(e => e.id);
  const diagnostics = [];
  if (!present.length) {
    diagnostics.push("No decompiler is set up for REA (Ghidra, Hopper, IDA or Kuna). REA still reads static facts — headers, exports, imports, hardening, Electron/JS graphs, .NET metadata — but not function boundaries or pseudocode. Install one and point REA at it (e.g. GHIDRA_INSTALL_DIR).");
  }
  for (const e of engines) if (!e.available && e.remediation) diagnostics.push(`${e.id}: ${e.remediation}`);

  return {
    available: true,
    source: cmd.source,
    version: doctor.identity?.cli_package_version || cmd.version || REA_PIN,
    healthy: !!doctor.healthy,
    providers,
    engines: present,
    staticOnly: present.length === 0,
    objdump: !!objdump,
    rizin: !!rizin,
    diagnostics,
  };
}

// doctor JSON → [{ id, available, detail, remediation }] for the decompile
// engines (ghidra, hopper, ida, kuna, jadx).
function mapEngines(doctor) {
  const out = new Map();
  const add = (id, ok, detail, remediation) => {
    const prev = out.get(id);
    out.set(id, { id, available: prev?.available || ok, detail: detail ?? prev?.detail ?? null, remediation: remediation ?? prev?.remediation ?? null });
  };
  for (const c of doctor.scope_checks || doctor.checks || []) {
    const id = String(c.name || "").replace(/-(registration|installation)$/, "");
    if (["ghidra", "hopper", "ida", "kuna", "jadx"].includes(id)) add(id, c.ok === true, c.detail, c.remediation);
  }
  for (const p of doctor.providerInspections || []) {
    if (p.id) add(p.id, p.available === true, p.checks?.[0]?.detail, p.checks?.[0]?.remediation);
  }
  return [...out.values()];
}

// The JSON report, skipping any banner lines before it.
function parseDoctor(stdout) {
  const s = String(stdout);
  const i = s.indexOf("{");
  const d = JSON.parse(i >= 0 ? s.slice(i) : s);
  if (!d || typeof d !== "object" || Array.isArray(d)) throw new Error("rea doctor printed no report");
  return d;
}

// What `morse doctor` says about REA's analysis engines: one row for the
// decompiler (function boundaries, pseudocode) and one for Rizin (disassembly
// of single functions in binaries too large to decompile whole), each with
// how to set it up when it's missing. `report` is ensureRea()'s result.
// Morse never installs these; setting them up is the person's step.
export const DECOMPILER_SETUP =
  "To read a program's own functions and pseudocode, set up a decompiler for REA. Ghidra 12.2 or newer (12.x): " +
  "download the release from github.com/NationalSecurityAgency/ghidra/releases, unzip it, install a JDK it accepts " +
  "(Ghidra/application.properties names the minimum: application.java.min), then set " +
  "GHIDRA_INSTALL_DIR to the unzipped folder (and JAVA_HOME to the JDK) where Morse starts. Hopper, IDA or Kuna also work " +
  "(HOPPER_LAUNCHER_PATH, REA_IDA_MCP_CONFIG, REA_KUNA_COMMAND). Without one, Morse still finds code by its strings " +
  "and references, without pseudocode.";
export const RIZIN_SETUP =
  "Rizin shows the disassembly of one function in a binary too large to decompile whole (a browser, say). " +
  "Install it from your package manager or rizin.re and put `rizin` on PATH (or set REA_RIZIN_COMMAND).";

export function analysisRows(report) {
  const rows = [];
  if (!report?.available) return rows;
  const engines = report.engines || [];
  if (engines.length) {
    const p = report.providers?.[engines[0]];
    rows.push({ label: "decompiler", ok: true, text: `${engines.join(", ")}${p?.detail ? ` (${p.detail})` : ""}` });
  } else {
    rows.push({ label: "decompiler", ok: null, text: `none set up. ${DECOMPILER_SETUP}` });
  }
  rows.push(report.rizin
    ? { label: "rizin", ok: true, text: report.providers?.rizin?.detail || "on PATH" }
    : { label: "rizin", ok: null, text: `not found. ${RIZIN_SETUP}` });
  return rows;
}
