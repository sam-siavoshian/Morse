// The daemon entry point. `morse start` and the desktop shell both spawn this.
// It brings the service up, logs to ~/.morse/logs, and shuts down cleanly on
// a signal. Single instance and stale-socket recovery live in transport.js.

import { promises as fs } from "node:fs";
import path from "node:path";
import { paths } from "../shared/paths.js";
import { createService, VERSION } from "./service.js";

export { createService, VERSION };

export async function startDaemon({ composition, log } = {}) {
  await fs.mkdir(paths.logs, { recursive: true }).catch(() => {});
  const logFile = path.join(paths.logs, "service.log");
  const write = async (line) => { try { await fs.appendFile(logFile, `${new Date().toISOString()} ${line}\n`); } catch {} };
  const logger = log || ((...a) => { const line = a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "); write(line); if (process.env.MORSE_DEBUG) console.error("[morse]", ...a); });

  const service = await createService({ composition, log: logger });
  await service.start();

  let stopping = false;
  const shutdown = async (sig) => {
    if (stopping) return; stopping = true;
    logger(`shutting down (${sig})`);
    try { await service.stop(); } catch (e) { logger("shutdown error", e?.message || e); }
    process.exit(0);
  };
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => shutdown(sig));
  process.on("uncaughtException", (e) => { logger("uncaught", e?.stack || e?.message || String(e)); });
  process.on("unhandledRejection", (e) => { logger("unhandledRejection", e?.message || String(e)); });

  return service;
}

// `node src/service/index.js` starts the daemon in the foreground.
if (import.meta.url === `file://${process.argv[1]}`) {
  startDaemon().catch((e) => {
    if (e?.code === "ALREADY_RUNNING") { console.error("Morse is already running."); process.exit(0); }
    console.error("Failed to start Morse:", e?.message || e);
    process.exit(1);
  });
}
