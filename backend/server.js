#!/usr/bin/env node
// Entry point for the Morse Backend. Same file whether it runs as a plain
// child process (the manager spawns `node backend/server.js`) or as PID 1 in
// the Docker image. It binds 127.0.0.1, prints one JSON line announcing the
// address so the parent can learn the chosen port, and shuts features down
// cleanly on SIGTERM/SIGINT.

import { loadConfig } from "./src/config.js";
import { createServer, VERSION } from "./src/server.js";

const config = await loadConfig(process.env);
config.log = (line) => process.stderr.write(`[morse-backend] ${line}\n`);

const app = await createServer(config);
const addr = await app.listen();

// The manager reads this line from stdout to discover the actual port.
process.stdout.write(JSON.stringify({ morseBackend: true, version: VERSION, host: addr.address, port: addr.port, pid: process.pid }) + "\n");

let closing = false;
async function shutdown(sig) {
  if (closing) return; closing = true;
  config.log(`shutting down (${sig})`);
  try { await app.close(); } catch {}
  process.exit(0);
}
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => shutdown(sig));
