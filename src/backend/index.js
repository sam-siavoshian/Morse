// Manager + client for the Morse Backend, used by the service and by the
// agent's `backend_*` tools. It starts the backend (Docker when available and
// enabled, else a plain child process — same server, same API), stores the
// token 0600, waits for health, and offers deploy / remove / list / call /
// logs against it.
//
// Exports (all async unless noted):
//   ensureRunning(opts?) -> { url, token, port, mode, pid }
//   status()             -> { running, mode, url, port, pid, health }
//   stop()               -> { stopped }
//   deployFeature(dirOrBundle, opts?) -> { ok, feature?, permissions, errors? }
//   removeFeature(id)    -> { ok }
//   listFeatures()       -> [ feature, ... ]
//   call(featureId, path, init?) -> Response (fetch)
//   logs(featureId)      -> [ { t, level, text }, ... ]
//   url()   (sync)       -> string | null
//   token() (sync)       -> string | null

import { spawn, execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import net from "node:net";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { paths } from "../shared/paths.js";

const PKG_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SERVER_ENTRY = path.join(PKG_ROOT, "backend", "server.js");
const DOCKERFILE = path.join(PKG_ROOT, "backend", "Dockerfile");
const CONTAINER = "morse-backend";

// Resolved at call time, not import time, so a caller (or a test) that sets
// MORSE_BACKEND_IMAGE after this module loads is still honoured.
function imageName() { return process.env.MORSE_BACKEND_IMAGE || "morse-backend:local"; }

// Build the image if it isn't present. The Dockerfile copies both `backend/`
// and `src/shared/`, so the build context is the package root, not backend/.
// Skipped when the caller pinned a prebuilt image via MORSE_BACKEND_IMAGE.
async function ensureImage() {
  if (process.env.MORSE_BACKEND_IMAGE) return;
  const image = imageName();
  const have = await execP("docker", ["image", "inspect", image]).then(() => true, () => false);
  if (have) return;
  await execP("docker", ["build", "-f", DOCKERFILE, "-t", image, PKG_ROOT]);
}

let state = null; // { mode, url, port, token, pid, container? }

export function url() { return state?.url || null; }
export function token() { return state?.token || null; }

// ---- token ----------------------------------------------------------------

async function ensureToken() {
  const file = path.join(paths.backend, "token");
  try { const t = (await fs.readFile(file, "utf8")).trim(); if (t) return t; } catch {}
  const t = crypto.randomBytes(32).toString("hex");
  await fs.mkdir(paths.backend, { recursive: true });
  await fs.writeFile(file, t, { mode: 0o600 });
  await fs.chmod(file, 0o600).catch(() => {});
  return t;
}

// ---- docker probe ---------------------------------------------------------

export function dockerAvailable() {
  return new Promise((resolve) => {
    const p = execFile("docker", ["info"], { timeout: 4000 }, (err) => resolve(!err));
    p.on("error", () => resolve(false));
  });
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
}

// ---- lifecycle ------------------------------------------------------------

export async function ensureRunning(opts = {}) {
  // Reuse a healthy instance (idempotent) — this manager's, or one recorded on disk.
  if (state && (await ping(state))) return publicState();
  const saved = await readState();
  if (saved && (await ping(saved))) { state = saved; return publicState(); }

  const tok = await ensureToken();
  await fs.mkdir(paths.backendFeatures, { recursive: true });
  const dataDir = path.join(paths.backend, "data");
  await fs.mkdir(dataDir, { recursive: true });

  const useDocker = opts.docker !== false && opts.mode !== "process" && (opts.mode === "docker" || (await dockerAvailable()));
  state = useDocker
    ? await startDocker(tok, dataDir, opts)
    : await startProcess(tok, dataDir, opts);
  await writeState(state);
  await waitHealthy(state, opts.timeoutMs || 15000);
  return publicState();
}

async function startProcess(tok, dataDir, opts) {
  const env = {
    ...process.env,
    MORSE_BACKEND_TOKEN: tok,
    MORSE_BACKEND_HOST: "127.0.0.1",
    MORSE_BACKEND_PORT: String(opts.port || 0), // 0 → OS picks; we read the announced port
    MORSE_BACKEND_FEATURES: paths.backendFeatures,
    MORSE_BACKEND_DATA: dataDir,
    // Let the server's ctx.fetch honour a dev proxy if one is configured.
    NODE_USE_ENV_PROXY: process.env.NODE_USE_ENV_PROXY || (process.env.HTTPS_PROXY ? "1" : "0"),
  };
  const child = spawn(process.execPath, [SERVER_ENTRY], { env, stdio: ["ignore", "pipe", "pipe"], detached: !!opts.detached });
  const announce = await readAnnounce(child);
  if (opts.detached) child.unref();
  child.stderr.on("data", () => {}); // drain
  return { mode: "process", url: `http://127.0.0.1:${announce.port}`, port: announce.port, token: tok, pid: child.pid, _child: opts.detached ? null : child };
}

async function startDocker(tok, dataDir, opts) {
  const port = opts.port || (await freePort());
  await ensureImage();
  // The bind-mounted /data is owned by the host user, so the container must run
  // as that user to create features/ and state/ inside it (the image's `node`
  // user, uid 1000, would hit EACCES on a read-only rootfs with this mount).
  // Pre-create the subdirs host-side so a first run has them.
  await fs.mkdir(path.join(paths.backend, "features"), { recursive: true });
  await fs.mkdir(path.join(paths.backend, "state"), { recursive: true });
  const asUser = process.platform !== "win32" && typeof process.getuid === "function"
    ? ["--user", `${process.getuid()}:${process.getgid()}`] : [];
  // Remove any stale container, then run detached with the volume mounted.
  await execP("docker", ["rm", "-f", CONTAINER]).catch(() => {});
  await execP("docker", [
    "run", "-d", "--name", CONTAINER,
    ...asUser,
    "--read-only", "--tmpfs", "/tmp",
    "-p", `127.0.0.1:${port}:8787`,
    "-e", `MORSE_BACKEND_TOKEN=${tok}`,
    "-e", "MORSE_BACKEND_HOST=0.0.0.0",
    "-e", "MORSE_BACKEND_PORT=8787",
    "-e", "MORSE_BACKEND_FEATURES=/data/features",
    "-e", "MORSE_BACKEND_DATA=/data/state",
    "-v", `${paths.backend}:/data`,
    imageName(),
  ]);
  return { mode: "docker", url: `http://127.0.0.1:${port}`, port, token: tok, container: CONTAINER, pid: null };
}

export async function status() {
  const s = state || (await readState());
  if (!s) return { running: false, mode: null, url: null, port: null, pid: null, health: null };
  const health = await getHealth(s);
  return { running: !!health, mode: s.mode, url: s.url, port: s.port, pid: s.pid || null, health };
}

export async function stop() {
  const s = state || (await readState());
  if (!s) return { stopped: false };
  if (s.mode === "docker") await execP("docker", ["rm", "-f", s.container || CONTAINER]).catch(() => {});
  else if (s._child) { try { s._child.kill("SIGTERM"); } catch {} }
  else if (s.pid) { try { process.kill(s.pid, "SIGTERM"); } catch {} }
  await clearState();
  state = null;
  return { stopped: true };
}

// ---- features -------------------------------------------------------------

export async function deployFeature(dirOrBundle, opts = {}) {
  await ensureRunning(opts);
  const { id, bundle } = await toBundle(dirOrBundle);
  // Validate + collect the permission requests (for the UI) first.
  const pre = await api(`/features/${id}?dryRun=1`, { method: "PUT", body: JSON.stringify(bundle) });
  const preJson = await pre.json().catch(() => ({}));
  if (!preJson.ok) return { ok: false, id, errors: preJson.errors || ["invalid manifest"], permissions: preJson.permissions || null };
  if (opts.dryRun) return { ok: true, id, permissions: preJson.permissions, applied: false };

  const res = await api(`/features/${id}`, { method: "PUT", body: JSON.stringify(bundle) });
  const out = await res.json().catch(() => ({}));
  return { ok: !!out.ok, id, feature: out.feature || null, permissions: out.permissions || preJson.permissions, errors: out.errors || null };
}

export async function removeFeature(id) {
  await ensureRunning();
  const res = await api(`/features/${encodeURIComponent(id)}`, { method: "DELETE" });
  const out = await res.json().catch(() => ({}));
  return { ok: !!out.ok, id };
}

export async function listFeatures() {
  await ensureRunning();
  const res = await api("/features");
  const out = await res.json().catch(() => ({ features: [] }));
  return out.features || [];
}

export async function logs(featureId) {
  await ensureRunning();
  const res = await api(`/features/${encodeURIComponent(featureId)}/logs`);
  if (res.status === 404) return null;
  const out = await res.json().catch(() => ({ logs: [] }));
  return out.logs || [];
}

// Call a feature's handler. `path` is the feature-relative path, e.g. "/transcribe?track=x".
export async function call(featureId, path_ = "/", init = {}) {
  await ensureRunning();
  const p = path_.startsWith("/") ? path_ : "/" + path_;
  return api(`/f/${encodeURIComponent(featureId)}${p}`, init);
}

// ---- internals ------------------------------------------------------------

function api(p, init = {}) {
  return fetch(`${state.url}${p}`, { ...init, headers: { authorization: `Bearer ${state.token}`, ...(init.headers || {}) } });
}
async function getHealth(s) {
  try {
    const r = await fetch(`${s.url}/health`, { headers: { authorization: `Bearer ${s.token}` }, signal: AbortSignal.timeout(2000) });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}
const ping = async (s) => !!(await getHealth(s));
async function waitHealthy(s, timeoutMs) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (await ping(s)) return;
    if (Date.now() > end) throw new Error("Morse Backend did not become healthy in time");
    await new Promise((r) => setTimeout(r, 100));
  }
}

