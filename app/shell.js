// Shared shell plumbing: Morse's pages (the morse-app:// names the host serves
// them under), the overlay window (frameless, transparent, always-on-top,
// click-through), and a small client to the Morse service. Both main.js (the
// real shell) and shots.js (the screenshot harness) build on this so they
// render the exact same overlay.

import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnNode } from "../src/shared/spawn-node.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
export const SCHEME = "morse-app";
export const OVERLAY_URL = `${SCHEME}://ui/overlay.html`;
export const SETTINGS_URL = `${SCHEME}://ui/settings.html`;
export const PARTS_URL = `${SCHEME}://ui/parts.html`;

// Only these files exist under the scheme. tokens.css comes from design/.
// The host (docs/dev/native-host.md) serves exactly these, with this CSP;
// host/electron.js opens a window only on one of these pages.
export function fileFor(pathname) {
  if (pathname === "/tokens.css") return [path.join(ROOT, "design", "tokens.css"), "text/css"];
  const name = pathname.replace(/^\//, "");
  const allow = {
    "overlay.html": "text/html", "overlay.css": "text/css", "overlay.js": "text/javascript",
    "settings.html": "text/html", "settings.css": "text/css", "settings.js": "text/javascript",
    "parts.html": "text/html", "parts.css": "text/css", "parts.js": "text/javascript",
    // The sandboxed frame the Morse window and the parts windows run added code in.
    "frame.html": "text/html", "frame.js": "text/javascript",
  };
  if (allow[name]) return [path.join(HERE, "ui", name), allow[name]];
  return null;
}

export const CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'";
// The Morse window and the parts page may frame frame.html, and nothing else.
export const CSP_FRAMING = `${CSP}; frame-src 'self'`;
// frame.html: its own opaque origin (sandbox), no network, and eval, because
// the code a change added arrives as a message (app/renderer/src/frame).
// frame.js is named by its address too (macOS and Linux, then Windows): the frame's
// origin is opaque, and there WebKit's 'self' matches nothing on a custom scheme.
export const FRAME_CSP = "default-src 'none'; script-src 'self' morse-app://localhost/frame.js http://morse-app.localhost/frame.js 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'; sandbox allow-scripts";
/** The CSP the host sends with `pathname` (app/host/src/scheme.rs csp_for). */
export const cspFor = (pathname) => (pathname === "/frame.html" ? FRAME_CSP : pathname === "/settings.html" || pathname === "/parts.html" ? CSP_FRAMING : CSP);

// A frameless, transparent, always-on-top overlay window, pre-created hidden so
// the bar paints in well under 100 ms on the hotkey. Its page gets only the
// window.morse bridge (app/host/inject.js): no Node, no other IPC.
export function createOverlayWindow(electron) {
  const win = new electron.BrowserWindow({
    show: false, frame: false, transparent: true, backgroundColor: "#00000000",
    resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
    skipTaskbar: true, hasShadow: false, focusable: true, acceptFirstMouse: true,
    listensOn: "morse:ready", // what the shell sends before then waits for it (host/electron.js)
  });
  win.setAlwaysOnTop(true, "screen-saver");
  win.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true });
  // The window is only as big as the overlay (see overlayBoundsFor), so the app
  // keeps every click outside it. On macOS and Windows its transparent margin
  // passes clicks through too (the renderer turns input on as the pointer
  // enters the card); Linux can't forward pointer moves to a click-through
  // window, so there it simply takes input.
  setClickThrough(win, true);
  win.loadURL(OVERLAY_URL);
  return win;
}

export function setClickThrough(win, on, platform = process.platform) {
  if (platform === "linux") win.setIgnoreMouseEvents(false);
  else win.setIgnoreMouseEvents(on, { forward: true });
}

export const OVERLAY_SIZE = { width: 760, height: 640, margin: 24 };

// What the shortcut does, wherever the person presses it:
//   "open"   the overlay over the app in front (its session, if one is open there)
//   "hide"   put the overlay away (the person is in it); its session goes on
//   "focus"  bring the overlay to the person (back to full size if minimized)
// With the overlay open and the person in another window: the same app gets
// the overlay back; another app gets its own. Nothing is lost either way: the
// session shown goes on out of sight.
export function shortcutAction({ visible, focused, session, frontPid }) {
  if (!visible || !session) return "open";
  if (focused) return "hide";
  if (Number.isInteger(frontPid) && frontPid === session.pid) return "focus";
  return "open";
}

