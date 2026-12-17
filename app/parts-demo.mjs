#!/usr/bin/env node
// The ui path end to end, for real, on a Linux desktop: a saved mod draws a
// button over Chromium's window, a real mouse click on it opens a new tab
// through the ui adapter's own accessibility actions, and the page under the
// parts still takes its own clicks. It captures the screenshots in
// docs/screenshots/v2/parts-*.png on the way.
//
// Chromium here is just another app: nothing in it is told about Morse. It is
// started the way the person would (with accessibility on so its controls are
// published), and Morse finds it from its process like any other.
//
// Every piece is the real one: the daemon (src/service), the watcher that
// applies saved mods, the ui adapter on AT-SPI and X11, the desktop shell
// (app/main.js) and its parts windows (app/parts.js, app/ui/parts.*).
//
//   Needs: an X11 desktop session with an accessibility bus (docs/dev/testing.md),
//   xdotool, python3-pyatspi, ImageMagick, Playwright's Chromium, app/ui built.
//   node app/parts-demo.mjs                 light, then dark
//   MORSE_DEMO_THEMES=light node app/parts-demo.mjs

import { spawn, execFileSync } from "node:child_process";
import { promises as fs, existsSync, mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const OUT = path.join(ROOT, "docs", "screenshots", "v2");
const THEMES = (process.env.MORSE_DEMO_THEMES || "light,dark").split(",").map((s) => s.trim()).filter(Boolean);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sh = (file, args) => { try { return execFileSync(file, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); } catch { return ""; } };

if (!process.env.DISPLAY) { console.error("parts-demo: no DISPLAY. Start the desktop session first (docs/dev/testing.md)."); process.exit(2); }
for (const bin of ["xdotool", "import"]) if (!sh("/bin/sh", ["-c", `command -v ${bin}`]).trim()) { console.error(`parts-demo: ${bin} is missing (docs/dev/testing.md)`); process.exit(2); }
if (!existsSync(path.join(HERE, "ui", "parts.js"))) { console.error("parts-demo: app/ui isn't built: cd app && bun run build:ui"); process.exit(2); }

function chromiumPath() {
  const base = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(os.homedir(), ".cache", "ms-playwright");
  for (const d of existsSync(base) ? sh("ls", [base]).split("\n").filter((n) => /^chromium-\d+$/.test(n)).sort().reverse() : []) {
    const exe = path.join(base, d, "chrome-linux64", "chrome");
    if (existsSync(exe)) return exe;
  }
  return null;
}

async function waitFor(what, fn, ms = 20000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(150);
  }
}

const ax = await import(path.join(ROOT, "src/adapters/ui/ax.js"));
const { createClient, ping } = await import(path.join(ROOT, "src/service/client.js"));
const { createMod, matchFor } = await import(path.join(ROOT, "src/mods/index.js"));

const PAGE = "data:text/html," + encodeURIComponent(`<!doctype html><title>Your page</title>
<style>body{font:16px system-ui;margin:0;display:grid;place-items:center;height:100vh}button{font:inherit;padding:12px 20px}</style>
<button onclick="document.title='Page clicked'">A button on the page</button>`);

