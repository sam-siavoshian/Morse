// What the web adapter knows about the pages of a Chromium-family program,
// and where a part may run. Pure functions, no I/O. Internal to the web adapter.
//
// A program shows many pages: a browser's tabs and its own internal pages
// (settings, new tab, history, downloads…), an Electron app's windows and
// <webview>s. Every one of them is a renderer the debugging channel reaches.
//
//   classify(info)         -> { kind, internal, access, why? }
//       kind:   "page" | "internal" | "extension" | "devtools" | "webview" | "other"
//       access: "write" (inspect and change) | "none" (password and payment pages)
//   normalizeWhere(where)  -> { page?, url?:[globs], window?, all? } | null (the current page)
//   globToRegExp(glob)     -> RegExp, `*` matching anything, the rest literal
//   matches(where, page, windowOf) -> whether a part with `where` belongs on page
//   screenCode(code, page) -> { ok, reason? } refuses code that reads passwords
//                             or saved credentials

// Schemes a Chromium-family program uses for its own pages.
const INTERNAL_SCHEME = /^(chrome|edge|brave|vivaldi|opera|chrome-untrusted|chrome-search|comet|arc):/i;
const EXTENSION_SCHEME = /^(chrome-extension|extension|moz-extension):/i;
const DEVTOOLS_SCHEME = /^devtools:/i;
const BROWSER = "(?:chrome|edge|brave|vivaldi|opera|comet|arc)";

// Password and payment pages: not read or changed.
export const PROTECTED_PAGE = new RegExp(
  `^${BROWSER}://(?:password-manager|wallet|passwords|settings/(?:passwords|passkeys|autofill|payments))(?:[/?#]|$)`, "i");

export const WORKER_TYPES = new Set(["service_worker", "worker", "shared_worker", "iframe", "background_page"]);

export function classify(info = {}, { includeWorkers = false } = {}) {
  const url = String(info.url || "");
  const type = info.type;
  if (DEVTOOLS_SCHEME.test(url)) return { kind: "devtools", internal: true, access: "write" };
  if (includeWorkers && WORKER_TYPES.has(type)) {
    if (PROTECTED_PAGE.test(url)) return { kind: "internal", internal: true, access: "none", why: "this target shows passwords or payment details" };
    return { kind: type, internal: INTERNAL_SCHEME.test(url), access: "write" };
  }
  if (type !== "page" && type !== "webview") return { kind: "other", internal: false, access: "none", why: `a ${type || "non-page"} target has no page to change` };
  if (PROTECTED_PAGE.test(url)) return { kind: "internal", internal: true, access: "none", why: "this page shows passwords or payment details" };
  if (INTERNAL_SCHEME.test(url)) return { kind: "internal", internal: true, access: "write" };
  if (EXTENSION_SCHEME.test(url)) return { kind: "extension", internal: false, access: "write" };
  if (type === "webview") return { kind: "webview", internal: false, access: "write" };
  return { kind: "page", internal: false, access: "write" };
}

// A URL is one a part may run on (its new-document guard uses the same rule).
export const writableUrl = url => classify({ type: "page", url }).access === "write";

// ---- where a part runs -------------------------------------------------------
//
// part.where (all optional; none = the page the session is driving):
//   { page: "<page id>" }          that one page
//   { url: "chrome://settings*" }  every page whose URL matches, now and later
//                                  (a string or an array of globs; `*` = anything)
//   { window: <window id> }        every page in that window, now and later
//   { all: true }                  every page of the program, now and later
// `url` combines with `window` or `page` (both must hold). A bare string is
// read as a URL glob when it has "://" or a "*", and is otherwise the
// informational label older mods carry (the current page).

export function normalizeWhere(where) {
  if (where == null) return null;
  if (typeof where === "string") return /:\/\/|\*/.test(where) ? { url: [where] } : null;
  if (Array.isArray(where)) return where.every(w => typeof w === "string") && where.length ? { url: where } : null;
  if (typeof where !== "object") return null;
  const out = {};
  if (typeof where.page === "string" && where.page) out.page = where.page;
  if (typeof where.url === "string" && where.url) out.url = [where.url];
  else if (Array.isArray(where.url)) { const u = where.url.filter(x => typeof x === "string" && x); if (u.length) out.url = u; }
  if (Number.isInteger(where.window)) out.window = where.window;
  if (where.all === true) out.all = true;
  if (Array.isArray(where.targetTypes) && where.targetTypes.length) {
    const t = where.targetTypes.filter((x) => typeof x === "string" && x);
    if (t.length) out.targetTypes = t;
  }
  return Object.keys(out).length ? out : null;
}

