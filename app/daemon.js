// The Morse service the shell talks to is always the one that came with this
// app. The service is a separate, always-on process: it outlives the shell, so
// after an update the old service would still be running when the new app
// starts. ensureService replaces a service of any other version before the
// shell connects, and stopService is how an update stops the service before it
// installs (on Windows the installer can't replace files a running service
// holds; everywhere, the next start would otherwise run old code).
//
// Both are plain functions over injected pieces (ping, a one-shot request,
// kill, spawn, sleep) so tests/app/daemon.test.js runs them without a daemon.

const BUSY = -32005;           // RPC.busy (src/service/errors.js)
const NO_METHOD = -32601;      // RPC.methodNotFound: a service older than `shutdown`

/**
 * Stop the running service. Returns "stopped", "busy" (ifIdle, and it is
 * working on something: nothing was stopped), or "stuck" (it didn't go).
 */
export async function stopService({ status, request, ping, kill, sleep, log = () => {}, ifIdle = true, reason = "update", waitMs = 15_000, pollMs = 100 }) {
  try {
    await request("shutdown", { ifIdle, reason });
  } catch (e) {
    if (e?.code === BUSY) return "busy";
    if (e?.code === NO_METHOD) {
      // An older service: it can't say whether it is busy, only how many
      // sessions it has open.
      if (ifIdle && status?.sessions > 0) return "busy";
      if (status?.pid) { try { kill(status.pid, "SIGTERM"); } catch (err) { log("service stop", err?.message || err); } }
    } else log("service stop", e?.message || e); // it may have closed the connection as it went
  }
  if (await gone({ ping, sleep, waitMs, pollMs })) return "stopped";
  // It answered `shutdown` but is still there after waitMs: a wedged adapter.
  // An update can't go ahead with it running, so it is stopped hard.
  log("service didn't stop in time; ending it", status?.pid);
  if (status?.pid) { try { kill(status.pid, "SIGKILL"); } catch {} }
  return (await gone({ ping, sleep, waitMs: 3000, pollMs })) ? "stopped" : "stuck";
}

async function gone({ ping, sleep, waitMs, pollMs }) {
  for (let t = 0; t <= waitMs; t += pollMs) {
    if (!(await ping({ timeout: 300 })).up) return true;
    await sleep(pollMs);
  }
  return false;
}

/**
 * Make sure the service running is this app's version: start one if none is
 * up, replace one of another version (after it finishes what it is working
 * on). Returns { replaced, status }.
 */
export async function ensureService({ expected, ping, request, kill, spawn, sleep, log = () => {}, busyWaitMs = 10 * 60_000, busyPollMs = 2000, startWaitMs = 5000 }) {
  let { up, status } = await ping();
  let replaced = false;
  if (up && status?.version !== expected) {
    log(`the running service is ${status?.version || "an unknown version"}, this app is ${expected}: replacing it`);
    // A request in the old service finishes first; after busyWaitMs it is
    // replaced anyway (a session left open by a shell that crashed).
    let outcome = "busy";
    for (let waited = 0; outcome === "busy"; waited += busyPollMs) {
      const ifIdle = waited < busyWaitMs;
      outcome = await stopService({ status, request, ping, kill, sleep, log, ifIdle, reason: "update" });
      if (outcome === "busy") { log("the old service is working; waiting for it to finish"); await sleep(busyPollMs); }
    }
    if (outcome === "stuck") log("the old service wouldn't stop");
    replaced = outcome === "stopped";
    up = outcome !== "stopped";
  }
  if (!up) {
    spawn();
    for (let t = 0; t < startWaitMs; t += 100) {
      const r = await ping({ timeout: 300 });
      if (r.up) { status = r.status; up = true; break; }
      await sleep(100);
    }
    if (up && status?.version !== expected) log(`a service of version ${status?.version} answered instead of this app's ${expected}`);
  }
  return { replaced, status: up ? status : null };
}
