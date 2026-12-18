// The npm and npx that come with the Node.js running Morse.
//
// In the app on a Mac they go through Morse's launcher, disclaimed: npm runs
// without Morse's permissions (src/shared/spawn-node.js).
//
// The Morse app downloads Node.js on first launch and keeps its npm
// (docs/dev/native-host.md). Morse runs npm's own scripts with that Node
// (process.execPath), never through a shell: on Windows npm.cmd / npx.cmd
// would need cmd.exe, and a shell would read the arguments again.
//
// Where npm sits next to node:
//   macOS, Linux   <prefix>/bin/node   <prefix>/lib/node_modules/npm/bin/npm-cli.js
//   Windows        <dir>\node.exe      <dir>\node_modules\npm\bin\npm-cli.js

import { existsSync } from "node:fs";
import path from "node:path";
import { nodeCommand } from "./spawn-node.js";

// The npm-cli.js / npx-cli.js beside `execPath`, or null.
export function npmScript(tool = "npm", { execPath = process.execPath, exists = existsSync } = {}) {
  if (tool !== "npm" && tool !== "npx") throw new Error(`no such npm tool: ${tool}`);
  const file = `${tool}-cli.js`;
  const dir = path.dirname(execPath);
  for (const candidate of [path.join(dir, "node_modules", "npm", "bin", file), path.join(dir, "..", "lib", "node_modules", "npm", "bin", file)]) {
    if (exists(candidate)) return path.resolve(candidate);
  }
  return null;
}

// { command, args } that runs `tool ...args` with this Node, or null when
// this Node has no npm beside it. `opts.env` / `opts.platform`: where to look
// for the launcher (process.env, process.platform), for tests.
export function npmCommand(tool, args = [], opts = {}) {
  const script = npmScript(tool, opts);
  if (!script) return null;
  return nodeCommand([script, ...args], { disclaim: true, execPath: opts.execPath || process.execPath, env: opts.env || process.env, platform: opts.platform || process.platform });
}
