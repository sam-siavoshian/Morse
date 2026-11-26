// The shared driver for an agent CLI run: one process per turn. It writes the
// turn on stdin, turns stdout lines into events through the runner's parser,
// closes stdin when the turn's result arrives so the CLI exits, and makes sure
// the whole process tree is gone however the run ends (result, crash, cancel,
// idle, overall timeout, or the service itself exiting).
//
//   runCli(config, hooks) -> { done: Promise<{ code, reason, stderr }>, cancel() }
//   config: { bin, args, env, cwd, input, parseLine(line, api) }
//   hooks:  { emit(event), signal?, idleMs?, maxMs?, isBusy?() }
//   api (for parseLine): ready(info) · tool(name, input) · result({ ok, text, usage? }) · fail(message)
//
// `reason` is null for a normal exit, else "abort" | "idle" | "timeout" | "guard".
// isBusy() returning true (a morse tool call in flight, e.g. ask_user waiting
// for the person) holds off the idle timer; the overall timeout still applies.

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

// What to start for an agent CLI. On Windows a program found on PATH is often
// not an .exe: npm installs `claude` and `codex` as .cmd shims, and Node can't
// start a .cmd or a script without a shell (spawn fails with EINVAL / EFTYPE).
// A shell is not an option either: the briefing and the MCP config are
// arguments, and cmd.exe would reinterpret them. So a JavaScript entry point
// runs under this Node, and an npm shim is read for the script it runs.
export function spawnable(bin, args = [], { platform = process.platform, read = (f) => readFileSync(f, "utf8"), node = process.execPath } = {}) {
  if (platform !== "win32") return { file: bin, args };
  if (/\.(m|c)?js$/i.test(bin)) return { file: node, args: [bin, ...args] };
  if (/\.(cmd|bat)$/i.test(bin)) {
    let text = "";
    try { text = read(bin); } catch {}
    // npm's cmd-shim:  "%_prog%"  "%dp0%\node_modules\pkg\cli.js" %*
    const m = /"%~?dp0%?\\?([^"]+?\.(?:m|c)?js)"/i.exec(text);
    if (m) return { file: node, args: [path.win32.join(path.win32.dirname(bin), m[1]), ...args] };
    const exe = /"%~?dp0%?\\?([^"]+?\.exe)"/i.exec(text);
    if (exe) return { file: path.win32.join(path.win32.dirname(bin), exe[1]), args };
    return { file: bin, args, problem: `${bin} is a batch file Morse can't run safely without a shell; install the CLI's .exe, or point Morse at its JavaScript entry point` };
  }
  return { file: bin, args };
}

const live = new Set();
// If the service exits, take every agent process tree with it.
process.once("exit", () => { for (const c of live) killTree(c, "SIGKILL"); });

function killTree(child, sig) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    try { spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => {}); } catch {}
    return;
  }
  try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch {} }
}

export function runCli(config, { emit, signal, idleMs = 10 * 60_000, maxMs = 60 * 60_000, isBusy = () => false } = {}) {
  const run = spawnable(config.bin, config.args);
  const child = spawn(run.file, run.args, {
    cwd: config.cwd,
    env: config.env || process.env,
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32", // its own process group, so the MCP children die with it
    windowsHide: true,
  });
  live.add(child);

  let stderr = "";
  let stopReason = null;
  let sawResult = false;
  let idleTimer = null;

  const stop = (reason) => {
    if (stopReason || (sawResult && reason === "idle")) return;
    stopReason = reason;
    killTree(child, "SIGTERM");
    setTimeout(() => killTree(child, "SIGKILL"), 3000).unref();
  };
  const armIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => (isBusy() ? armIdle() : stop("idle")), idleMs);
    idleTimer.unref();
  };
  const maxTimer = setTimeout(() => stop("timeout"), maxMs);
  maxTimer.unref();

  const api = {
    ready: (info) => emit({ type: "ready", ...info }),
    tool: (name, input) => emit({ type: "tool", name, input }),
    result: ({ ok, text, usage }) => {
      sawResult = true;
      emit(ok ? { type: "done", summary: text || "", ...(usage && { usage }) } : { type: "error", message: text || "The agent reported an error.", ...(usage && { usage }) });
      try { child.stdin.end(); } catch {}
    },
    fail: (message) => {
      emit({ type: "error", message });
      stop("guard");
    },
  };

  let buf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (d) => {
    armIdle();
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) { try { config.parseLine(line, api); } catch {} }
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (d) => { stderr = (stderr + d).slice(-8000); });
  child.stdin.on("error", () => {});

  const onAbort = () => stop("abort");
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });

  const done = new Promise((resolve) => {
    let settled = false;
    const settle = (code, spawnError) => {
      if (settled) return;
      settled = true;
      live.delete(child);
      clearTimeout(idleTimer);
      clearTimeout(maxTimer);
      signal?.removeEventListener("abort", onAbort);
      killTree(child, "SIGKILL"); // anything left in the group
      if (stopReason === "abort") emit({ type: "error", message: "Cancelled." });
      else if (stopReason === "idle") emit({ type: "error", message: "The agent went quiet for too long and was stopped." });
      else if (stopReason === "timeout") emit({ type: "error", message: "The agent ran past its time limit and was stopped." });
      else if (spawnError) emit({ type: "error", message: `Could not start ${config.bin}: ${run.problem || spawnError.message}` });
      else if (!sawResult && stopReason !== "guard") emit({ type: "error", message: lastLine(stderr) || `The agent exited (code ${code}) without finishing.` });
      emit({ type: "exit", code, reason: stopReason });
      resolve({ code, reason: stopReason, stderr });
    };
    child.on("error", (e) => settle(null, e));
    child.on("close", (code) => settle(code, null));
  });

  armIdle();
  try { child.stdin.write(config.input); } catch {}

  return { done, cancel: () => stop("abort") };
}

export function lastLine(s) {
  return (s || "").trim().split("\n").filter(Boolean).pop() || "";
}
