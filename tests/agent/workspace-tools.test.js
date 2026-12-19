// The agent's code tools in its workspace (runners/loop.js fileHandlers):
// exact edits that apply all or none, search that can't hang the service,
// line-numbered reads, and a check of every file it writes.
import { tempDir } from "../helpers/home.js";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdirSync, writeFileSync, readFileSync, symlinkSync } from "node:fs";
import { fileHandlers } from "../../src/agent/runners/loop.js";
import { FILE_TOOLS, TOOL_DEFS } from "../../src/agent/tools.js";
import { searchWorkspace } from "../../src/agent/workspace-search.js";

function ws(files = {}) {
  const root = path.join(tempDir("morse-ws-"), "ws");
  mkdirSync(root, { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), text);
  }
  return { root, files: fileHandlers(root), read: (rel) => readFileSync(path.join(root, rel), "utf8") };
}

test("every file tool has a definition, and every definition a handler", () => {
  const { files } = ws();
  assert.deepEqual(FILE_TOOLS.map((t) => t.name).sort(), Object.keys(files).sort());
  assert.ok(TOOL_DEFS.some((t) => t.name === "code_check"));
});

test("workspace_edit: one exact replacement, in place", async () => {
  const { files, read } = ws({ "f/handler.js": "export function list() {\n  return [];\n}\n" });
  const r = await files.workspace_edit({ path: "f/handler.js", edits: [{ old: "return [];", new: "return [1];" }] });
  assert.equal(r.replaced, 1);
  assert.equal(read("f/handler.js"), "export function list() {\n  return [1];\n}\n");
  assert.equal(r.check, undefined, "a clean file adds no check");
});