// The overlay minimized: a small bar in the bottom right-hand corner of the
// work area it was on, out of the app's way. The height is a first guess: the
// page reports the bar's own (morse:size), and the window keeps its bottom edge.
export const MINI_SIZE = { width: 360, height: 72 };
export function miniBounds(work) {
  const { margin } = OVERLAY_SIZE;
  const width = Math.min(MINI_SIZE.width, Math.max(0, work.width - margin * 2));
  const height = MINI_SIZE.height;
  return { x: Math.round(work.x + work.width - width - margin), y: Math.round(work.y + work.height - height - margin), width, height };
}

// Where the overlay goes while the person drags it by its header: moved by
// how far the pointer went since the press (both from the OS, in screen
// points), kept wholly on the work area of the display the pointer is on.
export function draggedBounds(start, from, to, work) {
  if (![start?.x, start?.y, start?.width, start?.height, from?.x, from?.y, to?.x, to?.y].every(Number.isFinite)) return null;
  let x = Math.round(start.x + to.x - from.x);
  let y = Math.round(start.y + to.y - from.y);
  if (work && [work.x, work.y, work.width, work.height].every(Number.isFinite)) {
    x = Math.max(work.x, Math.min(x, work.x + work.width - start.width));
    y = Math.max(work.y, Math.min(y, work.y + work.height - start.height));
  }
  return { x, y, width: start.width, height: start.height };
}

// Where the overlay window goes: a box at the bottom centre of the target
// app's window when its bounds are known, else of the work area of the display
// the pointer is on (where the person is working), not always the primary.
// The box never covers more of the app than the overlay needs: a window-sized
// transparent layer would take the app's clicks on Linux and paint it black
// where no compositor draws transparency. Returns { bounds, display, anchor }
// (anchor: the rectangle the box sits in).
//
// Window bounds come from the targets area in the OS's own units: physical
// pixels on Windows and X11, points on macOS. The host places windows in DIPs,
// so Windows bounds go through screenToDipRect and X11 bounds are divided by
// the scale factor of the display they are on.
export function overlayBoundsFor(electron, targetWindow, { platform = process.platform } = {}) {
  const screen = electron.screen;
  let b = targetWindow?.bounds;
  if (b && b.width > 0 && b.height > 0) {
    if (platform === "win32" && screen.screenToDipRect) b = screen.screenToDipRect(null, b);
    else if (platform === "linux") {
      const scale = (screen.getAllDisplays?.() || []).find((d) => {
        const f = d.scaleFactor || 1, r = d.bounds;
        return b.x >= r.x * f && b.x < (r.x + r.width) * f && b.y >= r.y * f && b.y < (r.y + r.height) * f;
      })?.scaleFactor || 1;
      if (scale !== 1) b = { x: Math.round(b.x / scale), y: Math.round(b.y / scale), width: Math.round(b.width / scale), height: Math.round(b.height / scale) };
    }
    const display = screen.getDisplayMatching(b) || screen.getPrimaryDisplay();
    return { bounds: boxIn(b, display.workArea), display, anchor: b };
  }
  const point = screen.getCursorScreenPoint?.();
  const d = (point && screen.getDisplayNearestPoint?.(point)) || screen.getPrimaryDisplay();
  return { bounds: boxIn(d.workArea, d.workArea), display: d, anchor: d.workArea };
}

// The overlay's box at the bottom centre of `r`, kept on the visible work area.
function boxIn(r, work = r) {
  const { width: W, height: H, margin } = OVERLAY_SIZE;
  const width = Math.min(W, Math.max(320, r.width - margin * 2));
  const height = Math.min(H, Math.max(240, Math.round(r.height * 0.8)));
  let x = Math.round(r.x + (r.width - width) / 2);
  let y = Math.round(r.y + r.height - height - margin);
  x = Math.max(work.x, Math.min(x, work.x + work.width - width));
  y = Math.max(work.y, Math.min(y, work.y + work.height - height));
  return { x, y, width, height };
}

