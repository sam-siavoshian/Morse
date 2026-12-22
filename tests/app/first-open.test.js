// The bar opened before its page is there, which is what happens when the
// person opens Morse: the shell draws it within a third of a second of
// starting. The real shell against the in-process fake host and service. A
// file of its own: main.js starts once per process.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { useTransport } from "../../app/host/electron.js";
import { createFakeHost } from "../../app/host/dev/fake-host.js";

const HOME = mkdtempSync(path.join(os.tmpdir(), "mo-"));
process.env.MORSE_HOME = HOME;
process.env.MORSE_FAKE = "1";
process.env.MORSE_TELEMETRY = "0";
delete process.env.MORSE_UPDATE_URL;

const host = createFakeHost({ hello: { userData: path.join(HOME, "profile"), argv: ["Morse", "--login"] } });
host.holdPages = true; // the pages load when the test says
useTransport(host.transport);

const until = async (fn, what, ms = 8000) => {
  const end = Date.now() + ms;
  for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 10)); }
};

test("the bar opened before its page is there is drawn once the page listens, not left on screen with nothing in it", async () => {
  await import("../../app/main.js");
  const { accelerator } = (await host.waitFor("shortcut.register", undefined, { past: true })).p;
  const overlay = (await host.waitFor("win.create", (p) => p.page === "overlay", { past: true })).p.id;
  const bar = host.windows.get(overlay);
  host.emit("shortcut", { accelerator });
  await until(() => bar.visible && bar.focused, "the bar's window shown");
  await new Promise((r) => setTimeout(r, 300)); // its session opens meanwhile
  assert.equal(bar.sent.length, 0, "its page isn't there yet");
  host.loadPage(overlay, { ready: false });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(bar.sent.length, 0, "loaded, but not listening yet");
  host.pageReady(overlay);
  const open = await until(() => bar.sent.find((m) => m.channel === "morse:open"), "the bar drawn");
  assert.equal(open.payload.target.name, "Spotify");
  await until(() => bar.sent.some((m) => ["morse:open", "morse:session"].includes(m.channel) && m.payload.sessionId), "its session");
  assert.equal(bar.visible, true);
});

test("the host goes away: the shell exits", async () => {
  host.close();
  await until(() => host.exited !== null, "the shell to exit");
  assert.equal(host.exited, 0);
  rmSync(HOME, { recursive: true, force: true });
});
