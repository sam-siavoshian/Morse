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

// What a pty part may carry. The person reads the command, its arguments and
// any typed input on a card before it runs (src/service/sessions.js), so all
// of it is short, plain printable text with nothing hidden.
const PLAIN_LINE = /^[\x20-\x7e]*$/;
const PLAIN_TEXT = /^[\x20-\x7e\t\n]*$/;
const SAFE_ENV = /^(LANG|LANGUAGE|LC_[A-Z]+|TZ|NO_COLOR|FORCE_COLOR|CLICOLOR(_FORCE)?|COLORTERM|TERM|COLUMNS|LINES|CI|DEBUG|VERBOSE|PYTHONUNBUFFERED|PYTHONIOENCODING|PYTHONDONTWRITEBYTECODE|NODE_ENV|RUST_BACKTRACE|RUST_LOG|RUST_LOG_STYLE)$/;
const SAFE_ENV_VALUE = /^(?!\/)(?!.*\.\.)[\w.@:+,=\/-]{0,256}$/;
export const PTY_LIMITS = { command: 200, args: 64, arg: 1000, input: 2000, inputLines: 30, env: 8, match: 200, scan: 16 * 1024 };

// Patterns that can take exponential time on terminal output (which others can
// shape, an ssh session's for one): a repeated group holding a repeat, a
// backreference, a lookaround. Matching runs on Morse's service thread.
export function riskyRegex(src) {
  const s = String(src);
  return /\((?:[^()\\]|\\.)*[+*}](?:[^()\\]|\\.)*\)\s*(?:[+*?]|\{\d)/.test(s) || /\\[1-9]|\\k</.test(s) || /\(\?<?[=!]/.test(s);
}

export function validatePtyPart(part) {
  const errors = [];
  if (!part || typeof part !== "object") return { ok: false, errors: ["pty part must be an object"] };
  if (part.command != null && (typeof part.command !== "string" || !part.command.trim() || part.command.length > PTY_LIMITS.command || !PLAIN_LINE.test(part.command))) {
    errors.push(`pty.command must be one line of plain text, at most ${PTY_LIMITS.command} characters`);
  }
  if (part.args != null && (!Array.isArray(part.args) || part.args.length > PTY_LIMITS.args || part.args.some((x) => typeof x !== "string" || x.length > PTY_LIMITS.arg || !PLAIN_LINE.test(x)))) {
    errors.push(`pty.args must be at most ${PTY_LIMITS.args} one-line plain-text strings`);
  }
  if (part.mode != null && !["spawn", "tty", "tmux", "kitty", "iterm2"].includes(part.mode)) {
    errors.push('pty.mode must be one of "spawn", "tty", "tmux", "kitty", "iterm2"');
  }
  if (part.input != null && (typeof part.input !== "string" || part.input.length > PTY_LIMITS.input || part.input.split("\n").length > PTY_LIMITS.inputLines || !PLAIN_TEXT.test(part.input))) {
    errors.push(`pty.input must be plain text, at most ${PTY_LIMITS.input} characters and ${PTY_LIMITS.inputLines} lines`);
  }
  if (part.env != null) {
    const env = part.env;
    if (!env || typeof env !== "object" || Array.isArray(env) || Object.keys(env).length > PTY_LIMITS.env) errors.push(`pty.env must be an object of at most ${PTY_LIMITS.env} settings`);
    else for (const [k, v] of Object.entries(env)) {
      if (!SAFE_ENV.test(k)) errors.push(`pty.env can't set ${k}: only display and language settings (LANG, TZ, NO_COLOR...)`);
      else if (typeof v !== "string" || !SAFE_ENV_VALUE.test(v)) errors.push(`pty.env ${k} must be a plain value, not a path`);
    }
  }
  if (part.cwd != null && (typeof part.cwd !== "string" || part.cwd.length > 512 || !PLAIN_LINE.test(part.cwd))) errors.push("pty.cwd must be a plain folder path");
  if (part.pane != null && (typeof part.pane !== "string" || part.pane.length > 100 || !PLAIN_LINE.test(part.pane))) errors.push("pty.pane must be a short plain name");
  if (part.pane != null && part.mode === "iterm2") errors.push("pty.pane isn't supported for iterm2: it uses the iTerm2 window in front");
  if (part.match != null) {
    if (typeof part.match !== "string" || part.match.length > PTY_LIMITS.match) errors.push(`pty.match must be a regex pattern string of at most ${PTY_LIMITS.match} characters`);
    else if (part.flags != null && (typeof part.flags !== "string" || !/^[gimsuy]{0,6}$/.test(part.flags))) errors.push("pty.flags must be regex flags (g, i, m, s, u, y)");
    else if (riskyRegex(part.match)) errors.push("pty.match can't nest repeats (like (a+)+), use backreferences or lookarounds: those can freeze Morse on long output");
    else { try { new RegExp(part.match, part.flags || "g"); } catch { errors.push("pty.match isn't a valid regex"); } }
  }
  if (part.replace != null && (typeof part.replace !== "string" || part.replace.length > 1000)) {
    errors.push("pty.replace must be a string of at most 1000 characters");
  }
  return { ok: errors.length === 0, errors };
}

// The environment a pty command runs with: the service's own minus anything
// that looks like a key, token or password, plus the part's display settings.
const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|COOKIE|SESSION|AUTH|SUPABASE|STRIPE/i;
const LOADER_NAME = /^(DYLD_|LD_|NODE_OPTIONS$|NODE_PATH$|PYTHONPATH$|PYTHONSTARTUP$|PERL5OPT$|RUBYOPT$|BASH_ENV$|ENV$|ZDOTDIR$|PROMPT_COMMAND$)/;
export function ptyEnv(partEnv = {}, base = process.env) {
  const out = Object.fromEntries(Object.entries(base).filter(([k]) => !SECRET_NAME.test(k) && !LOADER_NAME.test(k)));
  for (const [k, v] of Object.entries(partEnv || {})) if (SAFE_ENV.test(k) && typeof v === "string" && SAFE_ENV_VALUE.test(v)) out[k] = v;
  if (!partEnv?.TERM) out.TERM = "xterm-256color";
  return out;
}

/** What the person is asked about for a pty part: the exact command line, or the text typed into their terminal. null when it runs nothing. */
export function ptyAsk(part) {
  if (!part || typeof part !== "object") return null;
  const quote = (a) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`);
  if (["tmux", "kitty", "iterm2"].includes(part.mode)) {
    return typeof part.input === "string" ? { command: part.input, cwd: terminalWords(part) } : null;
  }
  if (!part.command) return null;
  const line = [part.command, ...(Array.isArray(part.args) ? part.args : [])].map(String).map(quote).join(" ");
  return {
    command: typeof part.input === "string" ? `${line}\n# then typed into it:\n${part.input}` : line,
    ...(part.cwd ? { cwd: part.cwd } : {}),
    ...(part.env && Object.keys(part.env).length ? { env: Object.entries(part.env).map(([k, v]) => `${k}=${v}`) } : {}),
  };
}

