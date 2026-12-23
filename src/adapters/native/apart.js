// Two of Frida in one app at once take the app down when the second one goes.
// That happens when Morse comes back before its last script there has ended,
// which can take a moment while the app is busy. So Morse stays away from a
// process for 1.5 s after it was last in it. A Morse that has just started
// can't know where the one before it was: until it is 1.5 s old, it stays away
// from all of them.
//
// On a Mac only: there the end of a script takes that moment (__akLetGo in
// view-appkit.js). Elsewhere Morse goes in at once, as waiting has a price: the
// app may quit meanwhile and another program get its number, soon on Windows.

import { rememberProcess } from "../../shared/signal.js";

const waits = (platform) => platform === "darwin";
const APART_MS = 1500;
const age = () => process.uptime() * 1000;
const processes = new Map(); // pid -> { at: when Morse was last in it (its own age then), ends: what is still going on there }

/** Morse's session in this process is over. `ends`: Frida's promises about it that haven't settled. */
export function left(pid, ends = [], { platform = process.platform } = {}) {
  if (!waits(platform)) return;
  for (const [p, it] of processes) if (!it.ends.size && age() - it.at > APART_MS) processes.delete(p);
  const it = processes.get(pid) || { ends: new Set() };
  processes.set(pid, it);
  it.at = age();
  for (const end of ends) {
    const over = Promise.resolve(end).catch(() => {}).then(() => { it.ends.delete(over); it.at = age(); });
    it.ends.add(over);
  }
}

/**
 * Resolves when Morse may go into this process. Throws when its last session
 * there hasn't ended within `ms`, or when it had to wait and the number is
 * another program's by then.
 */
export async function apart(pid, { ms = 10_000, platform = process.platform, remember = rememberProcess, sleep = (n) => new Promise((r) => setTimeout(r, n)) } = {}) {
  if (!waits(platform)) return;
  const until = age() + ms;
  let same = null;
  for (;;) {
    const it = processes.get(pid), rest = (it?.at ?? 0) + APART_MS - age();
    if (!it?.ends.size && rest <= 0) break;
    same ||= await remember(pid);
    if (!it?.ends.size) await sleep(Math.max(0, rest));
    else if (age() <= until) await sleep(50);
    else throw new Error("The app isn't answering, so Morse couldn't get into it again.");
  }
  if (same && !(await same())) throw new Error("The app quit before Morse could get into it.");
}
