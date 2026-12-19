// The checks Morse runs on the agent's code before it reaches an app or the
// Morse Backend (src/agent/code-check.js): syntax with the agent's own line
// numbers, the kit mistakes that run but misbehave, and feature folders
// (feature.json, modules, exports, imports, migrations) without deploying.
import { tempDir } from "../helpers/home.js";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdirSync, writeFileSync, cpSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { checkParts, checkFeature, checkFile, compileError, codeOnly, cssProblems, exportNames, formatProblems, migrationProblems } from "../../src/agent/code-check.js";

const EXAMPLES = fileURLToPath(new URL("../../backend/examples/", import.meta.url));
const errorsOf = (r) => r.problems.filter((p) => p.severity === "error");
const warningsOf = (r) => r.problems.filter((p) => p.severity === "warning");

function feature(files) {
  const root = tempDir("morse-check-");
  let id = "f";
  try { id = JSON.parse(files["feature.json"]).id || "f"; } catch {}
  const dir = path.join(root, id);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}
const manifest = (extra = {}) => JSON.stringify({ id: "notes", title: "Notes", handler: "handler.js", routes: [{ method: "GET", path: "/list", handler: "list" }], ...extra });

// ---------------------------------------------------------------- JavaScript

test("a syntax error in a web part's js is reported at its own line and column, nothing run", () => {
  globalThis.__ranByCheck = false;
  const r = checkParts([{ kind: "web", js: "globalThis.__ranByCheck = true;\nconst a = 1;\nconst b = (a + ;\n" }]);
  assert.equal(r.ok, false);
  const [e] = errorsOf(r);
  assert.equal(e.where, "parts[0].js");
  assert.equal(e.line, 3);
  assert.match(e.message, /doesn't compile: Unexpected token/);
  assert.match(e.excerpt, /const b = \(a \+ ;\n\s*\^/);
  assert.equal(globalThis.__ranByCheck, false, "compiled, never run");
});

test("top-level await in a web part says the body isn't async", () => {
  const [e] = errorsOf(checkParts([{ kind: "web", js: "const r = await morse.backend('x').get('/a');" }]));
  assert.match(e.message, /not async: put the waiting in \(async \(\) => \{ … \}\)\(\)/);
  assert.equal(e.line, 1);
});

test("valid kit code passes clean; morse.$ and friends are kit members", () => {
  const r = checkParts([{ kind: "web", css: "#a{color:red}", js: [
    "morse.watch('.row', (el) => el.append(morse.el('b', { onclick: () => {} }, 'x')));",
    "morse.on(document, 'keydown', (e) => {});",
    "morse.setInterval(() => {}, 1000); morse.raf(() => {});",
    "const one = morse.$('#a'); const all = morse.$$('a'); morse.$$deep('x'); morse.cssDeep('a{}');",
    "morse.backend('notes').get('/list').then((r) => r.body.items);",
    "// window.setInterval(() => {}, 5) in a comment is fine",
    "const s = 'document.createElement(\"x\") in a string is fine';",
  ].join("\n") }]);
  assert.deepEqual(r.problems, []);
  assert.equal(r.ok, true);
});

test("kit mistakes that run but misbehave are warnings with lines", () => {
  const r = checkParts([{ kind: "web", js: [
    "setInterval(() => tick(), 1000);",
    "document.addEventListener('click', go);",
    "const o = new MutationObserver(() => {});",
    "const d = document.createElement('div');",
    "morse.backend('x').get('/a').then((r) => JSON.parse(r.body));",
    "fetch('http://127.0.0.1:4000/f/x/a');",
    "morse.element('div');",
  ].join("\n") }]);
  assert.equal(r.ok, true, "warnings don't block");
  const w = warningsOf(r);
  const at = (re) => w.find((p) => re.test(p.message));
  assert.equal(at(/timer made outside the kit/).line, 1);
  assert.equal(at(/listener added outside the kit/).line, 2);
  assert.equal(at(/observer made outside the kit/).line, 3);
  assert.equal(at(/document\.createElement stays after Undo/).line, 4);
  assert.equal(at(/already parses a JSON reply/).line, 5);
  assert.equal(at(/can't reach the Morse Backend directly/).line, 6);
  assert.equal(at(/no member "element"/).line, 7);
});

test("registering removal with morse.cleanup silences the Undo warnings", () => {
  const r = checkParts([{ kind: "web", js: "const h = setInterval(f, 10);\nmorse.cleanup(() => clearInterval(h));" }]);
  assert.deepEqual(warningsOf(r), []);
});

test("native bodies compile as Frida compiles them; replace without return and advanced without cleanup are caught", () => {
  const ok = checkParts([{ kind: "native", target: { kind: "export", symbol: "f" }, action: { kind: "observe", onEnter: "emit({ a: args[0].toInt32() })" } }]);
  assert.equal(ok.ok, true, formatProblems(ok.problems));
  const bad = checkParts([{ kind: "native", target: { kind: "export", symbol: "f" }, action: { kind: "observe", onEnter: "emit({ a: args[0] }" } }]);
  assert.equal(bad.ok, false);
  assert.equal(errorsOf(bad)[0].where, "parts[0].action.onEnter");
  assert.equal(errorsOf(bad)[0].line, 1);
  const noReturn = checkParts([{ kind: "native", target: { kind: "export", symbol: "f" }, action: { kind: "replace", retType: "int", argTypes: ["int"], body: "log('hi'); orig(args[0]);" } }]);
  assert.match(warningsOf(noReturn)[0].message, /returns int, but the body has no return/);
  const awaits = checkParts([{ kind: "native", target: { kind: "export", symbol: "f" }, action: { kind: "replace", retType: "void", body: "await morse.backend('x').get('/a');" } }]);
  assert.equal(awaits.ok, false, "await in a non-async body doesn't compile");
  const adv = checkParts([{ kind: "native", action: { kind: "advanced", script: "Interceptor.attach(ptr(1), {});" } }]);
  assert.match(errorsOf(adv).map((p) => p.message).join(" "), /must return its cleanup function/);
});

test("a web overlay's js and css are checked; schema errors come through too", () => {
  const r = checkParts([{ kind: "ui", overlay: { mode: "web", html: "<b>x</b>", js: "let x = ;", css: "b{color:red" } }]);
  const where = errorsOf(r).map((p) => p.where);
  assert.ok(where.includes("parts[0].overlay.js"));
  assert.ok(where.includes("parts[0].overlay.css"));
  const s = checkParts([{ kind: "web" }, { kind: "nope" }]);
  assert.match(formatProblems(s.problems), /web part needs css, js and\/or network/);
  assert.match(formatProblems(s.problems), /part.kind must be one of/);
});

test("CSS: unbalanced braces, unclosed comments and strings, with lines", () => {
  assert.deepEqual(cssProblems("c", "a{color:red}\n@media (x){b{c:d}}"), []);
  assert.equal(cssProblems("c", "a{color:red\nb{}")[0].line, 1);
  assert.match(cssProblems("c", "a{}\n}")[0].message, /no matching "\{"/);
  assert.match(cssProblems("c", "a{}/* x")[0].message, /comment/);
  assert.match(cssProblems("c", "a{content:\"x}")[0].message, /string/);
  assert.deepEqual(cssProblems("c", "a{content:\"}\"}"), [], "a brace in a string isn't a brace");
});

test("compileError: huge code is refused without compiling it", () => {
  const e = compileError("x".repeat(2 * 1024 * 1024));
  assert.match(e.message, /larger than 1024 KB/);
});

test("codeOnly blanks comments and strings but keeps lines and template expressions", () => {
  const src = "a // c\n'b'; `t ${ x } u` /* d\n e */ f";
  const out = codeOnly(src);
  assert.equal(out.length, src.length);
  assert.equal(out.split("\n").length, src.split("\n").length);
  assert.match(out, /\$\{ x \}/);
  assert.doesNotMatch(out, /\/\/ c|d\n e/);
});

// ---------------------------------------------------------------- features

test("the shipped example features check clean", async () => {
  for (const ex of ["send-later", "lyrics", "hello"]) {
    const root = tempDir("morse-ex-");
    const id = JSON.parse((await import("node:fs")).readFileSync(path.join(EXAMPLES, ex, "feature.json"), "utf8")).id;
    const dir = path.join(root, id);
    cpSync(path.join(EXAMPLES, ex), dir, { recursive: true });
    const r = await checkFeature(dir);
    assert.deepEqual(errorsOf(r), [], `${ex}: ${formatProblems(r.problems)}`);
  }
});

test("a feature: bad JSON, syntax errors, missing exports, refused imports, all with lines", async () => {
  const json = await checkFeature(feature({ "feature.json": "{\n  \"id\": \"notes\",\n  oops\n}" }));
  assert.equal(json.ok, false);
  assert.match(formatProblems(json.problems), /feature\.json(:3)?: isn't valid JSON/);

  const dir = feature({
    "feature.json": manifest({ routes: [{ method: "GET", path: "/list", handler: "list" }, { method: "POST", path: "/add", handler: "add" }], jobs: ["sweep"] }),
    "handler.js": "import fs from 'node:fs';\nimport x from 'left-pad';\nexport async function list(req, res, ctx) {\n  return fetch('https://x');\n}\nexport const sweep = async () => process.env.KEY;\n",
    "lib/util.js": "export function f() {\n  return (1 + ;\n}\n",
  });
  const r = await checkFeature(dir);
  assert.equal(r.ok, false);
  const text = formatProblems(r.problems);
  assert.match(text, /error handler\.js:1: imports "node:fs"/);
  assert.match(text, /error handler\.js:2: imports the package "left-pad"/);
  assert.match(text, /POST \/add names the export "add", which handler\.js doesn't export \(it exports list, sweep\)/);
  assert.match(text, /error lib\/util\.js:2(:\d+)?: doesn't parse/);
  assert.match(text, /warning handler\.js:4: the global fetch is blocked/);
  assert.match(text, /warning handler\.js:6: a feature doesn't get the server's environment/);
});

test("a feature: id must match the folder; a named handler file must exist", async () => {
  const dir = feature({ "feature.json": manifest({ id: "other" }) });
  const r = await checkFeature(path.join(path.dirname(dir), "other"));
  assert.match(formatProblems(r.problems), /handler\.js: is missing/);
  const mismatch = path.join(tempDir("morse-check-"), "wrong");
  mkdirSync(mismatch);
  writeFileSync(path.join(mismatch, "feature.json"), manifest());
  writeFileSync(path.join(mismatch, "handler.js"), "export function list() {}\n");
  assert.match(formatProblems((await checkFeature(mismatch)).problems), /id "notes" must equal the folder's name "wrong"/);
});

test("migrations run in order against an empty database: a SQL error names the file", async () => {
  const dir = feature({
    "feature.json": manifest({ database: { migrations: "migrations" } }),
    "handler.js": "export function list() { return []; }\n",
    "migrations/001_init.sql": "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL);",
    "migrations/002_more.sql": "ALTER TABLE notez ADD COLUMN at INTEGER;",
  });
  const r = await checkFeature(dir);
  assert.equal(r.ok, false);
  assert.match(formatProblems(r.problems), /migrations\/002_more\.sql: fails against an empty database: no such table: notez/);
});

test("migrations can't ATTACH, and one that loops for ever is stopped", async () => {
  const attach = await migrationProblems([{ name: "001.sql", sql: "ATTACH DATABASE '/tmp/x.db' AS x;" }]);
  assert.match(attach[0].message, /can't ATTACH/);
  const t0 = Date.now();
  const loop = await migrationProblems([{ name: "001.sql", sql: "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c;" }], { timeoutMs: 1500 });
  assert.match(loop[0].message, /took longer than 1\.5s/);
  assert.ok(Date.now() - t0 < 6000, "stopped near its time");
  const big = await migrationProblems([{ name: "001.sql", sql: "CREATE TABLE t(x); WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c LIMIT 100000000) INSERT INTO t SELECT randomblob(1000) FROM c;" }], { timeoutMs: 8000 });
  assert.equal(big.length, 1, "a migration that fills the disk-less database is stopped by its size cap");
  assert.match(big[0].message, /full|memory|took longer/i);
  assert.deepEqual(await migrationProblems([{ name: "001.sql", sql: "CREATE TABLE t (x INTEGER);" }]), []);
});

test("exportNames reads every export form, and gives up on export *", () => {
  const names = exportNames("export function a(){}\nexport async function b(){}\nexport const c = 1, d = 2;\nexport class E {}\nconst f = 1, g = 2;\nexport { f, g as h };\nexport default function () {}\n// export function nope(){}");
  for (const n of ["a", "b", "c", "E", "f", "h", "default"]) assert.ok(names.has(n), n);
  assert.ok(!names.has("nope"));
  assert.equal(exportNames("export * from './x.js';"), null);
});

test("checkFile: JSON with its line, JS modules, CSS; other files say they weren't checked", async () => {
  const dir = tempDir("morse-file-");
  writeFileSync(path.join(dir, "a.json"), "{\n  \"a\": 1,\n}");
  writeFileSync(path.join(dir, "b.mjs"), "export const x = ;\n");
  writeFileSync(path.join(dir, "c.css"), "a{");
  writeFileSync(path.join(dir, "d.txt"), "hi");
  const a = await checkFile(path.join(dir, "a.json"), "a.json");
  assert.equal(a.ok, false);
  assert.equal(a.problems[0].line, 3);
  const b = await checkFile(path.join(dir, "b.mjs"), "b.mjs");
  assert.equal(b.ok, false);
  assert.equal(b.problems[0].line, 1);
  assert.equal((await checkFile(path.join(dir, "c.css"), "c.css")).ok, false);
  assert.equal((await checkFile(path.join(dir, "d.txt"), "d.txt")).problems[0].severity, "warning");
  assert.equal((await checkFile(path.join(dir, "missing.js"), "missing.js")).ok, false);
});
