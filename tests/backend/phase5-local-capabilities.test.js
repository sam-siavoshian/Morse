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
});

test("host_exec and fs_local enforce manifest capabilities & bounds while default sandbox stays locked", async () => {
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
        routes: [{ method: "GET", path: "/ver" }, { method: "GET", path: "/denied-cmd" }, { method: "POST", path: "/rw" }, { method: "GET", path: "/escape" }],
        permissions: {
          capabilities: ["host_exec", "fs_local"],
          commands: [path.basename(process.execPath)],
          paths: [allowedDir],
        },
      }),
      "handler.js": `export default async function (req, res, ctx) {
        try {
          if (req.path === "/ver") return res.json(await ctx.exec(${JSON.stringify(process.execPath)}, ["-e", "console.log('hi-from-exec')"]));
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

    const wsUrl = b.baseUrl.replace(/^http/, "ws") + `/f/rt-feat/_morse/ws?token=${encodeURIComponent(b.token)}`;
    const ws = new WebSocket(wsUrl);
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
