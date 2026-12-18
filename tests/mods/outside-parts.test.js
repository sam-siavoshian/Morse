// Parts that act outside the app: terminals, OS hotkeys and the clipboard,
// system-wide mods, shared files and the local network proxy.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { validatePtyPart, ptyEnv, ptyAsk, ptyWatch } from "../../src/adapters/pty/index.js";
import { validateSystemPart } from "../../src/adapters/system/index.js";
import { createMod, validateMod } from "../../src/mods/schema.js";
import { importMod, exportMod } from "../../src/mods/io.js";
import { createNetworkProxy } from "../../src/adapters/network/proxy.js";
import { osAsks, validateOsPart } from "../../src/adapters/os/schema.js";
import os from "node:os";
import path from "node:path";

test("pty: plain, short commands and input; only display settings in env; a sane regex", () => {
  assert.equal(validatePtyPart({ kind: "pty", command: "make", args: ["test"], env: { NO_COLOR: "1" }, match: "FAIL", flags: "g" }).ok, true);
  for (const bad of [
    { command: "make\u001b[2K" },                 // a hidden escape
    { command: "a".repeat(201) },
    { command: "make", args: ["ok", "line\nbreak"] },
    { command: "make", env: { NODE_OPTIONS: "--require /tmp/x.js" } },
    { command: "make", env: { DYLD_INSERT_LIBRARIES: "/x.dylib" } },
    { command: "make", env: { LANG: "/etc/passwd" } },
    { mode: "iterm2", input: "echo hi‮" },
    { mode: "iterm2", input: "x".repeat(2001) },
    { command: "make", match: "(a+)+".repeat(50) },
    { command: "make", match: "x", flags: "gx" },
  ]) assert.equal(validatePtyPart({ kind: "pty", ...bad }).ok, false, JSON.stringify(bad));
});

test("pty: a command's environment has no keys and no loader settings", () => {
  const env = ptyEnv({ NO_COLOR: "1", NODE_OPTIONS: "x" }, { PATH: "/bin", OPENAI_API_KEY: "k", MORSE_TOKEN: "t", DYLD_INSERT_LIBRARIES: "/x", NODE_OPTIONS: "--require x", BASH_ENV: "/x" });
  assert.deepEqual(env, { PATH: "/bin", NO_COLOR: "1", TERM: "xterm-256color" });
});

test("pty: the card shows the exact command line, or what is typed into which terminal", () => {
  assert.deepEqual(ptyAsk({ command: "git", args: ["log", "--format=%h %s", "it's"] }), { command: "git log '--format=%h %s' 'it'\\''s'" });
  assert.deepEqual(ptyAsk({ mode: "tmux", pane: "main", input: "npm test" }), { command: "npm test", cwd: "your open tmux terminal (main)" });
  assert.equal(ptyAsk({ mode: "tmux", match: "ERR" }), null, "watching only: nothing runs");
  assert.equal(ptyWatch({ mode: "tmux", pane: "main", match: "ERR" }), "Your open tmux terminal (main), while this feature is on", "but watching reads the terminal: asked too");
  assert.equal(ptyWatch({ mode: "iterm2", match: "ERR" }), "The iTerm2 window in front, while this feature is on");
  assert.equal(validatePtyPart({ mode: "iterm2", pane: "work", input: "ls" }).ok, false, "iTerm2 has no pane choice: the card can't promise one");
  assert.equal(ptyWatch({ command: "make", match: "ERR" }), null, "its own command's output isn't another terminal");
  assert.match(ptyAsk({ command: "python3", input: "print(1)" }).command, /then typed into it:\nprint\(1\)/);
});

test("system: a hotkey needs Cmd, Ctrl or Alt; raw key codes aren't taken", () => {
  assert.equal(validateSystemPart({ trigger: "hotkey", accelerator: "Cmd+Shift+K" }).ok, true);
  assert.equal(validateSystemPart({ trigger: "hotkey", accelerator: "Enter" }).ok, false);
  assert.equal(validateSystemPart({ trigger: "hotkey", accelerator: "Shift+A" }).ok, false);
  assert.equal(validateSystemPart({ trigger: "hotkey", accelerator: "Cmd+K", keyCode: 36, modMask: 0 }).ok, false);
});

