// Live macOS tests: Morse's macOS code paths against the real OS and apps that
// ship with it. Each runs only on macOS (CI: macos-latest) and skips
// elsewhere; on macOS a test skips only when the OS withholds what it needs
// (Accessibility for System Events, a debugger's rights for Frida), and says
// exactly that. Nothing here changes an OS protection: no SIP, no TCC edits.
//
//   targets   classify real .apps (TextEdit, Calculator, Safari): bundle facts,
//             codesign (hardened runtime, team, authority), SIP; a running app
//             through fromPid / list; a program compiled here, plain and with
//             the hardened runtime, and what that does to native
//   service   the unix socket (0600 in a 0700 folder), single instance, and
//             the LaunchAgent plist (checked with plutil)
//   web       Chromium reached by the web adapter from its pid
//   ui        System Events through JXA on TextEdit: the tree, setValue, type,
//             key, a menu, bounds — when this Mac allows Accessibility
//   native    Frida attaching to the running compiled program, replacing a
//             function and reverting it — when macOS allows the attach
import { home, tempDir } from "../helpers/home.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, statSync, writeFileSync, readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { classify, fromPid, list, find } from "../../src/targets/index.js";
import { isSipProtected } from "../../src/targets/signing.js";
import { assess } from "../../src/adapters/boundaries.js";
import * as ax from "../../src/adapters/ui/ax.js";
import * as web from "../../src/adapters/web/index.js";
import { paths } from "../../src/shared/paths.js";
import { probe } from "../../src/service/transport.js";
import { createService } from "../../src/service/service.js";
import { createSettings } from "../../src/service/settings.js";
import { createClient } from "../../src/service/client.js";
import { installLoginItem } from "../../src/service/cli.js";
import { fakeComposition } from "../service/fakes.js";
import { waitFor, exec, processes, browserPid, playwrightChromium, note, sleep } from "./helpers.js";

const MAC = process.platform === "darwin";
const skip = !MAC && "macOS only";
// The verdicts below are about the binary; the pid in them is a placeholder.
const NO_LIVE = { liveOwner: () => null };
const HERE = path.dirname(fileURLToPath(import.meta.url));
const APPS = {
  TextEdit: "/System/Applications/TextEdit.app",
  Calculator: "/System/Applications/Calculator.app",
  Safari: "/Applications/Safari.app",
};

// Does this Mac let us drive System Events (Accessibility + Automation)?
let axReason;
async function accessibilityReason() {
  if (axReason !== undefined) return axReason;
  const out = await exec("osascript", ["-l", "JavaScript", "-e", 'Application("System Events").applicationProcesses.whose({ frontmost: true })[0].windows.length; "ok"'], { timeout: 20000 });
  axReason = typeof out === "string" && out.trim() === "ok" ? null
    : `this Mac doesn't let osascript use System Events (Accessibility / Automation permission): ${String(out?.stderr || out?.error || out).trim().slice(0, 240)}`;
  return axReason;
}

// ---- targets ----------------------------------------------------------------

for (const [name, bundle] of Object.entries(APPS)) {
  test(`macOS: classify ${name}: bundle facts, codesign, hardened runtime, SIP`, { skip }, (t) => {
    if (!existsSync(bundle)) return t.skip(`${bundle} isn't on this Mac`);
    const c = classify(bundle);
    note(t, name, { kind: c.kind, format: c.format, arch: c.arch, bundleId: c.bundleId, version: c.version, exe: c.exe, signing: { ...c.signing, entitlements: Object.keys(c.signing?.entitlements || {}).length } });
    assert.equal(c.format, "macho");
    assert.equal(c.bundle, bundle);
    assert.equal(c.bundleId.toLowerCase(), `com.apple.${name}`.toLowerCase(), "CFBundleIdentifier (Calculator's is all lower case)");
    assert.ok(c.exe.startsWith(`${bundle}/Contents/MacOS/`), c.exe);
    assert.ok(c.version, "CFBundleShortVersionString read from Info.plist");
    assert.equal(c.signing.signed, true);
    // Seen for real: Apple's own apps carry flags=0x0(none), no hardened-runtime
    // flag (platform binaries are protected by being platform binaries). What
    // matters is that codesign's flags were read, not guessed.
    assert.equal(typeof c.signing.hardened, "boolean", "codesign's CodeDirectory flags were read");
    assert.equal(c.signing.getTaskAllow, false);
    assert.match(c.signing.authority || "", /Software Signing|Apple/);
    assert.equal(c.signing.sip, true, "a system app is SIP-protected");
    assert.equal(isSipProtected(c.exe), true);
    // and what that means: ui yes, native no, whatever the request
    const v = assess({ pid: 1, exe: c.exe, platform: "darwin", signing: c.signing, owner: { isCurrentUser: true } }, NO_LIVE);
    assert.equal(v.attachable, false);
  });
}

