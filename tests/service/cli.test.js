import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { VERSION } from "../../src/service/version.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "..", "..", "src", "service", "cli.js");
const FAKE_DAEMON = path.join(HERE, "fixtures", "fake-daemon.js");

function run(args, env, input = "\n\n") {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, ...env, FORCE_COLOR: "0" } });
    let out = "", err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => resolve({ code, out, err }));
    try { child.stdin.write(input); child.stdin.end(); } catch {}
  });
}

test("cli: help and version without a daemon", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "morse-cli-"));
  const env = { MORSE_HOME: home };
  const v = await run(["--version"], env);
  assert.equal(v.out.trim(), `morse ${VERSION}`);
  const h = await run(["--help"], env);
  assert.match(h.out, /the universal shortcut/);
  assert.match(h.out, /morse do/);
  await fs.rm(home, { recursive: true, force: true });
});

test("cli: status reports when Morse is not running, then when it is", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "morse-cli-"));
  const env = { MORSE_HOME: home };
  const down = await run([], env);
  assert.match(down.out, /not running/);

  // Start the fake daemon on this home's socket.
  const daemon = spawn(process.execPath, [FAKE_DAEMON], { env: { ...process.env, ...env }, detached: true, stdio: "ignore" });
  try {
    // Wait for it to be up.
    let up = false;
    for (let i = 0; i < 50 && !up; i++) { const r = await run([], env); up = /running/.test(r.out) && !/not running/.test(r.out); if (!up) await new Promise((r) => setTimeout(r, 100)); }
    assert.ok(up, "daemon came up");

    const apps = await run(["apps"], env);
    assert.match(apps.out, /Spotify/);

    const doctor = await run(["doctor"], env);
    assert.match(doctor.out, /models/);

    // A full request from the terminal, keeping the result.
    const did = await run(["do", "hide the sidebar"], { ...env });
    assert.match(did.out, /Spotify/);
    assert.match(did.out, /Saved\. It comes back each time you open the app/);

    const mods = await run(["mods"], env);
    assert.match(mods.out, /Hide the sidebar/);
  } finally {
    const exited = new Promise((r) => daemon.once("close", r));
    try { process.kill(-daemon.pid); } catch { try { process.kill(daemon.pid); } catch {} }
    await Promise.race([exited, new Promise((r) => setTimeout(r, 2000))]);
    for (let i = 0; i < 5; i++) { try { await fs.rm(home, { recursive: true, force: true }); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
  }
});

test("cli: a feature's permission is said in full, hearing the app included", async () => {
  const { describePermission } = await import("../../src/service/cli.js");
  assert.equal(
    describePermission({ kind: "feature", feature: "Synced lyrics", hosts: ["api.openai.com"], secrets: ["openai_api_key"], saved: ["openai_api_key"], labels: { openai_api_key: "OpenAI key" }, hear: { app: "Spotify", words: "Hear Spotify's sound while this feature is on" } }),
    "Synced lyrics wants to connect to api.openai.com; use your OpenAI key (saved); hear Spotify's sound while this feature is on.",
  );
  assert.equal(describePermission({ kind: "feature", feature: "Notes" }), "Notes wants to run on the Morse server.");
  assert.equal(describePermission({ kind: "host", action: "run", command: "ffmpeg -version", cwd: "/tmp/w", env: ["A=1"] }), "Morse wants to run `ffmpeg -version` in /tmp/w, setting A=1.");
  assert.equal(describePermission({ kind: "host", action: "write", path: "/Users/x/a.txt" }), "Morse wants to change /Users/x/a.txt.");
  assert.equal(describePermission({ kind: "feature", feature: "Convert", commands: ["ffmpeg"], paths: ["/m"], packages: true }),
    "Convert wants to run ffmpeg on this computer; read and change files in /m; download its code packages from npm.");
});
