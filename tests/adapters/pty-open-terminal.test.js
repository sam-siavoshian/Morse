import test from "node:test";
import assert from "node:assert/strict";
import { attach as attachPty, buildPtySpawn, captureOpenTerminal, sendToOpenTerminal } from "../../src/adapters/pty/index.js";

test("Phase 5: buildPtySpawn wraps commands in a real pseudoterminal (TTY) on macOS and Linux", () => {
  const mac = buildPtySpawn("vim", ["notes.md"], { tty: true, platform: "darwin" });
  assert.equal(mac.isTty, true);
  assert.equal(mac.file, "/usr/bin/script");
  assert.deepEqual(mac.args, ["-q", "/dev/null", "vim", "notes.md"]);

  const lin = buildPtySpawn("htop", [], { tty: true, platform: "linux" });
  assert.equal(lin.isTty, true);
  assert.equal(lin.file, "/usr/bin/script");
  assert.ok(lin.args.includes("-c"));
});

test("Phase 5: pty adapter reads and writes already-open tmux, kitty, and iTerm2 terminal sessions", async () => {
  const calls = [];
  const run = async (file, args) => {
    calls.push([file, ...args]);
    if (file === "tmux" && args[0] === "capture-pane") return "\x1b[32mbuild succeeded\x1b[0m\n";
    if (file === "kitty" && args[1] === "get-text") return "kitty output\n";
    if (file === "osascript") return "iterm output\n";
    return "";
  };

  assert.equal(await captureOpenTerminal({ mode: "tmux", pane: "%1", run }), "build succeeded\n");
  await sendToOpenTerminal("npm test", { mode: "tmux", pane: "%1", run });
  assert.ok(calls.some((c) => c[0] === "tmux" && c[1] === "send-keys" && c.includes("npm test") && c.includes("Enter")));

  assert.equal(await captureOpenTerminal({ mode: "kitty", run }), "kitty output\n");
  assert.equal(await captureOpenTerminal({ mode: "iterm2", run }), "iterm output\n");

  const sess = await attachPty({ id: "term" }, { run });
  const insp = await sess.inspect({ mode: "tmux", pane: "%1" });
  assert.equal(insp.mode, "tmux");
  assert.ok(insp.text.includes("build succeeded"));

  const applied = await sess.apply({ kind: "pty", mode: "tmux", pane: "%1", input: "ls" });
  assert.equal(applied.mode, "tmux");
  await sess.revert(applied.handle);
  await sess.detach();
});
