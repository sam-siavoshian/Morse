// Ending a group of programs by its number (src/shared/signal.js). Every kill here is a
// stand-in that writes down what it was asked: nothing real is ever signalled.
import "../helpers/home.js";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { isAlive, groupAlive, signalGroup, taskkill, endGroupWithMorse, canEndGroups, groupAsker, GUARD } from "../../src/shared/signal.js";

const P = 2 ** 30; // above any number a system gives (Linux stops at 2^22)
const WRONG = [-1, 0, -0, 1, NaN, Infinity, -Infinity, 1.5, -P, null, undefined, "", " ", "0", "1", "-1", String(P), true, false, [], [P], {}, { pid: P }, 2 ** 60, process.pid];
const own = () => 777;
function killer({ alive = [P], fails } = {}) {
  const sent = [], running = new Set(alive);
  const kill = (pid, signal) => {
    if (fails) throw Object.assign(new Error(fails), { code: fails });
    if (!running.has(Math.abs(pid))) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
    if (signal !== 0) sent.push([pid, signal]);
    return true;
  };
  return { sent, running, kill };
}
const child = (over = {}) => ({ pid: P, exitCode: null, signalCode: null, ...over });

test("a number that isn't surely one other program's is never signalled", () => {
  const sent = [], kill = (...a) => { sent.push(a); return true; }, run = (...a) => { sent.push(a); return {}; };
  for (const pid of WRONG) {
    assert.equal(signalGroup(pid, "SIGTERM", { kill, own }), false, `group: ${String(pid)}`);
    assert.equal(taskkill(pid, { tree: true, force: true, run }), false, `Windows: ${String(pid)}`);
    assert.equal(groupAlive(pid === process.pid ? 1 : pid, { kill }), false, `alive: ${String(pid)}`);
    endGroupWithMorse({ pid }, { start: run, own })();
  }
  assert.deepEqual(sent, []);
});

test("never Morse's own group, nor any group while Morse's own isn't known; never Morse's parent with all it started", () => {
  const { sent, kill } = killer({ alive: [P, 777, process.ppid] });
  assert.equal(signalGroup(777, "SIGTERM", { kill, own }), false);
  assert.equal(signalGroup(P, "SIGTERM", { kill, own: () => null }), false);
  assert.deepEqual([canEndGroups({ own }), canEndGroups({ own: () => null })], [true, false]);
  const ran = [], run = (file, args) => { ran.push(args); return {}; };
  assert.equal(taskkill(process.ppid, { tree: true, run }), false);
  endGroupWithMorse({ pid: 777 }, { start: run, own });
  endGroupWithMorse({ pid: P }, { start: run, own: () => null });
  assert.deepEqual([sent, ran], [[], []]);
});

test("a guard that can't start (no room for another open file or program) throws nothing", () => {
  const none = Object.assign(new EventEmitter(), { unref() {} }); // what Node returns for it: no pid, no stdin
  for (const start of [() => none, () => { throw Object.assign(new Error("spawn ENOMEM"), { code: "ENOMEM" }); }]) endGroupWithMorse({ pid: P }, { start, own })();
  none.emit("error", new Error("spawn EMFILE"));
});

test("a system that doesn't say which group Morse is in isn't asked at every command; one that did, never again", () => {
  let asked = 0, at = 0, says = () => { throw new Error("no ps"); };
  const group = groupAsker(() => { asked++; return says(); }, { againMs: 1000, now: () => at });
  assert.deepEqual([group(), group(), asked], [null, null, 1]);
  at = 1000; says = () => "";
  assert.deepEqual([group(), group(), asked], [null, null, 2]);
  at = 2000; says = () => "  777\n";
  assert.deepEqual([group(), group(), asked], [777, 777, 3]);
  at = 9000;
  assert.deepEqual([group(), asked], [777, 3]);
});

test("the right one is signalled, once, and says so; one that is gone says no", () => {
  const { sent, running, kill } = killer();
  assert.equal(signalGroup(P, "SIGKILL", { kill, own, child: child() }), true);
  assert.deepEqual(sent, [[-P, "SIGKILL"]]);
  const ran = [], run = (file, args) => { ran.push([file, ...args]); return {}; };
  assert.equal(taskkill(P, { run }), true);
  assert.equal(taskkill(P, { run, tree: true, force: true, child: child() }), true);
  assert.deepEqual(ran, [["taskkill", "/pid", String(P)], ["taskkill", "/pid", String(P), "/T", "/F"]]);
  assert.equal(isAlive(P, { kill }), true);
  running.clear();
  assert.equal(isAlive(P, { kill }), false);
  const another = killer({ fails: "EPERM" }).kill; // another person's
  assert.deepEqual([isAlive(P, { kill: another }), isAlive(P, { mine: true, kill: another })], [true, false]);
});

test("once a child has ended its number is somebody else's; its group still ends while nobody has the number", () => {
  const over = child({ exitCode: 0 }), run = () => { throw new Error("ran"); };
  const taken = killer(); // a process has the number: not the child
  assert.equal(signalGroup(P, "SIGKILL", { child: over, own, kill: taken.kill }), false);
  assert.equal(taskkill(P, { child: over, tree: true, run }), false);
  assert.deepEqual(taken.sent, []);
  const sent = []; // only the group is left
  const kill = (pid, signal) => { if (pid > 0) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" }); sent.push([pid, signal]); };
  assert.equal(signalGroup(P, "SIGKILL", { child: over, own, kill }), true);
  assert.deepEqual(sent, [[-P, "SIGKILL"]]);
});

// The guard's own shell script, with a kill of the script's: a shell function
// goes before the command and the builtin of the same name.
test("the shell that ends a command with Morse looks at the number itself", { skip: process.platform === "win32" }, () => {
  const script = `kill() { echo "$@"; }; sleep() { :; }; ${GUARD}`;
  const says = (...args) => { try { return execFileSync("/bin/sh", ["-c", script, "morse", ...args], { input: "", encoding: "utf8", env: { PATH: "/usr/bin:/bin" } }); } catch (e) { return `refused ${e.stdout}`; } };
  assert.equal(says(String(P)), `-TERM -${P}\n-KILL -${P}\n`);
  for (const pid of ["1", "0", "-1", "", "01", "1 2", "x", "NaN", "undefined", "*", "1;2"]) assert.equal(says(pid), "refused ", pid);
  assert.equal(says(), "refused ");
});
