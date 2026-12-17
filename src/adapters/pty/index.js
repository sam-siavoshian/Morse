// Universal Terminal / PTY Adapter (`kind: "pty"`):
//   - Real pseudoterminal spawning (`tty: true`, using POSIX `script` TTY wrapper
//     on macOS/Linux so interactive TUIs like vim/htop/less see `isatty() === true`)
//   - Direct integration with ALREADY-OPEN terminal sessions (`mode: "tmux" | "kitty" | "iterm2"`)
//     so Morse can inspect scrollback, watch output triggers, and inject commands
//     into the user's live terminal window without restarting it.

import { EventEmitter } from "node:events";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const name = "pty";

// Strip ANSI / VT100 escape sequences for clean text inspection and regex matching.
const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1B\\))/g;

export function stripAnsi(text) {
  return String(text || "").replace(ANSI_RE, "");
}

export function validatePtyPart(part) {
  const errors = [];
  if (!part || typeof part !== "object") return { ok: false, errors: ["pty part must be an object"] };
  if (part.command != null && (typeof part.command !== "string" || !part.command.trim())) {
    errors.push("pty.command must be a non-empty string");
  }
  if (part.mode != null && !["spawn", "tty", "tmux", "kitty", "iterm2"].includes(part.mode)) {
    errors.push('pty.mode must be one of "spawn", "tty", "tmux", "kitty", "iterm2"');
  }
  if (part.match != null && typeof part.match !== "string") {
    errors.push("pty.match must be a regex pattern string");
  }
  if (part.replace != null && typeof part.replace !== "string") {
    errors.push("pty.replace must be a string");
  }
  return { ok: errors.length === 0, errors };
}

/** Apply registered line rewrite rules to a terminal output chunk. */
export function rewriteChunk(text, rules) {
  let out = String(text ?? "");
  for (const r of rules) {
    if (!r.re || typeof r.replace !== "string") continue;
    out = out.replace(r.re, r.replace);
  }
  return out;
}

/** Build spawn command & args, wrapping in a real pseudoterminal when `tty` is requested. */
export function buildPtySpawn(command, args = [], { tty = false, platform = process.platform } = {}) {
  const strArgs = Array.isArray(args) ? args.map(String) : [];
  if (!tty) return { file: command, args: strArgs, isTty: false };
  if (platform === "darwin") {
    return { file: "/usr/bin/script", args: ["-q", "/dev/null", command, ...strArgs], isTty: true };
  }
  if (platform === "linux") {
    const joined = [command, ...strArgs].map((a) => `'${String(a).replace(/'/g, "'\\''")}'`).join(" ");
    return { file: "/usr/bin/script", args: ["-q", "-e", "-c", joined, "/dev/null"], isTty: true };
  }
  return { file: command, args: strArgs, isTty: false };
}

/** Read live scrollback from an already-open terminal session (tmux, kitty, or iTerm2). */
export async function captureOpenTerminal({
  mode = "tmux",
  pane = "",
  lines = 120,
  run = (file, args) => execFileAsync(file, args, { encoding: "utf8", timeout: 10_000 }).then((r) => r.stdout),
} = {}) {
  if (mode === "tmux") {
    const args = ["capture-pane", "-p", "-S", `-${Math.max(10, Number(lines) || 120)}`];
    if (pane) args.push("-t", String(pane));
    return stripAnsi(await run("tmux", args));
  }
  if (mode === "kitty") {
    const args = ["@", "get-text", "--extent", "screen"];
    if (pane) args.push("--match", String(pane));
    return stripAnsi(await run("kitty", args));
  }
  if (mode === "iterm2") {
    const script = 'tell application "iTerm2" to get contents of current session of current window';
    return stripAnsi(await run("osascript", ["-e", script]));
  }
  throw new Error(`unsupported open terminal mode: ${mode}`);
}

/** Send input text/keys into an already-open terminal session (tmux, kitty, or iTerm2). */
export async function sendToOpenTerminal(text, {
  mode = "tmux",
  pane = "",
  enter = true,
  run = (file, args) => execFileAsync(file, args, { encoding: "utf8", timeout: 10_000 }).then((r) => r.stdout),
} = {}) {
  const val = String(text ?? "");
  if (mode === "tmux") {
    const args = ["send-keys"];
    if (pane) args.push("-t", String(pane));
    args.push(val);
    if (enter) args.push("Enter");
    await run("tmux", args);
    return true;
  }
  if (mode === "kitty") {
    const args = ["@", "send-text"];
    if (pane) args.push("--match", String(pane));
    args.push(enter ? val + "\n" : val);
    await run("kitty", args);
    return true;
  }
  if (mode === "iterm2") {
    const escaped = val.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    const script = `tell application "iTerm2" to tell current session of current window to write text "${escaped}"`;
    await run("osascript", ["-e", script]);
    return true;
  }
  throw new Error(`unsupported open terminal mode: ${mode}`);
}

export async function probe() {
  return { ok: true, reason: "Universal PTY & open-terminal adapter available (TTY, tmux, kitty, iTerm2)" };
}

