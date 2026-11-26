// Measures hotkey→bar latency the way the shell does it: a pre-created, hidden
// overlay window shown on the "hotkey", plus the session-open round-trip to the
// (fake-composed) service. Run: xvfb-run -a electron app/latency.js
import { app, BrowserWindow, protocol, session as electronSession, screen } from "electron";
import path from "node:path";
import os from "node:os";
import { promises as fs } from "node:fs";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { registerScheme, serveScheme, createOverlayWindow } from "./shell.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PRELOAD = path.join(HERE, "preload.cjs");
registerScheme({ protocol });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  serveScheme(electronSession.defaultSession);
  // In-process fake service.
  const { createService } = await import("../src/service/service.js");
  const { fakeComposition } = await import("../tests/service/fakes.js");
  const { createClient } = await import("../src/service/client.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morse-lat-"));
  const svc = await createService({ composition: fakeComposition({ cachedDossier: true }), socketPath: path.join(dir, "s.sock"), bridgeSocketPath: path.join(dir, "b.sock"), workRoot: path.join(dir, "w") });
  await svc.start();
  const client = createClient({ socketPath: path.join(dir, "s.sock") });
  await client.open();

  // Pre-create the overlay (what the shell does at startup).
  const win = createOverlayWindow({ BrowserWindow }, { preload: PRELOAD });
  await new Promise((r) => win.webContents.once("did-finish-load", r));
  await sleep(200);

  const shows = [], opens = [];
  for (let i = 0; i < 6; i++) {
    win.hide();
    await sleep(120);
    // "Hotkey fires":
    const t0 = performance.now();
    win.setBounds(screen.getPrimaryDisplay().workArea);
    const shown = new Promise((r) => win.once("show", r));
    win.showInactive();
    await shown;
    const tShow = performance.now() - t0;
    // populate from the service (as the shell does)
    const [front, settings] = await Promise.all([client.call("targets.frontmost"), client.call("settings.get")]);
    const open = await client.call("session.open", {});
    win.webContents.send("morse:open", { target: open.target, capabilities: open.capabilities, settings, sessionId: open.sessionId });
    await win.webContents.executeJavaScript("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))");
    const tOpen = performance.now() - t0;
    if (i > 0) { shows.push(tShow); opens.push(tOpen); } // drop the first (warm-up)
  }
  const stat = (a) => ({ min: Math.min(...a).toFixed(1), med: a.sort((x, y) => x - y)[Math.floor(a.length / 2)].toFixed(1), max: Math.max(...a).toFixed(1) });
  console.log("hotkey → bar visible (ms):", stat(shows));
  console.log("hotkey → bar populated from service (ms):", stat(opens));
  client.close(); await svc.stop(); await fs.rm(dir, { recursive: true, force: true });
  app.quit();
});
app.disableHardwareAcceleration();
