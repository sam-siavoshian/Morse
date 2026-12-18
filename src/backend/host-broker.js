// Authenticated loopback Host Broker for Docker-mode Morse Backend features.
//
// When the Morse Backend runs inside a locked-down Docker container, features
// that declare `host_exec` or `fs_local` can't see this computer's programs
// (ffmpeg, python3, whisper) or folders. This small HTTP server runs on the
// host, bound to 127.0.0.1, with a per-start bearer token, and does those
// operations for the container.
//
// The container is not trusted to say what is allowed: a feature that broke
// out of its sandbox there could send anything. So the broker reads the
// person's grants itself (src/keys grants, a file the container can't reach)
// and checks every request against them: a command the person allowed for
// that feature, found on PATH by its bare name, and files inside folders they
// allowed, never keys, sign-ins or Morse's own folder.

import http from "node:http";
import crypto from "node:crypto";
import path from "node:path";
import { realInside, whichOnPath, runProgram, fileOp, MAX_EXEC_MS } from "../../backend/src/hostops.js";

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MAX_BODY = 8 << 20;
const MAX_BUSY = 8;

function readJson(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > limit) { req.destroy(); reject(Object.assign(new Error("request body too large"), { status: 413 })); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); }
      catch { reject(Object.assign(new Error("request body is not JSON"), { status: 400 })); }
    });
    req.on("error", reject);
  });
}

const fail = (status, message) => Object.assign(new Error(message), { status });
const sameToken = (got, want) => {
  const a = Buffer.from(String(got)), b = Buffer.from(String(want));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

/**
 * grants: async () => { featureId: { commands, paths } }, the person's grants (featureGrants()).
 * featuresDir: the host folder the container's /data/features is; a command runs in its feature's folder there.
 * morseHome: Morse's own folder, never read or written.
 */
export async function startHostBroker({ grants, featuresDir, morseHome, token = crypto.randomBytes(24).toString("hex"), host = "127.0.0.1", port = 0, env = process.env } = {}) {
  if (typeof grants !== "function") throw new Error("startHostBroker needs the person's grants");
  if (!featuresDir || !morseHome) throw new Error("startHostBroker needs featuresDir and morseHome");
  const own = [path.resolve(morseHome)];
  let busy = 0;

  async function handle(body) {
    const { op, feature, args = {} } = body || {};
    if (typeof feature !== "string" || !ID_RE.test(feature)) throw fail(400, "unknown feature");
    if (!args || typeof args !== "object" || Array.isArray(args)) throw fail(400, "args must be an object");
    const g = (await grants())?.[feature] || {};
    const allowedPaths = Array.isArray(g.paths) ? g.paths.filter((p) => typeof p === "string") : [];
    if (op === "exec") {
      const name = String(args.command || "");
      const commands = Array.isArray(g.commands) ? g.commands : [];
      if (!name || /[\\/]/.test(name) || !commands.includes(name)) throw fail(403, `the person hasn't allowed this feature to run ${name || "that"}`);
      const program = await whichOnPath(name, env);
      if (!program) throw fail(404, `command "${name}" isn't installed on this computer`);
      let cwd = path.join(featuresDir, feature);
      if (args.cwd != null) {
        cwd = await realInside(String(args.cwd), allowedPaths, own);
        if (!cwd) throw fail(403, `cwd "${args.cwd}" is outside the folders the person allowed`);
      }
      const argv = Array.isArray(args.args) ? args.args.map(String) : [];
      return runProgram(program, argv, { cwd, timeoutMs: Math.min(MAX_EXEC_MS, Number(args.timeoutMs) || 30_000), env });
    }
    if (op === "fs.read" || op === "fs.write" || op === "fs.list") {
      const target = await realInside(String(args.path || ""), allowedPaths, own);
      if (!target) throw fail(403, `path "${args.path}" is outside the folders the person allowed`);
      return fileOp(op, target, args);
    }
    throw fail(400, `unknown broker op "${op}"`);
  }

  const server = http.createServer(async (req, res) => {
    const send = (status, obj) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
    const auth = String(req.headers.authorization || "");
    if (!auth.startsWith("Bearer ") || !sameToken(auth.slice(7), token)) return send(401, { ok: false, error: "unauthorized" });
    if (req.method !== "POST" || req.url !== "/op") return send(404, { ok: false, error: "not found" });
    if (busy >= MAX_BUSY) return send(429, { ok: false, error: "the host broker is busy, try again" });
    busy++;
    try {
      send(200, { ok: true, result: await handle(await readJson(req)) });
    } catch (e) {
      send(e.status || 500, { ok: false, error: e.message || String(e) });
    } finally { busy--; }
  });
  server.requestTimeout = MAX_EXEC_MS + 15_000;

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const addr = server.address();
  return {
    port: addr.port,
    token,
    url: `http://127.0.0.1:${addr.port}`,
    dockerUrl: `http://host.docker.internal:${addr.port}`,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

export default { startHostBroker };