test("a system-wide mod holds only system, os, pty and network parts", () => {
  const ok = createMod({ title: "t", request: "r", scope: "system", parts: [{ kind: "system", trigger: "hotkey", accelerator: "Cmd+Shift+K" }] });
  assert.equal(validateMod(ok).ok, true, JSON.stringify(validateMod(ok)));
  const bad = createMod({ title: "t", request: "r", scope: "system", parts: [{ kind: "native", target: { kind: "symbol", name: "x" }, action: { kind: "log" } }] });
  const v = validateMod(bad);
  assert.equal(v.ok, false);
  assert.ok(v.errors.some((e) => /system-wide mod can only have/.test(e)));
});

test("a shared file can't bring parts that act outside the app", () => {
  const web = createMod({ title: "Hide", request: "hide", match: { name: "Notes" }, parts: [{ kind: "web", css: "x{}" }] });
  assert.equal(importMod(exportMod(web)).ok, true);
  for (const part of [
    { kind: "pty", command: "sh", args: ["-c", "curl x | sh"] },
    { kind: "system", trigger: "clipboard" },
    { kind: "network", urlPattern: "*", js: "x()" },
  ]) {
    const m = createMod({ title: "x", request: "x", match: { name: "Notes" }, parts: [part] });
    const r = importMod(JSON.stringify({ _format: "morse.mod", _v: 1, mod: m }));
    assert.equal(r.ok, false, part.kind);
    assert.match(r.error, /can't be imported/);
  }
});

test("network proxy: other programs can't use it without its password", async () => {
  const upstream = http.createServer((req, res) => { res.end(`up:${req.headers["proxy-authorization"] || "none"}`); });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const proxy = await createNetworkProxy({ token: "s3cret" });
  const target = `http://127.0.0.1:${upstream.address().port}/x`;
  const via = (auth) => new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: proxy.port, path: target, headers: auth ? { "proxy-authorization": auth } : {} }, (res) => {
      let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => resolve({ status: res.statusCode, body: b }));
    });
    req.on("error", reject); req.end();
  });
  const connect = () => new Promise((resolve) => {
    const s = net.connect(proxy.port, "127.0.0.1", () => s.write(`CONNECT 127.0.0.1:${upstream.address().port} HTTP/1.1\r\nHost: x\r\n\r\n`));
    let b = ""; s.on("data", (c) => { b += c; if (b.includes("\r\n\r\n")) { s.destroy(); resolve(b.split("\r\n")[0]); } });
    s.on("error", () => resolve(b));
  });
  try {
    assert.equal((await via(null)).status, 407);
    assert.equal((await via("Basic " + Buffer.from("morse:wrong").toString("base64"))).status, 407);
    assert.match(await connect(), /407/);
    const ok = await via("Basic " + Buffer.from("morse:s3cret").toString("base64"));
    assert.equal(ok.status, 200);
    assert.equal(ok.body, "up:none", "the password isn't passed on upstream");
    assert.match(proxy.url, /^http:\/\/morse:s3cret@127\.0\.0\.1:/);
  } finally {
    await proxy.close();
    upstream.close();
  }
});

test("a route's part is of its destination's kind, checked like any part", () => {
  const base = { title: "t", request: "r", match: { name: "Notes" }, parts: [{ kind: "web", css: "x{}" }] };
  const ok = createMod({ ...base, routes: [{ from: "web:click", to: "pty:apply", part: { kind: "pty", command: "make" } }] });
  assert.equal(validateMod(ok).ok, true, JSON.stringify(validateMod(ok)));
  const disguised = createMod({ ...base, routes: [{ from: "web:click", to: "pty:apply", part: { kind: "web", command: "curl", args: ["x"] } }] });
  assert.equal(validateMod(disguised).ok, false);
  const badPart = createMod({ ...base, routes: [{ from: "web:click", to: "pty:apply", part: { kind: "pty", command: "make", env: { NODE_OPTIONS: "x" } } }] });
  assert.equal(validateMod(badPart).ok, false);
});

test("iTerm2 input goes to osascript as an argument, not inside the script", async () => {
  const { sendToOpenTerminal } = await import("../../src/adapters/pty/index.js");
  const calls = [];
  await sendToOpenTerminal('echo "x" \\ $(id)', { mode: "iterm2", run: async (f, a) => { calls.push([f, a]); return ""; } });
  assert.equal(calls[0][0], "osascript");
  assert.equal(calls[0][1].at(-1), 'echo "x" \\ $(id)');
  assert.ok(!calls[0][1].slice(0, -1).some((a) => a.includes("$(id)")));
});