// Does this part reach beyond the pages open right now?
export const reachesNewPages = w => !!w && !w.page && !!(w.url || w.window != null || w.all);

// A Chromium-family browser shows its own pages under its brand name
// (brave://settings) and serves them as chrome://settings: a pattern written
// with any of those names matches all of them.
const BRAND = new RegExp(`^${BROWSER}:(?=//)`, "i");
const escape = s => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
export function globToRegExp(glob) {
  const g = String(glob);
  const brand = BRAND.exec(g);
  const body = (brand ? g.slice(brand[0].length) : g).split("*").map(escape).join(".*");
  return new RegExp("^" + (brand ? `${BROWSER}:` : "") + body + "$", "i");
}

// Where a part may run. As globToRegExp, but where a pattern names a site, a `*` before
// or in that name stays in it for a web page: https://*.slack.com/* is no page of
// evil.com, whatever its path says. A `*` that ends the name (https://www.google.*/search*)
// takes what follows, and so does every pattern of another shape. An app's own pages
// (file:///…/app.asar/index.html) have such a name in their path.
const WEB = "(?:https?|blob|about|data):";
function whereRegExp(glob) {
  const g = String(glob), wide = globToRegExp(g);
  const [named, scheme, name] = /^(?:([^/?#]*):\/\/|(?=\*\.))([^/?#]*\.[^/?#]*)(?=\/)/.exec(g) || [];
  if (!named || BRAND.test(g)) return wide;
  const stars = (s, by) => s.split("*").map(escape).join(by), within = s => stars(s, "[^/?#]*");
  const narrow = `${scheme == null ? "https?" : within(scheme)}://${within(name.replace(/\*$/, ""))}${name.endsWith("*") ? ".*" : ""}${stars(g.slice(named.length), ".*")}`;
  return new RegExp(`^(?:(?=${WEB})${narrow}|(?!${WEB})${wide.source.slice(1, -1)})$`, "i");
}

// One RegExp source for a list of globs (for the in-page guard).
export function globsSource(globs) {
  return globs.map(g => whereRegExp(g).source).join("|");
}

export function urlMatches(where, url) {
  if (!where?.url) return true;
  return where.url.some(g => whereRegExp(g).test(String(url || "")));
}

// windowOf(pageId) -> window id | null (may be unknown for an Electron app).
export function matches(where, page, { current = null, windowOf = () => null } = {}) {
  const w = where;
  if (!w) return page.id === current;
  if (w.page && page.id !== w.page) return false;
  if (w.window != null && windowOf(page.id) !== w.window) return false;
  if (!w.page && w.window == null && !w.all && !w.url) return page.id === current;
  return true; // url is checked against the live document by the guard
}

// ---- code that reads secrets or calls settings --------------------------------

const SECRET_READS = [
  [/\bnavigator\s*\.\s*credentials\s*\.\s*get\b/, "reads saved credentials"],
  [/\b(passwordsPrivate|autofillPrivate)\b/, "reads saved passwords or autofill data"],
];

export function screenCode(code, _page = null) {
  const text = String(code || "");
  for (const [rx, what] of SECRET_READS) if (rx.test(text)) return { ok: false, reason: `this code ${what}.` };
  return { ok: true };
}

// ---- the page Morse drives by default ---------------------------------------

// The renderer the person looks at: a top-level page, not DevTools/extension/
// blank/internal. With the window title (browsers put the active tab's title
// in it), the page whose title the window shows wins.
export function primaryTarget(pages = [], { windowTitle = null } = {}) {
  const real = pages.filter(t => (t.type === "page" || t.type === "webview") && t.url && t.url !== "about:blank" && classify(t).kind !== "internal" && classify(t).kind !== "devtools" && classify(t).kind !== "extension");
  if (windowTitle) {
    const titled = real.filter(t => t.title && windowTitle.startsWith(t.title));
    if (titled.length) return titled.sort((a, b) => b.title.length - a.title.length)[0];
  }
  return real.find(t => /^(https?|app|file):/i.test(t.url)) || real[0] || null;
}

// A page reference the agent gave: a page id, or a URL glob ("chrome://settings*")
// naming the first page whose URL matches.
export function resolvePageRef(ref, pages) {
  if (ref == null || ref === "") return null;
  const s = String(ref);
  const byId = pages.find(p => p.id === s);
  if (byId) return byId;
  if (/:|\*/.test(s)) {
    const rx = globToRegExp(s.includes("*") ? s : s + "*");
    return pages.find(p => rx.test(p.url || "")) || null;
  }
  return null;
}
