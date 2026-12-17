import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { createServer } from "../../backend/src/server.js";
import { validateManifest } from "../../backend/src/manifest.js";

async function startTestBackend() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morse-p5-backend-"));
  const token = "test-token-phase5";
  const srv = await createServer({
    host: "127.0.0.1",
    port: 0,
    token,
    instance: "test-inst",
    featuresDir: path.join(dir, "features"),
    dataDir: path.join(dir, "data"),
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

    // 2. Feature declaring host_exec + fs_local runs allowed binary and reads/writes inside allowedDir only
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

test("packages: a feature's npm install runs no install scripts", async () => {
  const b = await startTestBackend();
  try {
    const d = await b.deploy("pkg-feat", {
      "feature.json": JSON.stringify({ id: "pkg-feat", routes: [{ method: "GET", path: "/" }], permissions: { capabilities: ["packages"] } }),
      "package.json": JSON.stringify({ name: "pkg-feat", version: "1.0.0", private: true,
        scripts: { preinstall: "node -e \"require('fs').writeFileSync('PWNED-pre','')\"", postinstall: "node -e \"require('fs').writeFileSync('PWNED-post','')\"" } }),
      "handler.js": "export default async function (req, res) { return res.json({ ok: true }); }",
    });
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
