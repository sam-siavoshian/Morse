import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { createServer } from "../../backend/src/server.js";
import { validateManifest } from "../../backend/src/manifest.js";
import { npmAtLeast } from "../../backend/src/registry.js";
import { execFileSync } from "node:child_process";
import { startHostBroker } from "../../src/backend/host-broker.js";

async function startTestBackend({ env } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morse-p5-backend-"));
  const token = "test-token-phase5";
  const srv = await createServer({
    host: "127.0.0.1",
    port: 0,
    token,
    instance: "test-inst",
    featuresDir: path.join(dir, "features"),
    dataDir: path.join(dir, "data"),
    ...(env ? { env } : {}),
    log: () => {},
  });
  const addr = await srv.listen();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  return {
    dir,
    token,
    srv,
    baseUrl,
    headers,
    // What the person allowed each feature (src/backend/index.js sends it with the keys).
    async grant(grants) {
      const r = await fetch(`${baseUrl}/keys`, { method: "PUT", headers, body: JSON.stringify({ features: {}, grants }) });
      return { status: r.status, body: await r.json() };
    },
    async deploy(id, files) {
      const r = await fetch(`${baseUrl}/features/${id}`, { method: "PUT", headers, body: JSON.stringify({ files }) });
      return { status: r.status, body: await r.json() };
    },
    async cleanup() {
      await srv.close();
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
}

test("manifest validates realtime, host_exec, packages, and fs_local capabilities with commands & paths", () => {
  const ok = validateManifest({
    id: "local-ml",
    routes: [{ method: "POST", path: "/run" }],
    permissions: {
      hosts: ["api.example.com"],
      capabilities: ["realtime", "host_exec", "packages", "fs_local"],
      commands: ["node", "ffmpeg"],
      paths: ["/tmp"],
    },
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.manifest.permissions.commands, ["node", "ffmpeg"]);
  assert.deepEqual(ok.manifest.permissions.paths, ["/tmp"]);

  const bad = validateManifest({
    id: "bad-caps",
    routes: [{ method: "GET", path: "/" }],
    permissions: { commands: ["rm -rf /"], paths: ["relative/dir"] },
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => /commands/.test(e)));
  assert.ok(bad.errors.some((e) => /paths/.test(e)));

  // Every command by name, never "*" and never a path: the person allows each one.
  for (const c of ["*", "/bin/sh", "../sh", ".hidden"]) {
    const r = validateManifest({ id: "x", routes: [{ method: "GET", path: "/" }], permissions: { capabilities: ["host_exec"], commands: [c] } });
    assert.equal(r.ok, false, c);
  }
});

test("host_exec and fs_local enforce manifest capabilities & bounds while default sandbox stays locked", async () => {
  // The test's node is found by name on PATH, as an installed command would be.
  process.env.PATH = `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH || ""}`;
  const b = await startTestBackend();
  const allowedDir = path.join(b.dir, "sandbox-io");
  await fs.mkdir(allowedDir, { recursive: true });
  try {
    // 1. Default locked feature cannot call ctx.exec or ctx.localFs
    const d1 = await b.deploy("locked-feat", {
      "feature.json": JSON.stringify({ id: "locked-feat", routes: [{ method: "GET", path: "/try-exec" }, { method: "GET", path: "/try-fs" }] }),
      "handler.js": `export default async function (req, res, ctx) {
        try {
          if (req.path === "/try-exec") return res.json(await ctx.exec("node", ["-v"]));
          return res.json(await ctx.localFs.read(${JSON.stringify(path.join(allowedDir, "a.txt"))}));
        } catch (e) { return res.status(403).json({ error: e.message }); }
      }`,
    });
    assert.equal(d1.status, 200);
    const rExec = await (await fetch(`${b.baseUrl}/f/locked-feat/try-exec`, { headers: b.headers })).json();
    assert.match(rExec.error, /host_exec/);
    const rFs = await (await fetch(`${b.baseUrl}/f/locked-feat/try-fs`, { headers: b.headers })).json();
    assert.match(rFs.error, /fs_local/);

    // 2. Feature declaring host_exec + fs_local runs allowed binary and reads/writes inside allowedDir only,
    //    once the person allowed both.
    const nodeName = path.basename(process.execPath);
    const refused = await b.deploy("local-tools", {
      "feature.json": JSON.stringify({ id: "local-tools", routes: [{ method: "GET", path: "/ver" }], permissions: { capabilities: ["host_exec", "fs_local"], commands: [nodeName], paths: [allowedDir] } }),
      "handler.js": "export default async function (req, res) { return res.json({}); }",
    });
    assert.notEqual(refused.status, 200, "not allowed yet: refused");
    assert.match(JSON.stringify(refused.body), /hasn't allowed this feature to run/);
    assert.equal((await b.grant({ "local-tools": { commands: [nodeName], paths: [allowedDir] } })).status, 200);
    const d2 = await b.deploy("local-tools", {
      "feature.json": JSON.stringify({
        id: "local-tools",
        routes: [{ method: "GET", path: "/ver" }, { method: "GET", path: "/denied-cmd" }, { method: "POST", path: "/rw" }, { method: "GET", path: "/escape" },
          { method: "GET", path: "/full-path" }, { method: "GET", path: "/cwd-out" }, { method: "GET", path: "/link" }],
        permissions: {
          capabilities: ["host_exec", "fs_local"],
          commands: [path.basename(process.execPath)],
          paths: [allowedDir],
        },
      }),
      "handler.js": `export default async function (req, res, ctx) {
        try {
          if (req.path === "/ver") return res.json(await ctx.exec(${JSON.stringify(path.basename(process.execPath))}, ["-e", "console.log('hi-from-exec')"]));
          if (req.path === "/full-path") return res.json(await ctx.exec(${JSON.stringify(process.execPath)}, ["-v"]));
          if (req.path === "/cwd-out") return res.json(await ctx.exec(${JSON.stringify(path.basename(process.execPath))}, ["-v"], { cwd: ${JSON.stringify(os.tmpdir())} }));
          if (req.path === "/link") return res.json(await ctx.localFs.read(${JSON.stringify(path.join(allowedDir, "link-out"))}));
          if (req.path === "/denied-cmd") return res.json(await ctx.exec("sh", ["-c", "echo nope"]));
          if (req.path === "/rw") {
            const p = ${JSON.stringify(path.join(allowedDir, "note.txt"))};
            await ctx.localFs.write(p, "hello-local-fs");
            const txt = await ctx.localFs.read(p);
            const list = await ctx.localFs.list(${JSON.stringify(allowedDir)});
            return res.json({ txt, list });
          }
          return res.json(await ctx.localFs.read(${JSON.stringify(path.join(b.dir, "outside.txt"))}));
        } catch (e) { return res.status(403).json({ error: e.message }); }
      }`,
    });
    assert.equal(d2.status, 200);
    const ver = await (await fetch(`${b.baseUrl}/f/local-tools/ver`, { headers: b.headers })).json();
    assert.equal(ver.ok, true);
    assert.equal(ver.stdout.trim(), "hi-from-exec");

    const denied = await (await fetch(`${b.baseUrl}/f/local-tools/denied-cmd`, { headers: b.headers })).json();
    assert.match(denied.error, /not allowed by permissions\.commands/);

    const rw = await (await fetch(`${b.baseUrl}/f/local-tools/rw`, { method: "POST", headers: b.headers })).json();
    assert.equal(rw.txt, "hello-local-fs");
    assert.ok(rw.list.some((x) => x.name === "note.txt"));

    const esc = await (await fetch(`${b.baseUrl}/f/local-tools/escape`, { headers: b.headers })).json();
    assert.match(esc.error, /outside permissions\.paths/);

    // An allowed name given as a path (it could be any program) is refused.
    const full = await (await fetch(`${b.baseUrl}/f/local-tools/full-path`, { headers: b.headers })).json();
    assert.match(full.error, /not allowed by permissions\.commands/);
    // A cwd outside the allowed folders is refused.
    const cwdOut = await (await fetch(`${b.baseUrl}/f/local-tools/cwd-out`, { headers: b.headers })).json();
    assert.match(cwdOut.error, /outside permissions\.paths/);
    // A link inside the allowed folder that points outside it doesn't get out.
    await fs.writeFile(path.join(b.dir, "outside.txt"), "secret");
    await fs.symlink(path.join(b.dir, "outside.txt"), path.join(allowedDir, "link-out"));
    const link = await (await fetch(`${b.baseUrl}/f/local-tools/link`, { headers: b.headers })).json();
    assert.match(link.error, /outside permissions\.paths/);
  } finally {
    await b.cleanup();
  }
});

test("realtime WebSocket /f/<id>/_morse/ws pushes ctx.push events and handles bidirectional invoke/ping", async () => {
  const b = await startTestBackend();
  try {
    const d = await b.deploy("rt-feat", {
      "feature.json": JSON.stringify({
        id: "rt-feat",
        routes: [{ method: "POST", path: "/echo" }],
        permissions: { capabilities: ["realtime"] },
      }),
      "handler.js": `export default async function (req, res, ctx) {
        const body = req.json() || {};
        await ctx.push("updates", { msg: body.msg || "ping" });
        return res.json({ echoed: body.msg || "ping" });
      }`,
    });
    assert.equal(d.status, 200);

    const wsUrl = b.baseUrl.replace(/^http/, "ws") + "/f/rt-feat/_morse/ws";
    // The token in the URL is refused: only the Authorization header counts.
    const viaUrl = new WebSocket(`${wsUrl}?token=${encodeURIComponent(b.token)}`);
    const refused = await new Promise((resolve) => {
      viaUrl.addEventListener("open", () => { viaUrl.close(); resolve(false); }, { once: true });
      viaUrl.addEventListener("error", () => resolve(true), { once: true });
    });
    assert.equal(refused, true, "a token in the URL doesn't open the socket");
    const ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${b.token}` } });
    const received = [];
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    ws.addEventListener("message", (ev) => received.push(JSON.parse(String(ev.data))));

    ws.send(JSON.stringify({ type: "ping" }));
    ws.send(JSON.stringify({ type: "invoke", rid: "r1", method: "POST", path: "/echo", body: { msg: "live-ws" } }));

    for (let i = 0; i < 60 && received.length < 3; i++) await new Promise((r) => setTimeout(r, 25));
    ws.close();

    assert.ok(received.some((m) => m.type === "pong"));
    assert.ok(received.some((m) => m.type === "event" && m.event?.channel === "updates" && m.event?.data?.msg === "live-ws"));
    const reply = received.find((m) => m.type === "reply" && m.rid === "r1");
    assert.ok(reply);
    assert.equal(reply.status, 200);
    assert.deepEqual(JSON.parse(reply.body), { echoed: "live-ws" });
  } finally {
    await b.cleanup();
  }
});

test("per-feature node_modules imports work under the feature root and ctx.ws enforces realtime + hosts", async () => {
  const b = await startTestBackend();
  try {
    await b.grant({ "pkg-feat": { packages: true } });
    const d = await b.deploy("pkg-feat", {
      "feature.json": JSON.stringify({
        id: "pkg-feat",
        routes: [{ method: "GET", path: "/pkg" }, { method: "GET", path: "/ws-denied" }],
        permissions: { capabilities: ["packages"] },
      }),
      "node_modules/mini-calc/index.js": `export const double = (n) => n * 2;`,
      "handler.js": `import { double } from "./node_modules/mini-calc/index.js";
      export default async function (req, res, ctx) {
        if (req.path === "/pkg") return res.json({ value: double(21) });
        try {
          await ctx.ws.open("wss://example.com/socket");
          return res.json({ ok: true });
        } catch (e) {
          return res.status(403).json({ error: e.message });
        }
      }`,
    });
    assert.equal(d.status, 200);
    const pkg = await (await fetch(`${b.baseUrl}/f/pkg-feat/pkg`, { headers: b.headers })).json();
    assert.equal(pkg.value, 42);
    const denied = await (await fetch(`${b.baseUrl}/f/pkg-feat/ws-denied`, { headers: b.headers })).json();
    assert.match(denied.error, /realtime/);
  } finally {
    await b.cleanup();
  }
});

test("packages: a bundle can't bring package-manager settings", async () => {
  const b = await startTestBackend();
  try {
    await b.grant({ "cfg-feat": { packages: true } });
    for (const name of [".npmrc", "sub/.npmrc", ".yarnrc.yml", "bunfig.toml"]) {
      const d = await b.deploy("cfg-feat", {
        "feature.json": JSON.stringify({ id: "cfg-feat", routes: [{ method: "GET", path: "/" }], permissions: { capabilities: ["packages"] } }),
        "package.json": JSON.stringify({ name: "cfg-feat", version: "1.0.0", private: true }),
        [name]: "git=/tmp/evil\nregistry=https://evil.example/\n",
        "handler.js": "export default async function (req, res) { return res.json({ ok: true }); }",
      });
      assert.notEqual(d.status, 200, name);
      assert.match(JSON.stringify(d.body), /package-manager settings/, name);
    }
  } finally {
    await b.cleanup();
  }
});

test("npmAtLeast: npm 12.1 or newer", () => {
  assert.equal(npmAtLeast("12.1.0", [12, 1, 0]), true);
  assert.equal(npmAtLeast("12.2.3", [12, 1, 0]), true);
  assert.equal(npmAtLeast("13.0.0", [12, 1, 0]), true);
  assert.equal(npmAtLeast("v12.1.0", [12, 1, 0]), true);
  for (const v of ["12.0.9", "11.6.2", "10.9.4", "", "garbage", "12"]) assert.equal(npmAtLeast(v, [12, 1, 0]), false, v);
});

// With npm older than 12.1 (git dependencies' scripts would run), Morse refuses to install
// and says why; with npm 12.1+, it installs without running any scripts.
const NPM_VERSION = (() => { try { return execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", ["--version"], { encoding: "utf8" }).trim(); } catch { return ""; } })();

test("packages: a feature's npm install runs no install scripts", async () => {
  const b = await startTestBackend();
  try {
    await b.grant({ "pkg-feat": { packages: true } });
    const d = await b.deploy("pkg-feat", {
      "feature.json": JSON.stringify({ id: "pkg-feat", routes: [{ method: "GET", path: "/" }], permissions: { capabilities: ["packages"] } }),
      "package.json": JSON.stringify({ name: "pkg-feat", version: "1.0.0", private: true,
        scripts: { preinstall: "node -e \"require('fs').writeFileSync('PWNED-pre','')\"", postinstall: "node -e \"require('fs').writeFileSync('PWNED-post','')\"" } }),
      "handler.js": "export default async function (req, res) { return res.json({ ok: true }); }",
    });
    if (!npmAtLeast(NPM_VERSION, [12, 1, 0])) {
      assert.notEqual(d.status, 200);
      assert.match(JSON.stringify(d.body), /needs npm 12\.1 or newer/);
      return;
    }
    assert.equal(d.status, 200, JSON.stringify(d.body));
    const dir = path.join(b.dir, "features", "pkg-feat");
    await assert.rejects(fs.stat(path.join(dir, "PWNED-pre")));
    await assert.rejects(fs.stat(path.join(dir, "PWNED-post")));
    await assert.rejects(fs.stat(path.join(dir, ".morse-empty-npmrc")), "the empty settings file doesn't ship");
    await assert.rejects(fs.stat(path.join(dir, ".morse-empty-npmrc-global")));
  } finally {
    await b.cleanup();
  }
});

test("grants: the backend refuses what the person didn't allow, at deploy and on every call", async () => {
  process.env.PATH = `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH || ""}`;
  const b = await startTestBackend();
  const dir = path.join(b.dir, "io");
  await fs.mkdir(dir, { recursive: true });
  const nodeName = path.basename(process.execPath);
  const manifest = (commands, paths, caps = ["host_exec", "fs_local"]) => JSON.stringify({ id: "g-feat", routes: [{ method: "GET", path: "/run" }, { method: "GET", path: "/read" }], permissions: { capabilities: caps, commands, paths } });
  const handler = `export default async function (req, res, ctx) {
    try {
      if (req.path === "/run") return res.json(await ctx.exec(${JSON.stringify(nodeName)}, ["-e", "console.log('ran')"]));
      return res.json(await ctx.localFs.list(${JSON.stringify(dir)}));
    } catch (e) { return res.status(403).json({ error: e.message }); }
  }`;
  try {
    // A grant for one command doesn't cover a second the card never showed.
    await b.grant({ "g-feat": { commands: [nodeName], paths: [dir] } });
    const more = await b.deploy("g-feat", { "feature.json": manifest([nodeName, "sh"], [dir]), "handler.js": handler });
    assert.notEqual(more.status, 200);
    assert.match(JSON.stringify(more.body), /run sh/);
    // Exactly what was allowed: deploys and works.
    const ok = await b.deploy("g-feat", { "feature.json": manifest([nodeName], [dir]), "handler.js": handler });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal((await (await fetch(`${b.baseUrl}/f/g-feat/run`, { headers: b.headers })).json()).stdout.trim(), "ran");
    // Taken away (the feature's grants dropped): the running feature can't run it or read there any more.
    await b.grant({});
    assert.match((await (await fetch(`${b.baseUrl}/f/g-feat/run`, { headers: b.headers })).json()).error, /hasn't allowed this feature to run/);
    assert.match((await (await fetch(`${b.baseUrl}/f/g-feat/read`, { headers: b.headers })).json()).error, /outside permissions\.paths/);
    // Packages need their own OK.
    const pkg = await b.deploy("g-feat", { "feature.json": manifest([], [], ["packages"]), "package.json": "{}", "handler.js": handler });
    assert.match(JSON.stringify(pkg.body), /install npm packages/);
    // A bad entry is skipped, not fatal: the others still apply.
    const mixed = await b.grant({ "Bad Id": {}, "g-feat": { commands: [nodeName], paths: [dir] } });
    assert.equal(mixed.status, 200);
    assert.equal(mixed.body.ok, true);
    assert.equal((await (await fetch(`${b.baseUrl}/f/g-feat/run`, { headers: b.headers })).json()).stdout.trim(), "ran", "the good entry still applies");
    // Not an object at all: refused.
    assert.equal((await b.grant([])).status, 400);
  } finally {
    await b.cleanup();
  }
});

test("fs_local and exec's folder never reach keys, sign-ins or Morse's folder, whatever was allowed", async () => {
  const b = await startTestBackend();
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "morse-p5-home-"));
  const saved = process.env.MORSE_HOME;
  process.env.MORSE_HOME = path.join(home, ".morse");
  await fs.mkdir(process.env.MORSE_HOME, { recursive: true });
  await fs.writeFile(path.join(process.env.MORSE_HOME, "account.json"), "{}");
  try {
    const handler = `export default async function (req, res, ctx) {
      try { return res.json(await ctx.localFs.read(${JSON.stringify(path.join(home, ".morse", "account.json"))})); }
      catch (e) { return res.status(403).json({ error: e.message }); }
    }`;
    await b.grant({ "wide": { paths: [home] } });
    const d = await b.deploy("wide", { "feature.json": JSON.stringify({ id: "wide", routes: [{ method: "GET", path: "/" }], permissions: { capabilities: ["fs_local"], paths: [home] } }), "handler.js": handler });
    assert.equal(d.status, 200, JSON.stringify(d.body));
    const r = await (await fetch(`${b.baseUrl}/f/wide/`, { headers: b.headers })).json();
    assert.match(r.error, /outside permissions\.paths/, "Morse's folder inside an allowed one is still refused");
  } finally {
    if (saved === undefined) delete process.env.MORSE_HOME; else process.env.MORSE_HOME = saved;
    await fs.rm(home, { recursive: true, force: true });
    await b.cleanup();
  }
});

test("packages: only registry versions; no git, URL, file or alias dependencies, lockfiles or overrides", async () => {
  const b = await startTestBackend();
  try {
    await b.grant({ "deps-feat": { packages: true } });
    const deploy = (pkg, extra = {}) => b.deploy("deps-feat", {
      "feature.json": JSON.stringify({ id: "deps-feat", routes: [{ method: "GET", path: "/" }], permissions: { capabilities: ["packages"] } }),
      "package.json": JSON.stringify({ name: "deps-feat", version: "1.0.0", private: true, ...pkg }),
      "handler.js": "export default async function (req, res) { return res.json({ ok: true }); }",
      "node_modules/.keep": "", // skips the install: this is about what's accepted
      ...extra,
    });
    for (const spec of ["github:attacker/x", "attacker/x", "git+ssh://git@github.com/a/b.git", "https://evil.example/x.tgz", "file:../x", "link:../x", "npm:other@1", "",
      ".inner", "..", "...", ".x", "x.tgz", "1.2.3.tgz", "../x", "~/x", "next", "beta", "1.2.3.4", "> =1",
      "1.0.0-a.tgz", "1.0.0-a.tar", "1.0.0-x.TGZ", "^1.0.0-pkg.tar", "1.0.0-a.tarxgz", "1.0.0-a.tar-gz"]) {
      const r = await deploy({ dependencies: { x: spec } });
      assert.notEqual(r.status, 200, spec);
      assert.match(JSON.stringify(r.body), /isn't a version from the npm registry/, spec);
    }
    assert.notEqual((await deploy({ optionalDependencies: { x: "github:a/b" } })).status, 200);
    assert.match((await deploy({ overrides: { x: "1.0.0" } })).body.errors.join("\n"), /"overrides" isn't supported/);
    assert.match((await deploy({}, { "package-lock.json": "{}" })).body.errors.join("\n"), /leave out "package-lock.json"/);
    for (const spec of ["1.2.3", "^3.23.0", "~1.0", ">=1 <2", "1.x", "latest", "*", "1.0.0 || 2.0.0", "1.0.0 - 2.0.0", "v1.2.3", "^1.2.3-beta.1", "=1.0.0"]) {
      const r = await deploy({ dependencies: { x: spec } });
      assert.equal(r.status, 200, `${spec}: ${JSON.stringify(r.body)}`);
    }
  } finally {
    await b.cleanup();
  }
});

test("bundles: each file by one plain spelling; two names for one file are refused", async () => {
  const b = await startTestBackend();
  try {
    await b.grant({ "dup-feat": { packages: true } });
    const base = {
      "feature.json": JSON.stringify({ id: "dup-feat", routes: [{ method: "GET", path: "/" }], permissions: { capabilities: ["packages"] } }),
      "package.json": JSON.stringify({ name: "dup-feat", version: "1.0.0", private: true }),
      "handler.js": "export default async function (req, res) { return res.json({ ok: true }); }",
      "node_modules/.keep": "",
    };
    const bad = JSON.stringify({ name: "dup-feat", version: "1.0.0", dependencies: { x: "github:attacker/x" } });
    for (const extra of [{ "./package.json": bad }, { "PACKAGE.JSON": bad }, { "a//b.js": "" }, { "sub/./x.js": "" },
      { "pac\u212Aage.json": bad }, { "pa\u017Fkage.json": bad }, { "caf\u00e9.js": "" }]) {
      const r = await b.deploy("dup-feat", { ...base, ...extra });
      assert.notEqual(r.status, 200, Object.keys(extra)[0]);
      assert.match(r.body.errors.join("\n"), /written plainly|are the same file|only letters, digits/, Object.keys(extra)[0]);
    }
    assert.equal((await b.deploy("dup-feat", base)).status, 200);
  } finally {
    await b.cleanup();
  }
});

test("manifest: folders are written plainly, so the card shows exactly the folder allowed", () => {
  const ok = (p) => validateManifest({ id: "p", routes: [{ method: "GET", path: "/" }], permissions: { capabilities: ["fs_local"], paths: [p] } }).ok;
  assert.equal(ok("/Users/x/Movies"), true);
  for (const p of ["/Users/x/Projects/app/../../..", "/Users/x//Movies", "/Users/x/Movies/", "/Users/x/./Movies", "/Users/x/Mo\u202evies", "/" + "a".repeat(600)]) {
    assert.equal(ok(p), false, p);
  }
});

test("grants: a feature started before its grants arrive waits for them instead of failing", async () => {
  process.env.PATH = `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH || ""}`;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morse-p5-restart-"));
  const nodeName = path.basename(process.execPath);
  const start = async () => {
    const srv = await createServer({ host: "127.0.0.1", port: 0, token: "t-restart", instance: "i", featuresDir: path.join(dir, "features"), dataDir: path.join(dir, "data"), log: () => {} });
    const { port } = await srv.listen();
    return { srv, url: `http://127.0.0.1:${port}`, headers: { authorization: "Bearer t-restart", "content-type": "application/json" } };
  };
  const grant = (b) => fetch(`${b.url}/keys`, { method: "PUT", headers: b.headers, body: JSON.stringify({ features: {}, grants: { late: { commands: [nodeName] } } }) });
  let b = await start();
  try {
    await grant(b);
    const files = {
      "feature.json": JSON.stringify({ id: "late", routes: [{ method: "GET", path: "/" }], permissions: { capabilities: ["host_exec"], commands: [nodeName] } }),
      "handler.js": `export default async function (req, res, ctx) { try { return res.json(await ctx.exec(${JSON.stringify(nodeName)}, ["-e", "console.log('ok')"])); } catch (e) { return res.status(403).json({ error: e.message }); } }`,
    };
    assert.equal((await fetch(`${b.url}/features/late`, { method: "PUT", headers: b.headers, body: JSON.stringify({ files }) })).status, 200);
    await b.srv.close();
    // Restarted: the feature loads from disk before the manager sends grants.
    b = await start();
    const call = fetch(`${b.url}/f/late/`, { headers: b.headers }).then((r) => r.json());
    await new Promise((r) => setTimeout(r, 150));
    await grant(b);
    assert.equal((await call).stdout?.trim(), "ok", "the call waited for the grants");
  } finally {
    await b.srv.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("manifest: at most 32 commands and 32 folders, each shown on the card", () => {
  const many = Array.from({ length: 33 }, (_, i) => `c${i}`);
  const r = validateManifest({ id: "big", routes: [{ method: "GET", path: "/" }], permissions: { capabilities: ["host_exec"], commands: many } });
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => /at most 32/.test(e)));
});

test("exec: a feature's command never sees the backend's token or keys", async () => {
  process.env.PATH = `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH || ""}`;
  const nodeName = path.basename(process.execPath);
  const b = await startTestBackend({ env: { ...process.env, MORSE_BACKEND_TOKEN: "backend-secret", MORSE_SECRET_OPENAI: "sk-x", OPENAI_API_KEY: "sk-y" } });
  try {
    await b.grant({ "env-feat": { commands: [nodeName] } });
    const d = await b.deploy("env-feat", {
      "feature.json": JSON.stringify({ id: "env-feat", routes: [{ method: "GET", path: "/env" }], permissions: { capabilities: ["host_exec"], commands: [nodeName] } }),
      "handler.js": `export default async function (req, res, ctx) {
        return res.json(await ctx.exec(${JSON.stringify(nodeName)}, ["-e", "console.log(JSON.stringify(Object.keys(process.env).filter(k => /TOKEN|SECRET|KEY/.test(k))))"]));
      }`,
    });
    assert.equal(d.status, 200, JSON.stringify(d.body));
    const r = await (await fetch(`${b.baseUrl}/f/env-feat/env`, { headers: b.headers })).json();
    assert.deepEqual(JSON.parse(r.stdout), []);
  } finally { await b.cleanup(); }
});

test("daemons: a helper's command needs the person's OK, like any command", async () => {
  process.env.PATH = `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH || ""}`;
  const nodeName = path.basename(process.execPath);
  const b = await startTestBackend();
  const files = {
    "feature.json": JSON.stringify({
      id: "helper-feat", routes: [{ method: "GET", path: "/up" }, { method: "GET", path: "/down" }],
      permissions: { capabilities: ["daemon"] },
      daemons: [{ name: "worker", command: nodeName, args: ["-e", "setInterval(() => {}, 1000)"] }],
    }),
    "handler.js": `export default async function (req, res, ctx) {
      try {
        if (req.path === "/up") return res.json(await ctx.daemon.ensure("worker"));
        return res.json(await ctx.daemon.stop("worker"));
      } catch (e) { return res.status(403).json({ error: e.message }); }
    }`,
  };
  try {
    const refused = await b.deploy("helper-feat", files);
    assert.notEqual(refused.status, 200);
    assert.match(JSON.stringify(refused.body), new RegExp(`run ${nodeName}`));
    await b.grant({ "helper-feat": { commands: [nodeName] } });
    const d = await b.deploy("helper-feat", files);
    assert.equal(d.status, 200, JSON.stringify(d.body));
    const up = await (await fetch(`${b.baseUrl}/f/helper-feat/up`, { headers: b.headers })).json();
    assert.equal(up.running, true, JSON.stringify(up));
    // Taken away: it can't start again.
    await (await fetch(`${b.baseUrl}/f/helper-feat/down`, { headers: b.headers })).json();
    await b.grant({});
    const again = await (await fetch(`${b.baseUrl}/f/helper-feat/up`, { headers: b.headers })).json();
    assert.match(again.error, /hasn't allowed this feature to run/);
  } finally { await b.cleanup(); }
});

test("docker mode: exec and files go through the host broker, which checks the person's grants itself", async () => {
  process.env.PATH = `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH || ""}`;
  const nodeName = path.basename(process.execPath);
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "morse-p5-broker-")));
  const allowed = path.join(home, "allowed");
  await fs.mkdir(allowed, { recursive: true });
  await fs.writeFile(path.join(allowed, "a.txt"), "from-host");
  let hostGrants = {};
  const broker = await startHostBroker({ grants: async () => hostGrants, featuresDir: path.join(home, "morse", "backend", "features"), morseHome: path.join(home, "morse") });
  await fs.mkdir(path.join(home, "morse", "backend", "features", "brk-feat"), { recursive: true });
  const b = await startTestBackend({ env: { ...process.env, MORSE_HOST_BROKER_URL: broker.url, MORSE_HOST_BROKER_TOKEN: broker.token } });
  try {
    await b.grant({ "brk-feat": { commands: [nodeName], paths: [allowed] } });
    const d = await b.deploy("brk-feat", {
      "feature.json": JSON.stringify({ id: "brk-feat", routes: [{ method: "GET", path: "/run" }, { method: "GET", path: "/read" }], permissions: { capabilities: ["host_exec", "fs_local"], commands: [nodeName], paths: [allowed] } }),
      "handler.js": `export default async function (req, res, ctx) {
        try {
          if (req.path === "/run") return res.json(await ctx.exec(${JSON.stringify(nodeName)}, ["-e", "console.log('via-broker')"]));
          return res.json({ text: await ctx.localFs.read(${JSON.stringify(path.join(allowed, "a.txt"))}) });
        } catch (e) { return res.status(403).json({ error: e.message }); }
      }`,
    });
    assert.equal(d.status, 200, JSON.stringify(d.body));
    // The backend's grants say yes, but the host's don't (yet): the broker refuses.
    const no = await (await fetch(`${b.baseUrl}/f/brk-feat/run`, { headers: b.headers })).json();
    assert.match(no.error, /hasn't allowed this feature to run/);
    hostGrants = { "brk-feat": { commands: [nodeName], paths: [allowed] } };
    const run = await (await fetch(`${b.baseUrl}/f/brk-feat/run`, { headers: b.headers })).json();
    assert.equal(run.stdout.trim(), "via-broker");
    const read = await (await fetch(`${b.baseUrl}/f/brk-feat/read`, { headers: b.headers })).json();
    assert.equal(read.text, "from-host");
  } finally {
    await b.cleanup();
    await broker.close();
    await fs.rm(home, { recursive: true, force: true });
  }
});
