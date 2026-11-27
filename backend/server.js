#!/usr/bin/env node
// Entry point for the Morse Backend, as a child process of the Morse service
// or as PID 1 in the Docker image. Prints one JSON line on stdout announcing
// the address (the manager reads the port from it), logs to stderr, and stops
// features cleanly on SIGTERM/SIGINT.

import { loadConfig } from "./src/config.js";
import { createServer, VERSION } from "./src/server.js";

// Feature databases, blobs and code are the person's data: 0600 files, 0700 folders.
if (process.platform !== "win32") process.umask(0o077);

const config = loadConfig(process.env);
config.log = (line) => process.stderr.write(`[morse-backend] ${line}\n`);

const app = await createServer(config);
const addr = await app.listen();
process.stdout.write(JSON.stringify({
  morseBackend: true, version: VERSION, host: addr.address, port: addr.port, pid: process.pid,
  ...(config.tokenGenerated ? { token: config.token } : {}), // only when run by hand without MORSE_BACKEND_TOKEN
}) + "\n");

let closing = false;
async function shutdown(sig) {
  if (closing) return;
  closing = true;
  config.log(`shutting down (${sig})`);
  const force = setTimeout(() => process.exit(0), 10_000);
  force.unref();
  try { await app.close(); } catch (e) { config.log(`close: ${e.message}`); }
  process.exit(0);
}
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => shutdown(sig));