// A settings hotkey ("Ctrl+Shift+Space", "Alt+KeyM") as an accelerator (Electron's format, which the host takes).
export function acceleratorFor(combo, platform = process.platform) {
  const map = { Ctrl: "Control", Alt: "Alt", Shift: "Shift", Meta: platform === "darwin" ? "Command" : "Super" };
  return String(combo || "").split("+").map((p) => map[p] || p.replace(/^Key/, "").replace(/^Digit/, "")).join("+");
}

// Spawn the real daemon (used by the shell when no service is running), on the
// same Node the shell runs on (the runtime the host downloaded). On a Mac it
// goes through the host's launcher, which checks that Node first
// (src/shared/spawn-node.js); the service keeps Morse's permissions.
// (`launch`: spawnNode's options, for tests.)
export function spawnDaemon(launch = {}) {
  const daemon = path.join(ROOT, "src", "service", "index.js");
  const child = spawnNode([daemon], { detached: true, stdio: "ignore", env: launch.env || process.env }, launch);
  child.unref();
  return child;
}

// What the overlay needs when the shortcut is pressed, asked of the service
// together: the settings, Morse's models and the session over the app in
// front. The credits balance comes from the account server over the network,
// so it isn't waited for: the overlay opens with the last balance known
// (`lastCredits`), and `onCredits` gets the fresh one when it arrives. Waiting
// for it made every press of the shortcut as slow as the network.
//   → { settings, open }  (throws when settings.get or session.open fails; a
//                          session that opened anyway is closed again)
// sessionId: that session (picked from the list of sessions, or a notification).
// pid: the app picked in the overlay; without either, the app in front. Either
// way a session already open on the app is picked up (`resumed`, with the
// `view` the overlay draws it again from) instead of starting another.
export async function openSession({ call, quiet, lastCredits = null, onCredits = () => {}, pid = null, sessionId = null }) {
  quiet("credits.get").then((credits) => { if (credits) onCredits(credits); }, () => {});
  const asked = typeof sessionId === "string" && sessionId
    ? call("session.resume", { sessionId })
    : call("session.open", Number.isInteger(pid) && pid > 0 ? { pid, reuse: true } : { reuse: true });
  const [settings, catalog, open] = await Promise.allSettled([call("settings.get"), quiet("models.list"), asked]);
  if (settings.status === "rejected" || open.status === "rejected") {
    // A session it opened anyway is closed again; one that was open already goes on.
    if (open.status === "fulfilled" && open.value?.sessionId && !open.value.resumed) quiet("session.close", { sessionId: open.value.sessionId });
    throw Object.assign(settings.status === "rejected" ? settings.reason : open.reason, { settings: settings.value || {} });
  }
  const cat = catalog.status === "fulfilled" ? catalog.value : null;
  return { settings: { ...settings.value, ...(cat ? { catalog: cat } : {}), ...(lastCredits ? { credits: lastCredits } : {}) }, open: open.value };
}

// Whether this start of Morse should stay out of sight: it started with the
// computer (--login on Windows, the login item on macOS), or it's coming back
// from "Restart to update" (the mark, written a moment before). In the first
// minutes after the computer starts it's taken as a login too: a login entry
// made by an older Morse has no --login. Opened by the person (the dock,
// Start, the install script), the overlay comes up.
export const RESTART_MARK_MS = 5 * 60_000;
export const JUST_BOOTED_S = 180;
export function quietLaunch({ argv = [], openedAtLogin = false, restartMarkAt = null, uptimeS = Infinity, now = Date.now() } = {}) {
  if (argv.includes("--login") || openedAtLogin || uptimeS < JUST_BOOTED_S) return true;
  return Number.isFinite(restartMarkAt) && now - restartMarkAt >= 0 && now - restartMarkAt < RESTART_MARK_MS;
}

