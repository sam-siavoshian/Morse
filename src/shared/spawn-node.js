// Starting Node.js from Morse: the shell's service, the service's backend,
// npm and REA. Every one goes through here.
//
// On a Mac, the Morse app's Node sits in a folder this user can write to, and
// what it runs counts as Morse's for macOS's permissions (Accessibility,
// Screen Recording...). So inside the app it is never started from that path:
// the app gives the path of its own launcher (MORSE_NODE_LAUNCHER, the host
// binary inside Morse.app), which starts Node suspended, checks the running
// process against Node's pinned signature, and only then lets it run
// (docs/dev/native-host.md, "Starting Node on a Mac").
//   <launcher> --morse-node-launch [--disclaim] -- <node's arguments>
// `disclaim`: the child doesn't get Morse's permissions (npm, npx, REA, which
// don't need them).
//
// Without MORSE_NODE_LAUNCHER (the npm CLI outside the app, tests, Windows,
// Linux) Node is this one, process.execPath, as before.

import { spawn } from "node:child_process";
import path from "node:path";

export const LAUNCH_FLAG = "--morse-node-launch";

// What a development build's launcher reads to find its Node; a release
// launcher ignores them.
const DEV_VARS = ["MORSE_DATA_DIR", "MORSE_NODE"];

// The launcher's path, or null: only on a Mac, only an absolute path.
export function nodeLauncher({ env = process.env, platform = process.platform } = {}) {
  const l = env.MORSE_NODE_LAUNCHER;
  if (platform !== "darwin" || typeof l !== "string" || !l || !path.isAbsolute(l)) return null;
  return l;
}

// { command, args } that runs Node with `args`.
export function nodeCommand(args = [], { disclaim = false, execPath = process.execPath, env = process.env, platform = process.platform } = {}) {
  const launcher = nodeLauncher({ env, platform });
  if (!launcher) return { command: execPath, args: [...args] };
  return { command: launcher, args: [LAUNCH_FLAG, ...(disclaim ? ["--disclaim"] : []), "--", ...args] };
}

// The environment for the child: `childEnv`, plus (through the launcher only)
// what a development build's launcher needs to find its Node.
export function launchEnv(childEnv, { env = process.env, platform = process.platform } = {}) {
  if (!childEnv || !nodeLauncher({ env, platform })) return childEnv;
  const out = { ...childEnv };
  for (const k of DEV_VARS) if (env[k] && out[k] === undefined) out[k] = env[k];
  return out;
}

// spawn() for Node: the same options as child_process.spawn, plus `disclaim`.
export function spawnNode(args, options = {}, { disclaim = false, env = process.env, platform = process.platform, spawnImpl = spawn } = {}) {
  const { command, args: argv } = nodeCommand(args, { disclaim, env, platform });
  return spawnImpl(command, argv, { ...options, env: launchEnv(options.env ?? env, { env, platform }) });
}