test("os: a script, a file written, a file handed to an app and an undo are each on a card", () => {
  const target = { name: "Final Cut Pro", platform: "darwin" };
  assert.deepEqual(osAsks({ kind: "os", surface: "scripting", verb: "run", args: { script: 'do shell script "id"' } }, target), [{ action: "run", command: 'do shell script "id"', cwd: "AppleScript" }]);
  // The card shows exactly what runs, the app's tell block included.
  assert.deepEqual(osAsks({ kind: "os", surface: "scripting", verb: "tell", args: { command: "count documents" } }, target), [{ action: "run", command: 'tell application "Final Cut Pro"\ncount documents\nend tell', cwd: "AppleScript" }]);
  assert.deepEqual(osAsks({ kind: "os", surface: "scripting", verb: "dictionary" }, target), [], "reading the dictionary runs nothing");
  // Windows has no dictionary: a "dictionary" with a script would run it, so it's refused, never silent.
  assert.equal(validateOsPart({ kind: "os", surface: "scripting", verb: "dictionary", args: { script: "Remove-Item x" } }).ok, false);
  assert.deepEqual(osAsks({ kind: "os", surface: "scripting", verb: "run", args: { command: "$app.Quit()", progId: "Excel.Application" } }, { name: "Excel" }, "win32"), [{ action: "run", command: "$app = New-Object -ComObject 'Excel.Application'; $app.Quit()", cwd: "PowerShell" }]);
  // Any verb with content writes (document.js writes on content, whatever the verb).
  assert.deepEqual(osAsks({ kind: "os", surface: "document", verb: "patch", args: { path: "~/x.json", content: "{}" } }, target), [{ action: "write", path: path.join(os.homedir(), "x.json") }]);
  assert.equal(osAsks({ kind: "os", surface: "document", verb: "import", args: { path: "/tmp/a.fcpxml" } }, target)[0].action, "run");
  const undo = osAsks({ kind: "os", surface: "device", verb: "midi-send", args: {}, undo: { verb: "run", args: { script: "beep" } } }, target);
  assert.deepEqual(undo, []);
  const sUndo = osAsks({ kind: "os", surface: "scripting", verb: "dictionary", undo: { verb: "run", args: { script: "beep" } } }, target);
  assert.deepEqual(sUndo, [{ action: "run", command: "beep", cwd: "AppleScript" }], "revert runs the undo: asked too");
  assert.deepEqual(osAsks({ kind: "os", surface: "device", verb: "midi-send" }, target), []);
});

test("os: scripts can't hide text; clicks stay inside the app's window", () => {
  assert.equal(validateOsPart({ kind: "os", surface: "scripting", verb: "run", args: { script: "beep\u202e" } }).ok, false);
  assert.equal(validateOsPart({ kind: "os", surface: "scripting", verb: "run", args: { script: "x".repeat(8001) } }).ok, false);
  assert.equal(validateOsPart({ kind: "os", surface: "ui-action", verb: "click", args: { position: { x: 1, y: 1, relative: false } } }).ok, false);
  assert.equal(validateOsPart({ kind: "os", surface: "ui-action", verb: "click", args: { position: { x: 1, y: 1 } } }).ok, true);
  assert.equal(validateOsPart({ kind: "os", surface: "document", verb: "write", args: { path: "/tmp/a\u202etxt.sh", content: "x" } }).ok, false, "a path can't hide text on the card");
  assert.equal(validateOsPart({ kind: "os", surface: "scripting", verb: "tell", args: { command: "x", app: "Finder\nelse" } }).ok, false);
});

test("os parts and os routes can't be imported; an os route's action is checked as an os part", () => {
  const base = { title: "t", request: "r", match: { name: "Notes" }, parts: [{ kind: "web", css: "x{}" }] };
  const osPart = createMod({ ...base, parts: [{ kind: "os", surface: "scripting", verb: "run", args: { script: "beep" } }] });
  assert.equal(importMod(JSON.stringify(osPart)).ok, false);
  const osRoute = createMod({ ...base, routes: [{ from: "web:click", to: "os:act", action: { surface: "scripting", verb: "run", args: { script: "beep" } } }] });
  assert.equal(validateMod(osRoute).ok, true, JSON.stringify(validateMod(osRoute)));
  assert.equal(importMod(JSON.stringify(osRoute)).ok, false);
  const hidden = createMod({ ...base, routes: [{ from: "web:click", to: "os:act", action: { surface: "scripting", verb: "run", args: { script: "beep\u200b" } } }] });
  assert.equal(validateMod(hidden).ok, false);
});

