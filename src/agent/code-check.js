// Checks the code the agent writes before it runs anywhere: mod parts (web,
// native, ui overlay) and Morse Backend feature folders. Nothing here runs the
// code: JavaScript is compiled, never called; ES modules are parsed by
// `node --check` in a child; SQL migrations run against a throwaway in-memory
// database in a worker thread with a time, size and memory cap.
//
//   checkParts(parts)            -> { ok, problems }   the parts mod_preview would apply
//   checkFeature(dir)            -> { ok, problems }   a feature folder backend_deploy_feature would deploy
//   checkFile(abs, rel)          -> { ok, problems }   one file in the workspace
//   formatProblems(problems)     -> text for a ToolError
//
// A problem: { where, line?, column?, severity: "error"|"warning", message, excerpt? }.
// Errors are what would fail for sure (a syntax error, a SQL error, a broken
// feature.json). Warnings are the mistakes Morse sees agents make that run but
// misbehave: a listener Undo can't take away, a JSON.parse on a body Morse
// already parsed, a native replacement that returns nothing.
//
// Wrappers match what really runs the code, so a line number here is the line
// in the agent's own text: web js as the kit's `function (morse) {…}`
// (src/adapters/web/kit.js partFunction), native bodies as Frida's
// `Function(params…, body)` (src/adapters/native/agent.js compile), a web
// overlay's js as a plain script (app/renderer/src/parts/model.ts).

import vm from "node:vm";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { validateManifest } from "../../backend/src/manifest.js";
import { ALLOWED_BUILTINS } from "../../backend/src/sandbox.js";
import { validatePart } from "../mods/schema.js";
import { spawnNode } from "../shared/spawn-node.js";
import { viewBodies } from "../adapters/native/view.js";

export const MAX_SOURCE = 1024 * 1024;       // per piece of code, like the workspace's file cap
const MAX_PROBLEMS = 40;
const CHECK_MS = 10_000;                      // node --check, and the migration dry run
const MIGRATION_DB_PAGES = 16_384;            // 64 MB at 4 KB pages
const MIGRATION_HEAP_MB = 96;

// A child Node gets no environment of the service's (keys, tokens): only what
// Windows needs for Node to start at all.
const childEnv = () => (process.platform === "win32" ? { SystemRoot: process.env.SystemRoot || "C:\\Windows" } : {});

const problem = (where, severity, message, extra = {}) => ({ where, severity, message, ...extra });
const done = (problems) => {
  const list = problems.slice(0, MAX_PROBLEMS);
  return { ok: !list.some((p) => p.severity === "error"), problems: list, ...(problems.length > MAX_PROBLEMS && { more: problems.length - MAX_PROBLEMS }) };
};

// ---------------------------------------------------------------- JavaScript

// One line of source with a caret under the column, for the model to see where.
function excerptAt(src, line, column) {
  const text = String(src).split(/\r?\n/)[line - 1];
  if (text == null) return undefined;
  const shown = text.length > 200 ? text.slice(Math.max(0, (column || 1) - 100), Math.max(0, (column || 1) - 100) + 200) : text;
  return column ? `${shown}\n${" ".repeat(Math.max(0, Math.min(column - 1, shown.length)))}^` : shown;
}

