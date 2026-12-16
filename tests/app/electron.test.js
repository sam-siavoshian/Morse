// The Electron the desktop shell runs on: a release that still gets security
// fixes, and the shell's code kept to what that release allows (its breaking
// changes: https://www.electronjs.org/docs/latest/breaking-changes).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "app");
const read = (f) => readFileSync(path.join(APP, f), "utf8");
const pkg = JSON.parse(read("package.json"));

test("the shell is pinned to an exact Electron that still gets security fixes (45 or later)", () => {
  const v = pkg.devDependencies.electron;
  assert.match(v, /^\d+\.\d+\.\d+$/, "an exact version, so every build ships the same Electron");
  assert.ok(Number(v.split(".")[0]) >= 45, `Electron ${v} no longer gets security fixes`);
});

test("every window keeps context isolation and the sandbox on, and Node off", () => {
  for (const file of ["main.js", "shell.js", "parts.js"]) {
    const prefs = [...read(file).matchAll(/webPreferences:\s*\{([^}]*)\}/g)].map((m) => m[1]);
    assert.ok(prefs.length >= 1, `${file} opens a window`);
    for (const p of prefs) {
      assert.match(p, /contextIsolation: true/, `${file}: ${p}`);
      assert.match(p, /sandbox: true/, `${file}: ${p}`);
      assert.match(p, /nodeIntegration: false/, `${file}: ${p}`);
    }
  }
});

test("the preload needs nothing a sandboxed preload lost in Electron 45", () => {
  // Electron 45 took Buffer, setImmediate, clearImmediate and the events,
  // timers and url modules away from sandboxed preloads: only `electron` loads.
  const src = read("preload.cjs");
  const code = src.replace(/^\s*\/\/.*$/gm, "");
  for (const name of ["Buffer", "setImmediate", "clearImmediate"]) assert.doesNotMatch(code, new RegExp(`\\b${name}\\b`), name);
  const required = [];
  const electron = { contextBridge: { exposeInMainWorld() {} }, ipcRenderer: { on() {}, removeListener() {}, send() {}, invoke: async () => {} } };
  // A context with only what Electron 45 gives a sandboxed preload.
  vm.runInNewContext(src, { require: (m) => { required.push(m); return electron; }, process: { platform: "linux" } });
  assert.deepEqual(required, ["electron"]);
});

test("the shell waits for the clipboard, whose writeText returns a promise since Electron 44", () => {
  const main = read("main.js");
  const calls = [...main.matchAll(/(await\s+)?clipboard\.(\w+)\(/g)];
  assert.ok(calls.length >= 1, "main.js copies a shared feature to the clipboard");
  for (const [all, awaited, method] of calls) {
    assert.ok(["writeText", "readText", "read", "write", "clear", "has"].includes(method), `clipboard.${method} is gone in Electron 44`);
    assert.ok(awaited, `${all.trim()} is awaited, so a failed copy is caught rather than an unhandled rejection`);
  }
});

test("quitting never waits on the service for ever: each step that asks it has a deadline", () => {
  const main = read("main.js");
  const quit = main.slice(main.indexOf("async function quit()"), main.indexOf("app.whenReady()"));
  assert.match(quit, /await bounded\(closeSession\(\), \d+\)/, "a service that stopped answering mustn't keep Morse open");
  assert.match(quit, /bounded\(ownService\.stop\(\), \d+\)/);
  assert.doesNotMatch(quit, /await closeSession\(\);/);
  assert.match(main, /const bounded = \(p, ms\) => Promise\.race\(\[Promise\.resolve\(p\)\.catch\(\(\) => \{\}\), sleep\(ms\)\]\)/);
});
