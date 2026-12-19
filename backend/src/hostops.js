// What a feature may do on this computer, done the same way by the backend
// (process mode) and by the host broker (Docker mode, src/backend/host-broker.js):
// run a command the person allowed, found on PATH by its bare name, and read,
// write or list inside a folder the person allowed. The callers check the
// grants; this module does the work safely once they have.

import { promises as fs, constants as fsc } from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isSensitive, sensitiveRoots, isAutorun } from "./sensitive.js";

const execFileAsync = promisify(execFile);

// Where a path really leads: the deepest part that exists, links followed, and
// the rest on top. A dangling link at the end is refused (writing would follow it).
async function realPath(p) {
  let probe = path.resolve(p), rest = "";
  for (;;) {
    try { return path.join(await fs.realpath(probe), rest); }
    catch {
      try { await fs.lstat(probe); return null; } catch {}
      const up = path.dirname(probe);
      if (up === probe) return path.resolve(p);
      rest = rest ? path.join(path.basename(probe), rest) : path.basename(probe);
      probe = up;
    }
  }
}

/** p, really resolved, when it is inside one of roots (also really resolved); else null. */
export async function realInside(p, roots, extraSensitive = []) {
  const target = await realPath(p);
  if (!target) return null;
  // Keys, sign-ins and Morse's own folder: never, whatever folder was allowed.
  const sensitive = [...sensitiveRoots(), ...extraSensitive];
  if (isSensitive(target, sensitive) || isSensitive(path.resolve(p), sensitive)) return null;
  for (const r of roots) {
    const root = await realPath(r);
    if (root && (target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep))) return target;
  }
  return null;
}

/** The program a bare name runs, from PATH (and PATHEXT on Windows); null when it isn't there. */
export async function whichOnPath(name, env = process.env) {
  if (!name || /[\\/]/.test(name) || name === "." || name === "..") return null;
  const dirs = String(env.PATH || env.Path || "").split(path.delimiter).filter((d) => d && path.isAbsolute(d));
  // Windows: programs only (.exe, .com). A .cmd or .bat needs cmd.exe to run,
  // which would read its arguments as commands.
  const exts = process.platform === "win32" ? [".exe", ".com"] : [""];
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(name)) return null;
  for (const d of dirs) {
    for (const e of exts) {
      const f = path.join(d, name + e);
      try { const st = await fs.stat(f); if (st.isFile()) { await fs.access(f, process.platform === "win32" ? fsc.F_OK : fsc.X_OK); return f; } } catch {}
    }
  }
  return null;
}

// The environment a feature's command runs with: enough to find programs and
// write temporary files, never the backend's token, a feature's keys or the
// service's own credentials.
const EXEC_ENV = ["PATH", "Path", "PATHEXT", "HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP", "SystemRoot", "windir", "LANG", "LC_ALL", "LC_CTYPE", "TZ"];
export function execEnv(env = process.env, extra = {}) {
  const out = {};
  for (const k of EXEC_ENV) if (typeof env[k] === "string" && env[k]) out[k] = env[k];
  return { ...out, ...extra };
}

export const MAX_EXEC_MS = 120_000;
const MAX_OUTPUT = 8 << 20;

/** Runs program (a full path from whichOnPath) with args in cwd; never through a shell. */
export async function runProgram(program, args, { cwd, timeoutMs, env = process.env } = {}) {
  const timeout = Math.min(MAX_EXEC_MS, Math.max(100, Number(timeoutMs) || 30_000));
  try {
    const r = await execFileAsync(program, Array.isArray(args) ? args.map(String) : [], {
      timeout, maxBuffer: MAX_OUTPUT, windowsHide: true, cwd, env: execEnv(env),
    });
    return { ok: true, code: 0, stdout: String(r.stdout || ""), stderr: String(r.stderr || "") };
  } catch (e) {
    return { ok: false, code: typeof e.code === "number" ? e.code : 1, stdout: String(e.stdout || ""), stderr: String(e.stderr || e.message || "") };
  }
}

/** fs.read / fs.write / fs.list on target, already checked with realInside. */
export const MAX_READ = 64 << 20;
export async function fileOp(op, target, a = {}) {
  if (op === "fs.read") {
    // A regular file of a sane size: never a FIFO or device that blocks, never a
    // file so big it takes the process down.
    const st = await fs.stat(target);
    if (!st.isFile()) throw new Error(`${target} isn't a regular file`);
    if (st.size > MAX_READ) throw new Error(`${target} is larger than ${MAX_READ >> 20} MB`);
    const buf = await fs.readFile(target);
    return a.encoding === "base64" ? buf.toString("base64") : buf.toString("utf8");
  }
  if (op === "fs.write") {
    // Never a place that runs a program by itself later (sensitive.js isAutorun).
    if (isAutorun(target)) throw new Error(`${target} runs programs by itself (a shell startup file, a login item, git hooks…): a feature can't write it`);
    const buf = a.encoding === "base64" ? Buffer.from(String(a.data || ""), "base64") : Buffer.from(String(a.data || ""), "utf8");
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, buf);
    return true;
  }
  if (op === "fs.list") {
    const entries = await fs.readdir(target, { withFileTypes: true });
    return JSON.stringify(entries.map((e) => ({ name: e.name, dir: e.isDirectory() })));
  }
  throw new Error(`unknown fs op ${op}`);
}
