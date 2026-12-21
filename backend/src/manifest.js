// feature.json: schema, validation and route matching. A manifest is written by
// an agent on the user's behalf, so every field is checked and clamped before
// anything is loaded. validateManifest never throws; it returns
// { ok, manifest, errors, permissions } so a caller can show what a feature
// asks for before it takes effect.
import path from "node:path";

export const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SECRET_RE = /^[a-z0-9_.-]{1,128}$/; // compared lowercased
const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d{1,5})?$/;
const EXPORT_RE = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/;
const METHODS = new Set(["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS", "ALL"]);
// transcribe: speech to text (transcribe.js). app_audio: the person allowed
// the feature to hear the app it adds to; Morse POSTs what it hears, in WAV
// chunks, to the route the feature names in "audio" (src/audio).
// realtime: outbound persistent WebSockets (ctx.ws) & /_morse/ws push socket.
// host_exec: run declared local binaries (permissions.commands) via ctx.exec.
// packages: install and import feature-local npm dependencies (package.json).
// fs_local: read/write files inside declared host directories (permissions.paths).
// daemon: manage persistent local compute helpers (permissions.daemons / feature.daemons).
// local_ai: call local loopback AI inference servers (Ollama, llama.cpp, whisper.cpp) & ~/.morse/models.
// notify: show the person a system notification (ctx.notify), a few a minute at most.
const CAPABILITIES = new Set(["transcribe", "app_audio", "realtime", "host_exec", "packages", "fs_local", "daemon", "local_ai", "notify"]);
// Paths under /f/<id>/_morse/ belong to the server (the event feed), not the feature.
export const RESERVED_SEGMENT = "_morse";

// Hard ceilings. A feature may ask for less; it may not exceed these.
export const MAX_LIMITS = { bodyBytes: 64 * 1024 * 1024, timeoutMs: 5 * 60 * 1000, memoryMb: 1024 };
export const DEFAULT_LIMITS = { bodyBytes: 8 * 1024 * 1024, timeoutMs: 30 * 1000, memoryMb: 256 };
export const MIN_SCHEDULE_MS = 10 * 1000;

