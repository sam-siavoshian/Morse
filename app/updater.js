// Morse's own updates, over an autoUpdater with electron-updater's events and
// methods: the host's updater through app/host/electron.js (injected, so
// tests/app/updater.test.js drives it with a fake).
//
// - Checks a little after start, then every 10 minutes (a small file from
//   the release's download host, not GitHub's API: no rate limit to fear),
//   so a running Morse finds a new version soon after it's out. A found update
//   downloads in the background.
// - When it is ready, with autoRestart (main.js), Morse restarts into it by
//   itself as soon as the person isn't using Morse, and opens again (in the
//   background: the app they are in keeps the keyboard). Without autoRestart,
//   or when that restart failed for this version (autoSkip, or a failed
//   install in this run), it says so once (onReady: main.js shows one
//   notification; clicking it restarts) and installs when Morse quits, or
//   when the person chooses "Restart to update" in Settings.
// - The person's own Restart to update (or a click on the notice) restarts at
//   once: it doesn't wait for a running request, which Morse stops. The
//   automatic restart never interrupts: it waits until no request is running
//   and the overlay is put away (isBusy({ auto: true })). With the Morse
//   window in front (inFront), the new Morse opens in front, window and all;
//   otherwise behind the app in front. Either way
//   prepareInstall (which stops the service, app/daemon.js) can still refuse
//   at the last moment; then it tries again in a little while. Quitting with
//   an update ready installs it only if the service could stop; otherwise it
//   waits for the next quit.
// - Offline and other errors are logged, never shown: the row goes back to
//   what it said before the check.
//
// The view sent to the Morse window (update:state):
//   { version, state, next, percent, restartPending }
//   state: "off" (this build has no update feed: a development run, or a
//   Linux copy that isn't the AppImage) | "idle" (not checked yet, or the
//   last check failed) | "checking" | "downloading" | "up-to-date" | "ready"

export const CHECK_EVERY_MS = 10 * 60 * 1000;
export const FIRST_CHECK_MS = 60 * 1000;
export const BUSY_RETRY_MS = 15 * 1000;

const SETTLED = new Set(["idle", "up-to-date", "ready"]);

