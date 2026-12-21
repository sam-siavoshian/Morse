import { home } from "../helpers/home.js";
import { pathToFileURL } from "node:url";
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { createPeer } from "../../src/service/jsonrpc.js";
import { listen, probe, connectAuthed } from "../../src/service/transport.js";
import { createSettings, validHotkey } from "../../src/service/settings.js";
import { doctor } from "../../src/service/doctor.js";
import { installLoginItem } from "../../src/service/cli.js";
import { toolLabel, oneLine, titleFrom, nativeQuery, summaryOf } from "../../src/service/sessions.js";
import { isMain } from "../../src/shared/is-main.js";
import { RPC } from "../../src/service/errors.js";

void home;
const tmp = (p) => fs.mkdtemp(path.join(os.tmpdir(), p));

// Each test has its own folders, sockets and processes: they run at the same time.
describe("service units", { concurrency: true }, () => {
  test("jsonrpc: round-trip, remote errors, unknown and inherited method names", async () => {
    let a, b;
    a = createPeer({ send: (line) => b.feed(Buffer.from(line)) });
    b = createPeer({ send: (line) => a.feed(Buffer.from(line)), methods: { add: ({ x, y }) => x + y, boom: () => { throw new Error("nope"); } } });
    assert.equal(await a.request("add", { x: 2, y: 3 }), 5);
    await assert.rejects(a.request("boom"), /nope/);
    await assert.rejects(a.request("missing"), (e) => e.code === RPC.methodNotFound);
    await assert.rejects(a.request("constructor"), (e) => e.code === RPC.methodNotFound);
    await assert.rejects(a.request("add", 5), (e) => e.code === RPC.invalidParams);
  });

  test("jsonrpc: notifications survive split frames; closing rejects what is pending", async () => {
    const got = [];
    const server = createPeer({ onNotify: (m, p) => got.push([m, p]) });
    const client = createPeer({ send: (line) => { const mid = Math.floor(line.length / 2); server.feed(Buffer.from(line.slice(0, mid))); server.feed(Buffer.from(line.slice(mid))); } });
    client.notify("hello", { a: 1 });
    assert.deepEqual(got, [["hello", { a: 1 }]]);
    const p = client.request("never");
    client.close("gone");
    await assert.rejects(p, /gone/);
  });

  test("jsonrpc: a character split between two chunks arrives whole; a long line in many chunks is read once", () => {
    const got = [];
    const peer = createPeer({ onNotify: (m, p) => got.push(p) });
    const text = "héllo 😀 中文 ".repeat(50);
    const bytes = Buffer.from(JSON.stringify({ jsonrpc: "2.0", method: "n", params: { text } }) + "\n");
    // Every split point, including the middle of each multi-byte character.
    for (let cut = 1; cut < bytes.length; cut += 7) { peer.feed(bytes.subarray(0, cut)); peer.feed(bytes.subarray(cut)); }
    assert.equal(got.length, Math.ceil((bytes.length - 1) / 7));
    for (const p of got) assert.equal(p.text, text);
    // 4 MB in 64 KB chunks, then two messages in one chunk.
    got.length = 0;
    const big = Buffer.from(JSON.stringify({ jsonrpc: "2.0", method: "n", params: { text: "x".repeat(4_000_000) } }) + "\n");
    const t = performance.now();
    for (let i = 0; i < big.length; i += 65536) peer.feed(big.subarray(i, i + 65536));
    assert.ok(performance.now() - t < 1000, "read in linear time");
    peer.feed(Buffer.from('{"jsonrpc":"2.0","method":"n","params":{"a":1}}\n{"jsonrpc":"2.0","method":"n","params":{"a":2}}\n'));
    assert.deepEqual(got.map((p) => p.a ?? p.text.length), [4_000_000, 1, 2]);
  });

  test("jsonrpc: junk gets a parse error reply; an oversized line is a protocol error", () => {
    const out = [];
    let overflow = null;
    const peer = createPeer({ send: (l) => out.push(JSON.parse(l)), onProtocolError: (e) => (overflow = e), maxLine: 64 });
    peer.feed(Buffer.from("not json\n{bad}\n"));
    assert.deepEqual(out.map((m) => m.error.code), [RPC.parse, RPC.parse]);
    peer.feed(Buffer.from("x".repeat(100)));
    assert.match(overflow.message, /too large/);
  });

  // A socket file left behind by a daemon that was killed: bind in a child, SIGKILL it.
  async function staleSocket(sock) {
    const child = spawn(process.execPath, ["-e", `require("net").createServer().listen(${JSON.stringify(sock)}, () => console.log("up"))`], { stdio: ["ignore", "pipe", "ignore"] });
    await new Promise((r) => child.stdout.once("data", r));
    child.kill("SIGKILL");
    await new Promise((r) => child.once("exit", r));
    assert.ok((await fs.lstat(sock)).isSocket(), "the killed daemon left its socket");
  }

  // On Windows the socket is a named pipe: no file, no mode, and the OS removes
  // it when its owner dies, so there is nothing stale to recover.
  test("transport on Windows: a named pipe per socket path, one daemon at a time, gone on close", { skip: process.platform !== "win32" && "Windows only" }, async () => {
    const dir = await tmp("morse-tp-");
    const sock = path.join(dir, "t.sock");
    const first = await listen(sock, (s) => s.end());
    try {
      assert.equal(await probe(sock), true);
      assert.equal(await fs.stat(sock).then(() => true, () => false), false, "no file: the pipe lives in the pipe namespace");
      await assert.rejects(listen(sock, () => {}), (e) => e.code === "ALREADY_RUNNING");
    } finally { await first.close(); }
    assert.equal(await probe(sock), false);
    const second = await listen(sock, (s) => s.end());
    await second.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  test("transport: one daemon at a time; a killed daemon's socket and lock are recovered; 0600", { skip: process.platform === "win32" && "unix sockets (Windows has the test above)" }, async () => {
    const dir = await tmp("morse-tp-");
    const sock = path.join(dir, "t.sock");
    const first = await listen(sock, (s) => s.end());
    assert.equal(await probe(sock), true);
    assert.equal((await fs.stat(sock)).mode & 0o777, 0o600);
    await assert.rejects(listen(sock, () => {}), (e) => e.code === "ALREADY_RUNNING");
    await first.close();
    await assert.rejects(fs.stat(sock), "close removes the socket");
    await assert.rejects(fs.stat(sock + ".lock"), "and the lock");

    await staleSocket(sock);
    await fs.writeFile(sock + ".lock", "999999"); // a lock whose owner is gone
    const second = await listen(sock, (s) => s.end());
    assert.equal(await probe(sock), true);
    await second.close();

    // A lock left with our own pid, by an earlier process that had it, is stale too.
    await fs.writeFile(sock + ".lock", String(process.pid));
    const third = await listen(sock, (s) => s.end());
    assert.equal(await probe(sock), true);
    await third.close();

    // Something that isn't a socket is not deleted.
    await fs.writeFile(sock, "data");
    await assert.rejects(listen(sock, () => {}), /not a socket/);
    assert.equal(await fs.readFile(sock, "utf8"), "data");
    await fs.rm(dir, { recursive: true, force: true });
  });

  test("transport: two daemons starting at the same moment, exactly one wins", async (t) => {
    const dir = await tmp("morse-race-");
    const sock = path.join(dir, "r.sock");
    const results = await Promise.allSettled([listen(sock, () => {}), listen(sock, () => {}), listen(sock, () => {})]);
    const won = results.filter((r) => r.status === "fulfilled");
    // Close every winner even when a check below fails, so nothing keeps the file running.
    t.after(async () => {
      for (const w of won) await w.value.close();
      await fs.rm(dir, { recursive: true, force: true });
    });
    assert.equal(won.length, 1);
    const lost = results.filter((r) => r.status === "rejected");
    assert.ok(lost.every((r) => r.reason.code === "ALREADY_RUNNING"), lost.map((r) => r.reason.code || r.reason.message).join(", "));
  });

  // The same race between three processes, as when the app and the CLI both
  // start the service. Only the winner writes the connection key, so a client
  // can still prove itself to the daemon that runs.
  test("transport: three daemon processes starting at once: one wins and its key is the one on disk", async (t) => {
    const dir = await tmp("morse-race-proc-");
    const sock = path.join(dir, "r.sock");
    const transport = new URL("../../src/service/transport.js", import.meta.url).href;
    const code = `
    import { listen } from ${JSON.stringify(transport)};
    import readline from "node:readline";
    const lines = readline.createInterface({ input: process.stdin });
    let server = null;
    lines.on("line", async (l) => {
      if (l !== "go") return;
      try { server = await listen(process.argv[1], () => {}); console.log("won"); }
      catch (e) { console.log(e.code || e.message); }
    });
    lines.on("close", async () => { await server?.close(); process.exit(0); });
    console.log("ready");`;
    const kids = [1, 2, 3].map(() => spawn(process.execPath, ["--input-type=module", "-e", code, sock], { stdio: ["pipe", "pipe", "inherit"] }));
    t.after(async () => {
      await Promise.all(kids.map((k) => (k.exitCode !== null ? null : new Promise((r) => { k.once("exit", r); k.stdin.end(); }))));
      await fs.rm(dir, { recursive: true, force: true });
    });
    const said = kids.map((k) => {
      const out = [];
      k.stdout.setEncoding("utf8").on("data", (d) => out.push(...d.split("\n").filter(Boolean)));
      return out;
    });
    const until = async (ok) => { for (let i = 0; i < 300 && !ok(); i++) await new Promise((r) => setTimeout(r, 50)); };
    await until(() => said.every((o) => o.includes("ready")));
    for (const k of kids) k.stdin.write("go\n");
    await until(() => said.every((o) => o.length >= 2));
    const results = said.map((o) => o[1]).sort();
    assert.deepEqual(results, ["ALREADY_RUNNING", "ALREADY_RUNNING", "won"], JSON.stringify(said));
    const s = await connectAuthed(sock);
    s.destroy();
  });

  test("settings: defaults, validation, persist + reload, 0600", async () => {
    const dir = await tmp("morse-set-");
    const file = path.join(dir, "settings.json");
    const s = createSettings({ file });
    const r = await s.resolved();
    assert.ok(r.effectiveHotkey);
    assert.equal(r.model, "auto");
    await s.set({ model: "gpt-6.2-sol", hotkey: "Ctrl+Alt+KeyM" });
    await assert.rejects(s.set({ model: "gpt-6-luna", notAKey: 1 }), /Unknown setting/);
    await assert.rejects(s.set({ startAtLogin: "yes" }), /Invalid value/);
    const r2 = await createSettings({ file }).resolved();
    assert.equal(r2.model, "gpt-6.2-sol", "a refused patch writes nothing");
    assert.equal(r2.effectiveHotkey, "Ctrl+Alt+KeyM");
    if (process.platform !== "win32") assert.equal((await fs.stat(file)).mode & 0o077, 0);
    // Morse has one runner now: the old agent choice is refused.
    await assert.rejects(s.set({ agent: "openai" }), /Unknown setting: agent/);
    await fs.rm(dir, { recursive: true, force: true });
  });

  test("settings: the welcome being done is kept; reduce motion, gone from the Morse window, is dropped", async () => {
    const dir = await tmp("morse-set3-");
    const file = path.join(dir, "settings.json");
    // A file from a Morse that still had "Reduce motion": the key goes, the rest stays.
    await fs.writeFile(file, JSON.stringify({ reduceMotion: true, startAtLogin: true }));
    const s = createSettings({ file });
    assert.equal("reduceMotion" in (await s.resolved()), false);
    assert.equal((await s.resolved()).startAtLogin, true);
    assert.equal((await s.resolved()).loginSet, false);
    const r = await s.set({ loginSet: true });
    assert.equal(r.loginSet, true);
    const back = await createSettings({ file }).load();
    assert.deepEqual([back.loginSet, "reduceMotion" in back], [true, false]);
    await assert.rejects(s.set({ reduceMotion: true }), /Unknown setting: reduceMotion/);
    await assert.rejects(s.set({ loginSet: 1 }), (e) => e.code === RPC.invalidParams);
    await fs.rm(dir, { recursive: true, force: true });
  });

  test("settings: hotkeys need a modifier and a real key", () => {
    for (const ok of ["", "Ctrl+Shift+Space", "Alt+Space", "Meta+KeyK", "Ctrl+Alt+Digit5", "Ctrl+F5"]) assert.ok(validHotkey(ok), ok);
    for (const bad of ["Space", "Ctrl+", "Ctrl+Ctrl+Space", "Hyper+Space", "Ctrl+Space; rm", 42, "Ctrl+Shift+Space+Space"]) assert.ok(!validHotkey(bad), String(bad));
  });

  test("settings: a corrupt or hand-broken file falls back to defaults per key", async () => {
    const dir = await tmp("morse-set2-");
    const file = path.join(dir, "settings.json");
    await fs.writeFile(file, "{ not json");
    assert.equal((await createSettings({ file }).load()).model, "auto");
    // An old file's agent choice is ignored, and gone from the file after the next write.
    await fs.writeFile(file, JSON.stringify({ agent: "codex", model: "gpt-6-luna", hotkey: "nonsense", startAtLogin: "x" }));
    const set = createSettings({ file });
    const s = await set.load();
    assert.deepEqual([s.agent, s.model, s.hotkey, s.startAtLogin], [undefined, "gpt-6-luna", "", false]);
    await set.set({ startAtLogin: true });
    assert.equal("agent" in JSON.parse(await fs.readFile(file, "utf8")), false);
    await fs.rm(dir, { recursive: true, force: true });
  });

  test("doctor: structured rows, the hotkey, and no way to run Morse's models is a failure", async () => {
    const dir = await tmp("morse-doc-");
    const settings = createSettings({ file: path.join(dir, "s.json") });
    const r = await doctor({ settings, home: dir, env: { PATH: "/nonexistent" } });
    assert.ok(r.rows.find((x) => x.label === "hotkey").text.includes((await settings.resolved()).effectiveHotkey));
    assert.equal(r.rows.find((x) => x.label === "models").ok, false);
    assert.equal(r.ok, false);
    assert.ok(!r.rows.some((x) => /claude|codex/i.test(x.label + x.text)));
    const signIn = await doctor({ settings, home: dir, env: { PATH: "/nonexistent", MORSE_CLOUD_URL: "https://cloud.example" } });
    assert.equal(signIn.rows.find((x) => x.label === "models").ok, null);
    assert.match(signIn.rows.find((x) => x.label === "models").text, /sign in/);
    await fs.rm(dir, { recursive: true, force: true });
  });

  test("sessions helpers: plain labels, one-line text, titles, native queries", () => {
    assert.equal(toolLabel("mcp__morse__web_inspect"), "Looking at the page");
    assert.equal(toolLabel("mcp__rea__decompile"), "Studying how the app works");
    assert.equal(toolLabel("mcp__morse__report"), null);
    assert.equal(oneLine("a\n\u001b[31mb c"), "a [31mb c");
    assert.equal(oneLine("x".repeat(300), 10).length, 10);
    assert.equal(titleFrom("  hide   the sidebar "), "Hide the sidebar");
    assert.deepEqual(nativeQuery({ module: "libc.so", symbol: "open" }), { what: "exports", module: "libc.so", filter: "open" });
    assert.deepEqual(nativeQuery({ what: "ranges" }), { what: "ranges" });
  });

  test("isMain: true through a symlink to the script (how npm installs the morse bin)", async () => {
    const dir = await tmp("morse-main-");
    const real = path.join(dir, "real.js");
    await fs.writeFile(real, "");
    await fs.symlink(real, path.join(dir, "morse"));
    const url = pathToFileURL(await fs.realpath(real)).href;
    assert.ok(isMain(url, path.join(dir, "morse")));
    assert.ok(!isMain(url, path.join(dir, "other")));
    await fs.rm(dir, { recursive: true, force: true });
  });

  test("cli: install-login-item writes and removes a per-platform entry, quoting paths", async () => {
    const dir = await tmp("morse-login-");
    for (const platform of ["darwin", "win32", "linux"]) {
      const r = await installLoginItem({ platform, home: dir, exec: "/opt/my node/bin/node" });
      assert.ok(await fs.stat(r.file).then(() => true, () => false), `${platform} wrote ${r.file}`);
      const text = await fs.readFile(r.file, "utf8");
      if (platform === "linux") assert.match(text, /ExecStart="\/opt\/my node\/bin\/node" "/);
      if (platform === "darwin") assert.match(text, /<string>\/opt\/my node\/bin\/node<\/string>/);
      await installLoginItem({ platform, home: dir, remove: true });
      assert.equal(await fs.stat(r.file).then(() => true, () => false), false);
    }
    await fs.rm(dir, { recursive: true, force: true });
  });

  // A browser's helpers (its network service among them) can outlive the main
  // process for a moment, still holding the profile. A reopen started then shared
  // the profile with them; on the Windows runner the new network service failed
  // and the page the browser was reopened with never loaded. The new instance
  // starts only once the old one's helpers are gone (or after helpersMs).
  test("relaunch: the new instance starts once the old one's helper processes are gone", async (t) => {
    const { relaunch } = await import("../../src/service/compose.js");
    const idle = ["-e", "setTimeout(() => {}, 30000)"];
    const main = spawn(process.execPath, idle, { stdio: "ignore" });
    const helper = spawn(process.execPath, idle, { stdio: "ignore" });
    const started = [];
    t.after(() => { for (const p of [main.pid, helper.pid, ...started]) { try { process.kill(p, "SIGKILL"); } catch {} } });
    await Promise.all([once(main, "spawn"), once(helper, "spawn")]);
    // Whether the OS still has the helper, as relaunch itself checks. Node's
    // "exit" event can come after that on Windows, so it isn't the measure.
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
    let helperKilledAt = null;
    // Closing the app ends its main process at once and its helper 300ms later (15 of relaunch's 20 ms looks).
    const close = (pid) => { process.kill(pid, "SIGKILL"); setTimeout(() => { helperKilledAt = Date.now(); helper.kill("SIGKILL"); }, 300); };
    let startedAt = null, helperAliveAtStart = null;
    const fromPid = async (pid) => {
      if (startedAt === null) { startedAt = Date.now(); helperAliveAtStart = alive(helper.pid); }
      started.push(pid);
      return { pid, name: "App" };
    };
    const next = await relaunch({ pid: main.pid, pids: [main.pid, helper.pid], name: "App" }, { exe: process.execPath, args: idle }, { fromPid, close, pollMs: 20 });
    assert.ok(helperKilledAt && startedAt >= helperKilledAt, "started after the helper was closed");
    assert.equal(helperAliveAtStart, false, "started after the helper exited");
    assert.notEqual(next.pid, main.pid);
  });

  // A reopen that fails must not leave the person without their app, and the
  // session must follow the process that runs now (seen for real: every tool
  // then failed with "process N is not running").
  test("relaunch: when the app doesn't come back with a port, it is opened again as it was", async (t) => {
    const { relaunch } = await import("../../src/service/compose.js");
    const old = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    const started = [];
    t.after(() => { try { old.kill("SIGKILL"); } catch {} for (const p of started) { try { process.kill(p, "SIGKILL"); } catch {} } });
    await once(old, "spawn");
    // Exits at once when given the port (as Chromium did when its switches were lost); runs without it.
    const code = "if (process.argv.some((a) => a.startsWith('--remote-debugging-port='))) process.exit(1); setTimeout(() => {}, 30000)";
    const fromPid = async (pid) => { started.push(pid); return { pid, name: "App" }; };
    // Never reachable on its port. The answer comes once the process has exited (it exits at once),
    // so the wait for it ends then, not after a fixed 1.5 s that a slow start could outlast.
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
    const ready = async (app) => { while (alive(app.pid)) await new Promise((r) => setTimeout(r, 10)); return false; };
    const err = await relaunch({ pid: old.pid, name: "App" }, { exe: process.execPath, args: ["-e", code, "--", "--keep-me", "--remote-debugging-port=9"] },
      // A windowless program can't be asked to close on Windows (taskkill without /F); the stand-in app is ended instead.
      { ready, fromPid, upMs: 50, pollMs: 20, ...(process.platform === "win32" && { close: (pid) => process.kill(pid) }) }).catch((e) => e);
    assert.match(err.message, /opened it again as it was/);
    const now = err.data.target;
    assert.ok(now?.pid && now.pid !== old.pid);
    const argv = (await fs.readFile(`/proc/${now.pid}/cmdline`, "utf8").catch(() => "")).split("\0");
    if (process.platform === "linux") {
      assert.ok(argv.includes("--keep-me"), "its own arguments");
      assert.ok(!argv.some((a) => a.startsWith("--remote-debugging-port")), "without Morse's port");
    }
    process.kill(now.pid, 0); // alive
  });

  test("sameDisplay: a Linux process on another X display is another session", async () => {
    const { sameDisplay } = await import("../../src/service/compose.js");
    const env = (d) => () => `HOME=/root\0DISPLAY=${d}\0PATH=/bin`;
    const at = { platform: "linux", env: { DISPLAY: ":71" } };
    assert.equal(sameDisplay(1, { ...at, read: env(":71") }), true);
    assert.equal(sameDisplay(1, { ...at, read: env(":71.0") }), true, "the screen number doesn't matter");
    assert.equal(sameDisplay(1, { ...at, read: env("localhost:71") }), true);
    assert.equal(sameDisplay(1, { ...at, read: env(":72") }), false);
    assert.equal(sameDisplay(1, { ...at, read: () => "HOME=/root\0" }), true, "no display: not ours to judge");
    assert.equal(sameDisplay(1, { ...at, read: () => { throw new Error("EACCES"); } }), true);
    assert.equal(sameDisplay(1, { platform: "linux", env: {}, read: env(":72") }), true, "Morse without a display");
    assert.equal(sameDisplay(1, { platform: "darwin", env: { DISPLAY: ":0" }, read: env(":72") }), true);
  });

  // The targets area runs in its own thread for the service (targets/worker.js):
  // a slow listing (PowerShell on Windows) must not freeze the service.
  test("targets thread: answers from the thread; a slow call there doesn't hold this one; a thread that dies or can't start falls back", async (t) => {
    const { threadCalls } = await import("../../src/service/compose.js");
    const dir = await tmp("morse-thread-");
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, "w.mjs");
    await fs.writeFile(file, `import { parentPort, threadId } from "node:worker_threads";
    parentPort.on("message", ({ id, op, args }) => {
      if (op === "die") process.exit(3);
      // blocks this thread, as a synchronous PowerShell run does
      if (op === "block") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, args[0]);
      parentPort.postMessage(op === "fail" ? { id, ok: false, error: "no such app" } : { id, ok: true, value: { op, args, threadId } });
    });`);
    const calls = threadCalls(pathToFileURL(file));
    t.after(() => calls.stop());
    const here = () => ({ here: true });

    const a = await calls.call("echo", [1, 2], here);
    assert.deepEqual([a.op, a.args], ["echo", [1, 2]]);
    assert.ok(a.threadId > 0, "answered by the thread");
    await assert.rejects(calls.call("fail", [], here), /no such app/);

    // While the thread is blocked for 600 ms, this thread keeps running timers.
    let ticks = 0;
    const timer = setInterval(() => ticks++, 20);
    const t0 = Date.now();
    await calls.call("block", [600], here);
    clearInterval(timer);
    assert.ok(Date.now() - t0 >= 550, "the call waited for the thread");
    assert.ok(ticks >= 15, `this thread ran on meanwhile (${ticks} ticks)`);

    // A thread that dies: the call waiting on it runs here instead, and the next call gets a new thread.
    assert.deepEqual(await calls.call("die", [], here), { here: true });
    const b = await calls.call("echo", [], here);
    assert.ok(b.threadId > a.threadId, "a new thread");

    // A thread that can't start: every call runs here.
    const none = threadCalls(pathToFileURL(path.join(dir, "missing.mjs")));
    assert.deepEqual(await none.call("echo", [], here), { here: true });
  });

  test("targets thread: the real targets worker lists this process", async (t) => {
    const { threadCalls } = await import("../../src/service/compose.js");
    const calls = threadCalls(new URL("../../src/targets/worker.js", import.meta.url));
    t.after(() => calls.stop());
    const direct = () => { throw new Error("ran here, not in the thread"); };
    const procs = await calls.call("processes", [], direct);
    assert.ok(procs.some((p) => p.pid === process.pid), "this process is in the thread's listing");
    const me = await calls.call("fromPid", [process.pid], direct);
    assert.ok(me && !me.error, JSON.stringify(me));
  });
});

test("the closing words are shown without Markdown's marks, and keep everything that isn't one", () => {
  assert.equal(summaryOf("Done.\n\nTurn it off in Settings under **Discover Weekly: Albums**."), "Turn it off in Settings under Discover Weekly: Albums.");
  assert.equal(summaryOf("Press `Cmd+K`, see [the list](https://example.com/a), it's *quick* and __bold__."), "Press Cmd+K, see the list, it's quick and bold.");
  assert.equal(summaryOf("## Ready\n- Opens with Cmd+B\n- Closes with Esc"), "Ready Opens with Cmd+B Closes with Esc");
  for (const same of ["2 * 3 * 4 = 24", "my_file_name.txt and *.js files", "5 ** 2", "a - b", "#1 pick", "Cost: $5 (was $6)"]) assert.equal(summaryOf(same), same);
  assert.equal(summaryOf(""), "");
});
