// A test run sends no usage statistics, however it is started: the whole suite,
// one file, or a real-agent run in demo/. A release carries the real key, and
// POSTHOG_KEY can be set on anyone's computer.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { telemetryConfig } from "../../src/telemetry/index.js";

const ROOT = path.resolve(import.meta.dirname, "..", "..");
const read = (f) => readFileSync(path.join(ROOT, f), "utf8");
const KEYED = { ...process.env, POSTHOG_KEY: "phc_a" };
delete KEYED.MORSE_TELEMETRY;
delete KEYED.DO_NOT_TRACK;
// The key a process started this way would report with.
const keyOf = (...args) => {
  const r = spawnSync(process.execPath, [...args, "--input-type=module", "-e", 'const { telemetryConfig } = await import("./src/telemetry/index.js"); console.log(telemetryConfig().key)'], { cwd: ROOT, env: KEYED, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};

test("bun run test: every test file, and what it starts, has the statistics off", () => {
  assert.equal(keyOf(), "phc_a", "a process that isn't told would send them");
  const [, helper] = /node --import (\S+) --test /.exec(JSON.parse(read("package.json")).scripts.test) || [];
  assert.ok(helper, "the test script loads the helper into every file");
  assert.equal(keyOf("--import", helper), "null");
});

test("a test file run by itself has them off through home.js", async () => {
  await import("../helpers/home.js");
  assert.equal(telemetryConfig({ env: { ...process.env, POSTHOG_KEY: "phc_a" } }).key, null);
  assert.equal(keyOf("--import", "./tests/helpers/home.js"), "null");
});

test("the real-agent runs in demo/ start Morse with them off", () => {
  for (const f of ["demo/e2e-real/run.mjs", "demo/e2e-real/run-built.mjs", "demo/e2e-native/run.mjs", "demo/e2e-native/run-mousepad.mjs"]) {
    const [, given] = /^(?:let|const) env = \{ \.\.\.process\.env, (.*) \};$/m.exec(read(f)) || [];
    assert.match(given || "", /MORSE_TELEMETRY: "off", DO_NOT_TRACK: "1"/, f);
  }
});
