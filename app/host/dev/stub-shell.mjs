// A stand-in shell for trying the native host by hand (a development build):
//
//   MORSE_DATA_DIR=/tmp/morse-dev MORSE_SHELL=$PWD/app/host/dev/stub-shell.mjs \
//     cargo run --manifest-path app/host/Cargo.toml
//
// It speaks the host protocol (docs/dev/native-host.md) directly, without
// app/host/electron.js: a tray icon with a menu, a global shortcut
// (Alt+Shift+M) that shows and hides the overlay, and the real overlay page
// over the screen with click-through that follows the pointer, as main.js
// drives it. Every event from the host is written to STUB_LOG (JSON lines)
// when it's set, so a run can be checked afterwards. With STUB_CTL set, each
// line appended to that file ({ "m": ..., "p": ... }) is sent to the host and
// its answer logged: a way to poke a running host by hand.

import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const logFile = process.env.STUB_LOG;
const note = (what, data) => {
  process.stderr.write(`stub: ${what} ${data === undefined ? "" : JSON.stringify(data)}\n`);
  if (logFile) appendFileSync(logFile, JSON.stringify({ t: Date.now(), what, data }) + "\n");
};

let next = 1;
const waiting = new Map();
function request(m, p = {}) {
  const id = next++;
  process.stdout.write(JSON.stringify({ id, m, p }) + "\n");
  return new Promise((resolve, reject) => waiting.set(id, { resolve, reject, m }));
}

const OVERLAY = 1;
let overlayShown = false;

createInterface({ input: process.stdin }).on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return note("bad line", line); }
  if (msg.id !== undefined) {
    const w = waiting.get(msg.id);
    waiting.delete(msg.id);
    if (!w) return;
    if ("e" in msg) { note(`${w.m} failed`, msg.e); w.reject(new Error(msg.e)); } else w.resolve(msg.r);
    return;
  }
  onEvent(msg.ev, msg.p || {}).catch((e) => note("handler", String(e)));
});
process.stdin.on("end", () => process.exit(0));

async function onEvent(ev, p) {
  note(ev, p);
  switch (ev) {
    case "ipc":
      // The page listens now (as main.js, which waits for morse:ready too).
      if (p.channel === "morse:ready" && p.win === OVERLAY) await openOverlay();
      if (p.channel === "morse:interactive") {
        // As main.js: take the pointer over the card, let it through elsewhere.
        await request("win.setIgnoreMouseEvents", { id: OVERLAY, ignore: !p.payload?.on, forward: true });
      }
      if (p.reqId !== undefined) await request("ipc.reply", { reqId: p.reqId, ok: true, value: null });
      return;
    case "shortcut":
      return toggle();
    case "tray.click":
      return request("tray.popUp");
    case "tray.item":
      if (p.id === "toggle") return toggle();
      if (p.id === "quit") return request("app.quit");
      return;
    case "app.before-quit":
      return request("app.quit");
  }
}

async function toggle() {
  if (overlayShown) {
    overlayShown = false;
    await request("win.send", { id: OVERLAY, channel: "morse:hide" });
    await request("win.hide", { id: OVERLAY });
  } else {
    await openOverlay();
  }
}

async function openOverlay() {
  overlayShown = true;
  await request("win.setIgnoreMouseEvents", { id: OVERLAY, ignore: true, forward: true });
  await request("win.showInactive", { id: OVERLAY });
  await request("win.send", {
    id: OVERLAY,
    channel: "morse:open",
    payload: { target: { name: "Finder", pid: 1 }, capabilities: {}, settings: {}, sessionId: "stub" },
  });
}

// An 18 px ring, black on clear: a template image the menu bar tints.
function trayIcon(n = 18) {
  const px = Buffer.alloc(n * n * 4);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const d = Math.hypot(x + 0.5 - n / 2, y + 0.5 - n / 2);
    const a = d > n / 2 - 1 ? 0 : d > n / 2 - 4 ? 255 : 0;
    px[(y * n + x) * 4 + 3] = a;
  }
  return px.toString("base64");
}

async function main() {
  const hello = await request("host.hello");
  note("hello", hello);
  const displays = await request("screen.displays");
  note("displays", displays);
  const d = displays.find((x) => x.primary) || displays[0];
  note("cursor", await request("screen.cursor"));

  await request("tray.create", { rgba: trayIcon(), width: 18, height: 18, template: true, tooltip: "Morse (stub)" });
  await request("tray.setMenu", {
    items: [
      { id: "toggle", label: "Show or hide the bar" },
      { type: "separator" },
      { label: "More", submenu: [{ id: "noop", label: "Nothing here", enabled: false }] },
      { id: "quit", label: "Quit" },
    ],
  });
  note("shortcut", await request("shortcut.register", { accelerator: "Alt+Shift+M" }));

  const w = d.workArea;
  await request("win.create", {
    id: OVERLAY, page: "overlay", width: w.width, height: w.height, x: w.x, y: w.y,
    show: false, frame: false, transparent: true, backgroundColor: "#00000000", resizable: false,
    focusable: true, skipTaskbar: true, alwaysOnTop: "screen-saver", allWorkspaces: true, acceptFirstMouse: true,
  });
  note("bounds", await request("win.getBounds", { id: OVERLAY }));
}

if (process.env.STUB_CTL) {
  const ctl = process.env.STUB_CTL;
  if (!existsSync(ctl)) writeFileSync(ctl, "");
  let done = readFileSync(ctl, "utf8").split("\n").length - 1;
  setInterval(() => {
    const lines = readFileSync(ctl, "utf8").split("\n");
    for (const l of lines.slice(done, -1)) {
      try {
        const { m, p } = JSON.parse(l);
        request(m, p).then((r) => note(`ctl ${m}`, r), () => {});
      } catch (e) { note("ctl bad line", l); }
    }
    done = lines.length - 1;
  }, 300);
}

main().catch((e) => { note("main", String(e?.stack || e)); process.exit(1); });
