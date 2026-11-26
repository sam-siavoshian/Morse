// Locate REA (the pinned rea-agents) and report its readiness: version, where
// it resolved from, and which analysis providers are present. Morse never
// auto-installs an analysis engine — it reports what's there and gives a clear
// diagnostic for what isn't.
//
//   reaCommand()     → { command, args, env, source }  how to run `rea <cmd>`
//   reaMcpConfig()   → { command, args, env }          the MCP server entry the
//                      agent runner hands to the coding-agent CLI
//   ensureRea()      → { available, version, source, providers, engines,
//                        diagnostics }                 (runs `rea doctor --json`)

import { createRequire } from "node:module";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFileP = promisify(execFile);

// The pinned major/version line. Prefer the locally installed version; fall
// back to this when resolving an npx invocation.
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

// How to run REA with a given subcommand argv. Local install first (run the
// script with this Node), then `npx -y rea-agents@<pin>`.
export function reaCommand(subArgs = ["mcp"], { cwd = process.cwd(), env = process.env, local = localReaScript({ cwd }) } = {}) {
  if (local) {
    return { command: process.execPath, args: [local.script, ...subArgs], env, source: "local", version: local.version };
  }
  return { command: "npx", args: ["-y", `rea-agents@${REA_PIN}`, ...subArgs], env, source: "npx", version: null };
}

// The MCP server entry (command, args, env) for a coding-agent CLI's config.
// E.g. Claude Code's mcpServers / Codex's config both take this shape.
export function reaMcpConfig({ cwd = process.cwd(), env = process.env } = {}) {
  const { command, args } = reaCommand(["mcp"], { cwd, env });
  // Only forward the REA-relevant env the user set, plus what's needed to run.
  const forward = {};
  for (const k of REA_ENV_KEYS) if (env[k] != null) forward[k] = env[k];
  return { command, args, env: forward };
}

// Environment variables REA reads to find optional analysis engines. Forwarded
// to the MCP server; Morse never sets them itself.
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
    const { stdout } = await execFileP(cmd.command, cmd.args, { env, cwd, timeout: timeoutMs, maxBuffer: 16 << 20, windowsHide: true });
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
    diagnostics.push("No decompiler is set up for REA (Ghidra, Hopper, IDA or Kuna). REA still reads static facts — headers, exports, imports, hardening, Electron/JS graphs, .NET metadata — but not function boundaries or pseudocode. Install one and point REA at it (e.g. GHIDRA_INSTALL_DIR); Morse won't install it for you.");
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
