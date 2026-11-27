// Manager + client for the Morse Backend, used by the service and by the
// agent's backend_* tools. It starts the backend (Docker when available, else
// a child process running the same server), keeps the token 0600, waits for
// health, and deploys, removes, lists, calls and reads logs of features.
//
// Exports (async unless noted):
//   ensureRunning(opts?)  -> { url, token, port, mode, pid }
//       opts.mode "docker" | "process" (default: settings.backendMode, then auto)
//   status()              -> { running, mode, url, port, pid, health }
//   stop()                -> { stopped }
//   deployFeature(x, opts?) -> { ok:true, id, feature, permissions }   throws on failure
//       x: a feature folder path | a deployed feature id | { files, id? }; opts.dryRun validates only
//   removeFeature(id)     -> { ok, id }
//   listFeatures()        -> [feature]
//   call(feature, path, init?) | call({ feature, path, method, body, headers })
//                         -> { ok, status, headers, body }  (body: JSON value or text, bounded)
//   logs(feature | { feature, limit }) -> [{ t, level, text }] | null
//   url(), token()        (sync) the running instance's, or null
//   dockerAvailable(), containerUser(info) (exported for tests)
//
// Settings read from ~/.morse/settings.json: backendMode ("auto" | "docker" |
// "node" | "off") and transcription ("auto" | "local" | "openai" | "off").
// Keys come from the service's environment: MORSE_OPENAI_API_KEY (or
// OPENAI_API_KEY), MORSE_OPENAI_BASE_URL, MORSE_WHISPER_BIN/MODEL, and
// MORSE_SECRET_<NAME> for feature secrets. A secret the person typed in when a
// feature asked for it is kept in ~/.morse/backend/secrets.json (0600) and
// reaches the server as MORSE_SECRETS_JSON (setSecrets).

