// Screenshot harness. Launches the real overlay (the same HTML/CSS/JS the shell
// serves), walks every state with real-shaped service events, and captures each
// at deviceScaleFactor 2 into docs/screenshots/v2/. Also runs one real session
// against the fake-composed service to prove the plumbing end to end.
//
//   xvfb-run -a electron app/shots.js   (run from the repo root)

import { app, BrowserWindow, protocol, session as electronSession } from "electron";
import path from "node:path";
import { promises as fs } from "node:fs";
import { fileURLToPath } from "node:url";
import { registerScheme, serveScheme, createOverlayWindow, OVERLAY_URL } from "./shell.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PRELOAD = path.join(HERE, "preload.cjs");
const OUT = path.join(HERE, "..", "docs", "screenshots", "v2");
const W = 1200, H = 820;
const MAC = process.platform === "darwin";
const HOTKEY = MAC ? "Alt+Space" : "Ctrl+Shift+Space";

// Render the whole UI at 2× so capturePage yields a crisp deviceScaleFactor-2
// image (the Xvfb screen must be at least 2×the window — see the run command).
app.commandLine.appendSwitch("force-device-scale-factor", "2");
registerScheme({ protocol });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function capture(win, name) {
  const img = await win.webContents.capturePage();
  const file = path.join(OUT, name);
  await fs.writeFile(file, img.toPNG());
  const size = img.getSize();
  console.log(`  ${name}  ${size.width}×${size.height}`);
  return file;
}

function send(win, channel, payload) { win.webContents.send(channel, payload); }

const TARGET = {
  name: "Spotify", exe: "/Applications/Spotify.app",
  window: { bounds: { x: 0, y: 0, width: W, height: H } },
};
const CAPS = { web: { ok: true }, native: { ok: true }, ui: { ok: true } };
const SETTINGS = { effectiveHotkey: HOTKEY, hotkey: HOTKEY, agent: "Claude Code", model: "auto" };

async function openBar(win) {
  send(win, "morse:open", { target: TARGET, capabilities: CAPS, settings: SETTINGS, sessionId: "shot" });
  await sleep(300);
}

async function run() {
  await fs.mkdir(OUT, { recursive: true });
  serveScheme(electronSession.defaultSession);

  const win = createOverlayWindow({ BrowserWindow }, { preload: PRELOAD });
  win.setBounds({ x: 0, y: 0, width: W, height: H });
  // Opaque capture + crisp 2× output.
  win.setIgnoreMouseEvents(false);
  await win.loadURL(OVERLAY_URL + "?shot=1");
  await sleep(300);
  win.showInactive();
  await sleep(300);

  console.log("Capturing overlay states:");

  // 1. the bar
  await openBar(win);
  await capture(win, "01-bar.png");

  // 2. working — live progress lines + current tool + elapsed + cancel
  await openBar(win);
  for (const ev of [
    { type: "progress", line: "Thinking" },
    { type: "tool", name: "dossier", label: "Reading how Spotify's player works" },
    { type: "progress", line: "Finding the playlist that's loaded" },
    { type: "tool", name: "web_eval", label: "Writing a CSV export for the tracks" },
  ]) { send(win, "session.event", { event: ev }); await sleep(120); }
  await sleep(400);
  await capture(win, "02-working.png");

  // 3. question
  await openBar(win);
  send(win, "session.event", { event: { type: "question", id: "q", question: "Which playlist — the one that's open, or your whole library?", kind: "choice", choices: ["This playlist", "Whole library"] } });
  await sleep(350);
  await capture(win, "03-question.png");

  // 4. permission
  await openBar(win);
  send(win, "session.event", { event: { type: "permission", id: "p", permission: { kind: "relaunch", app: "Spotify" } } });
  await sleep(350);
  await capture(win, "04-permission.png");

  // 5. preview ready — Keep / Change it / Undo
  await openBar(win);
  send(win, "session.event", { event: { type: "preview", mod: { title: "Export playlist to CSV" }, summary: "A Download CSV button is on the playlist header. It's live — try it, then keep it." } });
  await sleep(350);
  await capture(win, "05-preview.png");

  // 6. error
  await openBar(win);
  send(win, "session.event", { event: { type: "error", message: "Couldn't find the playlist on the page.", hint: "Open the playlist you mean, then ask again." } });
  await sleep(350);
  await capture(win, "06-error.png");

  // 7. mods list for this app
  send(win, "morse:show-mods", { mods: [
    { id: "mod_csv", title: "Export playlist to CSV", request: "add a CSV export for the tracks", active: true, match: { name: "Spotify" } },
    { id: "mod_ads", title: "Hide the upgrade banner", request: "remove the upgrade to premium banner", active: true, match: { name: "Spotify" } },
    { id: "mod_sleep", title: "Sleep timer", request: "add a 30 minute sleep timer", active: false, match: { name: "Spotify" } },
  ] });
  await sleep(350);
  await capture(win, "07-mods.png");

  // 8. the bar in light theme (Morse matches the app it's over)
  await win.webContents.executeJavaScript(`document.documentElement.dataset.theme='light'`);
  await openBar(win);
  await sleep(300);
  await capture(win, "08-bar-light.png");
  await win.webContents.executeJavaScript(`document.documentElement.dataset.theme='dark'`);

  console.log("\nProving the plumbing against the fake-composed service:");
  await proveRealSession();

  console.log(`\nWrote ${OUT}`);
  app.quit();
}

// A real end-to-end run: start the service wired to fakes, open a session over
// the socket, send a request, and confirm a live preview comes back.
async function proveRealSession() {
  const os = await import("node:os");
  const { createService } = await import("../src/service/service.js");
  const { fakeComposition } = await import("../tests/service/fakes.js");
  const { createClient } = await import("../src/service/client.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morse-shot-"));
  const svc = await createService({ composition: fakeComposition({ cachedDossier: true }), socketPath: path.join(dir, "s.sock"), bridgeSocketPath: path.join(dir, "b.sock"), workRoot: path.join(dir, "w") });
  await svc.start();
  const client = createClient({ socketPath: path.join(dir, "s.sock") });
  await client.open(); await client.call("subscribe");
  const got = [];
  client.on((m, p) => { if (m === "session.event") got.push(p.event.type); });
  const { sessionId } = await client.call("session.open", {});
  await client.call("session.request", { sessionId, text: "add a CSV export" });
  await new Promise((r) => setTimeout(r, 300));
  const saved = await client.call("session.keep", { sessionId });
  console.log(`  events: ${got.join(" → ")}`);
  console.log(`  kept mod: ${saved.title} (${saved.id})`);
  client.close(); await svc.stop(); await fs.rm(dir, { recursive: true, force: true });
}

app.disableHardwareAcceleration();
app.whenReady().then(run).catch((e) => { console.error(e); app.exit(1); });
