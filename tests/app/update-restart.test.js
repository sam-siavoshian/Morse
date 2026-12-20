// Back from restarting into an update (app/main.js, the restart note in
// app/shell.js): the real shell against the in-process fake host and service,
// started the way the host starts it after an install. The Morse window that
// was open behind another app comes back behind it, the person is told Morse
// updated, and the note is gone. A file of its own: main.js starts once per process.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { useTransport } from "../../app/host/electron.js";
import { createFakeHost } from "../../app/host/dev/fake-host.js";
import { restartNote } from "../../app/shell.js";

const HOME = mkdtempSync(path.join(os.tmpdir(), "mu-"));
process.env.MORSE_HOME = HOME;
process.env.MORSE_FAKE = "1";
process.env.MORSE_TELEMETRY = "0";
delete process.env.MORSE_UPDATE_URL;

const NOTE = path.join(HOME, "desktop-profile", "update-restart.json");
mkdirSync(path.dirname(NOTE), { recursive: true });
// Written by 1.9.9 just before it restarted; the fake host is 2.0.0.
writeFileSync(NOTE, restartNote({ from: "1.9.9", to: "2.0.0", reopen: "behind" }));

// The host itself started again after installing (restartMark), not the person.
const host = createFakeHost({ hello: { userData: path.join(HOME, "profile"), argv: ["Morse"], restartMark: Date.now() } });
useTransport(host.transport);

const until = async (fn, what, ms = 8000) => {
  const end = Date.now() + ms;
  for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 10)); }
};

test("back from an update: the Morse window returns behind the app in front, a quiet notice says so, the note is gone", async () => {
  await import("../../app/main.js");
  const made = (await host.waitFor("win.create", (p) => p.page === "settings", { past: true })).p;
  assert.equal(made.show, false);
  await host.waitFor("win.showInactive", (p) => p.id === made.id, { past: true });
  const note = await until(() => host.callsOf("notify.show").find((n) => /updated/.test(n.title)), "the notice");
  assert.equal(note.title, "Morse updated to 2.0.0");
  assert.equal(note.silent, true);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(host.callsOf("win.show").filter((p) => p.id === made.id).length, 0, "not brought forward");
  assert.equal(host.callsOf("win.focus").filter((p) => p.id === made.id).length, 0, "the keyboard stays with the app in front");
  assert.equal(host.callsOf("win.create").filter((p) => p.page === "settings").length, 1);
  assert.equal(existsSync(NOTE), false, "read once");
});

test("the host goes away: the shell exits", async () => {
  host.close();
  await until(() => host.exited !== null, "the shell to exit");
  assert.equal(host.exited, 0);
  rmSync(HOME, { recursive: true, force: true });
});
