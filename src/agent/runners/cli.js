// Shared driver for the coding-agent CLIs (Claude Code, Codex). It owns the
// subprocess, the stream-json turn loop, idle timeouts kept alive by activity,
// and cancellation (kill the process tree, then revert unsaved previews). Each
// CLI provides a small config (how to build argv, how to encode a turn on stdin,
// how to parse a stdout line into events); everything else is here.

import { spawn } from "node:child_process";

// config: {
//   bin, args, env,
//   encodeTurn({ text, images, first, briefing }) -> string written to stdin,
//   parseLine(line, api)   // api: { event(e), text(t), turnEnded(), ready(info), failTurn(msg) }
// }
// hooks (from runAgent): emit(event), onIdleTimeout, revertUnsaved(), workspaceCwd
export function runCli(config, { emit, cwd, signal, idleMs = 5 * 60_000, revertUnsaved }) {
  const child = spawn(config.bin, config.args, {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    env: config.env || process.env,
    windowsHide: true,
  });

  let stderr = "";
  let buf = "";
  let turnText = "";
  let sawResult = false;
  let finished = false;
  let killedReason = null;
  let idleTimer = null;

  const resetIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => kill("idle"), idleMs);
    idleTimer.unref?.();
  };

  const killTree = () => {
    if (process.platform === "win32" && child.pid) {
      try { spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => {}); } catch {}
    }
    try { child.kill("SIGTERM"); } catch {}
    setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 2000).unref?.();
  };

  function kill(reason) {
    if (killedReason) return;
    killedReason = reason;
    // Cancellation must leave the app as it was: revert any unsaved preview.
    Promise.resolve().then(() => revertUnsaved?.(reason)).catch(() => {});
    killTree();
  }

  const seen = new Set();
  const api = {
    firstSeen: (key) => { if (key == null) return true; if (seen.has(key)) return false; seen.add(key); return true; },
    event: (e) => { resetIdle(); emit(e); },
    text: (t) => { if (t) { turnText += t; } },
    ready: (info) => emit({ type: "ready", ...info }),
    turnEnded: (summary) => {
      sawResult = true;
      emit({ type: "done", turn: summary ?? turnText });
      turnText = "";
    },
    failTurn: (msg) => emit({ type: "error", message: msg }),
  };

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (d) => {
    resetIdle();
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      try { config.parseLine(line, api); } catch (e) { /* tolerate a bad line */ }
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (d) => { stderr = (stderr + d).slice(-4000); });
  child.stdin.on("error", () => {});

  const onAbort = () => kill("abort");
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();

  const done = new Promise((resolve) => {
    const settle = (code, error) => {
      if (finished) return;
      finished = true;
      clearTimeout(idleTimer);
      signal?.removeEventListener("abort", onAbort);
      if (killedReason === "abort") emit({ type: "error", message: "Cancelled." });
      else if (killedReason === "idle") emit({ type: "error", message: "The agent went quiet for too long and was stopped." });
      else if (error) emit({ type: "error", message: error.message });
      else if (!sawResult && code) emit({ type: "error", message: lastLine(stderr) || `agent exited with code ${code}` });
      emit({ type: "exit", code, reason: killedReason });
      resolve({ code, stderr, reason: killedReason });
    };
    child.on("error", (e) => settle(null, e));
    child.on("close", (code) => settle(code, null));
  });

  resetIdle();

  // Write a turn on stdin. first=true carries the briefing where the CLI takes
  // it in-band (firstMessage mode); otherwise the briefing is an argv flag.
  const writeTurn = (turn) => {
    try { child.stdin.write(config.encodeTurn(turn)); } catch {}
  };

  return {
    child,
    done,
    writeTurn,
    endInput: () => { try { child.stdin.end(); } catch {} },
    cancel: () => kill("abort"),
  };
}

export function lastLine(s) {
  return (s || "").trim().split("\n").filter(Boolean).pop() || "";
}
