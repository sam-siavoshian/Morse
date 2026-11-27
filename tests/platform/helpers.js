// Shared bits of the live platform tests (tests/platform/*.test.js), which run
// only on their own OS, against real apps that ship with it.
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { createHost } from "../../src/targets/index.js";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(fn, ms = 15000, every = 200) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await Promise.resolve().then(fn).catch(() => null);
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(every);
  }
}

// stdout, or { error, stdout, stderr } when the program failed.
export function exec(file, args, { timeout = 60000, ...opts } = {}) {
  return new Promise((resolve) => {
    execFile(file, args, { encoding: "utf8", timeout, killSignal: "SIGKILL", windowsHide: true, maxBuffer: 32 << 20, ...opts }, (err, stdout, stderr) =>
      resolve(err ? { error: err.message, code: err.code, stdout, stderr } : stdout));
  });
}

// The rows of the real process table, through Morse's own host.
export function processes() {
  return createHost().process.listProcesses();
}

// The Chromium-family browser process (not a --type= helper) started with this port.
export function browserPid(port) {
  const row = processes().find((p) => p.cmd.includes(`--remote-debugging-port=${port}`) && !/\s"?--type=/.test(p.cmd));
  return row ? row.pid : null;
}

export function playwrightChromium() {
  const require = createRequire(import.meta.url);
  for (const spec of ["playwright", "playwright-core"]) {
    try { const c = require(spec).chromium; const p = c.executablePath(); if (p && existsSync(p)) return c; } catch {}
  }
  return null;
}

// Report what the OS said, so a CI log shows the facts behind a pass or a skip.
export function note(t, label, value) {
  t.diagnostic(`${label}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
}
