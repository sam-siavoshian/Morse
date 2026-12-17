// The kit native-injected code gets (morse.fn/call/cstr/str/main/state/overlay), hook
// hit counts, and how an app that dies is reported — on a real process through
// Frida and the agent's own tool handlers. Real agents failed native features
// by writing their own fragile plumbing, by never seeing whether a hook ran,
// and by not being told that their code had crashed the app.
//
// Needs Frida and a C compiler; skipped otherwise. Linux only (the fixture's
// main thread is its pid there).

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadFrida } from "../../src/adapters/native/session.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHILD = path.join(HERE, "helpers", "native-kit-child.mjs");
const SRC = path.join(HERE, "fixtures", "evloop.c");
function haveCC() { try { execFileSync("cc", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } }

test("native kit: helpers, hits and errors, the main thread, and a crash reported plainly", async (t) => {
  if (process.platform !== "linux") return t.skip("linux only");
  if (!haveCC()) return t.skip("no C compiler");
  if (!(await loadFrida({ install: false }))) return t.skip("frida not installed");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morse-evloop-"));
  const exe = path.join(dir, "evloop");
  execFileSync("cc", ["-O2", "-rdynamic", "-o", exe, SRC]);
  const r = await new Promise((resolve, reject) => {
    execFile(process.execPath, [CHILD, exe], { timeout: 120000, maxBuffer: 8 << 20 }, (err, stdout, stderr) => {
      const line = String(stdout).split("\n").find(l => l.startsWith("RESULT "));
      if (!line) return reject(Object.assign(err || new Error("no result"), { stdout, stderr }));
      resolve(JSON.parse(line.slice(7)));
    });
  });
  await fs.rm(dir, { recursive: true, force: true });
  if (r.skip) return t.skip(r.skip);
  assert.ok(!r.error, "child error: " + r.error);

  // Installed, not yet run: 0 hits.
  assert.deepEqual(r.before.hooks.map(h => [h.id, h.hits, h.errors]), [[r.hookId, 0, 0]]);
  assert.deepEqual(r.said, ["len: 5", "len: 2"], "the app's own behaviour is untouched");
  const taps = r.after.events.filter(e => e.type === "tap").map(e => e.data);
  assert.deepEqual(taps, [{ s: "hello", ret: 5, n: 1, len: 6, nul: null }, { s: "hi", ret: 2, n: 2, len: 3, nul: null }]);
  assert.equal(r.after.hooks[0].hits, 2, "hits count each run");
  assert.deepEqual(r.ui, [{ id: r.hookId, key: "count", text: "commands: 1" }, { id: r.hookId, key: "count", text: "commands: 2" }], "morse.overlay.set reaches the host as a ui event");

  assert.equal(r.badSaid, "len: 3", "a throwing body doesn't stop the app");
  assert.equal(r.bad.hits, 1);
  assert.equal(r.bad.errors, 1);
  assert.match(r.bad.lastError, /onEnter: boom abc/);

  assert.match(r.syntax.error, /onEnter doesn't compile/);
  assert.match(r.noCleanup.error, /must return a cleanup function, but it returned nothing: end it with 'return \(\) => \{/);

  assert.equal(r.main.length, 1, "morse.main ran once");
  assert.equal(r.main[0].main, r.main[0].pid, "on the main thread");
  assert.notEqual(r.main[0].here, r.main[0].pid, "called from Morse's own thread");

  assert.equal(r.afterCrash.crashed, true, "native_events says the app stopped");
  assert.match(r.afterCrash.warning, /no longer running[\s\S]*Ask the person to reopen the app/);
  assert.ok(r.afterCrash.events.some(e => e.data?.main), "and still shows its last events");
  assert.match(r.crash.error, /The app stopped right after this change[\s\S]*most likely crashed it[\s\S]*Ask the person to reopen the app/);
});
