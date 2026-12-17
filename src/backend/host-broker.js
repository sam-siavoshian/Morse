// Authenticated loopback Host Broker for Docker-mode Morse Backend features.
//
// When Morse Backend runs inside a locked-down Alpine Docker container, features
// that declare `host_exec` or `fs_local` cannot see macOS/Windows/Linux host
// binaries (ffmpeg, python3, osascript, whisper) or host folders. This small
// HTTP server runs on the host machine bound strictly to 127.0.0.1 with an
// ephemeral per-session bearer token, and executes ONLY manifest-validated
// commands and path-confined file operations forwarded from the backend.

import http from "node:http";
import crypto from "node:crypto";
import path from "node:path";
import { promises as fs } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

function readJson(req, limit = 8 << 20) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > limit) { req.destroy(); reject(new Error("request body too large")); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); }
      catch (e) { reject(e); }
    });
    req.on("error", reject);
  });
}

function insideRoots(target, roots) {
  const abs = path.resolve(String(target || ""));
  return (Array.isArray(roots) ? roots : []).some((r) => {
    const root = path.resolve(String(r || ""));
    return abs === root || abs.startsWith(root + path.sep);
  });
}

export async function startHostBroker({ token = crypto.randomBytes(24).toString("hex"), host = "127.0.0.1", port = 0 } = {}) {
  const server = http.createServer(async (req, res) => {
    const auth = String(req.headers.authorization || "");
    if (auth !== `Bearer ${token}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (req.method !== "POST" || req.url !== "/op") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }
    try {
      const body = await readJson(req);
      const { op, args = {}, permissions = {} } = body || {};
      let result;
      if (op === "exec") {
        const allowed = Array.isArray(permissions.commands) ? permissions.commands : [];
        const cmd = String(args.command || "");
        const base = path.basename(cmd);
        if (!base || (!allowed.includes("*") && !allowed.includes(base))) {
          throw Object.assign(new Error(`command "${cmd}" is not allowed by permissions.commands`), { status: 403 });
        }
        const timeout = Math.min(120_000, Math.max(100, Number(args.opts?.timeoutMs) || 30_000));
        try {
          const r = await execFileAsync(cmd, Array.isArray(args.args) ? args.args.map(String) : [], {
            timeout,
            maxBuffer: 8 << 20,
            windowsHide: true,
            ...(args.opts?.cwd ? { cwd: String(args.opts.cwd) } : {}),
          });
          result = { ok: true, code: 0, stdout: r.stdout || "", stderr: r.stderr || "" };
        } catch (e) {
          result = { ok: false, code: typeof e.code === "number" ? e.code : 1, stdout: e.stdout || "", stderr: e.stderr || e.message || "" };
        }
      } else if (op === "fs.read" || op === "fs.write" || op === "fs.list") {
        const roots = Array.isArray(permissions.paths) ? permissions.paths : [];
        const target = path.resolve(String(args.path || ""));
        if (!insideRoots(target, roots)) {
          throw Object.assign(new Error(`path "${target}" is outside permissions.paths`), { status: 403 });
        }
        if (op === "fs.read") {
          const buf = await fs.readFile(target);
          result = args.encoding === "base64" ? buf.toString("base64") : buf.toString("utf8");
        } else if (op === "fs.write") {
          const buf = args.encoding === "base64" ? Buffer.from(String(args.data || ""), "base64") : Buffer.from(String(args.data || ""), "utf8");
          await fs.mkdir(path.dirname(target), { recursive: true });
          await fs.writeFile(target, buf);
          result = true;
        } else {
          const entries = await fs.readdir(target, { withFileTypes: true });
          result = JSON.stringify(entries.map((e) => ({ name: e.name, dir: e.isDirectory() })));
        }
      } else {
        throw Object.assign(new Error(`unknown broker op "${op}"`), { status: 400 });
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, result }));
    } catch (e) {
      res.writeHead(e.status || 500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: e.message || String(e) }));
    }
  });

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
