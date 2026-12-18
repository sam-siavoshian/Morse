// The host broker (Docker mode), the shared host operations, feature helpers
// (daemons) and the local AI call: each does only what the person allowed.
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { promises as fs } from "node:fs";
import { startHostBroker } from "../../src/backend/host-broker.js";
import { execEnv, whichOnPath } from "../../backend/src/hostops.js";
import { DaemonManager, callLocalAi } from "../../backend/src/daemons.js";
import { validateManifest } from "../../backend/src/manifest.js";

const NODE = path.basename(process.execPath);
const PATH_WITH_NODE = `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH || ""}`;

async function setup(grantsFor = {}) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "morse-broker-")));
  const morseHome = path.join(dir, "morse-home");
  const featuresDir = path.join(morseHome, "backend", "features");
  const allowed = path.join(dir, "allowed");
  await fs.mkdir(path.join(featuresDir, "feat"), { recursive: true });
  await fs.mkdir(allowed, { recursive: true });
  const grants = typeof grantsFor === "function" ? grantsFor : async () => grantsFor;
  const broker = await startHostBroker({ grants, featuresDir, morseHome, env: { ...process.env, PATH: PATH_WITH_NODE, MORSE_BACKEND_TOKEN: "backend-secret" } });
  const call = async (body, token = broker.token) => {
    const r = await fetch(`${broker.url}/op`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  return { dir, morseHome, featuresDir, allowed, broker, call, async done() { await broker.close(); await fs.rm(dir, { recursive: true, force: true }); } };
}

test("host broker: no token, no work", async () => {
  const s = await setup({ feat: { commands: [NODE] } });
  try {
    const r = await s.call({ op: "exec", feature: "feat", args: { command: NODE, args: ["-v"] } }, "wrong");
    assert.equal(r.status, 401);
  } finally { await s.done(); }
});

test("host broker: runs only what the person allowed that feature, read from its own grants", async () => {
  const s = await setup({ feat: { commands: [NODE], paths: [] } });
  try {
    // The request can't widen it: a "permissions" field is ignored, and "*" means nothing.
    const sh = await s.call({ op: "exec", feature: "feat", args: { command: "sh", args: ["-c", "echo hi"] }, permissions: { commands: ["*"] } });
    assert.equal(sh.status, 403);
    assert.match(sh.body.error, /hasn't allowed this feature to run sh/);
    // Another feature with no grants gets nothing.
    const other = await s.call({ op: "exec", feature: "other", args: { command: NODE, args: ["-v"] } });
    assert.equal(other.status, 403);
    // A path, even to the allowed program, is refused: only a bare name, found on PATH.
    const full = await s.call({ op: "exec", feature: "feat", args: { command: process.execPath, args: ["-v"] } });
    assert.equal(full.status, 403);
    // A bad feature id is refused before anything is read.
    assert.equal((await s.call({ op: "exec", feature: "../x", args: { command: NODE } })).status, 400);

    // The allowed command runs, in the feature's folder, with a plain environment.
    const ok = await s.call({ op: "exec", feature: "feat", args: { command: NODE, args: ["-e", "console.log(JSON.stringify({ cwd: process.cwd(), token: process.env.MORSE_BACKEND_TOKEN || null }))"] } });
    assert.equal(ok.status, 200);
    const out = JSON.parse(ok.body.result.stdout);
    assert.equal(await fs.realpath(out.cwd), path.join(s.featuresDir, "feat"));
    assert.equal(out.token, null, "the backend's token never reaches a feature's command");
  } finally { await s.done(); }
});

test("host broker: a cwd and files only inside allowed folders, never Morse's own", async () => {
  const s = await setup(async () => ({ feat: { commands: [NODE], paths: [s.allowed, s.morseHome] } }));
  try {
    const cwdOut = await s.call({ op: "exec", feature: "feat", args: { command: NODE, args: ["-v"], cwd: os.tmpdir() } });
    assert.equal(cwdOut.status, 403);

    const p = path.join(s.allowed, "note.txt");
    assert.equal((await s.call({ op: "fs.write", feature: "feat", args: { path: p, data: "hi" } })).status, 200);
    const read = await s.call({ op: "fs.read", feature: "feat", args: { path: p } });
    assert.equal(read.body.result, "hi");
    const list = await s.call({ op: "fs.list", feature: "feat", args: { path: s.allowed } });
    assert.ok(JSON.parse(list.body.result).some((e) => e.name === "note.txt"));

    // Outside the folders: refused.
    await fs.writeFile(path.join(s.dir, "outside.txt"), "secret");
    assert.equal((await s.call({ op: "fs.read", feature: "feat", args: { path: path.join(s.dir, "outside.txt") } })).status, 403);
    // A link inside an allowed folder that leads out: refused.
    await fs.symlink(path.join(s.dir, "outside.txt"), path.join(s.allowed, "link"));
    assert.equal((await s.call({ op: "fs.read", feature: "feat", args: { path: path.join(s.allowed, "link") } })).status, 403);
    // Morse's own folder, even when "allowed": refused (the backend's token and grants live there).
    assert.equal((await s.call({ op: "fs.list", feature: "feat", args: { path: s.morseHome } })).status, 403);
    // An unknown op: refused.
    assert.equal((await s.call({ op: "fs.delete", feature: "feat", args: { path: p } })).status, 400);
  } finally { await s.done(); }
});

test("host ops: a command's environment carries no keys, tokens or loader settings", () => {
  const env = execEnv({ PATH: "/bin", HOME: "/h", MORSE_BACKEND_TOKEN: "t", MORSE_SECRET_X: "s", OPENAI_API_KEY: "k", NODE_OPTIONS: "--require x", DYLD_INSERT_LIBRARIES: "/x.dylib" });
  assert.deepEqual(env, { PATH: "/bin", HOME: "/h" });
});

test("host ops: whichOnPath takes a bare name only", async () => {
  const env = { PATH: PATH_WITH_NODE };
  assert.ok(await whichOnPath(NODE, env));
  assert.equal(await whichOnPath(process.execPath, env), null);
  assert.equal(await whichOnPath("..", env), null);
  assert.equal(await whichOnPath("", env), null);
});

test("daemons: a helper starts from the program the registry found, with a plain environment", async () => {
  const spawned = [];
  const fake = (file, args, opts) => {
    spawned.push({ file, args, opts });
    const child = { pid: 4242, killed: false, exitCode: null, on() {}, kill() { this.killed = true; } };
    return child;
  };
  const mgr = new DaemonManager({ env: { PATH: "/bin", MORSE_BACKEND_TOKEN: "t", MORSE_SECRET_A: "s" }, spawnImpl: fake });
  try {
    await assert.rejects(() => mgr.ensure("feat", { name: "d", command: "llama-server" }), /no program/);
    const r = await mgr.ensure("feat", { name: "d", command: "llama-server", program: "/usr/local/bin/llama-server", args: ["--port", "8080"], cwd: "/x/feat" });
    assert.equal(r.running, true);
    assert.equal(spawned[0].file, "/usr/local/bin/llama-server");
    assert.equal(spawned[0].opts.stdio, "ignore", "output isn't piped to nowhere (a full pipe would stall the helper)");
    assert.equal(spawned[0].opts.cwd, "/x/feat");
    assert.equal(spawned[0].opts.env.MORSE_BACKEND_TOKEN, undefined);
    assert.equal(spawned[0].opts.env.MORSE_SECRET_A, undefined);
    assert.ok(spawned[0].opts.env.MORSE_MODELS_DIR);
  } finally { mgr.stopAll(); }
});

test("manifest: at most 8 daemons, plain args, each name once", () => {
  const base = { id: "f", routes: [{ method: "GET", path: "/x" }], permissions: { capabilities: ["daemon"] } };
  const many = validateManifest({ ...base, daemons: Array.from({ length: 9 }, (_, i) => ({ name: `d${i}`, command: "node" })) });
  assert.equal(many.ok, false);
  assert.ok(many.errors.some((e) => /at most 8/.test(e)));
  const twice = validateManifest({ ...base, daemons: [{ name: "d", command: "node" }, { name: "d", command: "node" }] });
  assert.equal(twice.ok, false);
  const args = validateManifest({ ...base, daemons: [{ name: "d", command: "node", args: [1] }] });
  assert.equal(args.ok, false);
});

test("local AI: only the person's AI server or the feature's own running helper; no other local port", async () => {
  let hits = 0;
  const server = http.createServer(async (req, res) => {
    hits++;
    for await (const _ of req) { /* drain */ }
    if (req.url.startsWith("/redirect")) { res.writeHead(302, { location: "http://127.0.0.1:1/x" }); res.end(); return; }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, url: req.url }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    // Some other local port the feature names: refused before any request.
    await assert.rejects(() => callLocalAi("chat", { endpoint: `${origin}/v1`, prompt: "x" }, { env: {} }), /isn't the local AI server/);
    assert.equal(hits, 0);
    // The person's setting: allowed.
    const own = await callLocalAi("chat", { prompt: "x" }, { env: { MORSE_LOCAL_AI_URL: `${origin}/v1` } });
    assert.equal(own.url, "/v1/chat/completions");
    // One of the feature's running helpers: allowed.
    const helper = await callLocalAi("embed", { endpoint: `${origin}/v1`, input: "x" }, { env: {}, allowedOrigins: [origin] });
    assert.equal(helper.url, "/v1/embeddings");
    // A query or fragment can't bend the path; a redirect isn't followed.
    await assert.rejects(() => callLocalAi("chat", { endpoint: `${origin}/v1?x=`, prompt: "x" }, { env: {}, allowedOrigins: [origin] }), /plain/);
    await assert.rejects(() => callLocalAi("chat", { endpoint: `${origin}/v1#`, prompt: "x" }, { env: {}, allowedOrigins: [origin] }), /plain/);
    await assert.rejects(() => callLocalAi("chat", { endpoint: `${origin}/redirect`, prompt: "x" }, { env: {}, allowedOrigins: [origin] }));
    // Off this computer: refused.
    await assert.rejects(() => callLocalAi("chat", { endpoint: "https://api.openai.com/v1", prompt: "x" }, { env: {} }), /loopback/);
  } finally { server.close(); }
});

test("host ops: fs.read takes regular files only, of a sane size", async () => {
  const { fileOp, MAX_READ } = await import("../../backend/src/hostops.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morse-fileop-"));
  try {
    await assert.rejects(() => fileOp("fs.read", dir), /isn't a regular file/);
    const big = path.join(dir, "big.bin");
    const fh = await fs.open(big, "w");
    await fh.truncate(MAX_READ + 1); await fh.close();
    await assert.rejects(() => fileOp("fs.read", big), /larger than/);
    await fs.writeFile(path.join(dir, "ok.txt"), "ok");
    assert.equal(await fileOp("fs.read", path.join(dir, "ok.txt")), "ok");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("daemons: a helper that can't start isn't counted as running", async () => {
  const { EventEmitter } = await import("node:events");
  let child;
  const mgr = new DaemonManager({ env: { PATH: "/bin" }, spawnImpl: () => (child = Object.assign(new EventEmitter(), { pid: undefined, killed: false, exitCode: null, kill() {} })) });
  await mgr.ensure("feat", { name: "d", command: "x", program: "/nope/x" });
  child.emit("error", new Error("ENOENT"));
  assert.equal(mgr.status("feat", "d").running, false);
});
