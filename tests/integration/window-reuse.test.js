// The native host: a window made right after another one closed still loads
// its page. On a Mac a closed window's NSWindow could be freed before its
// Destroyed event was handled; the next window could get the same address,
// tao's name for a window, and that Destroyed was taken for the new window.
// Tauri then dropped the new window's web view: its page never loaded and the
// shell never heard did-finish-load or ready-to-show (the Morse window didn't
// appear). The host now holds each NSWindow until its Destroyed event
// (platform::keep_window).
//
// Runs the debug host (cargo build --manifest-path app/host/Cargo.toml) with
// tests/integration/fixtures/window-reuse-shell.mjs as its shell. Its windows
// are hidden. Skips off a Mac or when the debug host isn't built.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const HOST = path.join(ROOT, "app/host/target/debug/morse-host");
const SHELL = path.join(ROOT, "tests/integration/fixtures/window-reuse-shell.mjs");
const skip = process.platform !== "darwin" ? "the race was in macOS window naming"
  : !existsSync(HOST) ? "the debug host isn't built (cargo build --manifest-path app/host/Cargo.toml)"
  : false;

test("a window made just after another closes still loads its page", { skip, timeout: 120_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "morse-window-reuse-"));
  const home = path.join(dir, "home");
  mkdirSync(home);
  try {
    const env = {
      HOME: process.env.HOME, PATH: process.env.PATH, TMPDIR: process.env.TMPDIR || tmpdir(),
      MORSE_SHELL: SHELL,
      MORSE_NODE: process.execPath, // a debug host runs this Node instead of downloading one
      MORSE_DATA_DIR: path.join(dir, "data"),
      MORSE_HOME: home,
    };
    const child = spawn(HOST, [], { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    const stop = setTimeout(() => child.kill("SIGKILL"), 100_000);
    const code = await new Promise((resolve) => child.on("exit", (c, s) => resolve(c ?? s)));
    clearTimeout(stop);
    assert.match(out, /\[reuse\] ok 20/, `the host said:\n${out.slice(-4000)}`);
    assert.equal(code, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