test("macOS: Morse reads whether SIP is on, and leaves system apps alone either way", { skip }, async (t) => {
  const out = await exec("csrutil", ["status"]);
  const text = String(typeof out === "string" ? out : `${out.stdout}${out.stderr}`).trim();
  note(t, "csrutil", text);
  const on = /status:\s*enabled/i.test(text) ? true : /status:\s*disabled/i.test(text) ? false : null;
  const c = classify(APPS.TextEdit);
  assert.equal(c.signing.sipEnabled, on, "signing.sipEnabled is what csrutil says");
  const target = { pid: 1, exe: c.exe, platform: "darwin", kind: c.kind, format: c.format, signing: c.signing, owner: { isCurrentUser: true } };
  const v = assess(target, NO_LIVE);
  assert.equal(v.attachable, false, "a system app is out of scope whether or not SIP is on");
  assert.match(v.text, on === false ? /SIP is off on this Mac, but Morse leaves system apps alone/ : /System Integrity Protection/);
});

test("macOS: a running app: fromPid, list, find by name", { skip }, async (t) => {
  if (!existsSync(APPS.Calculator)) return t.skip("Calculator isn't on this Mac");
  const opened = await exec("open", ["-g", "-a", APPS.Calculator]);
  assert.equal(typeof opened, "string", JSON.stringify(opened));
  t.after(() => exec("osascript", ["-e", 'tell application "Calculator" to quit']));
  const row = await waitFor(() => processes().find((p) => p.exe.startsWith(`${APPS.Calculator}/`)), 20000);
  assert.ok(row, "Calculator is in the process table with its full executable path (ps comm)");
  const target = fromPid(row.pid);
  assert.equal(target.error, undefined, target.error);
  note(t, "Calculator", { pid: target.pid, owner: target.owner, capabilities: target.capabilities });
  assert.equal(target.bundle, APPS.Calculator);
  const id = classify(APPS.Calculator).bundleId; // com.apple.calculator on macOS 26
  assert.equal(target.id, id);
  assert.equal(target.owner.uid, process.getuid());
  assert.equal(target.owner.isCurrentUser, true);
  assert.equal(target.capabilities.native.ok, false, "SIP: no native hooks");
  assert.equal(target.capabilities.ui.ok, true);
  assert.equal(list().filter((a) => a.id === id).length, 1, "list() shows it once, by bundle");
  assert.equal(find("Calculator").id, id);
});

// ---- a program compiled here ---------------------------------------------------

const C_SRC = `#include <stdio.h>
#include <unistd.h>
__attribute__((noinline, visibility("default"))) int compute_total(int base, int qty){volatile int b=base,q=qty;return b*q;}
int main(int argc, char **argv){FILE *f=fopen(argv[1],"a");setvbuf(f,NULL,_IONBF,0);int t=0;while(1){int q=(t%5)+1;fprintf(f,"[t] qty=%d total=$%d\\n",q,compute_total(19,q));t++;usleep(100000);}}`;