import { spawn, execFile } from "node:child_process";
import { promises as fs, openSync, closeSync, readdirSync, readFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { paths } from "../shared/paths.js";

const BACKEND_DIR = fileURLToPath(new URL("../../backend/", import.meta.url));
const SERVER_ENTRY = path.join(BACKEND_DIR, "server.js");
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const CALL_BODY_LIMIT = 64 * 1024;
const dataDir = () => path.join(paths.backend, "data");
const stateFile = () => path.join(paths.backend, "manager.json");
const secretsFile = () => path.join(paths.backend, "secrets.json");

function readSecrets() {
  try { const v = JSON.parse(readFileSync(secretsFile(), "utf8")); return v && typeof v === "object" && !Array.isArray(v) ? v : {}; } catch { return {}; }
}

/** Keep the secrets the person typed in ({ name: value }), and restart a running server so features get them. */
export async function setSecrets(values = {}) {
  const next = { ...readSecrets() };
  let changed = false;
  for (const [k, v] of Object.entries(values || {})) {
    if (typeof v !== "string" || !v || v.length > 8192 || !/^[a-z0-9_.-]{1,128}$/i.test(k)) continue;
    const name = k.toLowerCase();
    if (next[name] !== v) { next[name] = v; changed = true; }
  }
  if (!changed) return { changed: false };
  await fs.mkdir(paths.backend, { recursive: true, mode: 0o700 });
  const tmp = `${secretsFile()}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(next), { mode: 0o600 });
  await fs.rename(tmp, secretsFile());
  if (state || (await readState())) { await stop(); await ensureRunning(); }
  return { changed: true };
}
// One container per Morse home, so a test home never touches the real one.
const containerName = () => `morse-backend-${crypto.createHash("sha256").update(path.resolve(paths.backend)).digest("hex").slice(0, 10)}`;

let state = null; // { mode, url, port, token, pid, container?, _child? }
let starting = null;

export function url() { return state?.url || null; }
export function token() { return state?.token || null; }

// ---- settings and environment ----------------------------------------------

async function settings() {
  try { return JSON.parse(await fs.readFile(paths.settings, "utf8")) || {}; } catch { return {}; }
}

// What the server needs, by variable name. Values never go on a command line.
function serverEnv(tok, s) {
  const e = process.env;
  const out = {
    MORSE_BACKEND_TOKEN: tok,
    MORSE_TRANSCRIBE_PROVIDER: e.MORSE_TRANSCRIBE_PROVIDER || s.transcription || "auto",
  };
  const key = e.MORSE_OPENAI_API_KEY || e.OPENAI_API_KEY;
  if (key) out.MORSE_OPENAI_API_KEY = key;
  for (const k of ["MORSE_OPENAI_BASE_URL", "MORSE_OPENAI_TRANSCRIBE_MODEL", "MORSE_WHISPER_BIN", "MORSE_WHISPER_MODEL"]) if (e[k]) out[k] = e[k];
  for (const [k, v] of Object.entries(e)) if (/^MORSE_SECRET_/.test(k) && v) out[k] = v;
  const typed = readSecrets();
  if (Object.keys(typed).length) out.MORSE_SECRETS_JSON = JSON.stringify(typed);
  return out;
}

async function ensureToken() {
  const file = path.join(paths.backend, "token");
  try { const t = (await fs.readFile(file, "utf8")).trim(); if (t) return t; } catch {}
  const t = crypto.randomBytes(32).toString("hex");
  await fs.mkdir(paths.backend, { recursive: true, mode: 0o700 });
  await fs.writeFile(file, t, { mode: 0o600 });
  await fs.chmod(file, 0o600).catch(() => {});
  return t;
}

// ---- docker -----------------------------------------------------------------

// A daemon that runs Linux containers: the backend image is a Linux image. A
// Windows engine in Windows-containers mode (GitHub's Windows runners, Docker
// Desktop switched to it) answers `docker info` but can't build it, so it
// doesn't count and the backend runs as a process instead.
export function dockerAvailable({ run = execFile } = {}) {
  return new Promise((resolve) => {
    const p = run("docker", ["info", "--format", "{{.OSType}}"], { timeout: 5000 }, (err, out) => resolve(!err && String(out).trim().toLowerCase() === "linux"));
    p?.on?.("error", () => resolve(false));
  });
}

// Which user the container runs as, so it can write the bind-mounted folders.
//  - Linux, rootful engine: the bind mount keeps host ownership, so run as the
//    host user (uid:gid); the image's `node` (uid 1000) would get EACCES.
//  - Linux, rootless engine: container uid 0 IS the host user (user namespace);
//    the host uid would map to a subordinate uid that owns nothing.
//  - macOS / Windows (Docker Desktop, OrbStack, Colima): the folder is shared
//    into a VM that does the file access as the host user whatever the
//    container uid is, so keep the image's unprivileged `node` user.
export function containerUser({ platform = process.platform, rootless = false, uid = process.getuid?.(), gid = process.getgid?.() } = {}) {
  if (platform !== "linux" || uid == null) return [];
  if (rootless) return ["--user", "0:0"];
  return ["--user", `${uid}:${gid}`];
}

async function dockerRootless() {
  const out = await execP("docker", ["info", "--format", "{{json .SecurityOptions}}"]).catch(() => "");
  return /rootless/.test(out);
}

// The image tag follows the server's source, so an upgraded Morse never runs an old image.
function imageTag() {
  if (process.env.MORSE_BACKEND_IMAGE) return process.env.MORSE_BACKEND_IMAGE;
  const h = crypto.createHash("sha256");
  const walk = (dir, rel = "") => {
    for (const e of readdirSync(path.join(dir, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const r = path.posix.join(rel, e.name);
      if (e.isDirectory()) walk(dir, r);
      else { h.update(r); h.update(readFileSync(path.join(dir, r))); }
    }
  };
  for (const f of ["Dockerfile", "server.js", "package.json"]) { h.update(f); h.update(readFileSync(path.join(BACKEND_DIR, f))); }
  walk(path.join(BACKEND_DIR, "src"));
  return `morse-backend:${h.digest("hex").slice(0, 12)}`;
}

async function ensureImage(tag) {
  if (await execP("docker", ["image", "inspect", tag]).then(() => true, () => false)) return;
  if (process.env.MORSE_BACKEND_IMAGE) throw new Error(`MORSE_BACKEND_IMAGE ${tag} is not present`);
  await execP("docker", ["build", "-t", tag, "--label", "morse.backend=1", BACKEND_DIR], { timeout: 10 * 60_000 });
}

async function startDocker(tok, s) {
  const tag = imageTag();
  await ensureImage(tag);
  const port = await freePort();
  const name = containerName();
  const env = serverEnv(tok, s);
  await execP("docker", ["rm", "-f", name]).catch(() => {});
  await execP("docker", [
    "run", "-d", "--name", name,
    ...containerUser({ rootless: await dockerRootless() }),
    "--read-only", "--tmpfs", "/tmp:rw,size=512m",
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--memory", "2g", "--pids-limit", "256",
    "-p", `127.0.0.1:${port}:8787`,
    "-v", `${paths.backendFeatures}:/data/features`,
    "-v", `${dataDir()}:/data/state`,
    ...Object.keys(env).flatMap((k) => ["-e", k]), // values come from this env, not argv
    "--label", "morse.backend=1",
    tag,
  ], { env: { ...process.env, ...env } });
  return { mode: "docker", url: `http://127.0.0.1:${port}`, port, token: tok, container: name, pid: null };
}

// ---- child process ------------------------------------------------------------

async function startProcess(tok, s) {
  const e = process.env;
  // Only what the server needs: the service's own environment (agent keys,
  // cloud credentials...) is not handed to feature code.
  const env = {
    ...pick(e, ["PATH", "Path", "HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP", "SystemRoot", "LANG", "TZ",
      "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "NODE_EXTRA_CA_CERTS", "NODE_USE_ENV_PROXY"]),
    ...serverEnv(tok, s),
    MORSE_BACKEND_HOST: "127.0.0.1",
    MORSE_BACKEND_PORT: "0",
    MORSE_BACKEND_FEATURES: paths.backendFeatures,
    MORSE_BACKEND_DATA: dataDir(),
  };
  if (!env.NODE_USE_ENV_PROXY && (e.HTTPS_PROXY || e.https_proxy)) env.NODE_USE_ENV_PROXY = "1";
  // Logs go to a file, not a pipe: the backend keeps running if the service restarts.
  await fs.mkdir(paths.logs, { recursive: true, mode: 0o700 });
  const logFd = openSync(path.join(paths.logs, "backend.log"), "a", 0o600);
  let child;
  try {
    child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", SERVER_ENTRY], { env, stdio: ["ignore", "pipe", logFd], windowsHide: true });
  } finally { closeSync(logFd); }
  const announce = await readAnnounce(child);
  child.stdout.resume();
  return { mode: "process", url: `http://127.0.0.1:${announce.port}`, port: announce.port, token: tok, pid: child.pid, _child: child };
}

// ---- lifecycle ----------------------------------------------------------------

export function ensureRunning(opts = {}) {
  if (!starting) starting = doEnsure(opts).finally(() => { starting = null; });
  return starting;
}

async function doEnsure(opts) {
  if (state && (await health(state))) return publicState();
  const saved = await readState();
  if (saved && (await health(saved))) { state = saved; return publicState(); }

  const s = await settings();
  let mode = opts.mode || (opts.docker === false ? "process" : null) || { node: "process", docker: "docker", off: "off" }[s.backendMode] || "auto";
  if (mode === "off") throw new Error("The Morse Backend is turned off in Morse settings (backendMode: off).");
  if (mode === "auto") mode = (await dockerAvailable()) ? "docker" : "process";

  const tok = await ensureToken();
  await fs.mkdir(paths.backendFeatures, { recursive: true });
  await fs.mkdir(dataDir(), { recursive: true });
  state = mode === "docker" ? await startDocker(tok, s) : await startProcess(tok, s);
  await writeState(state);
  try { await waitHealthy(state, opts.timeoutMs || 20_000); }
  catch (e) {
    const detail = state.mode === "docker" ? await execP("docker", ["logs", "--tail", "20", state.container]).catch(() => "") : "";
    await stop().catch(() => {});
    throw new Error(`${e.message}${detail ? `\n${detail}` : ""}`);
  }
  return publicState();
}

export async function status() {
  const s = state || (await readState());
  if (!s) return { running: false, mode: null, url: null, port: null, pid: null, health: null };
  const h = await health(s);
  return { running: !!h, mode: s.mode, url: s.url, port: s.port, pid: s.pid || null, health: h };
}

export async function stop() {
  const s = state || (await readState());
  if (!s) return { stopped: false };
  if (s.mode === "docker") await execP("docker", ["rm", "-f", s.container]).catch(() => {});
  else if (s._child) await killAndWait(s._child);
  else if (s.pid) {
    // A pid from disk may have been reused: signal it only if our backend answers as that pid.
    const h = await health(s);
    if (h && h.pid === s.pid) { try { process.kill(s.pid, "SIGTERM"); } catch {} }
  }
  await fs.unlink(stateFile()).catch(() => {});
  state = null;
  return { stopped: true };
}

// ---- features -----------------------------------------------------------------

export async function deployFeature(x, opts = {}) {
  await ensureRunning();
  let id, files;
  if (typeof x === "string" && ID_RE.test(x) && !(await isDir(x))) {
    // A bare id: "make sure this feature is deployed" (what a saved mod's backend part asks).
    const f = (await listFeatures()).find((f) => f.id === x);
    if (!f) throw new Error(`Morse Backend feature "${x}" is not deployed`);
    if (f.state === "failed" || f.state === "disabled") throw new Error(`Morse Backend feature "${x}" is ${f.state}: ${f.lastError}`);
    return { ok: true, id: x, feature: f, permissions: null };
  }
  if (typeof x === "string") {
    files = await readFeatureDir(x);
    id = manifestId(files);
  } else if (x && typeof x === "object" && x.files) {
    files = x.files;
    id = x.id || manifestId(files);
  } else throw new Error("deployFeature expects a feature folder, a feature id, or { files }");
  if (!ID_RE.test(String(id))) throw new Error(`feature.json needs an id matching [a-z0-9][a-z0-9_-]{0,63} (got ${JSON.stringify(id)})`);

  const res = await api(`/features/${id}${opts.dryRun ? "?dryRun=1" : ""}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ files }) });
  const out = await res.json().catch(() => ({}));
  if (!out.ok) {
    const err = new Error(`Deploying feature "${id}" failed: ${(out.errors || [`HTTP ${res.status}`]).join("; ")}`);
    Object.assign(err, { errors: out.errors || [], permissions: out.permissions || null });
    throw err;
  }
  if (opts.dryRun) return { ok: true, id, permissions: out.permissions, applied: false };
  return { ok: true, id, feature: out.feature, permissions: out.permissions };
}

export async function removeFeature(id) {
  await ensureRunning();
  const res = await api(`/features/${encodeURIComponent(id)}`, { method: "DELETE" });
  return { ok: res.ok, id };
}

export async function listFeatures() {
  await ensureRunning();
  const out = await (await api("/features")).json().catch(() => ({}));
  return out.features || [];
}

export async function logs(arg) {
  const feature = typeof arg === "string" ? arg : arg?.feature;
  const limit = typeof arg === "object" && arg?.limit ? Number(arg.limit) : 50;
  await ensureRunning();
  const res = await api(`/features/${encodeURIComponent(feature)}/logs?limit=${limit}`);
  if (res.status === 404) return null;
  return (await res.json().catch(() => ({}))).logs || [];
}

export async function call(feature, path_ = "/", init = {}) {
  if (feature && typeof feature === "object") ({ feature, path: path_ = "/", ...init } = feature);
  await ensureRunning();
  const headers = { ...(init.headers || {}) };
  let body = init.body;
  if (body != null && typeof body !== "string" && !(body instanceof Uint8Array) && !(body instanceof ArrayBuffer)) {
    body = JSON.stringify(body);
    if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) headers["content-type"] = "application/json";
  }
  const p = String(path_ || "/");
  // The path stays under /f/<feature>/: a "..", or an encoded dot or slash in
  // the path, would let the URL resolve onto the management API.
  if (/(^|\/)\.\.?(\/|$)|%2e|%2f|%5c|\\/i.test(p.split("?")[0])) throw new Error(`Invalid feature path: ${p}`);
  const res = await api(`/f/${encodeURIComponent(feature)}${p.startsWith("/") ? p : "/" + p}`, { method: init.method || (body != null ? "POST" : "GET"), headers, body });
  const buf = Buffer.from(await res.arrayBuffer());
  const type = res.headers.get("content-type") || "";
  let out;
  if (/json/.test(type)) { try { out = JSON.parse(buf.toString("utf8")); } catch { out = buf.toString("utf8"); } }
  else if (/^text\/|event-stream/.test(type) || !type) out = buf.toString("utf8");
  else out = { binary: true, bytes: buf.length, contentType: type };
  if (typeof out === "string" && out.length > CALL_BODY_LIMIT) out = out.slice(0, CALL_BODY_LIMIT) + `… (${buf.length} bytes)`;
  return { ok: res.ok, status: res.status, headers: Object.fromEntries(res.headers), body: out };
}

// ---- internals ------------------------------------------------------------------

function api(p, init = {}) {
  if (!state) throw new Error("the Morse Backend is not running");
  return fetch(`${state.url}${p}`, { ...init, headers: { ...(init.headers || {}), authorization: `Bearer ${state.token}` } });
}
async function health(s) {
  try {
    const r = await fetch(`${s.url}/health`, { headers: { authorization: `Bearer ${s.token}` }, signal: AbortSignal.timeout(2000) });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}
async function waitHealthy(s, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (!(await health(s))) {
    if (s._child && s._child.exitCode != null) throw new Error(`the Morse Backend exited (code ${s._child.exitCode}); see ${path.join(paths.logs, "backend.log")}`);
    if (Date.now() > end) throw new Error("the Morse Backend did not become healthy in time");
    await new Promise((r) => setTimeout(r, 100));
  }
}
function readAnnounce(child) {
  return new Promise((resolve, reject) => {
    let buf = "";
    const to = setTimeout(() => { child.kill(); reject(new Error("the Morse Backend did not announce its port")); }, 15_000);
    const onData = (d) => {
      buf += d;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      clearTimeout(to);
      child.stdout.off("data", onData);
      try { const j = JSON.parse(buf.slice(0, nl)); if (j.morseBackend) return resolve(j); } catch {}
      reject(new Error(`unexpected first line from the Morse Backend: ${buf.slice(0, nl)}`));
    };
    child.stdout.on("data", onData);
    child.once("exit", (c) => { clearTimeout(to); reject(new Error(`the Morse Backend exited before announcing (code ${c}); see ${path.join(paths.logs, "backend.log")}`)); });
  });
}
function killAndWait(child) {
  if (child.exitCode != null || child.signalCode) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 10_000);
    child.once("exit", () => { clearTimeout(t); resolve(); });
    try { child.kill("SIGTERM"); } catch { resolve(); }
  });
}

// A feature folder as a deploy bundle: text as UTF-8 strings, the rest { base64 }.
async function readFeatureDir(dir) {
  try { await fs.access(path.join(dir, "feature.json")); }
  catch { throw new Error(`${dir} is not a feature folder (no feature.json)`); }
  const out = {};
  let total = 0;
  const walk = async (rel) => {
    for (const e of await fs.readdir(path.join(dir, rel), { withFileTypes: true })) {
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { await walk(r); continue; }
      if (!e.isFile()) continue;
      const buf = await fs.readFile(path.join(dir, r));
      if ((total += buf.length) > 30 * 1024 * 1024) throw new Error("feature folder is larger than 30 MiB");
      out[r] = /\.(json|js|mjs|cjs|sql|txt|md|css|html|svg)$/i.test(r) ? buf.toString("utf8") : { base64: buf.toString("base64") };
    }
  };
  await walk("");
  return out;
}
function manifestId(files) {
  try { return JSON.parse(typeof files["feature.json"] === "string" ? files["feature.json"] : "").id; }
  catch { throw new Error("feature.json is missing or not valid JSON"); }
}
async function isDir(p) { try { return (await fs.stat(p)).isDirectory(); } catch { return false; } }
async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
}
async function writeState(s) {
  const { _child, ...persist } = s;
  await fs.mkdir(paths.backend, { recursive: true });
  await fs.writeFile(stateFile(), JSON.stringify(persist), { mode: 0o600 });
  await fs.chmod(stateFile(), 0o600).catch(() => {}); // it holds the token, even if an older file was looser
}
async function readState() { try { return JSON.parse(await fs.readFile(stateFile(), "utf8")); } catch { return null; } }
function publicState() { return { url: state.url, token: state.token, port: state.port, mode: state.mode, pid: state.pid || null }; }
function pick(o, keys) { const r = {}; for (const k of keys) if (o[k] != null) r[k] = o[k]; return r; }
function execP(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => execFile(cmd, args, { maxBuffer: 16 * 1024 * 1024, ...opts }, (err, so, se) => (err ? reject(Object.assign(err, { stderr: se })) : resolve(so))));
}
