// One command of host_run, run to its end: what it said, and its exit code.
//
// When Morse ends it (the person pressed Stop, its time is up, or it says more than
// anyone can use), what it started ends with it: asked first, made to after a moment.
// A command that ended by itself is left alone: what it left running was meant to stay.

import { spawn } from "node:child_process";
import { canEndGroups, endGroupWithMorse, groupAlive, signalGroup, taskkill } from "../shared/signal.js";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export function runCommand(file, args, { cwd, env, timeout, signal, maxOutput = 16 << 20, graceMs = 1500, canGroup = canEndGroups } = {}) {
  return new Promise((resolve) => {
    // One of its own, so what the command starts can end with it. Where groups can't be ended it stays
    // in Morse's: nothing would end it when Morse goes.
    const windows = process.platform === "win32", group = !windows && canGroup();
    const child = spawn(file, args, { cwd, env, detached: group, windowsHide: true });
    const said = { stdout: "", stderr: "" };
    let failed = null, ending = false, cut = false, timer = null, release = () => {};
    const over = () => child.exitCode != null || child.signalCode != null;
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", end);
      release();
      for (const s of child.stdio || []) s?.destroy(); // none when Morse has no room for another open file
      resolve({ exitCode: failed ? 1 : child.exitCode ?? 1, stdout: said.stdout, stderr: said.stderr || failed?.message || "", timedOut: cut });
    };

    const there = () => !over() || (group && groupAlive(child.pid));
    const send = (how) => {
      try {
        if (group && signalGroup(child.pid, how, { child })) return;
        if (windows && taskkill(child.pid, { child, tree: true, force: true })) return;
      } catch {}
      try { child.kill(how); } catch {}
    };
    const gone = async (ms) => { for (const until = Date.now() + ms; there() && Date.now() < until;) await wait(25); return !there(); };
    async function end() {
      if (ending) return;
      ending = true;
      if (!over()) {
        cut = true;
        send("SIGTERM");
        if (!(await gone(graceMs))) { send("SIGKILL"); await gone(1000); }
      }
      done();
    }

    for (const name of ["stdout", "stderr"]) {
      child[name]?.setEncoding("utf8").on("data", (text) => {
        if (said[name].length < maxOutput) said[name] += text;
        if (said[name].length >= maxOutput) end();
      });
    }
    child.stdin?.on("error", () => {});
    child.on("error", (e) => { if (child.pid === undefined) { failed = e; done(); } });
    child.on("exit", () => { if (!ending) release(); }); // by itself: what it left running stays
    child.on("close", () => { if (!ending) done(); });
    if (timeout) timer = setTimeout(end, timeout);
    signal?.addEventListener("abort", end, { once: true });
    // Out of Morse's group it would outlive Morse, so its group ends when Morse does. Last: whatever
    // comes of this, the command can be stopped.
    if (group) release = endGroupWithMorse(child);
  });
}