let built;
async function build(t) {
  if (built !== undefined) return built;
  const dir = tempDir("morse-macnative-");
  const src = path.join(dir, "t.c");
  writeFileSync(src, C_SRC);
  const plain = path.join(dir, "plain"), hardened = path.join(dir, "hardened");
  const cc = await exec("cc", ["-O1", "-o", plain, src]);
  if (typeof cc !== "string") { built = null; note(t, "cc", cc); return null; }
  await exec("cc", ["-O1", "-o", hardened, src]);
  // the developer's own build with the hardened runtime: an ad-hoc signature, flags=runtime
  const signed = await exec("codesign", ["-s", "-", "-o", "runtime", "-f", hardened]);
  built = { dir, plain, hardened, hardenedOk: typeof signed === "string" };
  return built;
}

test("macOS: a program compiled here: ad-hoc signed and attachable; with the hardened runtime, not", { skip }, async (t) => {
  const b = await build(t);
  if (!b) return t.skip("no C compiler (Xcode command line tools)");
  const plain = classify(b.plain);
  note(t, "plain", plain.signing);
  assert.equal(plain.format, "macho");
  assert.equal(plain.kind, "native");
  assert.equal(plain.signing.sip, false);
  assert.notEqual(plain.signing.hardened, true, "no hardened runtime unless asked for");
  const vPlain = assess({ pid: 1, exe: b.plain, platform: "darwin", signing: plain.signing, owner: { isCurrentUser: true } }, NO_LIVE);
  assert.equal(vPlain.attachable, true, vPlain.text);
  assert.ok(b.hardenedOk, "codesign -o runtime signed the second build");
  const hard = classify(b.hardened);
  note(t, "hardened", hard.signing);
  assert.equal(hard.signing.signed, true);
  assert.equal(hard.signing.hardened, true, "codesign's flags=…(runtime) is read");
  assert.equal(hard.signing.getTaskAllow, false);
  const vHard = assess({ pid: 1, exe: b.hardened, platform: "darwin", signing: hard.signing, owner: { isCurrentUser: true } }, NO_LIVE);
  assert.equal(vHard.attachable, false);
  assert.match(vHard.text, /hardened runtime/);
});

test("macOS: native adapter attaches to the running program, replaces a function, reverts, detaches", { skip, timeout: 120000 }, async (t) => {
  const b = await build(t);
  if (!b) return t.skip("no C compiler (Xcode command line tools)");
  const out = path.join(b.dir, "out.log");
  writeFileSync(out, "");
  const child = spawn(b.plain, [out], { stdio: "ignore" });
  t.after(() => { try { child.kill("SIGKILL"); } catch {} });
  assert.ok(await waitFor(() => readFileSync(out, "utf8").includes("qty=3"), 10000), "the program runs");
  const res = await exec(process.execPath, [path.join(HERE, "helpers", "native-attach-child.mjs"), String(child.pid), out], { timeout: 90000 });
  const text = typeof res === "string" ? res : res.stdout || "";
  const line = text.split("\n").find((l) => l.startsWith("RESULT "));
  assert.ok(line, "the child reported: " + JSON.stringify(res).slice(0, 800));
  const r = JSON.parse(line.slice(7));
  note(t, "native", r);
  if (r.skip) return t.skip(r.skip);
  if (r.attachError) {
    // macOS didn't let Frida in: a refusal, or (seen on GitHub's runners, for
    // spawn and attach alike, as the non-root runner user) a timeout. Morse
    // doesn't escalate (no sudo) to get past it.
    assert.match(r.attachError, /permission|denied|unable to access|task_for_pid|not permitted|Timeout was reached/i, r.attachError);
    return t.skip("macOS didn't let Frida instrument the program as this user on this machine: " + r.attachError);
  }
  assert.ok(!r.error, r.error);
  assert.ok(!r.refused, "probe refused: " + r.refused);
  assert.ok(r.modules > 0);
  assert.match(r.magic, /^(cffaedfe|cafebabe)$/, "the main module starts with a Mach-O header");
  assert.equal(r.discounted, 45, "replace changed behaviour: qty=3 → $45");
  assert.equal(r.restored, 57, "revert restored $57");
  assert.equal(r.alive, true, "detach leaves the program running");
});