// The note Morse leaves itself just before it restarts into an update
// (update-restart.json in its profile, read and removed at the next start):
// the version it was and is going to, and whether the Morse window was open
// ("front": the person was in it; "behind": open behind another app), so the
// new Morse can put it back and say it updated. The same version at the next
// start means the install failed: that update isn't tried by itself again
// (failedVersion). A note older than RESTART_NOTE_MS is ignored.
export const RESTART_NOTE_MS = 10 * 60_000;
const versionish = (v) => typeof v === "string" && /^[0-9A-Za-z.+-]{1,40}$/.test(v);
export function restartNote({ from, to, reopen = null, now = Date.now() }) {
  return JSON.stringify({ from: String(from), to: String(to), reopen: reopen === "front" || reopen === "behind" ? reopen : null, at: now });
}
export function readRestartNote(text, { version, now = Date.now() } = {}) {
  let n;
  try { n = JSON.parse(text); } catch { return null; }
  if (!n || typeof n !== "object" || !versionish(n.from) || !versionish(n.to)) return null;
  if (!Number.isFinite(n.at) || now - n.at < 0 || now - n.at >= RESTART_NOTE_MS) return null;
  const updated = n.from !== version;
  return {
    updated,
    failedVersion: updated ? null : n.to,
    reopen: n.reopen === "front" || n.reopen === "behind" ? n.reopen : null,
  };
}

// Where the Morse window goes while the bar is on screen: above the bar, never
// behind it (the bar floats over every window). Centred on the bar, inside the
// work area. Without room for its whole height, it gets shorter (its pages
// scroll), down to MIN_WINDOW_HEIGHT; below that, it sits at the top.
// size { width, height }, bar and work: rects. null when one is missing.
export const MIN_WINDOW_WIDTH = 680;
export const MIN_WINDOW_HEIGHT = 480;
export function boundsAboveBar(size, bar, work, gap = 12) {
  const rect = (r) => r && [r.x, r.y, r.width, r.height].every(Number.isFinite);
  if (!rect({ x: 0, y: 0, ...size }) || !rect(bar) || !rect(work)) return null;
  const width = Math.min(size.width, work.width);
  const x = Math.round(Math.min(Math.max(bar.x + (bar.width - width) / 2, work.x), work.x + work.width - width));
  const room = bar.y - gap - work.y;
  const height = room >= size.height ? size.height : Math.max(Math.min(room, size.height), Math.min(MIN_WINDOW_HEIGHT, size.height));
  const y = Math.round(Math.max(work.y, bar.y - gap - height));
  return { x, y, width, height };
}
// The Morse window's size and place the last time the person moved or resized
// it (the file the shell keeps), if it still makes sense: whole numbers, at
// least the minimum size, and its title bar on a display now (a display that
// was unplugged doesn't strand it off screen). Else null: the default size,
// centred. text: the file's contents; displays: [{ workArea }].
export function savedWindowBounds(text, displays) {
  let b;
  try { b = JSON.parse(text); } catch { return null; }
  if (!b || typeof b !== "object" || ![b.x, b.y, b.width, b.height].every(Number.isFinite)) return null;
  const r = { x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) };
  if (r.width < MIN_WINDOW_WIDTH || r.height < MIN_WINDOW_HEIGHT || r.width > 16384 || r.height > 16384) return null;
  // The title bar: the top 28 points, of which at least 120 x 20 must be on a work area.
  const bar = { x: r.x, y: r.y, width: r.width, height: 28 };
  const onScreen = (Array.isArray(displays) ? displays : []).some(({ workArea: w } = {}) => {
    if (!w || ![w.x, w.y, w.width, w.height].every(Number.isFinite)) return false;
    const wide = Math.min(bar.x + bar.width, w.x + w.width) - Math.max(bar.x, w.x);
    const tall = Math.min(bar.y + bar.height, w.y + w.height) - Math.max(bar.y, w.y);
    return wide >= 120 && tall >= 20;
  });
  return onScreen ? r : null;
}
// Two rects overlap (touching edges don't).
export const overlaps = (a, b) => !!a && !!b && a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

// fn, run at most once at a time: calls that come in while it runs make it
// run once more afterwards, not once each. The Morse window's Features page is
// sent this way: an app starting with K saved mods sends K changes, and each
// would be a full read (the last to finish not always the newest).
export function coalesce(fn) {
  let running = null, again = false;
  const run = () => {
    if (running) { again = true; return running; }
    running = (async () => {
      try { do { again = false; await fn(); } while (again); }
      finally { running = null; }
    })();
    return running;
  };
  return run;
}