test("workspace_edit: several edits apply in order; one bad edit changes nothing", async () => {
  const { files, read } = ws({ "a.js": "const a = 1;\nconst b = 2;\n" });
  await files.workspace_edit({ path: "a.js", edits: [{ old: "a = 1", new: "a = 10" }, { old: "a = 10;\nconst b", new: "a = 10;\nlet b" }] });
  assert.equal(read("a.js"), "const a = 10;\nlet b = 2;\n");
  await assert.rejects(files.workspace_edit({ path: "a.js", edits: [{ old: "a = 10", new: "a = 11" }, { old: "nowhere", new: "x" }] }), /Edit 2: the `old` text isn't in a\.js[\s\S]*Nothing was changed/);
  assert.equal(read("a.js"), "const a = 10;\nlet b = 2;\n", "all or none");
});

test("workspace_edit: text found more than once needs more context or all", async () => {
  const { files, read } = ws({ "a.js": "x();\ny();\nx();\n" });
  await assert.rejects(files.workspace_edit({ path: "a.js", edits: [{ old: "x();", new: "z();" }] }), /is in a\.js 2 times \(lines 1, 3\)/);
  const r = await files.workspace_edit({ path: "a.js", edits: [{ old: "x();", new: "z();", all: true }] });
  assert.equal(r.replaced, 2);
  assert.equal(read("a.js"), "z();\ny();\nz();\n");
});

test("workspace_edit: a missed edit points at where its first line is", async () => {
  const { files } = ws({ "a.js": "function f() {\n    return 1;\n}\n" });
  await assert.rejects(files.workspace_edit({ path: "a.js", edits: [{ old: "function f() {\n  return 1;", new: "x" }] }), /its first line, trimmed, is at line 1/);
});

test("workspace_edit: refuses empty, no-op, missing files and $-patterns are literal", async () => {
  const { files, read } = ws({ "a.js": "a\n" });
  await assert.rejects(files.workspace_edit({ path: "a.js", edits: [{ old: "", new: "x" }] }), /non-empty/);
  await assert.rejects(files.workspace_edit({ path: "a.js", edits: [{ old: "a", new: "a" }] }), /are the same/);
  await assert.rejects(files.workspace_edit({ path: "nope.js", edits: [{ old: "a", new: "b" }] }), /create it with workspace_write first/);
  await assert.rejects(files.workspace_edit({ path: "a.js" }), /needs `edits`/);
  await files.workspace_edit({ path: "a.js", old: "a", new: "$& $1 $$" });
  assert.equal(read("a.js"), "$& $1 $$\n", "replacement text is taken as it is");
});

test("workspace_edit and workspace_write stay inside the workspace", { skip: process.platform === "win32" && "symlinks need extra rights on Windows" }, async () => {
  const { root, files } = ws();
  const outside = tempDir("morse-outside-");
  writeFileSync(path.join(outside, "x.js"), "a");
  symlinkSync(outside, path.join(root, "out"));
  await assert.rejects(files.workspace_edit({ path: "out/x.js", edits: [{ old: "a", new: "b" }] }), /outside your workspace/);
  await assert.rejects(files.workspace_edit({ path: "../x.js", edits: [{ old: "a", new: "b" }] }), /outside your workspace/);
  await assert.rejects(files.workspace_write({ path: ".", content: "" }), /not the workspace itself/);
});

test("a write or an edit that breaks the code says where", async () => {
  const { files } = ws();
  const w = await files.workspace_write({ path: "f/handler.js", content: "export function a() {\n  return (1 + ;\n}\n" });
  assert.equal(w.check.ok, false);
  assert.equal(w.check.problems[0].line, 2);
  const j = await files.workspace_write({ path: "f/feature.json", content: "{\n \"id\": \"f\",\n}" });
  assert.equal(j.check.ok, false);
  const fixed = await files.workspace_edit({ path: "f/handler.js", edits: [{ old: "(1 + ;", new: "(1 + 2);" }] });
  assert.equal(fixed.check, undefined);
});

test("workspace_read: whole text, or numbered lines from offset", async () => {
  const { files } = ws({ "a.txt": "one\ntwo\nthree\nfour\n" });
  assert.equal(await files.workspace_read({ path: "a.txt" }), "one\ntwo\nthree\nfour\n");
  const r = await files.workspace_read({ path: "a.txt", offset: 2, limit: 2 });
  assert.deepEqual({ from: r.from, to: r.to, total: r.totalLines }, { from: 2, to: 3, total: 5 });
  assert.equal(r.content, "    2  two\n    3  three");
});

test("workspace_search: text and regex, with file and line; .reference included", async () => {
  const { files } = ws({ "f/handler.js": "export function list() {}\nexport function add() {}\n", ".reference/x/handler.js": "export function list() {}\n", "bin.dat": "list\0\0" });
  const t = await files.workspace_search({ pattern: "function list" });
  assert.deepEqual(t.matches.map((m) => `${m.file}:${m.line}`).sort(), [".reference/x/handler.js:1", "f/handler.js:1"]);
  const r = await files.workspace_search({ pattern: "^export function (add|nope)", regex: true, dir: "f" });
  assert.deepEqual(r.matches, [{ file: "f/handler.js", line: 2, text: "export function add() {}" }]);
  assert.equal((await files.workspace_search({ pattern: "LIST", caseSensitive: true })).total, 0);
  await assert.rejects(files.workspace_search({ pattern: "(" , regex: true }), /isn't a valid regular expression/);
  await assert.rejects(files.workspace_search({ pattern: "x", dir: "../.." }), /outside your workspace/);
});

test("workspace_search: a pattern that backtracks for ever is stopped, and the service keeps running", async () => {
  const root = tempDir("morse-ws-");
  writeFileSync(path.join(root, "a.txt"), "a".repeat(40) + "!");
  let ticks = 0;
  const timer = setInterval(() => ticks++, 20);
  const t0 = Date.now();
  await assert.rejects(searchWorkspace(root, { pattern: "^(a+)+$", regex: true, timeoutMs: 800 }), /took too long/);
  clearInterval(timer);
  assert.ok(Date.now() - t0 < 4000, "stopped near its time");
  assert.ok(ticks >= 10, `the main thread kept running (${ticks} ticks)`);
});

test("workspace_search: many matches are capped, with the total", async () => {
  const { files } = ws({ "a.txt": "hit\n".repeat(300) });
  const r = await files.workspace_search({ pattern: "hit", limit: 5 });
  assert.equal(r.matches.length, 5);
  assert.equal(r.total, 300);
  assert.match(r.truncated, /showing 5 of 300/);
});
