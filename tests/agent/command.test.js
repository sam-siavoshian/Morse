// A command Morse ends (Stop, the time limit, too much output) ends with all it started; one that ended by
// itself is left alone. Real programs, each a child of this test that ends by itself after a while; only the
// code under test signals them.
import { tempDir } from "../helpers/home.js"; // FIRST: sets MORSE_HOME
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createToolHandlers } from "../../src/agent/bridge.js";

const skip = process.platform === "win32" && "shell commands of macOS and Linux";
const ms = (n) => new Promise((r) => setTimeout(r, n));
async function until(fn, timeout, what) {
  for (const end = Date.now() + timeout; Date.now() < end; await ms(20)) if (fn()) return;
  assert.fail(typeof what === "function" ? what() : what);
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code !== "ESRCH"; } };

// script gets a function that names a file; what it writes there is a program's number.
function start(script, { timeoutMs = 60_000 } = {}) {
  const dir = tempDir("morse-command-"), ac = new AbortController();
  const at = (name) => path.join(dir, name);
  const read = (name) => (existsSync(at(name)) ? Number(readFileSync(at(name), "utf8")) : 0);
  const h = createToolHandlers({ workspace: dir, target: { name: "x" }, emit() {}, signal: ac.signal, approveHost: async () => true });
  const result = h.host_run({ command: script(at), cwd: dir, timeoutMs });
  return {
    dir, result, stop: () => ac.abort(),
    pid: async (name) => { await until(() => read(name) > 1, 8000, `${name} runs`); assert.ok(alive(read(name)), `${name} runs`); return read(name); },
  };
}
const gone = (pids, timeout) => until(() => !pids.some(alive), timeout, () => `still there: ${pids.filter(alive)}`);

// The shell that Morse starts, a program it starts, and one that this one starts.
const FAMILY = (at) => `echo $$ > '${at("shell")}'\nsh -c 'echo $$ > "${at("child")}"; sleep 20 & echo $! > "${at("grandchild")}"; wait'\necho late > '${at("late")}'`;

test("Stop ends the command, what it started, and what that started", { skip }, async () => {
  const c = start(FAMILY), pids = [await c.pid("shell"), await c.pid("child"), await c.pid("grandchild")];
  c.stop();
  await gone(pids, 2000);
  await c.result;
  assert.ok(!existsSync(path.join(c.dir, "late")), "nothing after it runs");
});

test("the time limit ends them all too, and says so", { skip }, async () => {
  const c = start(FAMILY, { timeoutMs: 1500 }), pids = [await c.pid("shell"), await c.pid("child"), await c.pid("grandchild")];
  assert.equal((await c.result).timedOut, true);
  await gone(pids, 500);
});

test("Stop: a program that won't end when asked is made to", { skip }, async () => {
  const c = start((at) => `sh -c 'trap "" TERM; echo $$ > "${at("stubborn")}"; i=0; while [ $i -lt 20 ]; do sleep 1; i=$((i+1)); done'\necho next`);
  const pid = await c.pid("stubborn");
  c.stop();
  await gone([pid], 4000);
  await c.result;
});

test("Stop while it is still writing: it ends, and what it said so far comes back", { skip }, async () => {
  const c = start((at) => `sh -c 'i=0; while [ $i -lt 400 ]; do echo line $i; i=$((i+1)); [ $i = 5 ] && echo $$ > "${at("writer")}"; sleep 0.05; done' | cat`);
  const pid = await c.pid("writer");
  c.stop();
  await gone([pid], 2000);
  assert.match((await c.result).stdout, /line 0\nline 1\n/);
});

test("a command that never stops writing is ended, with what it started", { skip }, async () => {
  const c = start((at) => `sh -c 'echo $$ > "${at("writer")}"; exec yes 0123456789012345678901234567890123456789012345678901234567890123456789' | cat`, { timeoutMs: 20_000 });
  const r = await c.result, pid = Number(readFileSync(path.join(c.dir, "writer"), "utf8"));
  assert.match(r.stdout, /0123456789/);
  await gone([pid], 500);
});

for (const [what, quiet] of [["", " > /dev/null 2>&1"], [", also one that still has its output", ""]]) {
  test(`what a command left running when it ended by itself stays, also after a Stop${what}`, { skip }, async () => {
    const c = start((at) => `sleep 8${quiet} & echo $! > '${at("left")}'; echo done`);
    const pid = await c.pid("left");
    if (quiet) assert.deepEqual(await c.result, { exitCode: 0, stdout: "done\n", stderr: "", timedOut: false });
    else await ms(300);
    c.stop();
    assert.deepEqual(await c.result, { exitCode: 0, stdout: "done\n", stderr: "", timedOut: false });
    await ms(500);
    assert.ok(alive(pid));
  });
}

test("a shell that isn't there: an answer that says why, and nothing is signalled", async () => {
  const { runCommand } = await import("../../src/agent/command.js");
  const r = await runCommand(path.join(tempDir("morse-no-shell-"), "sh"), ["-c", "true"], { timeout: 5000 });
  assert.equal(r.exitCode, 1);
  assert.match(r.stderr, /ENOENT/);
});

// Morse in a process of its own, in which it is killed, or quits right behind the Stop.
const ENDS = {
  "Morse is killed while a command runs": { program: "exec sleep 20", ends: (morse) => morse.kill("SIGKILL") },
  "Morse quits right behind a Stop, and the program won't end when asked": {
    program: 'trap "" TERM; i=0; while [ $i -lt 20 ]; do sleep 1; i=$((i+1)); done', ends: (morse) => morse.stdin.end(),
  },
};
for (const [what, { program, ends }] of Object.entries(ENDS)) test(`${what}: the command ends too`, { skip }, async () => {
  const dir = tempDir("morse-command-killed-"), pidFile = path.join(dir, "pid"), script = path.join(dir, "morse.mjs");
  writeFileSync(script, `import { runCommand } from ${JSON.stringify(new URL("../../src/agent/command.js", import.meta.url).href)};
const ac = new AbortController();
process.stdin.resume().on("end", () => { ac.abort(); setTimeout(() => process.exit(), 200); });
await runCommand("/bin/sh", ["-c", ${JSON.stringify(`sh -c 'echo $$ > "${pidFile}"; ${program}'; echo next`)}], { env: { PATH: "/usr/bin:/bin" }, timeout: 60_000, signal: ac.signal });`);
  const morse = spawn(process.execPath, [script], { stdio: ["pipe", "ignore", "ignore"] });
  await until(() => existsSync(pidFile) && Number(readFileSync(pidFile, "utf8")) > 1, 10_000, "the command runs");
  const pid = Number(readFileSync(pidFile, "utf8"));
  assert.ok(alive(pid));
  await ms(300); // the guard's shell is up
  ends(morse);
  await gone([pid], 6000);
});