export async function attach(target = null, opts = {}) {
  const platform = opts.platform || target?.platform || process.platform;
  const start = opts.spawn || spawn;
  const run = opts.run || ((file, args) => execFileAsync(file, args, { encoding: "utf8", timeout: 10_000 }).then((r) => r.stdout));
  const emitter = new EventEmitter();
  const active = new Map();
  const rewrites = new Map();
  const scrollback = [];
  const MAX_LINES = 500;
  let seq = 0;

  function recordLine(raw) {
    const clean = stripAnsi(raw);
    scrollback.push(clean);
    if (scrollback.length > MAX_LINES) scrollback.splice(0, scrollback.length - MAX_LINES);
    return clean;
  }

  return {
    name,
    target,

    async inspect(query = {}) {
      if (query.mode && ["tmux", "kitty", "iterm2"].includes(query.mode)) {
        const text = await captureOpenTerminal({ mode: query.mode, pane: query.pane || "", lines: query.lines || 120, run });
        return { mode: query.mode, text, lines: text.split(/\r?\n/).slice(-100) };
      }
      return { lines: scrollback.slice(-100), active: [...active.keys()] };
    },

    async apply(part) {
      const v = validatePtyPart(part);
      if (!v.ok) throw new Error(`invalid pty part: ${v.errors.join("; ")}`);
      const id = typeof part.id === "string" && part.id ? part.id : `pty-${++seq}-${Date.now().toString(36)}`;

      const rule = part.match ? { re: new RegExp(part.match, part.flags || "g"), replace: part.replace } : null;
      if (rule && typeof part.replace === "string") rewrites.set(id, rule);

      // Existing open terminal integration (tmux / kitty / iTerm2)
      if (part.mode && ["tmux", "kitty", "iterm2"].includes(part.mode)) {
        if (typeof part.input === "string") {
          await sendToOpenTerminal(part.input, { mode: part.mode, pane: part.pane || "", enter: part.enter !== false, run });
        }
        let timer = null;
        if (rule) {
          let lastSnap = "";
          timer = setInterval(async () => {
            try {
              const snap = await captureOpenTerminal({ mode: part.mode, pane: part.pane || "", run });
              if (snap !== lastSnap) {
                lastSnap = snap;
                recordLine(snap);
                if (rule.re.test(snap)) {
                  rule.re.lastIndex = 0;
                  emitter.emit("match", { id, mode: part.mode, text: snap, match: part.match });
                }
              }
            } catch {}
          }, Math.max(200, Number(part.intervalMs) || 500));
          timer.unref?.();
        }
        const stop = () => {
          rewrites.delete(id);
          if (timer) clearInterval(timer);
        };
        active.set(id, { id, mode: part.mode, stop });
        return {
          handle: { adapter: name, id },
          mode: part.mode,
          write: (data) => sendToOpenTerminal(data, { mode: part.mode, pane: part.pane || "", enter: false, run }),
        };
      }

      let child = null;
      let isTty = false;
      if (part.command) {
        const spec = buildPtySpawn(part.command, part.args, { tty: part.tty === true || part.mode === "tty", platform });
        isTty = spec.isTty;
        child = start(spec.file, spec.args, {
          cwd: part.cwd || undefined,
          env: { ...process.env, TERM: "xterm-256color", ...(part.env || {}) },
          stdio: ["pipe", "pipe", "pipe"],
        });
        const onChunk = (stream, chunk) => {
          const transformed = rewriteChunk(chunk.toString("utf8"), [...rewrites.values()]);
          const plain = recordLine(transformed);
          emitter.emit("output", { id, stream, raw: transformed, text: plain });
          if (rule?.re && rule.re.test(plain)) {
            rule.re.lastIndex = 0;
            emitter.emit("match", { id, stream, text: plain, match: part.match });
          }
        };
        child.stdout?.on("data", (c) => onChunk("stdout", c));
        child.stderr?.on("data", (c) => onChunk("stderr", c));
        child.on("exit", (code) => emitter.emit("exit", { id, code }));
        if (typeof part.input === "string") child.stdin?.write(part.input);
      }

      const stop = () => {
        rewrites.delete(id);
        if (child) {
          try { child.stdin?.end(); } catch {}
          try { child.kill("SIGTERM"); } catch {}
        }
      };
      active.set(id, { id, child, isTty, stop });
      return {
        handle: { adapter: name, id },
        isTty,
        write: (data) => { if (child?.stdin && !child.stdin.destroyed) { child.stdin.write(String(data)); return true; } return false; },
      };
    },

    async revert(handle) {
      const id = handle?.id;
      const rec = id ? active.get(id) : null;
      if (!rec) return false;
      active.delete(id);
      rec.stop();
      return true;
    },

    async detach() {
      for (const [id, rec] of [...active]) {
        active.delete(id);
        rec.stop();
      }
      emitter.emit("detached", { reason: "detached" });
      emitter.removeAllListeners();
    },

    on(ev, fn) {
      emitter.on(ev, fn);
      return () => emitter.off(ev, fn);
    },
  };
}

export default {
  name,
  probe,
  attach,
  stripAnsi,
  validatePtyPart,
  rewriteChunk,
  buildPtySpawn,
  captureOpenTerminal,
  sendToOpenTerminal,
};