/** The open terminal a part reads (tmux, kitty, iTerm2 with a match to watch for), in words for the card; null when it reads none. */
export function ptyWatch(part) {
  if (!part || typeof part !== "object" || !["tmux", "kitty", "iterm2"].includes(part.mode) || part.match == null) return null;
  const w = terminalWords(part);
  return `${w[0].toUpperCase()}${w.slice(1)}, while this feature is on`;
}

// Which terminal, in words: iTerm2 has no pane choice, so it's the window in front.
function terminalWords(part) {
  if (part.mode === "iterm2") return "the iTerm2 window in front";
  return `your open ${part.mode} terminal${part.pane ? ` (${part.pane})` : ""}`;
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
    // The text goes in as an argument, never inside the script.
    await run("osascript", ["-e", "on run argv", "-e", 'tell application "iTerm2" to tell current session of current window to write text (item 1 of argv)', "-e", "end run", "--", val]);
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
                if (rule.re.test(snap.slice(-PTY_LIMITS.scan))) {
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
          env: ptyEnv(part.env),
          stdio: ["pipe", "pipe", "pipe"],
        });
        const onChunk = (stream, chunk) => {
          const transformed = rewriteChunk(chunk.toString("utf8"), [...rewrites.values()]);
          const plain = recordLine(transformed);
          emitter.emit("output", { id, stream, raw: transformed, text: plain });
          if (rule?.re && rule.re.test(plain.slice(-PTY_LIMITS.scan))) {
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