// Compile `src` inside `head`…`tail` without running it. On a syntax error,
// the line in the agent's own text (the wrapper's lines taken off) and column.
export function compileError(src, { head = "", tail = "", name = "code" } = {}) {
  const text = String(src ?? "");
  if (text.length > MAX_SOURCE) return { message: `is larger than ${MAX_SOURCE / 1024} KB`, line: null, column: null };
  const offset = head.split("\n").length - 1;
  try {
    // Compiled only: new vm.Script parses and compiles, it never runs the code.
    new vm.Script(`${head}${text}${tail}`, { filename: name });
    return null;
  } catch (e) {
    if (!(e instanceof SyntaxError) && e?.name !== "SyntaxError") return { message: String(e?.message || e), line: null, column: null };
    // V8 puts "<filename>:<line>" first in a SyntaxError's stack, then the
    // line and a caret under the column.
    const stack = String(e.stack || "");
    const at = new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:(\\d+)`).exec(stack);
    const caret = /\n( *)\^/.exec(stack);
    let line = at ? Number(at[1]) - offset : null;
    let column = caret ? caret[1].length + 1 : null;
    if (line != null && line < 1) { line = 1; column = null; }
    const lines = text.split(/\r?\n/).length;
    if (line != null && line > lines) { line = lines; column = null; }
    return { message: e.message, line, column };
  }
}

const WEB_HEAD = "(function (morse) {\n";
const WEB_TAIL = "\n})";
// Frida's Function(params..., body) wraps the body as `function anonymous(params\n) {\n body \n}`.
const fnHead = (params) => `(function anonymous(${params.join(",")}\n) {\n`;
const FN_TAIL = "\n})";

function jsProblems(where, src, { head, tail, name }, extraHint) {
  const err = compileError(src, { head, tail, name });
  if (!err) return [];
  let message = `doesn't compile: ${err.message}`;
  if (/await is only valid|Unexpected reserved word/.test(err.message) && /\bawait\b/.test(src)) message += extraHint?.await || "";
  return [problem(where, "error", message, {
    ...(err.line != null && { line: err.line }), ...(err.column != null && { column: err.column }),
    ...(err.line != null && { excerpt: excerptAt(src, err.line, err.column) }),
  })];
}

// The line (1-based) where a regex match starts, for lint findings.
const lineOf = (src, index) => src.slice(0, index).split("\n").length;
function findAll(re, src) {
  const out = [];
  const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
  let m;
  while ((m = g.exec(src)) && out.length < 5) { out.push(m); if (m[0].length === 0) g.lastIndex++; }
  return out;
}
// Comments and string contents blanked (same length, same lines), so lint
// rules don't fire on text inside them. Template literals' ${…} stay code.
export function codeOnly(src) {
  let out = "", i = 0;
  const s = String(src);
  const n = s.length;
  const blank = (t) => t.replace(/[^\n]/g, " ");
  while (i < n) {
    const c = s[i], d = s[i + 1];
    if (c === "/" && d === "/") { const j = s.indexOf("\n", i); const e = j < 0 ? n : j; out += blank(s.slice(i, e)); i = e; continue; }
    if (c === "/" && d === "*") { const j = s.indexOf("*/", i + 2); const e = j < 0 ? n : j + 2; out += blank(s.slice(i, e)); i = e; continue; }
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < n && s[j] !== c && s[j] !== "\n") j += s[j] === "\\" ? 2 : 1;
      out += c + blank(s.slice(i + 1, Math.min(j, n))) + (j < n && s[j] === c ? c : "");
      i = j < n && s[j] === c ? j + 1 : j;
      continue;
    }
    if (c === "`") {
      let j = i + 1;
      out += "`";
      while (j < n && s[j] !== "`") {
        if (s[j] === "\\") { out += "  "; j += 2; continue; }
        if (s[j] === "$" && s[j + 1] === "{") {
          // Keep the expression as code, up to its matching brace.
          let depth = 1, k = j + 2;
          while (k < n && depth) { if (s[k] === "{") depth++; else if (s[k] === "}") depth--; k++; }
          out += s.slice(j, k); j = k; continue;
        }
        out += s[j] === "\n" ? "\n" : " ";
        j++;
      }
      if (j < n) { out += "`"; j++; }
      i = j;
      continue;
    }
    out += c; i++;
  }
  return out;
}

// What runs but misbehaves in a web part (the kit's rules, src/adapters/web/kit.js).
function webLint(where, js) {
  const code = codeOnly(js);
  const out = [];
  const warn = (re, message) => { for (const m of findAll(re, code)) out.push(problem(where, "warning", message, { line: lineOf(code, m.index), excerpt: excerptAt(js, lineOf(code, m.index)) })); };
  const cleans = /\bmorse\.cleanup\s*\(/.test(code);
  if (!cleans) {
    warn(/(?<![\w$.])(?:window\.|globalThis\.|self\.)?(setInterval|setTimeout|requestAnimationFrame)\s*\(/, "a timer made outside the kit keeps running after Undo: use morse.setTimeout / morse.setInterval / morse.raf, or register its removal with morse.cleanup(fn)");
    warn(/\.addEventListener\s*\(/, "a listener added outside the kit stays after Undo: use morse.on(target, type, fn), or register its removal with morse.cleanup(fn)");
    warn(/\bnew\s+(?:window\.)?MutationObserver\s*\(/, "an observer made outside the kit keeps running after Undo: use morse.observe or morse.watch, or register its disconnect with morse.cleanup(fn)");
    warn(/\bdocument\.createElement\s*\(/, "an element made with document.createElement stays after Undo: make it with morse.el(tag, props, ...children), or remove it in morse.cleanup(fn)");
  }
  warn(/\bJSON\.parse\s*\(\s*[\w$.]*\.body\s*\)/, "morse.backend(...) already parses a JSON reply: `body` is the value, so JSON.parse(body) throws or double-decodes. Use the body as it is");
  // The address is inside a string, which codeOnly blanks: matched on the text
  // itself, and kept only where `fetch` is code (not in a comment or string).
  for (const m of findAll(/\bfetch\s*\(\s*['"`]https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])/, js)) {
    if (code.slice(m.index, m.index + 5) !== "fetch") continue;
    const line = lineOf(js, m.index);
    out.push(problem(where, "warning", "the page can't reach the Morse Backend directly (no token, and the app's CSP): call it with morse.backend('<id>').get/post/call", { line, excerpt: excerptAt(js, line) }));
  }
  for (const m of code.matchAll(/(?<![\w$.])morse\.([A-Za-z_$][\w$]*)/g)) {
    if (KIT_MEMBERS.has(m[1]) || out.length > 20) continue;
    const line = lineOf(code, m.index);
    out.push(problem(where, "warning", `the kit has no member "${m[1]}": morse has ${[...KIT_MEMBERS].join(", ")} (program only when the part declares it)`, { line, excerpt: excerptAt(js, line) }));
  }
  return out;
}
// What the kit gives a web part as `morse` (src/adapters/web/kit.js api()).
export const KIT_MEMBERS = new Set(["el", "css", "cssDeep", "on", "watch", "observe", "setTimeout", "setInterval", "raf", "$", "$$", "$deep", "$$deep", "cleanup", "backend", "audio", "program"]);

// What runs but misbehaves in a native body (src/adapters/native/agent.js).
function nativeLint(where, action) {
  const out = [];
  if (action?.kind === "replace" && typeof action.body === "string") {
    const code = codeOnly(action.body);
    const ret = String(action.retType || "void");
    if (ret !== "void" && !/\breturn\b/.test(code)) {
      out.push(problem(`${where}.body`, "warning", `the function returns ${ret}, but the body has no return: its callers get undefined. Return a value, or return orig(...args) to keep the app's own result`));
    }
    if (/\bawait\b/.test(code)) out.push(problem(`${where}.body`, "warning", "a replace body runs on the app's thread and must return at once: it can start a backend call, not await it. Do the waiting in an observe or advanced body"));
  }
  if (action?.kind === "advanced" && typeof action.script === "string" && !/\breturn\b/.test(codeOnly(action.script))) {
    out.push(problem(`${where}.script`, "error", "an advanced script must return its cleanup function (end it with 'return () => { /* detach what it attached */ };'), or it is refused"));
  }
  return out;
}

// Unbalanced braces, brackets, parentheses, comments or strings in CSS: the
// browser drops the rest of the sheet silently.
export function cssProblems(where, css) {
  const s = String(css ?? "");
  if (s.length > MAX_SOURCE) return [problem(where, "error", `is larger than ${MAX_SOURCE / 1024} KB`)];
  const stack = [];
  let line = 1;
  const pairs = { "}": "{", ")": "(", "]": "[" };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "\n") { line++; continue; }
    if (c === "/" && s[i + 1] === "*") {
      const j = s.indexOf("*/", i + 2);
      if (j < 0) return [problem(where, "error", "a comment opened here is never closed (*/)", { line, excerpt: excerptAt(s, line) })];
      line += (s.slice(i, j).match(/\n/g) || []).length; i = j + 1; continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < s.length && s[j] !== c && s[j] !== "\n") j += s[j] === "\\" ? 2 : 1;
      if (s[j] !== c) return [problem(where, "error", "a string opened here is never closed", { line, excerpt: excerptAt(s, line) })];
      i = j; continue;
    }
    if (c === "{" || c === "(" || c === "[") stack.push({ c, line });
    else if (pairs[c]) {
      const top = stack.pop();
      if (!top || top.c !== pairs[c]) return [problem(where, "error", `"${c}" here has no matching "${pairs[c]}"`, { line, excerpt: excerptAt(s, line) })];
    }
  }
  if (stack.length) { const t = stack[stack.length - 1]; return [problem(where, "error", `"${t.c}" opened here is never closed`, { line: t.line, excerpt: excerptAt(s, t.line) })]; }
  return [];
}

// ---------------------------------------------------------------- mod parts

/** Every problem in the parts mod_preview would apply. Pure: nothing runs. */
export function checkParts(parts) {
  const problems = [];
  if (!Array.isArray(parts)) return done([problem("parts", "error", "must be an array of parts")]);
  parts.forEach((part, i) => {
    const at = `parts[${i}]`;
    const v = validatePart(part);
    if (!v.ok) for (const e of v.errors || []) problems.push(problem(at, "error", e));
    if (!part || typeof part !== "object") return;
    if (part.kind === "web") {
      if (typeof part.css === "string") problems.push(...cssProblems(`${at}.css`, part.css));
      if (typeof part.js === "string") {
        problems.push(...jsProblems(`${at}.js`, part.js, { head: WEB_HEAD, tail: WEB_TAIL, name: `${at}.js` },
          { await: ". The body is not async: put the waiting in (async () => { … })() inside it" }));
        problems.push(...webLint(`${at}.js`, part.js));
      }
    }
    if (part.kind === "native" && part.action && typeof part.action === "object") {
      const a = part.action;
      const bodies = [
        ["onEnter", ["args", "log", "emit", "morse"]],
        ["onLeave", ["retval", "log", "emit", "morse"]],
        ["body", ["orig", "log", "args", "morse"]],
        ["script", ["log", "emit", "spec", "address", "morse"]],
      ];
      for (const [key, params] of bodies) {
        if (typeof a[key] !== "string") continue;
        problems.push(...jsProblems(`${at}.action.${key}`, a[key], { head: fnHead(params), tail: FN_TAIL, name: `${at}.action.${key}` }));
      }
      if (a.kind === "view") {
        for (const [where, body, params] of viewBodies(a)) problems.push(...jsProblems(`${at}.action.${where}`, body, { head: fnHead(params), tail: FN_TAIL, name: `${at}.action.${where}` }));
      }
      if (a.kind === "webview") {
        if (typeof a.css === "string") problems.push(...cssProblems(`${at}.action.css`, a.css));
        if (typeof a.js === "string") problems.push(...jsProblems(`${at}.action.js`, a.js, { head: "", tail: "", name: `${at}.action.js` }));
      }
      problems.push(...nativeLint(`${at}.action`, a));
    }
    if (part.kind === "ui" && part.overlay && typeof part.overlay === "object") {
      const o = part.overlay;
      if (typeof o.js === "string") problems.push(...jsProblems(`${at}.overlay.js`, o.js, { head: "", tail: "", name: `${at}.overlay.js` }));
      if (typeof o.css === "string") problems.push(...cssProblems(`${at}.overlay.css`, o.css));
    }
  });
  return done(problems);
}

// ---------------------------------------------------------------- backend features

const BUILTIN = (spec) => spec.startsWith("node:") ? spec.slice(5) : spec;
const NODE_BUILTINS = new Set(["assert", "async_hooks", "buffer", "child_process", "cluster", "console", "constants", "crypto", "dgram", "diagnostics_channel", "dns", "domain", "events", "fs", "http", "http2", "https", "inspector", "module", "net", "os", "path", "perf_hooks", "process", "punycode", "querystring", "readline", "repl", "sqlite", "stream", "string_decoder", "sys", "test", "timers", "tls", "trace_events", "tty", "url", "util", "v8", "vm", "wasi", "worker_threads", "zlib"]);

// The names a module exports, read from its text. null when it re-exports
// from elsewhere (export * from …), where the text alone can't say.
export function exportNames(src) {
  const code = codeOnly(src);
  if (/\bexport\s*\*/.test(code)) return null;
  const names = new Set();
  for (const m of code.matchAll(/\bexport\s+(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/g)) names.add(m[1]);
  for (const m of code.matchAll(/\bexport\s+class\s+([A-Za-z_$][\w$]*)/g)) names.add(m[1]);
  for (const m of code.matchAll(/\bexport\s+(?:const|let|var)\s+([^;=]+?)\s*=/g)) {
    for (const n of m[1].replace(/[{}[\]]/g, " ").split(",")) { const id = n.split(":").pop().trim(); if (/^[A-Za-z_$][\w$]*$/.test(id)) names.add(id); }
  }
  for (const m of code.matchAll(/\bexport\s*\{([^}]*)\}/g)) {
    for (const n of m[1].split(",")) { const id = n.trim().split(/\s+as\s+/).pop().trim(); if (id) names.add(id); }
  }
  if (/\bexport\s+default\b/.test(code)) names.add("default");
  return names;
}

// What a feature's handler code does that the backend's sandbox refuses
// (backend/src/sandbox.js): node modules other than the pure ones, the global
// fetch, process.env, require.
function handlerLint(rel, src, { packages }) {
  const code = codeOnly(src);
  const out = [];
  const at = (index) => ({ line: lineOf(code, index), excerpt: excerptAt(src, lineOf(code, index)) });
  // Import specifiers live in strings, which codeOnly blanks: read them from the
  // original text at the positions codeOnly kept as code.
  const importRe = /\b(?:import|export)\s[^;'"`]*?from\s*(['"])([^'"\n]+)\1|\bimport\s*\(\s*(['"])([^'"\n]+)\3\s*\)|\bimport\s*(['"])([^'"\n]+)\5/g;
  for (const m of src.matchAll(importRe)) {
    if (code.slice(m.index, m.index + 6) !== src.slice(m.index, m.index + 6)) continue; // inside a comment or string
    const spec = m[2] || m[4] || m[6];
    const name = BUILTIN(spec);
    if (spec.startsWith(".") || spec.startsWith("/")) continue;
    if (spec.startsWith("node:") || NODE_BUILTINS.has(name.split("/")[0])) {
      if (!ALLOWED_BUILTINS.has(name)) out.push(problem(rel, "error", `imports "${spec}", which a Morse Backend feature can't use (its sandbox refuses it): reach files, the network and programs through ctx (ctx.kv, ctx.blob, ctx.db, ctx.fetch, ctx.secrets)`, at(m.index)));
    } else if (!packages) {
      out.push(problem(rel, "error", `imports the package "${spec}", but feature.json doesn't declare the "packages" capability (with a package.json); without it only the feature's own files and Node's pure modules load`, at(m.index)));
    }
  }
  for (const m of findAll(/(?<![\w$.])fetch\s*\(/, code)) out.push(problem(rel, "warning", "the global fetch is blocked in a feature: use ctx.fetch(url, init), which reaches the hosts in permissions.hosts", at(m.index)));
  for (const m of findAll(/\bprocess\.env\b/, code)) out.push(problem(rel, "warning", "a feature doesn't get the server's environment: read keys with ctx.secrets.get(name), declared in permissions.secrets", at(m.index)));
  for (const m of findAll(/(?<![\w$.])require\s*\(/, code)) out.push(problem(rel, "warning", "handler.js is an ES module: use import, not require", at(m.index)));
  return out;
}

// Whether a file's text is an ES module (it imports or exports): the handler
// and its modules are; a web part's client.js kept beside them is a plain script.
export const isModuleText = (text) => /(^|[;\n}])\s*(import\s*[\w{*'"]|export\s+[\w{*]|export\s*\{)/.test(codeOnly(text));

// `node --check` on a copy of one file's text, as an ES module (.mjs) or a
// script (.cjs), so its type never depends on a package.json nearby: parsed,
// never run. Through Morse's launcher on a Mac (src/shared/spawn-node.js),
// with no environment. Same lines as the file, so line numbers carry over.
export async function moduleSyntax(text, { module = true, timeoutMs = CHECK_MS, spawn = spawnNode } = {}) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "morse-check-"));
  const file = path.join(tmp, module ? "code.mjs" : "code.cjs");
  try {
    await fs.writeFile(file, String(text), { mode: 0o600 });
    return await nodeCheck(file, { timeoutMs, spawn });
  } finally { await fs.rm(tmp, { recursive: true, force: true }).catch(() => {}); }
}

function nodeCheck(abs, { timeoutMs, spawn }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(["--check", abs], { stdio: ["ignore", "ignore", "pipe"], env: childEnv(), windowsHide: true }, { disclaim: true });
    } catch (e) { resolve({ unavailable: String(e?.message || e) }); return; }
    let err = "";
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, timeoutMs);
    child.stderr?.on("data", (c) => { if (err.length < 8192) err += c; });
    child.on("error", (e) => { clearTimeout(timer); resolve({ unavailable: String(e?.message || e) }); });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (signal) return resolve({ unavailable: "the syntax check took too long" });
      if (code === 0) return resolve(null);
      // "<file>:<line>\n<code>\n   ^^^\n\nSyntaxError: <message>"
      const at = /:(\d+)\r?\n/.exec(err);
      const caret = /\n( *)\^/.exec(err);
      const msg = /^(SyntaxError|ReferenceError|TypeError|Error)[^\n]*$/m.exec(err);
      resolve({ message: msg ? msg[0] : err.trim().split("\n").pop() || "doesn't parse", line: at ? Number(at[1]) : null, column: caret ? caret[1].length + 1 : null });
    });
  });
}

// The migrations, in name order, against a throwaway in-memory database, in a
// child process of its own that is killed past its time: SQL can loop for
// ever or ask for any amount of memory, so it never runs in the service. The
// database is capped (page count, and SQLite's own heap limit, which is
// per process and so only this child's), and no file is ever opened.
const MIGRATE_SCRIPT = `
const { DatabaseSync, constants: C = {} } = require("node:sqlite");
const OTHER_FILES = /\\battach\\b|\\bdetach\\b|\\bvacuum\\b[\\s\\S]*\\binto\\b/i;
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { input += c; });
process.stdin.on("end", () => {
  const out = [];
  const db = new DatabaseSync(":memory:");
  try { db.enableDefensive && db.enableDefensive(true); } catch {}
  // As the worker does (backend/src/worker.js guardDb): SQLite's own authorizer
  // refuses ATTACH and DETACH where Node has it, on top of the text check.
  try { if (typeof db.setAuthorizer === "function" && C.SQLITE_ATTACH != null) db.setAuthorizer((a) => (a === C.SQLITE_ATTACH || a === C.SQLITE_DETACH ? C.SQLITE_DENY : C.SQLITE_OK)); } catch {}
  try {
    db.exec("PRAGMA hard_heap_limit = ${MIGRATION_HEAP_MB * 1024 * 1024}; PRAGMA max_page_count = ${MIGRATION_DB_PAGES}; PRAGMA foreign_keys = ON;");
    for (const { name, sql } of JSON.parse(input)) {
      if (OTHER_FILES.test(sql)) { out.push({ name, message: "can't ATTACH, DETACH or VACUUM INTO: a feature's database reaches only its own file" }); break; }
      try { db.exec("BEGIN"); db.exec(sql); db.exec("COMMIT"); }
      catch (e) { try { db.exec("ROLLBACK"); } catch {} out.push({ name, message: String((e && e.message) || e) }); break; }
    }
  } finally { try { db.close(); } catch {} }
  process.stdout.write(JSON.stringify(out));
});
`;

export function migrationProblems(files, { timeoutMs = CHECK_MS, spawn = spawnNode } = {}) {
  if (!files.length) return Promise.resolve([]);
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(["--no-warnings", `--max-old-space-size=${MIGRATION_HEAP_MB}`, "-e", MIGRATE_SCRIPT], { stdio: ["pipe", "pipe", "pipe"], env: childEnv(), windowsHide: true }, { disclaim: true });
    } catch (e) { resolve([{ name: null, severity: "warning", message: `couldn't check the migrations (${e?.message || e}); the deploy still runs them` }]); return; }
    let out = "", err = "", settled = false;
    const finish = (v) => { if (settled) return; settled = true; clearTimeout(timer); try { child.kill("SIGKILL"); } catch {} resolve(v); };
    const timer = setTimeout(() => finish([{ name: null, message: `took longer than ${timeoutMs / 1000}s against an empty database: a migration loops or does far too much work` }]), timeoutMs);
    child.stdout.on("data", (c) => { if (out.length < 1 << 20) out += c; });
    child.stderr.on("data", (c) => { if (err.length < 8192) err += c; });
    child.on("error", (e) => finish([{ name: null, severity: "warning", message: `couldn't check the migrations (${e?.message || e}); the deploy still runs them` }]));
    child.on("close", (code) => {
      try { const r = JSON.parse(out); if (Array.isArray(r)) return finish(r); } catch {}
      finish([{ name: null, message: /memory|heap|out of memory/i.test(err) ? "used too much memory against an empty database" : `couldn't be checked (exit ${code}): ${err.trim().split("\n").pop() || "no output"}`, ...(/memory|heap/i.test(err) ? {} : { severity: "warning" }) }]);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(files));
  });
}

async function readText(abs) {
  const st = await fs.stat(abs).catch(() => null);
  if (!st?.isFile()) return null;
  if (st.size > MAX_SOURCE) return { tooBig: true };
  return { text: await fs.readFile(abs, "utf8") };
}

// Every .js/.mjs file under dir, skipping node_modules and dot folders.
async function jsFiles(dir, rel = "") {
  const out = [];
  for (const e of await fs.readdir(path.join(dir, rel), { withFileTypes: true }).catch(() => [])) {
    if (e.name.startsWith(".") || e.name === "node_modules") continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...await jsFiles(dir, r));
    else if (/\.(m?js)$/.test(e.name)) out.push(r);
    if (out.length >= 64) break;
  }
  return out;
}