// ---- the service: unix socket, LaunchAgent ---------------------------------------------

test("macOS: the service's unix socket: private, single instance, answers a client", { skip }, async (t) => {
  assert.equal(paths.socket, path.join(home, "service.sock"));
  assert.ok(Buffer.byteLength(paths.socket) < 104, `a unix socket path must fit sun_path (104 bytes on macOS): ${paths.socket}`);
  const dir = tempDir("morse-sock-");
  const settings = createSettings({ file: path.join(dir, "settings.json") });
  const service = await createService({ composition: fakeComposition({ dir }), socketPath: paths.socket, workRoot: path.join(dir, "work"), settings, watchInterval: 60_000 });
  await service.start();
  t.after(() => service.stop().catch(() => {}));
  assert.equal(statSync(paths.socket).mode & 0o777, 0o600, "socket is 0600");
  assert.equal(statSync(home).mode & 0o777, 0o700, "its folder is 0700");
  const client = createClient({ socketPath: paths.socket });
  await client.open();
  assert.ok(await client.call("status"));
  client.close();
  const second = await createService({ composition: fakeComposition({ dir }), socketPath: paths.socket, workRoot: path.join(dir, "w2"), settings, watchInterval: 60_000 });
  await assert.rejects(second.start(), (e) => e.code === "ALREADY_RUNNING");
  await service.stop();
  assert.equal(await probe(paths.socket), false);
  assert.equal(existsSync(paths.socket), false, "the socket file is removed on stop");
});

test("macOS: the LaunchAgent is a valid plist launchd can read", { skip }, async (t) => {
  const fakeHome = tempDir("morse-la-");
  const r = await installLoginItem({ platform: "darwin", home: fakeHome, exec: "/Applications/My Tools/node" });
  assert.equal(r.file, path.join(fakeHome, "Library", "LaunchAgents", "com.morse.service.plist"));
  const lint = await exec("plutil", ["-lint", r.file]);
  assert.match(String(lint?.stdout ?? lint), /OK/, "plutil -lint");
  const json = JSON.parse(await exec("plutil", ["-convert", "json", "-o", "-", r.file]));
  note(t, "plist", json);
  assert.equal(json.Label, "com.morse.service");
  assert.equal(json.ProgramArguments[0], "/Applications/My Tools/node", "a path with a space stays one argument");
  assert.match(json.ProgramArguments[1], /src\/service\/index\.js$/);
  assert.equal(json.RunAtLoad, true);
  await installLoginItem({ platform: "darwin", home: fakeHome, remove: true });
  assert.equal(existsSync(r.file), false);
});

// ---- Chromium through the web adapter ---------------------------------------------------

