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
  assert.equal(ptyWatch({ command: "make", match: "ERR" }), null, "its own command's output isn't another terminal");
  assert.match(ptyAsk({ command: "python3", input: "print(1)" }).command, /then typed into it:\nprint\(1\)/);
});

test("system: a hotkey needs Cmd, Ctrl or Alt; raw key codes aren't taken", () => {
  assert.equal(validateSystemPart({ trigger: "hotkey", accelerator: "Cmd+Shift+K" }).ok, true);
  assert.equal(validateSystemPart({ trigger: "hotkey", accelerator: "Enter" }).ok, false);
  assert.equal(validateSystemPart({ trigger: "hotkey", accelerator: "Shift+A" }).ok, false);
  assert.equal(validateSystemPart({ trigger: "hotkey", accelerator: "Cmd+K", keyCode: 36, modMask: 0 }).ok, false);
});

test("a system-wide mod holds only system, pty and network parts", () => {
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
