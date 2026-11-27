// Error messages and stacks, made safe to send: no user paths, no home folder
// or user name, no URLs, emails or anything that looks like a key. Morse's own
// files keep their place in the source tree (src/service/sessions.js), so a
// crash can still be found; every other path becomes <path>.
//
//   scrubText(s)             one message, scrubbed and bounded
//   parseStack(stack)        V8 stack text -> scrubbed frames, the crashing frame last
//   exceptionList(err, opts) PostHog's $exception_list for err (and its causes)
//   fingerprint(list)        a stable hash of the error's type and its top frames
//   errorCategory(e)         a coarse category for an error or an error message

import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

// The Morse source tree: frames inside it are named relative to it.
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const MAX_MESSAGE = 300;
const MORSE_FILES = new RegExp(`(?:file://)?${ROOT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\\\/][^\\s'"\`<>():]+`, "gi");
const MAX_FRAMES = 40;

function homes() {
  const out = new Set();
  for (const h of [os.homedir(), process.env.HOME, process.env.USERPROFILE]) if (h && h.length > 1) out.add(h);
  return [...out].sort((a, b) => b.length - a.length);
}
function userNames() {
  const out = new Set();
  try { const u = os.userInfo().username; if (u && u.length > 1) out.add(u); } catch {}
  for (const u of [process.env.USER, process.env.USERNAME, process.env.LOGNAME]) if (u && u.length > 1) out.add(u);
  return [...out].sort((a, b) => b.length - a.length);
}
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A path inside the Morse tree as its place in it ("src/service/sessions.js",
// "node_modules/posthog-node/…"); null for anything else.
function morsePath(p) {
  let file = p;
  if (/^file:\/\//i.test(file)) { try { file = fileURLToPath(file); } catch { return null; } }
  const norm = file.replace(/\\/g, "/");
  const root = ROOT.replace(/\\/g, "/");
  if (norm.toLowerCase().startsWith(root.toLowerCase() + "/")) return norm.slice(root.length + 1);
  // Inside a packaged app the tree sits under …/resources/app(.asar)/.
  const m = norm.match(/\/(?:resources|Resources)\/app(?:\.asar)?\/((?:src|app|backend|node_modules)\/.+)$/);
  return m ? m[1] : null;
}

// Each pattern's replacement is held aside until the end, so a later pattern
// (or the user-name pass) can't eat what an earlier one put in.
const PATTERNS = [
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, () => "<email>"],
  [/\b(?:https?|wss?|ftp|file):\/\/[^\s'"`<>)]+/gi, (m) => morsePath(m) || "<url>"],
  [/\b(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, () => "<secret>"],
  [/\b(?:sk|pk|phc|phx|ghp|gho|github_pat|xox[abpr]|AKIA)[-_][A-Za-z0-9_-]{8,}/g, () => "<secret>"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+/g, () => "<secret>"],
  // Windows paths (C:\Users\…, \\server\share\…), then POSIX paths and
  // relative paths of 2 or more parts.
  // A Windows user folder can have spaces in its name.
  [/\b[A-Za-z]:[\\/](?:Users|Documents and Settings)[\\/][^\\/\n'"`<>:*?|]+(?:[\\/][^\s'"`<>:*?|\\/]+)*/gi, () => "<path>"],
  [/(?:\b[A-Za-z]:[\\/]|\\\\)[^\s'"`<>:*?|]+(?:[\\/][^\s'"`<>:*?|]+)*/g, (m) => morsePath(m) || "<path>"],
  [/(?<![\w.-])(?:~|\.{1,2})?\/(?:[^\s'"`<>():/]+\/)*[^\s'"`<>():/]+|\b[\w.-]+(?:\/[\w.-]+){2,}/g, (m) => morsePath(m) || "<path>"],
  [/\b[0-9a-f]{24,}\b/gi, () => "<id>"],
  [/\b[A-Za-z0-9+/_-]{32,}={0,2}/g, () => "<secret>"],
];

export function scrubText(s, max = MAX_MESSAGE) {
  let t = String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ");
  const held = [];
  const hold = (v) => `\u0001${held.push(v) - 1}\u0002`;
  // Morse's own files first, by their place in the tree, before the home
  // folder they may sit in is taken out.
  t = t.replace(MORSE_FILES, (m) => hold(morsePath(m) || "<path>"));
  for (const [re, to] of PATTERNS) t = t.replace(re, (m) => hold(to(m)));
  // The home folder and the user's name, wherever they still turn up.
  for (const h of homes()) t = t.split(h).join(hold("~"));
  for (const u of userNames()) t = t.replace(new RegExp(`(?<![A-Za-z0-9])${escape(u)}(?![A-Za-z0-9])`, "gi"), () => hold("<user>"));
  t = t.replace(/\u0001(\d+)\u0002/g, (_m, i) => held[Number(i)]);
  t = t.replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

// "    at fn (file:line:col)" | "    at file:line:col" | "    at async fn (…)"
const FRAME = /^\s*at\s+(?:(.+?)\s+\()?(.+?):(\d+):(\d+)\)?\s*$/;

function frameFile(file) {
  if (/^node:/.test(file)) return { filename: file, in_app: false };
  if (file === "<anonymous>" || file === "native") return { filename: file, in_app: false };
  const mine = morsePath(file);
  if (mine) return { filename: mine, in_app: !mine.startsWith("node_modules/") };
  return { filename: "<path>", in_app: false };
}

export function parseStack(stack) {
  const frames = [];
  for (const line of String(stack || "").split("\n")) {
    const m = line.match(FRAME);
    if (!m) continue;
    const [, fn, file, lineno, colno] = m;
    frames.push({
      platform: "node:javascript",
      ...frameFile(file),
      function: fn ? scrubText(fn.replace(/^async\s+/, ""), 120) : "?",
      lineno: Number(lineno), colno: Number(colno),
    });
    if (frames.length >= MAX_FRAMES) break;
  }
  return frames.reverse(); // PostHog wants the crashing frame last
}

// The error's name, kept only when it looks like a class name.
const typeOf = (e) => {
  const n = e?.name || e?.constructor?.name || "Error";
  return /^[A-Za-z][A-Za-z0-9_]{0,60}$/.test(n) ? n : "Error";
};

export function exceptionList(err, { handled = false } = {}) {
  const out = [];
  let e = err, depth = 0;
  while (e != null && depth < 3) {
    const isErr = e instanceof Error || (typeof e === "object" && typeof e.message === "string");
    out.push({
      type: isErr ? typeOf(e) : "Error",
      // A thrown string or object could be anything, the person's words too: only that it happened goes.
      value: isErr ? scrubText(e.message) : "A value that isn't an Error was thrown",
      mechanism: { type: "generic", handled, synthetic: !isErr },
      ...(isErr && e.stack ? { stacktrace: { type: "raw", frames: parseStack(e.stack) } } : {}),
    });
    e = isErr ? e.cause : null;
    depth++;
  }
  return out;
}

export function fingerprint(list) {
  const first = list?.[0];
  if (!first) return undefined;
  const top = (first.stacktrace?.frames || []).filter((f) => f.in_app).slice(-3).map((f) => `${f.filename}:${f.function}`);
  return crypto.createHash("sha256").update([first.type, ...top].join("|")).digest("hex").slice(0, 32);
}

// A coarse category for why something failed, from an error's code or its
// message. The message itself is never sent.
export function errorCategory(e) {
  if (e?.code === "out_of_credits") return "out_of_credits";
  const m = String(typeof e === "string" ? e : e?.message || "");
  if (/out of credits/i.test(m)) return "out_of_credits";
  if (/^cancel|was stopped|cancelled/i.test(m)) return "cancelled";
  if (/sign in to your morse account|aren't set up|isn't set up|OPENAI_API_KEY/i.test(m)) return "signed_out";
  if (/model service|ran out of room/i.test(m)) return "model_service";
  if (/after \d+ (steps|actions|minutes) without finishing|at its limit of \d+ credits/i.test(m)) return "step_limit";
  if (/can't reach|couldn't reach|reopen|no debugging|not reachable|detached/i.test(m)) return "app_unreachable";
  if (/permission|not allowed|refused/i.test(m)) return "permission";
  if (/timed? ?out|took too long|idle/i.test(m)) return "timeout";
  if (/stopped before it finished/i.test(m)) return "stopped_early";
  if (/still working/i.test(m)) return "busy";
  if (/too long|required|must be|invalid/i.test(m)) return "invalid_request";
  if (/agent/i.test(m)) return "agent_error";
  return "other";
}