export function createUpdater({
  autoUpdater,
  version,
  enabled = true,
  autoRestart = false,
  autoSkip = () => false,         // (version) => true: its automatic restart already failed
  isBusy = async () => false,
  inFront = () => false,          // the person is looking at Morse: the automatic restart opens it in front
  prepareInstall = async () => true,
  abortInstall = () => {},
  onChange = () => {},
  onReady = () => {},
  log = () => {},
  timers = globalThis,
  checkEveryMs = CHECK_EVERY_MS,
  firstCheckMs = FIRST_CHECK_MS,
  busyRetryMs = BUSY_RETRY_MS,
}) {
  let state = enabled && autoUpdater ? "idle" : "off";
  let settled = state;              // what the row goes back to after a failed check
  let next = null, percent = null, restartPending = false, told = null;
  let installing = false, interval = null, first = null, retry = null;
  let waitingAuto = false;          // the restart that is waiting is the automatic one
  const autoFailed = new Set();     // versions whose automatic install failed in this run

  const view = () => ({ version, state, next, percent, restartPending });
  function set(patch) {
    const before = JSON.stringify(view());
    if (patch.state !== undefined) { state = patch.state; if (SETTLED.has(state)) settled = state; }
    if (patch.next !== undefined) next = patch.next;
    if (patch.percent !== undefined) percent = patch.percent;
    if (patch.restartPending !== undefined) restartPending = patch.restartPending;
    if (JSON.stringify(view()) !== before) onChange(view());
  }
  const message = (e) => String(e?.message || e || "unknown error").split("\n")[0].slice(0, 300);
  function failed(e) {
    log("update", message(e));
    if (state === "checking" || state === "downloading") set({ state: settled, percent: null, next: settled === "ready" ? next : null });
  }

  if (state !== "off") {
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.allowPrerelease = false;
    autoUpdater.allowDowngrade = false;
    // The updater's own lines go to Morse's log, not a console.
    autoUpdater.logger = { info: (m) => log("updater", m), warn: (m) => log("updater", m), error: (m) => log("updater", message(m)), debug: () => {} };
    autoUpdater.on("checking-for-update", () => { if (state !== "ready" && state !== "downloading") set({ state: "checking" }); });
    autoUpdater.on("update-not-available", () => { if (state === "checking") set({ state: "up-to-date", next: null, percent: null }); });
    autoUpdater.on("update-available", (info) => { if (state !== "ready") set({ state: "downloading", next: info?.version || null, percent: 0 }); });
    autoUpdater.on("download-progress", (p) => { if (state === "downloading" && Number.isFinite(p?.percent)) set({ percent: Math.floor(p.percent) }); });
    autoUpdater.on("update-downloaded", (info) => {
      set({ state: "ready", next: info?.version || next, percent: null });
      if (canAuto()) { restart({ auto: true }).catch((e) => log("update", message(e))); return; }
      tell();
    });
    autoUpdater.on("error", failed);
  }

  function tell() {
    if (told === next) return;
    told = next;
    try { onReady(view()); } catch (e) { log("update", message(e)); }
  }

  function canAuto() {
    if (!autoRestart || !next || autoFailed.has(next)) return false;
    let skip = false;
    try { skip = !!autoSkip(next); } catch {}
    if (skip) log("update", `restarting into ${next} failed before; it installs when Morse quits`);
    return !skip;
  }

  async function check() {
    if (state === "off" || state === "checking" || state === "downloading" || state === "ready" || installing) return view();
    try { await autoUpdater.checkForUpdates(); }
    catch (e) { failed(e); }
    return view();
  }

  async function busy(auto) {
    try { return !!(await isBusy(auto ? { auto: true } : {})); } catch (e) { log("update", "couldn't tell if Morse is busy:", message(e)); return true; }
  }

  function waitThenRestart(auto) {
    waitingAuto = auto;
    if (!restartPending) set({ restartPending: true });
    if (retry) return;
    retry = timers.setTimeout(() => { retry = null; restart({ auto: waitingAuto }); }, busyRetryMs);
    retry?.unref?.();
  }

  // The person chose "Restart to update": now, whatever Morse is doing (auto:
  // Morse restarts by itself once the update is ready, only when it's free).
  // Returns true when the install began.
  async function restart({ auto = false } = {}) {
    if (state !== "ready" || installing) return false;
    if (!auto) waitingAuto = false; // the person asked: their retry, not the automatic one
    else if (!waitingAuto && restartPending) auto = false; // a retry the person started stays theirs
    if (auto && await busy(true)) { waitThenRestart(true); return false; }
    installing = true;
    let ok = false;
    try { ok = await prepareInstall({ restart: true, ...(auto && { auto: true }) }); } catch (e) { log("update", message(e)); }
    if (!ok) { installing = false; waitThenRestart(auto); return false; }
    try {
      // Silent installer (Windows), then open Morse again: behind the app in
      // front when Morse restarts by itself, unless the person was looking at
      // Morse. The host answers once it has the install in hand, so a refusal
      // lands in the catch.
      let front = !auto;
      if (auto) { try { front = !!inFront(); } catch {} }
      if (front) await autoUpdater.quitAndInstall(true, true);
      else await autoUpdater.quitAndInstall(true, true, { background: true });
      if (auto) log("update", `restarting into ${next}`);
      return true;
    } catch (e) {
      log("update", "couldn't install:", message(e));
      installing = false;
      waitingAuto = false;
      set({ restartPending: false });
      try { await abortInstall(); } catch {}
      // Not again by itself: the person hears about it and installs on quit or by hand.
      if (auto) { autoFailed.add(next); tell(); }
      return false;
    }
  }

  // Morse is quitting. With an update ready it installs on the way out, but
  // only if the service could stop; otherwise it waits for the next quit.
  async function beforeQuit() {
    if (state !== "ready" || installing) return false;
    let ok = false;
    try { ok = await prepareInstall({ restart: false }); } catch (e) { log("update", message(e)); }
    autoUpdater.autoInstallOnAppQuit = !!ok;
    if (!ok) log("update", "Morse is working, so the update installs next time");
    return !!ok;
  }

  function start() {
    if (state === "off") { log("update", "no update feed in this build"); return; }
    first = timers.setTimeout(() => { first = null; check(); }, firstCheckMs);
    first?.unref?.();
    interval = timers.setInterval(check, checkEveryMs);
    interval?.unref?.();
  }

  function stop() {
    for (const t of [first, retry]) if (t) timers.clearTimeout(t);
    if (interval) timers.clearInterval(interval);
    first = retry = interval = null;
  }

  return { view, check, restart, beforeQuit, start, stop };
}
