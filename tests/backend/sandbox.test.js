// What a feature's own code can reach. A feature is written by an agent that
// reads untrusted app text, so its handler must not get around its
// feature.json: no files, processes or network except through ctx.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { startServer, bundle, route } from "./helpers.js";

let S;
before(async () => { S = await startServer(); });
after(async () => { await S.app.close(); });

const probe = (body) => `export async function go(q, r, ctx) { try { const v = await (async () => { ${body} })(); r.json({ ok: true, v: String(v).slice(0, 200) }); } catch (e) { r.json({ ok: false, err: String(e?.message || e) }); } }`;

async function tryIt(id, body, manifest = {}) {
  const out = await S.deploy(id, bundle(id, { routes: [route("GET", "/go", "go")], ...manifest }, probe(body)));
  assert.equal(out.ok, true, JSON.stringify(out));
  return S.json(`/f/${id}/go`);
}

test("a feature can't read files, start programs or open sockets through Node's modules", async () => {
  const secret = path.join(S.root, "data", "server.sqlite");
  await fs.access(secret);
  for (const [id, body] of [
    ["fs1", `const fs = await import("node:fs"); return fs.readFileSync(${JSON.stringify(secret)}, "utf8");`],
    ["fs2", `const fs = await import("fs/promises"); return fs.readFile(${JSON.stringify(secret)});`],
    ["cp", `const cp = await import("node:child_process"); return cp.execSync("echo hi");`],
    ["net", `const net = await import("node:net"); return net.connect(${S.port}, "127.0.0.1");`],
    ["http", `const h = await import("node:http"); return h.get("http://127.0.0.1:${S.port}/health");`],
    ["wt", `const w = await import("node:worker_threads"); return new w.Worker("1", { eval: true });`],
    ["mod", `const m = await import("node:module"); return m.createRequire(import.meta.url)("fs").readFileSync("/etc/hostname");`],
    ["sql", `const s = await import("node:sqlite"); return new s.DatabaseSync(${JSON.stringify(secret)}).prepare("select 1").get();`],
    ["gbm", `return process.getBuiltinModule("node:fs").readFileSync(${JSON.stringify(secret)});`],
    ["bind", `return process.binding("fs");`],
    ["kill", `return process.kill(process.ppid ?? 1, 0);`],
    ["data", `const m = await import("data:text/javascript,export default 1"); return m.default;`],
    ["up", `const m = await import("../../../../../../../../etc/hostname"); return m;`],
    ["up-missing", `const m = await import("../../../../../../../../morse-no-such-file.js"); return m;`],
  ]) {
    const out = await tryIt(id, body);
    assert.equal(out.ok, false, `${id} should be refused, got ${JSON.stringify(out)}`);
    assert.match(out.err, /can't use|can.t use/, `${id}: ${out.err}`);
  }
});

test("a feature can't use the global fetch or WebSocket to reach hosts it didn't declare", async () => {
  const a = await tryIt("gfetch", `const r = await fetch("http://127.0.0.1:${S.port}/health"); return r.status;`);
  assert.equal(a.ok, false);
  assert.match(a.err, /ctx\.fetch/);
  const b = await tryIt("gws", `return new WebSocket("ws://127.0.0.1:1/");`);
  assert.equal(b.ok, false);
});

test("pure built-ins and the feature's own files still load", async () => {
  const id = "pure";
  const handler = `import crypto from "node:crypto"; import { join } from "path"; import { helper } from "./lib/helper.js";
export function go(q, r) { r.json({ h: crypto.createHash("sha256").update("x").digest("hex").slice(0, 8), p: join("a", "b"), x: helper(), u: new URL("https://a.example/b").host }); }`;
  const out = await S.deploy(id, bundle(id, { routes: [route("GET", "/go", "go")] }, handler, { "lib/helper.js": "export const helper = () => 42;" }));
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.deepEqual(await S.json(`/f/${id}/go`), { h: "2d711642", p: path.join("a", "b"), x: 42, u: "a.example" });
});

test("a handler that imports a refused module at the top fails to deploy and says why", async () => {
  const out = await S.deploy("topfs", bundle("topfs", { routes: [route("GET", "/go", "go")] }, `import fs from "node:fs"; export function go(q, r) { r.json(fs.readdirSync("/")); }`));
  assert.equal(out.ok, false);
  assert.match(out.errors.join(" "), /can't use "node:fs"/);
});

test("ctx.fetch: a declared name that resolves to this computer or its network is refused; declared addresses work", async () => {
  const http = await import("node:http");
  const up = http.createServer((q, r) => r.end("LOCAL"));
  await new Promise((res) => up.listen(0, "127.0.0.1", res));
  const port = up.address().port;
  const names = { "rebind.example": "127.0.0.1", "lan.example": "192.168.1.20", "meta.example": "169.254.169.254" };
  const T = await startServer({ lookup: async (h) => (names[h] ? [{ address: names[h], family: 4 }] : [{ address: "93.184.215.14", family: 4 }]) });
  try {
    const src = "export async function go(q,r,c){ try{ const x = await c.fetch(q.query.u); r.json({ ok:true, body: await x.text() }); }catch(e){ r.json({ ok:false, err:e.message }); } }";
    const hosts = [`rebind.example:${port}`, "lan.example", "meta.example", `127.0.0.1:${port}`, "169.254.169.254"];
    await T.grant({ ssrf: { hosts } });
    assert.equal((await T.deploy("ssrf", bundle("ssrf", { routes: [route("GET", "/go", "go")], permissions: { hosts } }, src))).ok, true);
    const go = (u) => T.json(`/f/ssrf/go?u=${encodeURIComponent(u)}`);
    assert.match((await go(`http://rebind.example:${port}/`)).err, /resolves to 127\.0\.0\.1/);
    assert.match((await go("http://lan.example/")).err, /resolves to 192\.168\.1\.20/);
    assert.match((await go("http://meta.example/")).err, /resolves to 169\.254/);
    assert.match((await go("http://169.254.169.254/latest/meta-data")).err, /can't be reached/);
    assert.deepEqual(await go(`http://127.0.0.1:${port}/`), { ok: true, body: "LOCAL" });
  } finally { up.close(); await T.app.close(); }
});

// On macOS the temp folder /var is a link to /private/var, and Node resolves
// imports through links: a feature kept under a linked folder still loads its
// own files, and is still refused what is outside.
test("a feature under a linked folder loads its own files and is still refused the rest", { skip: process.platform === "win32" && "folder links need extra rights on Windows" }, async () => {
  const real = await fs.mkdtemp(path.join(S.root, "..", "morse-be-real-"));
  const linked = `${real}-link`;
  await fs.symlink(real, linked);
  const T = await startServer({ root: linked });
  try {
    const handler = `import { two } from "./lib.js";
      export const go = (q, r) => r.json({ two });
      export async function fs(q, r) { try { await import("node:fs"); r.json({ ok: true }); } catch (e) { r.json({ ok: false, err: e.message }); } }`;
    const out = await T.deploy("ln", bundle("ln", { routes: [route("GET", "/go", "go"), route("GET", "/fs", "fs")] }, handler, { "lib.js": "export const two = 2;" }));
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.deepEqual(await T.json("/f/ln/go"), { two: 2 });
    assert.match((await T.json("/f/ln/fs")).err, /can't use "node:fs"/);
  } finally {
    await T.app.close();
    await fs.rm(linked, { force: true });
    await fs.rm(real, { recursive: true, force: true });
  }
});
