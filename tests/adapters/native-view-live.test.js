// In-window views for real: a running GTK 3 app (fixtures/gtk-notes.c) under
// a virtual display gets a field, a button and a label INSIDE its own window,
// built with GTK itself next to the app's own "Archive" button. A click runs
// the change's code in the app: it reads the field, calls the app's own
// function and writes the answer back. Revert and detach take the widgets out.
// Screenshots of each step go to docs/screenshots/v2/ when MORSE_SHOTS=1;
// MORSE_VIEW_THEME=dark runs the app in GTK's dark theme (the view follows it).
// Skips cleanly without Frida, a C compiler, GTK 3 headers or Xvfb.

import "../helpers/home.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, execFile, spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadFrida } from "../../src/adapters/native/session.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHILD = path.join(HERE, "helpers", "native-view-child.mjs");
const SRC = path.join(HERE, "fixtures", "gtk-notes.c");
const SHOTS = path.join(HERE, "..", "..", "docs", "screenshots", "v2");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const has = (cmd, args = ["--version"]) => { try { execFileSync(cmd, args, { stdio: "ignore" }); return true; } catch { return false; } };

test("native view: GTK widgets inside the app's own window, wired to the app's code, taken out on revert", async (t) => {
  if (process.platform !== "linux") return t.skip("GTK 3 on Linux (AppKit and Win32 views are next)");
  if (!(await loadFrida({ install: false }))) return t.skip("frida not installed");
  if (!has("cc") || !has("pkg-config", ["--exists", "gtk+-3.0"])) return t.skip("no C compiler or GTK 3 headers");
  if (!has("which", ["Xvfb"])) return t.skip("no Xvfb");

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morse-view-"));
  const exe = path.join(dir, "gtk-notes"), log = path.join(dir, "app.log"), cue = path.join(dir, "cue");
  const flags = execFileSync("pkg-config", ["--cflags", "--libs", "gtk+-3.0"], { encoding: "utf8" }).trim().split(/\s+/);
  execFileSync("cc", ["-O1", "-rdynamic", "-o", exe, SRC, ...flags]);
  const display = `:${90 + Math.floor(Math.random() * 9)}`;
  const xvfb = spawn("Xvfb", [display, "-screen", "0", "720x400x24", "-nolisten", "tcp"], { stdio: "ignore" });
  let app;
  try {
    await sleep(500);
    const out = await fs.open(log, "w");
    app = spawn(exe, [], { env: { ...process.env, DISPLAY: display, GTK_THEME: process.env.MORSE_VIEW_THEME === "dark" ? "Adwaita:dark" : "Adwaita", NO_AT_BRIDGE: "1" }, stdio: ["ignore", out.fd, out.fd] });
    for (let i = 0; i < 60 && !(await fs.readFile(log, "utf8")).includes("READY"); i++) await sleep(100);
    if (!(await fs.readFile(log, "utf8")).includes("READY")) return t.skip("the GTK app didn't start: " + (await fs.readFile(log, "utf8")).slice(0, 300));
    await sleep(300);

    // The child cues each screenshot; the window is taken from the display.
    await fs.writeFile(cue, "");
    let watching = true;
    const shots = (async () => {
      while (watching) {
        const c = await fs.readFile(cue, "utf8").catch(() => "");
        if (c && c !== "done") {
          if (process.env.MORSE_SHOTS === "1") {
            await fs.mkdir(SHOTS, { recursive: true });
            await new Promise((r) => execFile("import", ["-display", display, "-window", "root", "-crop", "640x300+0+0", path.join(SHOTS, `native-view-${c}${process.env.MORSE_VIEW_THEME === "dark" ? "-dark" : ""}.png`)], () => r()));
          }
          await fs.writeFile(cue, "done");
        }
        await sleep(40);
      }
    })();
    const { stdout } = await new Promise((resolve, reject) => {
      execFile("node", [CHILD, String(app.pid), cue], { timeout: 60000 }, (err, stdout, stderr) => (err && !stdout ? reject(Object.assign(err, { message: err.message + "\n" + stderr })) : resolve({ stdout })));
    });
    watching = false;
    await shots;
    const line = stdout.split("\n").find((l) => l.startsWith("RESULT "));
    assert.ok(line, "the child reported\n" + stdout);
    const r = JSON.parse(line.slice(7));
    if (r.skip) return t.skip(r.skip);
    assert.ok(!r.error, r.error);

    // Morse reads the app's own widgets to pick a spot.
    assert.equal(r.toolkit, "gtk3");
    assert.equal(r.title, "Notes");
    assert.deepEqual(r.toolbar.children.map((c) => [c.type, c.label]), [["GtkButton", "Reply"], ["GtkButton", "Archive"]]);
    assert.equal(r.toolbar.direction, "row");

    // The view is in the app's toolbar, right after "Archive", built from GTK's own widgets.
    assert.deepEqual(r.applied, { toolkit: "gtk3", in: "GtkBox", place: "after", elements: ["count", "save", "status"] });
    const kids = r.toolbarDuring.children;
    assert.deepEqual(kids.map((c) => c.label || c.name), ["Reply", "Archive", "morse-quick"]);
    const mine = kids[2];
    assert.equal(mine.type, "GtkBox");
    assert.equal(mine.direction, "row", "a row, like the toolbar it sits in");
    assert.deepEqual(mine.children.map((c) => [c.type, c.name, c.label]), [
      ["GtkEntry", "morse-quick-count", undefined],
      ["GtkButton", "morse-quick-save", "Archive all"],
      ["GtkLabel", "morse-quick-status", "Nothing archived yet"],
    ]);

    // A click runs the change's code in the app: the app's own function, then the label.
    const appLog = await fs.readFile(log, "utf8");
    assert.match(appLog, /PRESSED/);
    assert.match(appLog, /ARCHIVED 3 total=3/, "the app's own function ran");
    assert.equal(r.statusAfter, "Archived 3 (3 so far)");
    assert.deepEqual(r.taps, [{ view: "onClick", element: "save" }]);
    assert.deepEqual(r.errorsBeforeBad, [], "no error while building, clicking and reading");

    // Revert takes it out; a bad anchor says why and leaves nothing.
    assert.deepEqual(r.namesAfterRevert, []);
    assert.equal(r.badApplied, undefined);
    assert.match(r.badError, /no widget in the app's window matches the anchor/);
    assert.deepEqual(r.namesAfterBad, []);

    // The app lives on after Morse detached, with nothing of Morse's left.
    await sleep(300);
    assert.equal(app.exitCode, null, "the app is still running");
    process.kill(app.pid, "SIGUSR1");
    await sleep(400);
    assert.match(await fs.readFile(log, "utf8"), /NO BUTTON\n?$/, "the view detach left was taken out too");
  } finally {
    app?.kill("SIGKILL");
    xvfb.kill("SIGKILL");
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});
