// The shell for tests/integration/window-reuse.test.js, run by the native host
// as MORSE_SHELL. Again and again: a window loads its page, closes, and the
// next window is made at once (the way the shell swaps one window for
// another). Every one of them has to load. It prints "[reuse] ok <n>" when all
// did, or "[reuse] failed ..." with the round that didn't.

import { app, BrowserWindow } from "../../../app/host/electron.js";
import { SETTINGS_URL } from "../../../app/shell.js";

const ROUNDS = 20;
const WAIT_MS = 5000; // a hidden Morse page loads in well under a second
const say = (...a) => console.error("[reuse]", ...a);

function load(w) {
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve("its page didn't load"), WAIT_MS); });
  const loaded = w.loadURL(SETTINGS_URL).then(() => null, (e) => e.message);
  return Promise.race([loaded, late]).finally(() => clearTimeout(timer));
}

app.whenReady().then(async () => {
  for (let i = 1; i <= ROUNDS; i += 1) {
    const w = new BrowserWindow({ width: 400, height: 300, show: false, frame: false });
    const why = await load(w);
    if (why) {
      say("failed in round", i, why);
      app.exit(1);
      return;
    }
    // No pause: the next round's window is made straight after this close.
    w.destroy();
  }
  say("ok", ROUNDS);
  app.quit();
}).catch((e) => {
  say("failed", e?.stack || e);
  app.exit(1);
});
