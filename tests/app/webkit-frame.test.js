// A panel Morse draws over an app, and a page added to the Morse window, run in
// frame.html. On a Mac that is WebKit on a custom scheme, where 'self' matches
// nothing in a sandboxed frame: frame.js was refused and every panel was blank
// (seen for real in Finder, 2026-12-20). Chromium loads it, so only the real
// web view shows it.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { cspFor } from "../../app/shell.js";
import { tempDir } from "../helpers/home.js";

const run = promisify(execFile);
const HERE = import.meta.dirname;
const noSwift = process.platform !== "darwin" ? "macOS only" : await run("xcrun", ["--find", "swiftc"]).then(() => false, () => "needs Xcode's command line tools");

test("the sandboxed frame draws in the Mac's web view, and reaches nothing else", { skip: noSwift, timeout: 120_000 }, async () => {
  const exe = path.join(tempDir("morse-webkit-"), "webkit-frame");
  await run("xcrun", ["swiftc", "-o", exe, path.join(HERE, "webkit-frame.swift")]);
  const { stdout } = await run(exe, [path.join(HERE, "../../app/ui"), cspFor("/parts.html"), cspFor("/frame.html")]);
  const got = JSON.parse(stdout.trim());
  assert.deepEqual(got.slice(0, 2), ["morse:frame-ready", "drew: drawn"], "its script runs, and the page is drawn");
  assert.deepEqual(got.slice(2).sort(), ["network blocked", "other file blocked", "parent blocked"]);
});
