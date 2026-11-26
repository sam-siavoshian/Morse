// Shared setup for backend tests: a server started in-process with a chosen
// transcribe config, plus a tiny authenticated client. No Docker, no network.
import { tempDir } from "../helpers/home.js";
import path from "node:path";
import crypto from "node:crypto";
import { createServer } from "../../backend/src/server.js";

export async function startServer({ transcribeCfg, secrets } = {}) {
  const root = tempDir("morse-be-");
  const token = crypto.randomBytes(16).toString("hex");
  const app = await createServer({
    token, host: "127.0.0.1", port: 0,
    featuresDir: path.join(root, "features"),
    dataDir: path.join(root, "data"),
    secrets: secrets || {},
    transcribeCfg: transcribeCfg || {},
    env: process.env,
    log: () => {},
  });
  const addr = await app.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  const call = (p, init = {}) => fetch(`${base}${p}`, { ...init, headers: { authorization: `Bearer ${token}`, ...(init.headers || {}) } });
  return { app, base, token, call, port: addr.port, root };
}

export const EXAMPLES = path.resolve(new URL("../../backend/examples", import.meta.url).pathname);

// A deploy bundle from inline source.
export function bundle(id, manifest, handler) {
  return { files: { "feature.json": JSON.stringify({ id, routes: [], ...manifest }), "handler.js": handler } };
}
