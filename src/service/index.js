// The daemon entry point. `morse start` and the desktop shell both spawn this.
// It brings the service up, logs to ~/.morse/logs/service.log, and shuts down
// cleanly on a signal. Single instance and stale-socket recovery live in
// transport.js.

import { promises as fs } from "node:fs";
import path from "node:path";
import { paths } from "../shared/paths.js";
import { isMain } from "../shared/is-main.js";
import { lockDownHome } from "../shared/private.js";
import { applyServices } from "../shared/services.js";
import { createService, VERSION } from "./service.js";
import { createSettings } from "./settings.js";
import { createTelemetry } from "../telemetry/index.js";

export { createService, VERSION };

const LOG_MAX = 5 * 1024 * 1024;

export async function startDaemon({ composition, log, telemetry } = {}) {
  // ~/.morse 0700, its key files 0600, and umask 077 for everything made later.
  await lockDownHome({ home: paths.home });
  await fs.mkdir(paths.logs, { recursive: true, mode: 0o700 }).catch(() => {});
  const logFile = path.join(paths.logs, "service.log");
  // One generation of rotation keeps the log from growing without bound.
  const st = await fs.stat(logFile).catch(() => null);
  if (st && st.size > LOG_MAX) await fs.rename(logFile, `${logFile}.1`).catch(() => {});
  // The file exists, private, before anything can connect: lines are
  // appended without waiting, so the first could land after the socket is up.
  await fs.appendFile(logFile, "", { mode: 0o600 }).catch(() => {});
  const write = (line) => fs.appendFile(logFile, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 }).catch(() => {});
  const logger = log || ((...a) => {
    write(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "));
    if (process.env.MORSE_DEBUG) console.error("[morse]", ...a);
  });

  // The account service and Morse's server: from the package's
  // config/services.json, or the environment while developing.
  applyServices({ log: logger });

  // Usage and crash reports follow the person's switch from the first event.
  const settings = createSettings();
  const s = await settings.load();
  const tel = telemetry || createTelemetry({ source: "service", enabled: s.telemetry !== false, log: logger });

  let stopping = false;
  const service = await createService({ composition, log: logger, settings, telemetry: tel, onShutdown: (why) => shutdown(`asked: ${why}`) });
  await service.start();

  const shutdown = async (why, code = 0) => {
    if (stopping) return; stopping = true;
    logger(`shutting down (${why})`);
    try { await service.stop(); } catch (e) { logger("shutdown error", e?.message || e); }
    await tel.shutdown(2000).catch(() => {});
    process.exit(code);
  };
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => shutdown(sig));
  // After an uncaught exception the process state is unknown: put the apps
  // back as they were and exit; the login item restarts the daemon.
  // Both are also sent as crash reports, scrubbed (src/telemetry/scrub.js).
  process.on("uncaughtException", (e) => {
    logger("uncaught", e?.stack || e?.message || String(e));
    tel.exception(e, { crash_kind: "uncaught_exception", process_type: "service", fatal: true });
    shutdown("uncaught exception", 1);
  });
  process.on("unhandledRejection", (e) => {
    logger("unhandledRejection", e?.stack || e?.message || String(e));
    tel.exception(e, { crash_kind: "unhandled_rejection", process_type: "service" });
  });

  return service;
}

if (isMain(import.meta.url)) {
  startDaemon().catch((e) => {
    if (e?.code === "ALREADY_RUNNING") { console.error(e.message); process.exit(0); }
    console.error("Failed to start Morse:", e?.message || e);
    process.exit(1);
  });
}