test("macOS: Chromium: classified as a browser bundle, reached by the web adapter from its pid", { skip }, async (t) => {
  const chromium = playwrightChromium();
  if (!chromium) return t.skip("Playwright's Chromium isn't installed");
  const server = http.createServer((_q, s) => { s.writeHead(200, { "content-type": "text/html" }); s.end("<!doctype html><title>Mac page</title><h1 id=h>Hi Mac</h1>"); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const port = 9500 + Math.floor(Math.random() * 400);
  const profile = tempDir("morse-chromium-");
  const child = spawn(chromium.executablePath(), [`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--headless=new", `http://127.0.0.1:${server.address().port}/`], { stdio: "ignore" });
  t.after(() => { try { child.kill("SIGKILL"); } catch {} });
  const pid = await waitFor(() => browserPid(port), 30000, 300);
  assert.ok(pid, "the browser process is in the process table");
  // the renderer and GPU helpers start a moment after the browser process
  const target = await waitFor(() => { const c = fromPid(pid); return c.error || c.pids.length > 1 ? c : null; }, 15000, 300) || fromPid(pid);
  assert.equal(target.error, undefined, target.error);
  note(t, "chromium", { name: target.name, kind: target.kind, bundle: target.bundle, pids: target.pids.length, signing: target.signing });
  assert.equal(target.kind, "browser");
  assert.match(target.bundle || "", /\.app$/, "the .app bundle, found from the executable inside it");
  assert.ok(target.pids.length > 1, "renderer and GPU helpers inside the bundle are grouped with it");
  const pr = await waitFor(async () => { const r = await web.probe(target); return r.ok ? r : null; }, 20000, 500);
  assert.ok(pr, "the web adapter found the endpoint");
  const s = await web.attach(target);
  try {
    const h = await waitFor(async () => (await s.inspect({ selector: "#h", fields: ["text"] })).elements?.[0]?.text, 15000, 300);
    assert.equal(h, "Hi Mac");
    const css = await s.apply({ kind: "web", css: "#h{visibility:hidden}" });
    assert.equal((await s.inspect({ what: "computed", selector: "#h", props: ["visibility"] })).computed.visibility, "hidden");
    await s.revert(css.handle);
    assert.equal((await s.inspect({ what: "computed", selector: "#h", props: ["visibility"] })).computed.visibility, "visible");
  } finally { await s.detach().catch(() => {}); }
});

// ---- TextEdit through System Events (JXA) ---------------------------------------------------

test("macOS: TextEdit through System Events: tree, setValue, type, key, bounds", { skip, timeout: 180000 }, async (t) => {
  if (!existsSync(APPS.TextEdit)) return t.skip("TextEdit isn't on this Mac");
  const why = await accessibilityReason();
  if (why) return t.skip(why);
  const opened = await exec("open", ["-a", APPS.TextEdit]);
  assert.equal(typeof opened, "string", JSON.stringify(opened));
  t.after(() => exec("osascript", ["-e", 'tell application "TextEdit" to quit saving no']));
  // a new document window (TextEdit may open with a file panel instead)
  await exec("osascript", ["-e", 'tell application "TextEdit" to make new document']);
  const row = await waitFor(() => processes().find((p) => p.exe.startsWith(`${APPS.TextEdit}/`)), 20000);
  assert.ok(row);
  const target = fromPid(row.pid);
  assert.equal(target.error, undefined, target.error);
  const editorOf = (tree) => ax.findNodes(tree, "").find((n) => n.role === "textarea");
  const tree = await waitFor(async () => { const r = await ax.readTree(target); return r.ok && editorOf(r.tree) ? r.tree : null; }, 30000, 500);
  if (!tree) {
    const r = await ax.readTree(target);
    note(t, "readTree", r.ok ? ax.findNodes(r.tree, "").map((n) => n.role) : r);
  }
  assert.ok(tree, "System Events read TextEdit's window with its text area");
  const area = editorOf(tree);
  assert.deepEqual(await ax.performAction(target, { kind: "setValue", path: area.path, value: "Hello from Morse" }), { ok: true });
  const textNow = async () => { const r = await ax.readTree(target); return r.ok ? editorOf(r.tree)?.value : null; };
  assert.equal(await waitFor(async () => ((await textNow()) === "Hello from Morse" ? true : null), 10000), true);
  assert.deepEqual(await ax.performAction(target, { kind: "type", path: area.path, value: " +typed" }), { ok: true });
  assert.match(await waitFor(async () => { const v = await textNow(); return v?.includes("+typed") ? v : null; }, 10000) || "", /\+typed/);
  assert.deepEqual(await ax.performAction(target, { kind: "key", value: "cmd+a" }), { ok: true });
  assert.deepEqual(await ax.performAction(target, { kind: "type", value: "replaced" }), { ok: true });
  assert.equal(await waitFor(async () => ((await textNow()) === "replaced" ? true : null), 10000), true, "cmd+a then typing replaced the text");
  const b = await ax.windowBounds(target);
  assert.equal(b.ok, true, b.reason);
  assert.ok(b.bounds.width > 100);
});
