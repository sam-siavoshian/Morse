// Docker mode, end to end through the manager: build, run, deploy a feature
// with a database and a job, check what the container can and cannot touch,
// and that state survives a container replacement. Skipped (with the reason)
// when no Docker daemon answers.
import { home } from "../helpers/home.js";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";
import { EXAMPLES, until } from "./helpers.js";

const mgr = await import("../../src/backend/index.js");
const docker = (...args) => new Promise((res, rej) => execFile("docker", args, (e, so, se) => (e ? rej(new Error(se || e.message)) : res(so.trim()))));
const available = await mgr.dockerAvailable();
after(async () => { await mgr.stop().catch(() => {}); });

// What code in the container can touch, run as the server's own user. A
// feature can't run this itself: the sandbox refuses node:fs in every mode.
const PROBE = `const fs = require("node:fs");
  const attempt = (fn) => { try { fn(); return "allowed"; } catch (e) { return e.code; } };
  console.log(JSON.stringify({
    writeApp: attempt(() => fs.writeFileSync("/app/x", "x")),
    writeRoot: attempt(() => fs.writeFileSync("/x", "x")),
    readToken: attempt(() => fs.readFileSync("/data/token")),
    writeTmp: attempt(() => fs.writeFileSync("/tmp/x", "x")),
  }));`;
const FS_FEATURE = {
  "feature.json": JSON.stringify({ id: "probe", routes: [{ method: "GET", path: "/try", handler: "t" }] }),
  "handler.js": `import fs from "node:fs";
    export const t = (q, r) => r.json({ read: fs.readFileSync("/data/token", "utf8") });`,
};

test("docker mode: build, run, deploy, persist", { skip: available ? false : "no Docker daemon answers `docker info`", timeout: 600_000 }, async () => {
  const a = await mgr.ensureRunning({ mode: "docker", timeoutMs: 60_000 });
  assert.equal(a.mode, "docker");
  const st = await mgr.status();
  assert.equal(st.running, true);
  assert.equal(st.health.pid, 1, "the server is PID 1 in the container");

  const name = (await docker("ps", "--filter", "label=morse.backend=1", "--format", "{{.Names}}")).split("\n").find((n) => n.startsWith("morse-backend-"));
  const info = JSON.parse(await docker("inspect", name))[0];
  assert.equal(info.HostConfig.ReadonlyRootfs, true);
  assert.deepEqual(info.HostConfig.CapDrop, ["ALL"]);
  assert.deepEqual(info.HostConfig.PortBindings["8787/tcp"].map((b) => b.HostIp), ["127.0.0.1"], "published on loopback only");
  assert.equal(info.Config.User, process.platform === "linux" ? `${process.getuid()}:${process.getgid()}` : "node");
  assert.equal([...info.Args, ...info.Config.Cmd].some((x) => x.includes(a.token)), false, "token not on a command line");
  assert.deepEqual(info.Mounts.filter((m) => m.Type === "bind").map((m) => m.Destination).sort(), ["/data/features", "/data/state"], "only features and data are mounted from the host, not the token");

  // A full-stack feature works in the container: database, job, push.
  assert.equal((await mgr.deployFeature(path.join(EXAMPLES, "send-later"))).ok, true);
  const q = await mgr.call("send-later", "/messages", { method: "POST", body: { conversation: "c", text: "from docker", sendAt: Date.now() + 300 } });
  assert.equal(q.status, 201, JSON.stringify(q.body));
  await until(async () => (await mgr.call("send-later", "/due")).body.messages.length === 1, { timeoutMs: 10_000 });
  const ev = await mgr.call("send-later", "/_morse/events?since=0&channel=due");
  assert.equal(ev.body.events[0].data.text, "from docker");
  const dbFile = path.join(home, "backend", "data", "db", "send-later.sqlite");
  assert.equal(statSync(dbFile).uid, process.getuid(), "written on the host as the host user");

  // What feature code can touch inside the container.
  await assert.rejects(mgr.deployFeature({ files: FS_FEATURE }), /can't use "node:fs"/, "the sandbox holds in the container too");
  const p = JSON.parse(await docker("exec", name, "node", "-e", PROBE));
  assert.equal(p.writeApp, "EROFS");
  assert.equal(p.writeRoot, "EROFS");
  assert.equal(p.readToken, "ENOENT");
  assert.equal(p.writeTmp, "allowed");

  // Replace the container: features and data are still there.
  await mgr.stop();
  assert.equal((await docker("ps", "-a", "--filter", `name=^${name}$`, "--format", "{{.Names}}")), "", "container removed");
  await mgr.ensureRunning({ mode: "docker", timeoutMs: 60_000 });
  const list = await mgr.call("send-later", "/messages");
  assert.equal(list.body.messages[0].text, "from docker");
  assert.equal(list.body.messages[0].status, "due");
});