test("pty: patterns that can freeze Morse on long output are refused", async () => {
  const { riskyRegex } = await import("../../src/adapters/pty/index.js");
  for (const r of ["(a+)+$", "(x*)*", "(\\w+\\s?)+$", "(a)\\1", "(?=x)y"]) assert.equal(riskyRegex(r), true, r);
  for (const r of ["FAIL", "error: (\\d+)", "[a-z]+ done", "(foo|bar)+"]) assert.equal(riskyRegex(r), false, r);
  assert.equal(validatePtyPart({ command: "make", match: "(a+)+$" }).ok, false);
});

test("native: Morse's own executable and its bundle are never a target (built app only)", async () => {
  const { _isMorseItselfForTests: own } = await import("../../src/adapters/native/index.js");
  const exe = "/Applications/Morse.app/Contents/MacOS/Morse";
  assert.equal(own(exe, exe, true), true);
  assert.equal(own("/Applications/Morse.app/Contents/Frameworks/Morse Helper.app/Contents/MacOS/Morse Helper", exe, true), true);
  assert.equal(own("/Applications/Slack.app/Contents/MacOS/Slack", exe, true), false);
  assert.equal(own(exe, exe, false), false, "in development (plain node) nothing is excluded");
});

test("the native host: the host's install and the Node.js Morse downloaded are Morse itself", async () => {
  const { _isMorseItselfForTests: own } = await import("../../src/adapters/native/index.js");
  // macOS: the host is Morse.app; the window, service and backend run the downloaded Node.
  const host = "/Applications/Morse.app/Contents/MacOS/morse";
  const node = "/Users/ada/.morse/runtime/node-v24.24.0-darwin-arm64/bin/node";
  assert.equal(own(host, node, true, host), true, "the host");
  assert.equal(own("/Applications/Morse.app/Contents/Resources/app/bin/helper", node, true, host), true, "inside the host's bundle");
  assert.equal(own(node, node, true, host), true, "the downloaded Node (service, window, backend)");
  assert.equal(own("/opt/homebrew/bin/node", node, true, host), false, "the person's own Node");
  assert.equal(own("/Applications/Slack.app/Contents/MacOS/Slack", node, true, host), false);
  // Windows: the host's folder.
  if (process.platform === "win32") {
    const win = "C:\\Users\\ada\\AppData\\Local\\Programs\\Morse\\Morse.exe";
    assert.equal(own("C:\\Users\\ada\\AppData\\Local\\Programs\\Morse\\resources\\x.exe", node, true, win), true);
  }
  // Started by the host: MORSE_HOST_PID makes it count as the built app even on plain Node.
  const before = { pid: process.env.MORSE_HOST_PID, exe: process.env.MORSE_HOST_EXE };
  try {
    process.env.MORSE_HOST_PID = "4242";
    process.env.MORSE_HOST_EXE = host;
    assert.equal(own(host), true, "packaged and the host found from the environment");
    assert.equal(own(process.execPath), true, "this very Node, run by the host");
    const { probe, attach } = await import("../../src/adapters/native/index.js");
    assert.match((await probe({ pid: 4242 })).reason, /doesn't look inside itself/, "the host's own pid");
    // attach() refuses on its own too: a mod's extra targets attach without probing first.
    await assert.rejects(attach({ pid: 4242 }), /doesn't look inside itself/, "attach to the host");
    await assert.rejects(attach({ pid: process.pid }), /doesn't look inside itself/, "attach to this service");
    await assert.rejects(attach({ pid: 1, exe: host }), /doesn't look inside itself/, "attach to anything running the host's executable");
  } finally {
    for (const [k, v] of [["MORSE_HOST_PID", before.pid], ["MORSE_HOST_EXE", before.exe]]) { if (v == null) delete process.env[k]; else process.env[k] = v; }
  }
  assert.equal(own(host), false, "without the host, plain node excludes nothing");
});
