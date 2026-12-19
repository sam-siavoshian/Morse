// Shared setup for backend tests: a server started in-process on a temp
// folder, a tiny authenticated client, and bundle helpers. No Docker, no network.
import { tempDir } from "../helpers/home.js";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";
import crypto from "node:crypto";
import { createServer } from "../../backend/src/server.js";

export const EXAMPLES = fileURLToPath(new URL("../../backend/examples", import.meta.url));

// A fake transcriber that proves it got the posted bytes: the audio is read
// as text, "|" separates lines, each line lasts one second.
export const echoTranscriber = async (buf) => {
  const lines = buf.toString("utf8").split("|").filter(Boolean);
  return { text: lines.join(" "), language: "en", duration: lines.length, segments: lines.map((text, i) => ({ start: i, end: i + 1, text })) };
};

export async function startServer({ root = tempDir("morse-be-"), token = crypto.randomBytes(16).toString("hex"), transcribeCfg, secrets, env, jobRetryBaseMs = 50, restartBackoffMs, lookup } = {}) {
  const app = await createServer({
    token, host: "127.0.0.1", port: 0,
    featuresDir: path.join(root, "features"), dataDir: path.join(root, "data"),
    secrets: secrets || {}, transcribeCfg: transcribeCfg || { provider: "fake", fake: echoTranscriber },
    env: env || process.env, log: () => {}, jobRetryBaseMs, restartBackoffMs, lookup,
  });
  const addr = await app.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  const call = (p, init = {}) => fetch(`${base}${p}`, { ...init, headers: { authorization: `Bearer ${token}`, ...(init.headers || {}) } });
  const json = async (p, init) => (await call(p, init)).json();
  const deploy = (id, b) => json(`/features/${id}`, { method: "PUT", body: JSON.stringify(b) });
  // What the person allowed each feature (hosts, commands, paths, packages): the manager sends it with the keys.
  const grant = (grants) => json("/keys", { method: "PUT", body: JSON.stringify({ features: {}, grants }) });
  return { app, base, token, call, json, deploy, grant, port: addr.port, root };
}

// A bundle from inline source.
export function bundle(id, manifest, handler, extra = {}) {
  return { files: { "feature.json": JSON.stringify({ id, ...manifest }), "handler.js": handler, ...extra } };
}
export const route = (method, p, handler) => ({ method, path: p, handler });

// A feature folder as a bundle (the shape the manager sends).
export async function bundleDir(dir) {
  const files = {};
  const walk = async (rel) => {
    for (const e of await fs.readdir(path.join(dir, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(r); else files[r] = await fs.readFile(path.join(dir, r), "utf8");
    }
  };
  await walk("");
  return { files };
}

// Raw HTTP/1.1, so a test controls Host/Origin exactly. -> { status, headers, body }
export function raw(port, requestLines, body = "") {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, "127.0.0.1", () => s.write(`${requestLines.join("\r\n")}\r\nConnection: close\r\n\r\n${body}`));
    let b = "";
    s.on("data", (d) => (b += d));
    s.on("error", reject);
    s.on("end", () => {
      const [head, ...rest] = b.split("\r\n\r\n");
      const [statusLine, ...hl] = head.split("\r\n");
      const headers = Object.fromEntries(hl.map((l) => [l.slice(0, l.indexOf(":")).toLowerCase(), l.slice(l.indexOf(":") + 1).trim()]));
      resolve({ status: Number(statusLine.split(" ")[1]), headers, body: rest.join("\r\n\r\n") });
    });
  });
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function until(fn, { timeoutMs = 5000, everyMs = 25 } = {}) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("condition not met in time");
    await sleep(everyMs);
  }
}
