// Morse checks its work by using the app, and a key it sends is for the app. The
// bar is over that app with Keep ready for a Return: the Return must not land
// there. The real shell and service, on the fake host. A file of its own:
// main.js starts once per process.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { useTransport } from "../../app/host/electron.js";
import { createFakeHost } from "../../app/host/dev/fake-host.js";
import { hands } from "../service/fakes.js";

const HOME = mkdtempSync(path.join(os.tmpdir(), "mk-"));
process.env.MORSE_HOME = HOME;
process.env.MORSE_FAKE = "1";
process.env.MORSE_TELEMETRY = "0";
delete process.env.MORSE_UPDATE_URL;

const host = createFakeHost({ hello: { userData: path.join(HOME, "profile"), argv: ["Morse", "--login"] }, answers: { "app.frontmost": { pid: 4242, name: "Spotify" } } });
useTransport(host.transport);

const until = async (fn, what, ms = 8000) => {
  const end = Date.now() + ms;
  for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 10)); }
};

test("a Return Morse sends to the app doesn't reach the bar, so it can't press Keep; then the bar has the keyboard again", { skip: process.platform !== "darwin" && "the bar holds the keyboard over another app only on macOS" }, async () => {
  await import("../../app/main.js");
  const { accelerator } = (await host.waitFor("shortcut.register", undefined, { past: true })).p;
  const id = (await host.waitFor("win.create", (p) => p.page === "overlay", { past: true })).p.id;
  const bar = host.windows.get(id);
  host.emit("shortcut", { accelerator });
  await until(() => bar.focused && bar.sent.some((m) => ["morse:open", "morse:session"].includes(m.channel) && m.payload.sessionId), "the bar with its session");
  let at = null;
  hands.does = (a) => { at = { key: a.value, barHadKeyboard: bar.focused, onScreen: bar.visible }; };
  const events = () => bar.sent.filter((m) => m.channel === "session.event").map((m) => m.payload.event);
  host.ipc(id, "morse:submit", { text: "Hide the sidebar and press return" });
  await until(() => events().some((e) => ["done", "error"].includes(e.type)), "the end of the run");
  assert.deepEqual(at, { key: "Return", barHadKeyboard: false, onScreen: true });
  assert.equal(events().at(-1).type, "done");
  assert.equal(events().some((e) => e.type === "kept"), false);
  await until(() => bar.focused, "the bar to have the keyboard again");
});

test("the host goes away: the shell exits", async () => {
  host.close();
  if (process.platform === "darwin") await until(() => host.exited !== null, "the shell to exit");
  rmSync(HOME, { recursive: true, force: true });
});
