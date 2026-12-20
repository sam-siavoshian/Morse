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
//   db({ feature, sql?, params?, limit? }) -> its schema, or { columns, rows, more }
//   url(), token()        (sync) the running instance's, or null
//   dockerAvailable(), containerUser(info) (exported for tests)
//
// Settings read from ~/.morse/settings.json: backendMode ("auto" | "docker" |
// "node" | "off") and transcription ("auto" | "local" | "openai" | "off").
// Keys come from the service's environment: MORSE_OPENAI_API_KEY (or
// OPENAI_API_KEY), MORSE_OPENAI_BASE_URL, MORSE_WHISPER_BIN/MODEL, and
// MORSE_SECRET_<NAME> for feature secrets (development). The person's saved
// keys live in the vault (src/keys); each feature's allowed ones reach the
// server over its token-guarded PUT /keys, after it starts and after every
// change (refreshKeys): never through the environment, argv or a file.

import { execFile } from "node:child_process";
import { spawnNode } from "../shared/spawn-node.js";
import { promises as fs, openSync, closeSync, readdirSync, readFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { startHostBroker } from "./host-broker.js";
import { paths } from "../shared/paths.js";
import { vault, featureSecrets, featureGrants, grants } from "../keys/index.js";
import BACKEND_PKG from "../../backend/package.json" with { type: "json" };
const BACKEND_VERSION = BACKEND_PKG.version;
import { KEY_NAME } from "../keys/providers.js";

const BACKEND_DIR = fileURLToPath(new URL("../../backend/", import.meta.url));
const SERVER_ENTRY = path.join(BACKEND_DIR, "server.js");
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const CALL_BODY_LIMIT = 64 * 1024;
const dataDir = () => path.join(paths.backend, "data");
const stateFile = () => path.join(paths.backend, "manager.json");
/** Save keys the person typed in ({ name: value }) to the vault; a running server gets them at once. */
export async function setSecrets(values = {}) {
  // All or nothing: one bad name saves none of them.
  for (const k of Object.keys(values || {})) {
    if (!KEY_NAME.test(String(k).toLowerCase())) throw new Error("A key's name can only use letters, digits, . _ and -.");
  }
  let changed = false;
  for (const [k, v] of Object.entries(values || {})) {
    if (typeof v !== "string" || !v.trim()) continue;
    const name = String(k).toLowerCase();
    if ((await vault().get(name)) === v.trim()) continue;
    await vault().set(name, v);
    changed = true;
  }
  if (changed) await refreshKeys();
  return { changed };
}

// Which server last got the keys (its url and token): a server that outlived
// a service restart gets them again the first time the service reaches it.
let keysSentTo = null;
let keysError = null;
const serverKey = (s) => `${s.url}|${s.token}`;

/**
 * Hand a running server each feature's allowed, saved keys (it keeps them in
 * memory only). With { revoke: true } (a key or a feature was taken away) a
 * server that can't be given the new set is stopped, which wipes the keys it
 * held: access is never left in place because a message didn't get through.
 */
export async function refreshKeys({ revoke = false, server } = {}) {
  keysSentTo = null; // until this succeeds, the next reach of the server sends them again
  const s = server || state || (await readState()); // server: a record to use instead of the running one (tests)
  if (!s) return { sent: false };
  if (!(await proven(s))) {
    // Not ours, or not up. On a revoke, end anything Morse can be sure is its own (a
    // child it started, its own container), so no Morse server keeps the key.
    if (revoke) {
      if (await stopOwn(s)) return { sent: false, stopped: true };
      // A record from before instance ids: ended only if its pid is certainly Morse's server.
      if (!s.instance) {
        const ended = await stopLegacy(s);
        return ended ? { sent: false, stopped: true } : { sent: false, stopped: false, unconfirmed: true };
      }
      // Something answers there but can't prove it is Morse's: keys only ever go to a proven
      // server, so it holds none from this manager. Said, so the caller can tell the person.
      if (await healthAuthedOpen(s)) return { sent: false, stopped: false, unconfirmed: true };
      return { sent: false }; // nothing running there: nothing holds the key
    }
    if (await healthAuthedOpen(s)) throw new Error("the Morse Backend didn't prove it is Morse's");
    return { sent: false };
  }
  await grandfatherHosts(s);
  let features = {};
  try { features = await featureSecrets(); keysError = null; }
  catch (e) { keysError = e?.message || String(e); } // a locked vault: features get no keys, and say so when they ask
  try {
    const r = await fetch(`${s.url}/keys`, {
      method: "PUT", headers: { authorization: `Bearer ${s.token}`, "content-type": "application/json" },
      body: JSON.stringify({ features, grants: await featureGrants() }), signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) throw new Error(`The Morse Backend didn't take the keys (${r.status}).`);
  } catch (e) {
    if (revoke) { await stop().catch(() => {}); return { sent: false, stopped: true }; }
    throw e;
  }
  keysSentTo = serverKey(s);
  return { sent: true, features: Object.keys(features).length, ...(keysError && { error: keysError }) };
}
// Once, on the first run that sends sites with the grants: a feature that was
// already deployed and using its sites keeps them (they were in effect before),
// rather than losing its network with nothing asking the person again. Later
// deploys are asked as usual. A marker file makes sure this runs only once.
async function grandfatherHosts(s) {
  const marker = path.join(paths.backend, "hosts-granted-v1");
  if (await fs.stat(marker).then(() => true, () => false)) return;
  try {
    const r = await fetch(`${s.url}/features`, { headers: { authorization: `Bearer ${s.token}` }, signal: AbortSignal.timeout(5000) });
    if (!r.ok) return;
    const { features = [] } = await r.json();
    const all = await grants.all();
    for (const f of Array.isArray(features) ? features : []) {
      const hosts = Array.isArray(f?.permissions?.hosts) ? f.permissions.hosts.filter((h) => typeof h === "string") : [];
      if (f?.id && hosts.length && !(all[f.id]?.hosts || []).length) await grants.add(f.id, { hosts });
    }
    await fs.mkdir(paths.backend, { recursive: true, mode: 0o700 });
    await fs.writeFile(marker, new Date().toISOString(), { mode: 0o600 });
  } catch {} // tried again next time
}

async function keysOnce(s) {
  if (keysSentTo === serverKey(s)) return;
  await refreshKeys().catch((e) => { keysError = e?.message || String(e); });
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
function serverEnv(tok, s, instance, mode) {
  const e = process.env;
  const out = {
    MORSE_BACKEND_TOKEN: tok,
    MORSE_INSTANCE_ID: instance,
    // A set image is trusted as is (docker only); a process always runs this source.
    MORSE_BACKEND_BUILD: process.env.MORSE_BACKEND_IMAGE && mode === "docker" ? "" : sourceHash(),
    MORSE_TRANSCRIBE_PROVIDER: e.MORSE_TRANSCRIBE_PROVIDER || s.transcription || "auto",
  };
  const key = e.MORSE_OPENAI_API_KEY || e.OPENAI_API_KEY;
  if (key) out.MORSE_OPENAI_API_KEY = key;
  for (const k of ["MORSE_OPENAI_BASE_URL", "MORSE_OPENAI_TRANSCRIBE_MODEL", "MORSE_WHISPER_BIN", "MORSE_WHISPER_MODEL"]) if (e[k]) out[k] = e[k];
  for (const [k, v] of Object.entries(e)) if (/^MORSE_SECRET_/.test(k) && v) out[k] = v;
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
  return `morse-backend:${sourceHash()}`;
}

// A hash of the server's source. The server reports it on /health, and a
// server from an older Morse (another hash, or none) is restarted rather than
// reused: it would run old code, without the checks this one has.
let sourceHashOnce = null;
export function sourceHash() {
  if (sourceHashOnce) return sourceHashOnce;
  const h = crypto.createHash("sha256");
  const walk = (dir, rel = "") => {
    for (const e of readdirSync(path.join(dir, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const r = path.posix.join(rel, e.name);
      if (e.isDirectory()) walk(dir, r);
      else { h.update(r); h.update(readFileSync(path.join(dir, r))); }
    }
  };
  try {
    for (const f of ["Dockerfile", "server.js", "package.json"]) { h.update(f); h.update(readFileSync(path.join(BACKEND_DIR, f))); }
    walk(path.join(BACKEND_DIR, "src"));
  } catch {
    // The source can't be read here: fall back to the server's version, so a
    // release still never reuses a server from an older one.
    return (sourceHashOnce = `v${BACKEND_VERSION}`);
  }
  return (sourceHashOnce = h.digest("hex").slice(0, 12));
}
/** Tests only: pretend the server's source is `h` (a newer Morse), to see an older running server replaced. */
export function setSourceHashForTests(h) { sourceHashOnce = h; }
// A set image (MORSE_BACKEND_IMAGE) is trusted as is, for a container only.
const current = (h, s) => !!h && ((process.env.MORSE_BACKEND_IMAGE && s?.mode === "docker") || h.build === sourceHash());
// A replaced server is gone (stops answering) before its successor starts, so
// two never share the features folder and the databases.
async function waitGone(s, ms = 10_000) {
  const until = Date.now() + ms;
  while (Date.now() < until && (await healthAuthedOpen(s))) await new Promise((r) => setTimeout(r, 200));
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
  const instance = crypto.randomBytes(16).toString("hex");
  // The host broker does host_exec and fs_local for the container, checking
  // the person's grants itself (src/backend/host-broker.js).
  const broker = await startHostBroker({ grants: featureGrants, featuresDir: paths.backendFeatures, morseHome: paths.home })
    .catch(() => null); // without it, host_exec and fs_local answer with an error; the rest works
  const env = {
    ...serverEnv(tok, s, instance, "docker"),
    ...(broker ? { MORSE_HOST_BROKER_URL: broker.dockerUrl, MORSE_HOST_BROKER_TOKEN: broker.token } : {}),
  };
  await execP("docker", ["rm", "-f", name]).catch(() => {});
  try {
    await execP("docker", [
      "run", "-d", "--name", name,
      ...containerUser({ rootless: await dockerRootless() }),
      "--read-only", "--tmpfs", "/tmp:rw,size=512m",
      "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--memory", "2g", "--pids-limit", "256",
      "--add-host", "host.docker.internal:host-gateway",
      "-p", `127.0.0.1:${port}:8787`,
      "-v", `${paths.backendFeatures}:/data/features`,
      "-v", `${dataDir()}:/data/state`,
      ...Object.keys(env).flatMap((k) => ["-e", k]), // values come from this env, not argv
      "--label", "morse.backend=1",
      tag,
    ], { env: { ...process.env, ...env } });
  } catch (e) { await broker?.close().catch(() => {}); throw e; }
  return { mode: "docker", url: `http://127.0.0.1:${port}`, port, token: tok, container: name, pid: null, instance, _broker: broker };
}

// ---- child process ------------------------------------------------------------

async function startProcess(tok, s) {
  const instance = crypto.randomBytes(16).toString("hex");
  const e = process.env;
  // Only what the server needs: the service's own environment (agent keys,
  // cloud credentials...) is not handed to feature code.
  const env = {
    ...pick(e, ["PATH", "Path", "HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP", "SystemRoot", "LANG", "TZ",
      "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "NODE_EXTRA_CA_CERTS", "NODE_USE_ENV_PROXY"]),
    ...serverEnv(tok, s, instance, "process"),
    MORSE_BACKEND_HOST: "127.0.0.1",
    MORSE_BACKEND_PORT: "0",
    MORSE_BACKEND_FEATURES: paths.backendFeatures,
    MORSE_BACKEND_DATA: dataDir(),
    // Morse's own folder, which features never read or write (backend/src/sensitive.js).
    MORSE_HOME: paths.home,
  };
  if (!env.NODE_USE_ENV_PROXY && (e.HTTPS_PROXY || e.https_proxy)) env.NODE_USE_ENV_PROXY = "1";
  // Logs go to a file, not a pipe: the backend keeps running if the service restarts.
  await fs.mkdir(paths.logs, { recursive: true, mode: 0o700 });
  const logFd = openSync(path.join(paths.logs, "backend.log"), "a", 0o600);
  let child;
  try {
    // Through Morse's launcher in the app on a Mac (src/shared/spawn-node.js).
    child = spawnNode(["--disable-warning=ExperimentalWarning", SERVER_ENTRY], { env, stdio: ["ignore", "pipe", logFd], windowsHide: true });
  } finally { closeSync(logFd); }
  const announce = await readAnnounce(child);
  child.stdout.resume();
  return { mode: "process", url: `http://127.0.0.1:${announce.port}`, port: announce.port, token: tok, pid: serverPid(announce, child), instance, _child: child };
}

// ---- lifecycle ----------------------------------------------------------------

export function ensureRunning(opts = {}) {
  if (!starting) starting = doEnsure(opts).finally(() => { starting = null; });
  return starting;
}

async function doEnsure(opts) {
  if (state && current(await health(state), state)) { await keysOnce(state); return publicState(); }
  if (state) { const old = state; await stop().catch(() => {}); await waitGone(old); } // up but running older code: replaced
  const saved = await readState();
  // A server from an earlier run is reused only once it proves it is ours (before it gets the token),
  // and only when it runs this Morse's server code.
  if (saved && (await proven(saved))) {
    // A container from an earlier run lost its host broker with that run: it is started again.
    if (saved.mode !== "docker" && current(await health(saved), saved)) { state = saved; await keysOnce(state); return publicState(); }
    state = saved;
    await stop().catch(() => {});
    await waitGone(saved);
  }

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
  await keysOnce(state);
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
  if (typeof s._broker?.close === "function") await s._broker.close().catch(() => {});
  if (s.mode === "docker") await execP("docker", ["rm", "-f", s.container]).catch(() => {});
  else if (s._child) await killAndWait(s._child, s.pid);
  else if (s.pid) {
    // A pid from disk may have been reused: signal it only if our backend proves itself as that
    // pid. A record from before instance ids can't prove itself: it is ended only when the pid's
    // command line is Morse's own server (no token is sent to find out).
    if (s.instance) {
      const h = await health(s);
      if (h && h.pid === s.pid) { try { process.kill(s.pid, "SIGTERM"); } catch {} }
    } else await stopLegacy(s);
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
  return { ok: true, id, feature: out.feature, permissions: out.permissions, ...(out.backup && { backup: out.backup }) };
}

// A deployed feature's files, as deployFeature takes them (what an export
// carries); null when no such feature is here. What the Backend made while
// installing (a lockfile) is left out: a deploy doesn't take it.
const MADE_HERE = new Set(["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lockb", "bun.lock", "bunfig.toml"]);
export async function featureFiles(id) {
  if (!ID_RE.test(String(id || ""))) return null;
  let files;
  try { files = await readFeatureDir(path.join(paths.backendFeatures, id)); } catch { return null; }
  for (const rel of Object.keys(files)) if (MADE_HERE.has(path.posix.basename(rel).toLowerCase())) delete files[rel];
  return files;
}

// Write a feature's files (checked by src/mods/io.js checkFeatures) into a
// fresh folder `dir`, to deploy from later. Returns dir.
export async function stageFeature(dir, files) {
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const root = path.resolve(dir);
  for (const [rel, body] of Object.entries(files)) {
    const file = path.resolve(root, rel);
    if (!file.startsWith(root + path.sep)) throw new Error(`a feature file is outside its folder: ${rel}`);
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.writeFile(file, typeof body === "string" ? body : Buffer.from(body.base64, "base64"), { mode: 0o600 });
  }
  return dir;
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

// One look inside a feature's database (backend/src/dbinspect.js): without
// sql its schema, with sql one read-only statement's rows.
export async function db({ feature, sql, params, limit } = {}) {
  if (!ID_RE.test(String(feature || ""))) throw new Error(`not a feature id: ${JSON.stringify(feature)}`);
  await ensureRunning();
  const res = await api(`/features/${encodeURIComponent(feature)}/db`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...(sql != null && { sql }), ...(params && { params }), ...(limit && { limit }) }) });
  const out = await res.json().catch(() => ({}));
  if (!out.ok) throw new Error(out.error || `HTTP ${res.status}`);
  delete out.ok;
  return out;
}

// A feature's backups (backend/src/backups.js): list them, make one now, or
// put its code and data back as they were in one.
export async function backups({ feature, action = "list", name } = {}) {
  if (!ID_RE.test(String(feature || ""))) throw new Error(`not a feature id: ${JSON.stringify(feature)}`);
  await ensureRunning();
  const base = `/features/${encodeURIComponent(feature)}/backups`;
  const res = action === "list" ? await api(base)
    : action === "make" ? await api(base, { method: "POST" })
    : action === "restore" ? await api(`${base}/${encodeURIComponent(String(name || ""))}/restore`, { method: "POST" })
    : null;
  if (!res) throw new Error(`backups: action is list, make or restore, not ${JSON.stringify(action)}`);
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.error || `HTTP ${res.status}`);
  return out;
}

// What features asked to show the person (ctx.notify), after `since` (a seq,
// or "latest"), waiting up to `wait` ms for one. Doesn't start the server:
// null when none is running, so the service's watcher just tries again later.
export async function notifications({ since = "latest", wait = 25_000, signal } = {}) {
  if (!state) {
    const saved = await readState();
    if (!saved || !(await proven(saved))) return null;
    state = saved;
  }
  const s = since === "latest" ? "latest" : String(Math.max(0, Math.floor(Number(since) || 0)));
  const res = await api(`/notifications?since=${s}&wait=${Math.max(0, Math.min(30_000, Number(wait) || 0))}`, { signal });
  if (!res.ok) throw new Error(`the Morse Backend answered ${res.status} for notifications`);
  const out = await res.json();
  return { next: out.next, notes: (out.events || []).map((e) => ({ seq: e.seq, feature: e.channel, at: e.at, ...e.data })) };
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
// Stop a server only when it is certainly Morse's: the child this process
// started, or Morse's own container (by its name). A pid from disk is never
// signalled without the server's proof: it may belong to anything by now.
async function stopOwn(s) {
  // The server this process started (same address and pid), even if it has stopped answering.
  const mine = state && s.url === state.url && (s.pid ?? null) === (state.pid ?? null) && (state._child || state.container);
  if (mine) { await stop().catch(() => {}); return true; }
  if (s.mode === "docker" && s.container === containerName()) { await execP("docker", ["rm", "-f", s.container]).catch(() => {}); return true; }
  return false;
}
// A server from before instance ids: true when its pid is running Morse's own
// backend/server.js (read from the process list, nothing sent over the network)
// and was signalled.
async function stopLegacy(s) {
  if (s.mode === "docker") return stopOwn(s);
  if (!Number.isInteger(s.pid) || s.pid <= 1 || process.platform === "win32") return false;
  const cmd = await execP("ps", ["-o", "command=", "-p", String(s.pid)]).catch(() => "");
  if (!String(cmd).includes(SERVER_ENTRY)) return false;
  try { process.kill(s.pid, "SIGTERM"); return true; } catch { return false; }
}

// Does anything answer at s.url (no token sent)?
async function healthAuthedOpen(s) {
  try { await fetch(`${s.url}/proof?n=${"0".repeat(32)}`, { signal: AbortSignal.timeout(1500) }); return true; } catch { return false; }
}

// Is the server at s.url the one this manager started? It must answer a
// fresh challenge with HMAC(token, nonce + its instance id), so neither the
// token nor any key is sent to a program that took over a dead server's port,
// and relaying the challenge to another Morse server doesn't pass either.
export async function proven(s) {
  if (!s?.url || !s.token || !s.instance) return false;
  try {
    const nonce = crypto.randomBytes(16).toString("hex");
    const r = await fetch(`${s.url}/proof?n=${nonce}`, { signal: AbortSignal.timeout(2000) });
    if (!r.ok) return false;
    const got = Buffer.from(String((await r.json())?.proof || ""), "hex");
    const want = crypto.createHmac("sha256", s.token).update(`morse-proof:${nonce}:${s.instance}`).digest();
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  } catch { return false; }
}

// Health, asked only of a server that first proved it is ours: the token is
// never sent to a program that took over a dead server's port.
async function health(s) {
  return (await proven(s)) ? healthAuthed(s) : null;
}
async function healthAuthed(s) {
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
// The server's own pid: what it announced (through the launcher, the child we
// started is the launcher, and the server is its child), else the child's.
export function serverPid(announce, child) {
  return Number.isInteger(announce?.pid) && announce.pid > 1 ? announce.pid : child.pid;
}
// SIGTERM (the launcher passes it on), then SIGKILL after 10 s: to the server
// itself too, which a SIGKILL to the launcher wouldn't reach.
export function killAndWait(child, pid = null, { kill = process.kill.bind(process), graceMs = 10_000 } = {}) {
  if (child.exitCode != null || child.signalCode) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      if (Number.isInteger(pid) && pid > 1 && pid !== child.pid) { try { kill(pid, "SIGKILL"); } catch {} }
      try { child.kill("SIGKILL"); } catch {}
    }, graceMs);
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
  const { _child, _broker, ...persist } = s; // live handles; the broker's token stays in memory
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