/** Every problem in a feature folder, before it deploys. `dir` is absolute (already checked to be in the workspace). */
export async function checkFeature(dir, opts = {}) {
  const problems = [];
  const raw = await readText(path.join(dir, "feature.json"));
  if (!raw) return done([problem("feature.json", "error", "is missing: a feature folder needs feature.json")]);
  if (raw.tooBig) return done([problem("feature.json", "error", "is too large")]);
  let json;
  try { json = JSON.parse(raw.text); }
  catch (e) {
    const pos = /position (\d+)/.exec(e.message);
    const line = pos ? lineOf(raw.text, Number(pos[1])) : null;
    return done([problem("feature.json", "error", `isn't valid JSON: ${e.message}`, { ...(line && { line, excerpt: excerptAt(raw.text, line) }) })]);
  }
  const v = validateManifest(json);
  for (const e of v.errors) problems.push(problem("feature.json", "error", e));
  const m = v.manifest;
  if (json.id && path.basename(dir) !== json.id) problems.push(problem("feature.json", "error", `id "${json.id}" must equal the folder's name "${path.basename(dir)}"`));
  const packages = m.permissions.capabilities.includes("packages");

  // The handler module and every other module beside it.
  const handlerAbs = m.handler ? path.join(dir, m.handler) : null;
  let handlerText = null;
  if (handlerAbs) {
    const h = await readText(handlerAbs);
    if (!h) problems.push(problem(m.handler, "error", "is missing: feature.json names it as the handler"));
    else if (h.tooBig) problems.push(problem(m.handler, "error", `is larger than ${MAX_SOURCE / 1024} KB`));
    else handlerText = h.text;
  }
  for (const rel of await jsFiles(dir)) {
    const f = await readText(path.join(dir, rel));
    if (!f || f.tooBig) continue;
    // The handler and every module are ES modules; a plain script beside them
    // (a web part's client.js) is checked as a script and isn't backend code.
    const isModule = rel === m.handler || rel.endsWith(".mjs") || isModuleText(f.text);
    const err = await moduleSyntax(f.text, { ...opts, module: isModule });
    if (err?.unavailable) problems.push(problem(rel, "warning", `the syntax check couldn't run (${err.unavailable}); the deploy still checks it`));
    else if (err) problems.push(problem(rel, "error", `doesn't parse: ${err.message}`, { ...(err.line && { line: err.line, excerpt: excerptAt(f.text, err.line, err.column) }) }));
    if (isModule) problems.push(...handlerLint(rel, f.text, { packages }));
  }

  // Every route's and job's export is in the handler module.
  if (handlerText != null) {
    const names = exportNames(handlerText);
    if (names) {
      for (const r of m.routes) if (!names.has(r.handler)) problems.push(problem(m.handler, "error", `${r.method} ${r.path} names the export "${r.handler}", which ${m.handler} doesn't export (it exports ${[...names].join(", ") || "nothing"})`));
      for (const j of m.jobs) if (!names.has(j)) problems.push(problem(m.handler, "error", `job "${j}" isn't exported by ${m.handler}`));
    }
  }

  // Migrations, in order, against an empty database.
  if (m.database?.migrations) {
    const mdir = path.join(dir, m.database.migrations);
    const names = (await fs.readdir(mdir).catch(() => null));
    if (!names) problems.push(problem(m.database.migrations, "error", "the migrations folder feature.json names doesn't exist"));
    else {
      const files = [];
      for (const name of names.filter((n) => n.endsWith(".sql")).sort()) {
        const f = await readText(path.join(mdir, name));
        if (f?.text != null) files.push({ name, sql: f.text });
        else if (f?.tooBig) problems.push(problem(`${m.database.migrations}/${name}`, "error", "is too large"));
      }
      if (!files.length) problems.push(problem(m.database.migrations, "warning", "has no .sql files: the database starts empty"));
      for (const p of await migrationProblems(files, opts)) {
        problems.push(problem(p.name ? `${m.database.migrations}/${p.name}` : m.database.migrations, p.severity || "error", p.name ? `fails against an empty database: ${p.message}` : p.message));
      }
    }
  }
  return done(problems);
}

