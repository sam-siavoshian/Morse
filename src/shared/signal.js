// Ending a group of programs Morse started, by its number. To the system -1
// is "every process of this person", 0 "my own group" and -N "the group of N",
// and process.kill() reads "", [] and true as numbers too: one wrong pid (a
// program that never started, a damaged file) and the person loses every program
// they have open. So a number is used here only when it is a whole one above 1,
// isn't Morse itself or the group Morse is in, and, where that can be told,
// still belongs to the process that was meant: a number is given out again once
// its process is gone. (child.kill() on a child of our own needs none of this:
// Node holds the process itself, and does nothing once it has ended.)
//
//   signalGroup(pid, signal, { child, kill })    the group it leads -> whether it was sent
//   taskkill(pid, { child, tree, force })        the same on Windows
//   endGroupWithMorse(child)                     its group ends when Morse does, however that is
//   isAlive(pid, { mine }), groupAlive(pid)      nothing is sent
//   startedAt(pid), rememberProcess(pid)         is it still the same one?
//
// kill: a stand-in for process.kill (tests: nothing real is ever signalled).

import { execFile, execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";

/** Can this be the number of a program Morse may signal? */
export const isPid = (pid) => Number.isSafeInteger(pid) && pid > 1;

const realKill = (pid, signal) => process.kill(pid, signal);
const ended = (child) => child?.exitCode != null || child?.signalCode != null;

// The group this process is in, or null when the system doesn't say. A system
// that didn't isn't asked again for a while: ps holds Morse up, for 2 s at worst.
export function groupAsker(ask, { againMs = 30_000, now = () => performance.now() } = {}) {
  let group = null, until = -Infinity;
  return () => {
    if (group != null || now() < until) return group;
    try {
      const n = Number(String(ask()).trim() || NaN);
      if (Number.isInteger(n)) return (group = n);
    } catch {}
    until = now() + againMs;
    return null;
  };
}
const groupOfMorse = groupAsker(() => (process.platform === "linux"
  ? readFileSync("/proc/self/stat", "utf8").split(") ").pop().split(" ")[2]
  : execFileSync("/bin/ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] })));

/** Can a group be ended by its number here? Not while the system doesn't say which one Morse is in. */
export const canEndGroups = ({ own = groupOfMorse } = {}) => own() != null;

/** Does it run? mine: and may Morse signal it (another person's process has another owner)? */
export function isAlive(pid, { mine = false, kill = realKill } = {}) {
  if (!Number.isSafeInteger(pid) || pid < (mine ? 2 : 1)) return false;
  try { kill(pid, 0); return true; } catch (e) { return !mine && e.code === "EPERM"; }
}

/** Is anything of the group that `pid` led still there? */
export function groupAlive(pid, { kill = realKill } = {}) {
  if (!isPid(pid)) return false;
  try { kill(-pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

// The group's number isn't given out while the group is there. So once the child
// that led it has ended, a process with that number is somebody else's.
export function signalGroup(pid, signal = "SIGTERM", { child = null, kill = realKill, own = groupOfMorse } = {}) {
  if (!isPid(pid) || pid === process.pid) return false;
  const mine = own();
  if (mine == null || pid === mine) return false;
  if (child && (child.pid !== pid || (ended(child) && isAlive(pid, { kill })))) return false;
  try { kill(-pid, signal); return true; } catch { return false; }
}

/**
 * Windows: without `force` the program is asked to close, as its window would
 * be; with `tree`, what it started goes too (never Morse's own parent's: Morse
 * would be among them).
 */
export function taskkill(pid, { child = null, tree = false, force = false, run = spawn } = {}) {
  if (!isPid(pid) || pid === process.pid || (tree && pid === process.ppid) || (child && (child.pid !== pid || ended(child)))) return false;
  run("taskkill", ["/pid", String(pid), ...(tree ? ["/T"] : []), ...(force ? ["/F"] : [])], { stdio: "ignore", windowsHide: true }).on?.("error", () => {});
  return true;
}

/** When a process started (ms), or null when that can't be told (Windows). In UTC: ps gives the time on the clock, which the computer's time zone moves. */
export function startedAt(pid) {
  return new Promise((resolve) => {
    if (!Number.isSafeInteger(pid) || pid < 1) return resolve(null);
    execFile("ps", ["-o", "lstart=", "-p", String(pid)], { env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, timeout: 3000 }, (err, out) => {
      const at = err ? NaN : Date.parse(`${String(out).trim()} UTC`);
      resolve(Number.isFinite(at) ? at : null);
    });
  });
}

/** Which process has this number now -> a question for later: does it still? (True when it can't be told.) */
export async function rememberProcess(pid, { started = startedAt } = {}) {
  const then = await started(pid);
  return async () => {
    const now = then == null ? null : await started(pid);
    return now == null || now === then;
  };
}

// A small shell of its own that waits for its stdin to close, which happens when
// Morse goes, also when it is killed, and then ends the group ($1). It looks at
// the number itself too: "-1" there would be everything the person has open.
// `kill` takes no "--" here: dash (/bin/sh on Debian and Ubuntu) and busybox refuse it.
export const GUARD = 'case "$1" in ""|0*|1|*[!0-9]*) exit 1 ;; esac; [ "$1" = "$$" ] && exit 1; cat >/dev/null; kill -TERM "-$1" 2>/dev/null && sleep 2 && kill -KILL "-$1" 2>/dev/null';

/**
 * The group `child` leads ends with Morse. Returns what lets go of it (call it
 * when the child ended). Not on Windows: nothing there does this without a helper
 * program, so a command Morse was killed over runs on.
 */
export function endGroupWithMorse(child, { start = spawn, own = groupOfMorse } = {}) {
  const pid = child?.pid;
  if (!isPid(pid) || pid === process.pid) return () => {};
  const mine = own();
  if (mine == null || pid === mine) return () => {};
  let guard;
  try { guard = start("/bin/sh", ["-c", GUARD, "morse", String(pid)], { stdio: ["pipe", "ignore", "ignore"], detached: true, env: { PATH: "/usr/bin:/bin" } }); }
  catch { return () => {}; } // no room for another program: the command goes on without it
  guard.on("error", () => {});
  guard.stdin?.on("error", () => {});
  guard.unref(); guard.stdin?.unref?.();
  return () => { signalGroup(guard.pid, "SIGKILL", { child: guard }); };
}