async function run(theme) {
  const home = mkdtempSync(path.join(os.tmpdir(), "morse-parts-demo-"));
  const env = { ...process.env, MORSE_HOME: home };
  const kids = [];
  const start = (file, args, opts = {}) => { const c = spawn(file, args, { env, stdio: "ignore", ...opts }); kids.push(c); return c; };
  const dark = theme === "dark" ? ["--force-dark-mode"] : [];
  try {
    // 1. The app, started as the person would start it.
    const chrome = start(chromiumPath(), ["--no-sandbox", "--force-renderer-accessibility", "--no-first-run", "--no-default-browser-check",
      "--disable-infobars", "--test-type", `--user-data-dir=${path.join(home, "chromium")}`, "--window-position=80,60", "--window-size=1200,780", ...dark, PAGE]);
    const target = { pid: chrome.pid, platform: "linux" };
    const tree = await waitFor("Chromium on the accessibility bus", async () => {
      const t = await ax.readTree(target);
      return t.ok && ax.findNodes(t.tree, "New Tab", { role: "push button" }).length ? t.tree : null;
    });
    const tabs = (t) => ax.findNodes(t, "", { role: "page tab", limit: 100 }).length;
    const tabsBefore = tabs(tree);
    sh("xdotool", ["search", "--sync", "--onlyvisible", "--pid", String(chrome.pid)]);

    // 2. The real daemon, and the mod saved through its API (as Keep does).
    start(process.execPath, [path.join(ROOT, "src/service/index.js")]);
    await waitFor("the Morse service", async () => (await ping({ socketPath: path.join(home, "service.sock") }).catch(() => ({}))).up);
    const client = createClient({ socketPath: path.join(home, "service.sock") });
    await client.open();
    const app = await waitFor("Chromium in the app list", async () => (await client.call("targets.list")).find((a) => (a.pids || [a.pid]).includes(chrome.pid)));
    const mod = createMod({
      title: "New tab button", request: "Put a button over the browser that opens a new tab",
      match: matchFor(app), active: true,
      parts: [
        { kind: "ui", overlay: { anchor: "bottom-right", width: 230, height: 56, title: "Morse",
          elements: [{ type: "button", id: "new-tab", label: "New tab", icon: "plus",
            onClick: { kind: "press", selector: "New Tab", role: "push button" } }] } },
        { kind: "ui", overlay: { anchor: "right", width: 260, height: 150,
          elements: [{ type: "panel", title: "Tabs", elements: [
            { type: "text", text: "Open a tab from the button below, or reload this one." },
            { type: "group", elements: [{ type: "button", id: "reload", label: "Reload", icon: "refresh", tone: "secondary",
              onClick: { kind: "press", selector: "Reload", role: "push button" } }] },
          ] }] } },
      ],
    });
    await client.call("mods.save", { mod });

    // 3. The desktop shell, which draws what the service has on screen.
    start(path.join(HERE, "node_modules", ".bin", "electron"), ["--no-sandbox", "--force-renderer-accessibility", ...dark, HERE]);
    const shell = await waitFor("the parts window", async () => {
      const wid = sh("xdotool", ["search", "--onlyvisible", "--name", "^Morse parts$"]).trim().split(/\s+/)[0];
      return wid ? { wid, pid: Number(sh("xdotool", ["getwindowpid", wid]).trim()) } : null;
    }, 40000);
    const button = await waitFor("the New tab part on the bus", async () => {
      const t = await ax.readTree({ pid: shell.pid, platform: "linux" });
      return t.ok ? ax.findNodes(t.tree, "New tab", { role: "push button" }).find((n) => n.bounds?.width > 0) : null;
    }, 30000);
    await sleep(900); // the part settles in (motion)

    const win = ax.parseXdotoolShell(sh("xdotool", ["getwindowgeometry", "--shell", sh("xdotool", ["search", "--onlyvisible", "--pid", String(chrome.pid)]).trim().split(/\s+/).pop()]));
    const shot = async (name) => {
      const file = path.join(OUT, `${name}-${theme}.png`);
      sh("import", ["-silent", "-window", "root", "-crop", `${win.width}x${win.height}+${win.x}+${win.y}`, "+repage", file]);
      console.log("  wrote", path.relative(ROOT, file));
    };
    await shot("parts-chromium");

    // 4. A real click on the part (through the X server, like a mouse).
    const cx = Math.round(button.bounds.x + button.bounds.width / 2), cy = Math.round(button.bounds.y + button.bounds.height / 2);
    sh("xdotool", ["mousemove", "--sync", String(cx), String(cy)]);
    await sleep(250);
    sh("xdotool", ["click", "1"]);
    const tabsAfter = await waitFor("a new tab", async () => {
      const t = await ax.readTree(target);
      const n = t.ok ? tabs(t.tree) : 0;
      return n > tabsBefore ? n : null;
    });
    console.log(`  clicked the part at ${cx},${cy}: Chromium had ${tabsBefore} tab(s), now ${tabsAfter}`);
    sh("xdotool", ["mousemove", "--sync", String(win.x + 40), String(win.y + win.height - 40)]);
    await sleep(700);
    await shot("parts-chromium-clicked");

    // 5. Between and around the parts the window is shaped away: the app gets the click.
    sh("xdotool", ["key", "--clearmodifiers", "ctrl+w"]); // back to the page
    await sleep(600);
    sh("xdotool", ["mousemove", "--sync", String(Math.round(win.x + win.width / 2)), String(Math.round(win.y + win.height / 2 + 60))]);
    sh("xdotool", ["click", "1"]);
    const title = await waitFor("the page's own click", async () => {
      const t = sh("xdotool", ["getwindowname", sh("xdotool", ["getactivewindow"]).trim()]);
      return /Page clicked/.test(t) ? t.trim() : null;
    }, 8000).catch(() => null);
    console.log(title ? `  a click between the parts reached the page: "${title}"` : "  ! a click between the parts did NOT reach the page");
    client.close();
    return { ok: tabsAfter > tabsBefore && !!title, tabsBefore, tabsAfter };
  } finally {
    for (const c of kids.reverse()) { try { c.kill("SIGTERM"); } catch {} }
    await sleep(800);
    for (const c of kids) { try { c.kill("SIGKILL"); } catch {} }
    await fs.rm(home, { recursive: true, force: true }).catch(() => {});
  }
}

let ok = true;
for (const theme of THEMES) {
  console.log(`parts-demo (${theme})`);
  const r = await run(theme);
  ok &&= r.ok;
}
process.exit(ok ? 0 : 1);