/** One file in the workspace, by its kind. */
export async function checkFile(abs, rel = path.basename(abs), opts = {}) {
  const f = await readText(abs);
  if (!f) return done([problem(rel, "error", "no such file")]);
  if (f.tooBig) return done([problem(rel, "error", `is larger than ${MAX_SOURCE / 1024} KB`)]);
  const text = f.text;
  if (/\.json$/i.test(rel)) {
    try { JSON.parse(text); return done([]); }
    catch (e) {
      const pos = /position (\d+)/.exec(e.message);
      const line = pos ? lineOf(text, Number(pos[1])) : null;
      return done([problem(rel, "error", `isn't valid JSON: ${e.message}`, { ...(line && { line, excerpt: excerptAt(text, line) }) })]);
    }
  }
  if (/\.css$/i.test(rel)) return done(cssProblems(rel, text));
  if (/\.sql$/i.test(rel)) {
    const p = await migrationProblems([{ name: rel, sql: text }], opts);
    return done(p.map((x) => problem(rel, x.severity || "error", x.message)));
  }
  if (/\.(m?js|cjs)$/i.test(rel)) {
    const err = await moduleSyntax(text, { ...opts, module: /\.mjs$/i.test(rel) || (!/\.cjs$/i.test(rel) && isModuleText(text)) });
    if (err?.unavailable) return done([problem(rel, "warning", `the syntax check couldn't run (${err.unavailable})`)]);
    if (err) return done([problem(rel, "error", `doesn't parse: ${err.message}`, { ...(err.line && { line: err.line, excerpt: excerptAt(text, err.line, err.column) }) })]);
    return done([]);
  }
  return done([problem(rel, "warning", "Morse checks .js, .mjs, .json, .css and .sql files; this one wasn't checked")]);
}

/** Problems as plain lines for the model: errors first. */
export function formatProblems(problems = []) {
  const order = [...problems].sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "error" ? -1 : 1));
  return order.map((p) => {
    const where = `${p.where}${p.line ? `:${p.line}${p.column ? `:${p.column}` : ""}` : ""}`;
    return `- ${p.severity} ${where}: ${p.message}${p.excerpt ? `\n    ${p.excerpt.replace(/\n/g, "\n    ")}` : ""}`;
  }).join("\n");
}

export default { checkParts, checkFeature, checkFile, formatProblems };
