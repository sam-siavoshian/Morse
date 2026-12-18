// Morse's own updates, over an autoUpdater with electron-updater's events and
// methods: the host's updater through app/host/electron.js (injected, so
// tests/app/updater.test.js drives it with a fake).
//
// - Checks a little after start, then every 10 minutes (a small file from
//   the release's download host, not GitHub's API: no rate limit to fear),
//   so a running Morse finds a new version soon after it's out. A found update
//   downloads in the background.
// - When it is ready, says so once (onReady: main.js shows one notification),
//   and installs when Morse quits, or when the person chooses "Restart to
//   update" in Settings or the tray.
// - Never while Morse is working: a restart waits until no request is running
//   (isBusy), and prepareInstall (which stops the service, app/daemon.js) can
//   still refuse at the last moment. Quitting with an update ready installs it
//   only if the service could stop; otherwise it waits for the next quit.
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
  isBusy = async () => false,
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
      if (told !== next) { told = next; try { onReady(view()); } catch (e) { log("update", message(e)); } }
    });
    autoUpdater.on("error", failed);
  }

  async function check() {
    if (state === "off" || state === "checking" || state === "downloading" || state === "ready" || installing) return view();
    try { await autoUpdater.checkForUpdates(); }
    catch (e) { failed(e); }
    return view();
  }

  async function busy() {
    try { return !!(await isBusy()); } catch (e) { log("update", "couldn't tell if Morse is busy:", message(e)); return true; }
  }

  function waitThenRestart() {
    if (!restartPending) set({ restartPending: true });
    if (retry) return;
    retry = timers.setTimeout(() => { retry = null; restart(); }, busyRetryMs);
    retry?.unref?.();
  }

  // The person chose "Restart to update". Returns true when the install began.
  async function restart() {
    if (state !== "ready" || installing) return false;
    if (await busy()) { waitThenRestart(); return false; }
    installing = true;
    let ok = false;
    try { ok = await prepareInstall({ restart: true }); } catch (e) { log("update", message(e)); }
    if (!ok) { installing = false; waitThenRestart(); return false; }
    try {
      // Silent installer (Windows), then open Morse again. The host answers
      // once it has the install in hand, so a refusal lands in the catch.
      await autoUpdater.quitAndInstall(true, true);
      return true;
    } catch (e) {
      log("update", "couldn't install:", message(e));
      installing = false;
      set({ restartPending: false });
      try { await abortInstall(); } catch {}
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