function readAnnounce(child) {
  return new Promise((resolve, reject) => {
    let buf = "";
    const to = setTimeout(() => reject(new Error("backend did not announce its port")), 10000);
    child.stdout.on("data", (d) => {
      buf += d;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      try { const j = JSON.parse(buf.slice(0, nl)); if (j.morseBackend) { clearTimeout(to); resolve(j); } }
      catch { clearTimeout(to); reject(new Error("bad announce line: " + buf.slice(0, nl))); }
    });
    child.once("exit", (c) => { clearTimeout(to); reject(new Error(`backend exited before announcing (code ${c})`)); });
  });
}

// Accept a directory path, or a bundle { id, files } / { files }, or { id, path }.
async function toBundle(dirOrBundle) {
  if (typeof dirOrBundle === "string") {
    const dir = dirOrBundle;
    const manifest = JSON.parse(await fs.readFile(path.join(dir, "feature.json"), "utf8"));
    const files = await readDirFiles(dir);
    return { id: manifest.id, bundle: { files } };
  }
  if (dirOrBundle && dirOrBundle.files) {
    const manifest = JSON.parse(dirOrBundle.files["feature.json"]);
    return { id: dirOrBundle.id || manifest.id, bundle: { files: dirOrBundle.files } };
  }
  if (dirOrBundle && dirOrBundle.path) return { id: dirOrBundle.id, bundle: { path: dirOrBundle.path } };
  throw new Error("deployFeature expects a directory path, { files }, or { path }");
}
async function readDirFiles(dir, rel = "", out = {}) {
  for (const e of await fs.readdir(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel ? path.join(rel, e.name) : e.name;
    if (e.isDirectory()) await readDirFiles(dir, r, out);
    else {
      const buf = await fs.readFile(path.join(dir, r));
      // Text files inline as-is; anything else base64 (prefixed) so the server can tell.
      out[r.split(path.sep).join("/")] = isTextFile(r) ? buf.toString("utf8") : "base64:" + buf.toString("base64");
    }
  }
  return out;
}
function isTextFile(name) { return /\.(json|js|mjs|cjs|txt|md|css|html|svg)$/i.test(name); }

// Persisted so a fresh manager can reconnect to a running backend.
const STATE_FILE = () => path.join(paths.backend, "manager.json");
async function writeState(s) {
  const { _child, ...persist } = s;
  await fs.mkdir(paths.backend, { recursive: true });
  await fs.writeFile(STATE_FILE(), JSON.stringify(persist), { mode: 0o600 });
}
async function readState() { try { return JSON.parse(await fs.readFile(STATE_FILE(), "utf8")); } catch { return null; } }
async function clearState() { try { await fs.unlink(STATE_FILE()); } catch {} }
function publicState() { return { url: state.url, token: state.token, port: state.port, mode: state.mode, pid: state.pid || null }; }
function execP(cmd, args) { return new Promise((resolve, reject) => execFile(cmd, args, (err, so) => (err ? reject(err) : resolve(so)))); }