function clampInt(v, def, min, max) {
  const n = Number(v);
  if (v == null || !Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

// "30s" | "5m" | "2h" | "1d" | a number of milliseconds -> ms, or null.
export function parseDuration(v) {
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? Math.floor(v) : null;
  const m = /^(\d+)\s*(ms|s|m|h|d)$/.exec(String(v ?? "").trim());
  if (!m) return null;
  return Number(m[1]) * { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2]];
}

// Normalize a route path to "/a/:b/c" (optionally ending in "/*"). null if invalid.
function normPath(p) {
  if (typeof p !== "string" || !p.startsWith("/")) return null;
  const segs = p.split("/").filter(Boolean);
  for (const [i, seg] of segs.entries()) {
    if (seg === "*") { if (i !== segs.length - 1) return null; continue; }
    if (seg.startsWith(":")) { if (!/^:[a-zA-Z_][a-zA-Z0-9_]*$/.test(seg)) return null; continue; }
    if (!/^[a-zA-Z0-9_.~-]+$/.test(seg) || seg === "." || seg === "..") return null;
  }
  if (segs[0] === RESERVED_SEGMENT) return null;
  return "/" + segs.join("/");
}

// A relative file path inside the feature folder: no "..", not absolute.
function relFile(p) {
  if (typeof p !== "string" || !p || p.includes("\0") || p.includes("\\")) return null;
  if (p.startsWith("/") || /^[a-zA-Z]:/.test(p)) return null;
  const segs = p.split("/").filter((s) => s && s !== ".");
  if (!segs.length || segs.includes("..")) return null;
  return segs.join("/");
}

export function validateManifest(raw) {
  const errors = [];
  const m = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};

  const id = typeof m.id === "string" ? m.id.trim() : "";
  if (!ID_RE.test(id)) errors.push("id must match [a-z0-9][a-z0-9_-]{0,63}");
  const title = typeof m.title === "string" && m.title.trim() ? m.title.trim().slice(0, 200) : id;
  const description = typeof m.description === "string" ? m.description.slice(0, 2000) : "";
  const handler = relFile(m.handler == null ? "handler.js" : m.handler);
  if (!handler) errors.push("handler must be a relative file path inside the feature folder");

  const routes = [];
  if (m.routes != null && !Array.isArray(m.routes)) errors.push("routes must be an array");
  for (const [i, r] of (Array.isArray(m.routes) ? m.routes : []).entries()) {
    const method = typeof r?.method === "string" ? r.method.toUpperCase() : "";
    if (!METHODS.has(method)) { errors.push(`routes[${i}].method is not an HTTP method`); continue; }
    const path = normPath(r?.path);
    if (!path) { errors.push(`routes[${i}].path is invalid (or uses the reserved /${RESERVED_SEGMENT} prefix)`); continue; }
    const fn = typeof r?.handler === "string" && r.handler ? r.handler : "default";
    if (!EXPORT_RE.test(fn)) { errors.push(`routes[${i}].handler must be an export name`); continue; }
    routes.push({ method, path, handler: fn });
  }

  const jobs = [];
  for (const [i, j] of (Array.isArray(m.jobs) ? m.jobs : []).entries()) {
    if (typeof j === "string" && EXPORT_RE.test(j)) jobs.push(j);
    else errors.push(`jobs[${i}] must be an export name`);
  }
  if (m.jobs != null && !Array.isArray(m.jobs)) errors.push("jobs must be an array of export names");

  const schedules = [];
  for (const [i, s] of (Array.isArray(m.schedules) ? m.schedules : []).entries()) {
    const job = s?.job;
    const every = parseDuration(s?.every);
    if (!jobs.includes(job)) { errors.push(`schedules[${i}].job must be one of jobs`); continue; }
    if (!every || every < MIN_SCHEDULE_MS) { errors.push(`schedules[${i}].every must be a duration of at least 10s ("30s", "5m", "1h", "1d")`); continue; }
    schedules.push({ job, everyMs: every });
  }
  if (m.schedules != null && !Array.isArray(m.schedules)) errors.push("schedules must be an array");

  if (!routes.length && !jobs.length) errors.push("a feature needs at least one route or job");

  // database: true (an empty database) or { migrations: "<folder>" }.
  let database = null;
  if (m.database === true) database = { migrations: null };
  else if (m.database && typeof m.database === "object") {
    const dir = m.database.migrations == null ? null : relFile(m.database.migrations);
    if (m.database.migrations != null && !dir) errors.push("database.migrations must be a relative folder inside the feature");
    database = { migrations: dir };
  } else if (m.database != null && m.database !== false) errors.push("database must be true or { migrations: \"<folder>\" }");

  const perm = m.permissions && typeof m.permissions === "object" ? m.permissions : {};
  const hosts = [], secrets = [], capabilities = [], commands = [], paths = [];
  for (const h of Array.isArray(perm.hosts) ? perm.hosts : []) {
    const host = typeof h === "string" ? h.trim().toLowerCase() : "";
    if (HOST_RE.test(host)) hosts.push(host); else errors.push(`permissions.hosts: "${h}" is not a bare hostname`);
  }
  for (const s of Array.isArray(perm.secrets) ? perm.secrets : []) {
    const name = typeof s === "string" ? s.toLowerCase() : "";
    if (SECRET_RE.test(name)) secrets.push(name); else errors.push(`permissions.secrets: "${s}" is not a valid secret name`);
  }
  for (const c of Array.isArray(perm.capabilities) ? perm.capabilities : []) {
    if (CAPABILITIES.has(c)) capabilities.push(c); else errors.push(`permissions.capabilities: "${c}" is not a known capability`);
  }
  // At most 32 each: every one is shown to the person on the approval card.
  if (Array.isArray(perm.commands) && perm.commands.length > 32) errors.push("permissions.commands: at most 32");
  if (Array.isArray(perm.paths) && perm.paths.length > 32) errors.push("permissions.paths: at most 32");
  for (const cmd of Array.isArray(perm.commands) ? perm.commands : []) {
    const s = typeof cmd === "string" ? cmd.trim() : "";
    // Named one by one, never "*": the person sees and allows each (the approval card).
    if (/^[A-Za-z0-9_+-][A-Za-z0-9._+-]{0,63}$/.test(s)) commands.push(s);
    else errors.push(`permissions.commands: "${cmd}" must be a bare command name, like "ffmpeg"`);
  }
  for (const p of Array.isArray(perm.paths) ? perm.paths : []) {
    const s = typeof p === "string" ? p.trim() : "";
    // Written as it is (no "..", "//" or trailing "/"), short, and plain: the
    // person reads it on the card and allows exactly that folder.
    const resolved = /^[A-Za-z]:[\\/]/.test(s) ? path.win32.resolve(s) : path.posix.resolve(s);
    if (s && s.length <= 512 && resolved === s && !/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/.test(s)) paths.push(s);
    else errors.push(`permissions.paths: "${p}" must be an absolute folder path written plainly (no "..", "//" or "/" at the end), at most 512 characters`);
  }

  // daemons: persistent local compute helpers (require capability "daemon").
  const daemons = [];
  if (m.daemons != null && !Array.isArray(m.daemons)) errors.push("daemons must be an array");
  if (Array.isArray(m.daemons) && m.daemons.length > 8) errors.push("daemons: at most 8");
  for (const [i, d] of (Array.isArray(m.daemons) ? m.daemons.slice(0, 8) : []).entries()) {
    const dName = typeof d?.name === "string" ? d.name.trim() : "";
    const dCmd = typeof d?.command === "string" ? d.command.trim() : "";
    if (!ID_RE.test(dName)) { errors.push(`daemons[${i}].name must match [a-z0-9][a-z0-9_-]{0,63}`); continue; }
    if (!/^[A-Za-z0-9._+-]{1,64}$/.test(dCmd)) { errors.push(`daemons[${i}].command must be a bare executable name`); continue; }
    if (!capabilities.includes("daemon")) { errors.push('daemons requires "daemon" in permissions.capabilities'); continue; }
    if (d?.args != null && (!Array.isArray(d.args) || d.args.length > 64 || d.args.some((x) => typeof x !== "string" || x.length > 1024))) { errors.push(`daemons[${i}].args must be at most 64 strings`); continue; }
    if (daemons.some((x) => x.name === dName)) { errors.push(`daemons[${i}].name "${dName}" is used twice`); continue; }
    const healthUrl = d?.healthUrl != null ? String(d.healthUrl).trim() : null;
    if (healthUrl && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/i.test(healthUrl)) {
      errors.push(`daemons[${i}].healthUrl must be a loopback URL`);
      continue;
    }
    const idleTimeoutMs = d?.idleTimeoutMs != null ? clampInt(d.idleTimeoutMs, 600_000, 1000, 86_400_000) : 600_000;
    daemons.push({
      name: dName,
      command: dCmd,
      args: Array.isArray(d?.args) ? d.args.map(String) : [],
      ...(healthUrl ? { healthUrl } : {}),
      idleTimeoutMs,
    });
  }

  // audio: the POST route Morse sends what it hears to, with app_audio.
  let audio = null;
  if (m.audio != null || capabilities.includes("app_audio")) {
    const p = normPath(m.audio);
    if (!capabilities.includes("app_audio")) errors.push('audio needs "app_audio" in permissions.capabilities');
    else if (!p || /[:*]/.test(p)) errors.push('audio must name one of the feature\'s own POST routes, without parameters (e.g. "/transcribe")');
    else if (!routes.some((r) => r.method === "POST" && r.path === p)) errors.push(`audio names ${p}, but routes has no POST ${p}`);
    else audio = p;
  }

  const lim = m.limits && typeof m.limits === "object" ? m.limits : {};
  const limits = {
    bodyBytes: clampInt(lim.bodyBytes, DEFAULT_LIMITS.bodyBytes, 1, MAX_LIMITS.bodyBytes),
    timeoutMs: clampInt(lim.timeoutMs, DEFAULT_LIMITS.timeoutMs, 100, MAX_LIMITS.timeoutMs),
    memoryMb: clampInt(lim.memoryMb, DEFAULT_LIMITS.memoryMb, 32, MAX_LIMITS.memoryMb),
  };

  const permOut = {
    hosts,
    secrets,
    capabilities,
    ...(commands.length ? { commands } : {}),
    ...(paths.length ? { paths } : {}),
  };
  const manifest = {
    id, title, description, handler, routes, jobs, schedules, database, permissions: permOut, limits,
    ...(audio && { audio }),
    ...(daemons.length ? { daemons } : {}),
  };
  const summary = [
    hosts.length ? `reach ${hosts.join(", ")}` : null,
    secrets.length ? `use secrets: ${secrets.join(", ")}` : null,
    capabilities.length ? `capabilities: ${capabilities.join(", ")}` : null,
    commands.length ? `run commands: ${commands.join(", ")}` : null,
    paths.length ? `access folders: ${paths.join(", ")}` : null,
  ].filter(Boolean).join("; ") || "no outbound access";
  return { ok: errors.length === 0, manifest, errors, permissions: { ...permOut, limits, summary } };
}

// Compile routes into matchers. test(path) -> params | null; throws a
// URIError on a malformed percent-escape (the caller answers 400).
export function compileRoutes(routes) {
  return routes.map((r) => {
    const segs = r.path.split("/").filter(Boolean);
    const wildcard = segs[segs.length - 1] === "*";
    const fixed = wildcard ? segs.slice(0, -1) : segs;
    return {
      method: r.method, handler: r.handler, path: r.path,
      test(path) {
        const parts = path.split("/").filter(Boolean);
        if (wildcard ? parts.length < fixed.length : parts.length !== fixed.length) return null;
        const params = {};
        for (let i = 0; i < fixed.length; i++) {
          const s = fixed[i];
          if (s.startsWith(":")) params[s.slice(1)] = decodeURIComponent(parts[i]);
          else if (s !== parts[i]) return null;
        }
        if (wildcard) params["*"] = parts.slice(fixed.length).map(decodeURIComponent).join("/");
        return params;
      },
    };
  });
}
