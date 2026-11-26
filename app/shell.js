// Shared shell plumbing: the private URL scheme that serves the UI, the overlay
// window (frameless, transparent, always-on-top, click-through), and a small
// client to the Morse service. Both main.js (the real shell) and shots.js (the
// screenshot harness) build on this so they render the exact same overlay.

import path from "node:path";
import { promises as fs } from "node:fs";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
export const SCHEME = "morse-app";
export const OVERLAY_URL = `${SCHEME}://ui/overlay.html`;
export const SETTINGS_URL = `${SCHEME}://ui/settings.html`;

// Only these files exist under the scheme. tokens.css comes from design/.
function fileFor(pathname) {
  if (pathname === "/tokens.css") return [path.join(ROOT, "design", "tokens.css"), "text/css"];
  const name = pathname.replace(/^\//, "");
  const allow = {
    "overlay.html": "text/html", "overlay.css": "text/css", "overlay.js": "text/javascript",
    "settings.html": "text/html", "settings.css": "text/css", "settings.js": "text/javascript",
  };
  if (allow[name]) return [path.join(HERE, "ui", name), allow[name]];
  return null;
}

const CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'";

export function registerScheme(electron) {
  electron.protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
}

export function serveScheme(session) {
  session.protocol.handle(SCHEME, async (req) => {
    const u = new URL(req.url);
    if (req.method !== "GET" || u.host !== "ui") return new Response("Not found", { status: 404 });
    const hit = fileFor(u.pathname);
    if (!hit) return new Response("Not found", { status: 404 });
    try {
      const body = await fs.readFile(hit[0]);
      return new Response(body, { headers: { "content-type": `${hit[1]}; charset=utf-8`, "content-security-policy": CSP, "cache-control": "no-store" } });
    } catch { return new Response("Not found", { status: 404 }); }
  });
}

// A frameless, transparent, always-on-top overlay window, pre-created hidden so
// the bar paints in well under 100 ms on the hotkey.
export function createOverlayWindow(electron, { preload }) {
  const win = new electron.BrowserWindow({
    show: false, frame: false, transparent: true, backgroundColor: "#00000000",
    resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
    skipTaskbar: true, hasShadow: false, focusable: true, acceptFirstMouse: true,
    webPreferences: { preload, contextIsolation: true, sandbox: true, nodeIntegration: false, devTools: false, backgroundThrottling: false },
  });
  win.removeMenu?.();
  win.setAlwaysOnTop(true, "screen-saver");
  win.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true });
  // Click-through everywhere; the renderer flips this on as the pointer enters
  // the bar, so the app underneath keeps all its clicks.
  win.setIgnoreMouseEvents(true, { forward: true });
  win.loadURL(OVERLAY_URL);
  return win;
}

// Position the overlay to cover the target app's window on the right display;
// fall back to the primary work area when bounds are unknown.
export function overlayBoundsFor(electron, targetWindow) {
  const screen = electron.screen;
  const b = targetWindow?.bounds;
  if (b && b.width && b.height) {
    const display = screen.getDisplayMatching(b) || screen.getPrimaryDisplay();
    // Cover the target window exactly, so the bar anchors to its bottom.
    return { bounds: b, display };
  }
  const d = screen.getPrimaryDisplay();
  return { bounds: d.workArea, display: d };
}

// Spawn the real daemon (used by the shell when no service is running).
export function spawnDaemon() {
  const daemon = path.join(ROOT, "src", "service", "index.js");
  const child = spawn(process.execPath, [daemon], { detached: true, stdio: "ignore", env: process.env });
  child.unref();
  return child;
}
