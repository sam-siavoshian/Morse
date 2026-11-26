// feature.json schema + validation. A manifest is untrusted-ish: it is written
// by an agent on the user's behalf, so every field is checked and clamped
// before anything is loaded or spawned. validateManifest never throws; it
// returns { ok, manifest, errors, permissions } so the caller (and the UI) can
// show exactly what a feature is asking for before it takes effect.

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SECRET_RE = /^[A-Za-z0-9_.-]{1,128}$/;
const HOST_RE = /^[a-z0-9.-]+(:\d+)?$/; // hostname or hostname:port, lowercased
const METHODS = new Set(["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS", "ALL"]);

// Hard ceilings. A feature may ask for less; it may not exceed these.
export const MAX_LIMITS = {
  bodyBytes: 64 * 1024 * 1024, // 64 MiB
  timeoutMs: 5 * 60 * 1000, // 5 min
  memoryMb: 1024,
};
export const DEFAULT_LIMITS = {
  bodyBytes: 8 * 1024 * 1024, // 8 MiB
  timeoutMs: 30 * 1000,
  memoryMb: 256,
};

function clampInt(v, def, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

// Normalize a route path to "/a/:b/c". Returns null if invalid.
function normPath(p) {
  if (typeof p !== "string" || !p.startsWith("/")) return null;
  // collapse // and strip trailing slash (except root)
  const clean = ("/" + p.split("/").filter(Boolean).join("/")) || "/";
  for (const seg of clean.split("/").slice(1)) {
    if (seg === "*") continue; // wildcard tail
    if (seg.startsWith(":")) {
      if (!/^:[a-zA-Z_][a-zA-Z0-9_]*$/.test(seg)) return null;
    } else if (!/^[a-zA-Z0-9_.~-]+$/.test(seg)) return null;
  }
  return clean;
}

export function validateManifest(raw) {
  const errors = [];
  const m = raw && typeof raw === "object" ? raw : {};

  const id = typeof m.id === "string" ? m.id.trim() : "";
  if (!ID_RE.test(id)) errors.push("id must match [a-z0-9][a-z0-9_-]{0,63}");

  const title = typeof m.title === "string" && m.title.trim() ? m.title.trim() : id;
  const description = typeof m.description === "string" ? m.description.slice(0, 2000) : "";
  const handler = typeof m.handler === "string" && m.handler ? m.handler : "handler.js";
  if (handler.includes("..") || handler.startsWith("/") || handler.includes("\0"))
    errors.push("handler must be a relative file name inside the feature folder");

  const routes = [];
  if (!Array.isArray(m.routes) || m.routes.length === 0) {
    errors.push("routes must be a non-empty array");
  } else {
    for (const [i, r] of m.routes.entries()) {
      const method = typeof r?.method === "string" ? r.method.toUpperCase() : "";
      if (!METHODS.has(method)) { errors.push(`routes[${i}].method invalid`); continue; }
      const path = normPath(r?.path);
      if (!path) { errors.push(`routes[${i}].path invalid`); continue; }
      const fn = typeof r?.handler === "string" && r.handler ? r.handler : "default";
      if (!/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(fn)) { errors.push(`routes[${i}].handler must be an export name`); continue; }
      routes.push({ method, path, handler: fn });
    }
  }

  const perm = m.permissions && typeof m.permissions === "object" ? m.permissions : {};
  const hosts = [];
  for (const h of Array.isArray(perm.hosts) ? perm.hosts : []) {
    const host = typeof h === "string" ? h.trim().toLowerCase() : "";
    if (HOST_RE.test(host)) hosts.push(host);
    else errors.push(`permissions.hosts: "${h}" is not a bare hostname`);
  }
  const secrets = [];
  for (const s of Array.isArray(perm.secrets) ? perm.secrets : []) {
    if (typeof s === "string" && SECRET_RE.test(s)) secrets.push(s);
    else errors.push(`permissions.secrets: "${s}" is not a valid secret name`);
  }
  const capabilities = [];
  for (const c of Array.isArray(perm.capabilities) ? perm.capabilities : []) {
    if (c === "transcribe") capabilities.push(c);
    else errors.push(`permissions.capabilities: "${c}" is not a known capability`);
  }

  const lim = m.limits && typeof m.limits === "object" ? m.limits : {};
  const limits = {
    bodyBytes: clampInt(lim.bodyBytes, DEFAULT_LIMITS.bodyBytes, 1, MAX_LIMITS.bodyBytes),
    timeoutMs: clampInt(lim.timeoutMs, DEFAULT_LIMITS.timeoutMs, 100, MAX_LIMITS.timeoutMs),
    memoryMb: clampInt(lim.memoryMb, DEFAULT_LIMITS.memoryMb, 32, MAX_LIMITS.memoryMb),
  };

  const manifest = { id, title, description, handler, routes, permissions: { hosts, secrets, capabilities }, limits };
  // The exact set of grants the UI should show the person before this takes effect.
  const permissionsRequested = {
    hosts, secrets, capabilities,
    limits,
    summary:
      [hosts.length ? `reach ${hosts.join(", ")}` : null,
       secrets.length ? `use secrets: ${secrets.join(", ")}` : null,
       capabilities.length ? `capabilities: ${capabilities.join(", ")}` : null,
      ].filter(Boolean).join("; ") || "no outbound access",
  };

  return { ok: errors.length === 0, manifest, errors, permissions: permissionsRequested };
}

// Compile a feature's routes into matchers once. Returns an array of
// { method, handler, test(path) -> params|null }.
export function compileRoutes(routes) {
  return routes.map((r) => {
    const segs = r.path.split("/").slice(1); // drop leading ""
    const wildcard = segs[segs.length - 1] === "*";
    const fixed = wildcard ? segs.slice(0, -1) : segs;
    return {
      method: r.method,
      handler: r.handler,
      path: r.path,
      test(path) {
        const parts = path.split("/").slice(1);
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
