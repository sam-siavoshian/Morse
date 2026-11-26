// What the web adapter knows about the pages of a Chromium-family program,
// and where a part may run. Pure functions, no I/O. Internal to the web adapter.
//
// A program shows many pages: a browser's tabs and its own internal pages
// (settings, new tab, history, downloads…), an Electron app's windows and
// <webview>s. Every one of them is a renderer the debugging channel reaches.
//
//   classify(info)         -> { kind, internal, access, why? }
//       kind:   "page" | "internal" | "extension" | "devtools" | "webview" | "other"
//       access: "write" (inspect and change) | "read" (inspect only) | "none"
//   normalizeWhere(where)  -> { page?, url?:[globs], window?, all? } | null (the current page)
//   globToRegExp(glob)     -> RegExp, `*` matching anything, the rest literal
//   matches(where, page, windowOf) -> whether a part with `where` belongs on page
//   screenCode(code, page) -> { ok, reason? } refuses code that reads secrets or
//                             calls the browser's privileged settings API
//
// The boundaries this file holds (Morse's, not the browser's):
//   - pages that show passwords, payment details, saved addresses or other
//     sites' stored data are never read or changed ("none");
//   - pages that hold the browser's security settings (security, privacy,
//     site permissions, certificates, flags, policy, extensions, safe browsing)
//     can be looked at but never changed ("read"), so no part, eval or action
//     changes a security setting on the person's behalf;
//   - DevTools is never touched.
// They are a gate on what Morse does, not a claim that the page is unreachable.

// Schemes a Chromium-family program uses for its own pages.
const INTERNAL_SCHEME = /^(chrome|edge|brave|vivaldi|opera|chrome-untrusted|chrome-search|comet|arc):/i;
const EXTENSION_SCHEME = /^(chrome-extension|extension|moz-extension):/i;
const DEVTOOLS_SCHEME = /^devtools:/i;
const BROWSER = "(?:chrome|edge|brave|vivaldi|opera|comet|arc)";

// Never read, never changed.
export const PROTECTED_PAGE = new RegExp(
  `^${BROWSER}://(?:password-manager|wallet|passwords|settings/(?:passwords|passkeys|autofill|payments|addresses|cookies|siteData|content/all|allSites|clearBrowserData|syncSetup|people/sync))(?:[/?#]|$)`, "i");
// Read-only: the browser's security settings.
export const SECURITY_PAGE = new RegExp(
  `^${BROWSER}://(?:flags|policy|certificate-manager|management|safe-browsing|net-internals|sandbox|extensions|extensions-internals|settings/(?:security|privacy|safetyCheck|content|certificates|privacySandbox|adPrivacy|trackingProtection|manageProfile))(?:[/?#]|$)`, "i");

export function classify(info = {}) {
  const url = String(info.url || "");
  const type = info.type;
  if (DEVTOOLS_SCHEME.test(url)) return { kind: "devtools", internal: true, access: "none", why: "DevTools is not changed by Morse" };
  if (type !== "page" && type !== "webview") return { kind: "other", internal: false, access: "none", why: `a ${type || "non-page"} target has no page to change` };
  if (PROTECTED_PAGE.test(url)) return { kind: "internal", internal: true, access: "none", why: "this page shows passwords, payment details or other sites' stored data; Morse doesn't read or change it" };
  if (SECURITY_PAGE.test(url)) return { kind: "internal", internal: true, access: "read", why: "this page holds the program's security settings; Morse can look at it but won't change it" };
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
  return Object.keys(out).length ? out : null;
}

// Does this part reach beyond the pages open right now?
export const reachesNewPages = w => !!w && !w.page && !!(w.url || w.window != null || w.all);

const escape = s => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
export function globToRegExp(glob) {
  return new RegExp("^" + String(glob).split("*").map(escape).join(".*") + "$", "i");
}

// One RegExp source for a list of globs (for the in-page guard).
export function globsSource(globs) {
  return globs.map(g => globToRegExp(g).source).join("|");
}

export function urlMatches(where, url) {
  if (!where?.url) return true;
  return where.url.some(g => globToRegExp(g).test(String(url || "")));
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

// ---- code that is out of bounds ------------------------------------------------

const SECRET_READS = [
  [/\bdocument\s*\.\s*cookie\b/, "reads the page's cookies"],
  [/\bcookieStore\b/, "reads the page's cookies"],
  [/\bnavigator\s*\.\s*credentials\s*\.\s*get\b/, "reads saved credentials"],
  [/\b(passwordsPrivate|autofillPrivate)\b|\bchrome\s*\.\s*cookies\b/, "reads saved passwords, autofill data or cookies"],
];
const PRIVILEGED = [
  [/\bchrome\s*\.\s*(send|[A-Za-z]+Private)\b/, "calls the program's privileged settings API"],
  [/\b(sendWithPromise|addWebUiListener|settingsPrivate|setPrefValue)\b/, "calls the program's privileged settings API"],
];

export function screenCode(code, page = null) {
  const text = String(code || "");
  for (const [rx, what] of SECRET_READS) if (rx.test(text)) return { ok: false, reason: `out of bounds: this code ${what}. Morse never reads or exports passwords, cookies or other sites' stored data.` };
  if (!page || page.internal) {
    for (const [rx, what] of PRIVILEGED) if (rx.test(text)) return { ok: false, reason: `out of bounds: this code ${what}. Morse changes how the program's own pages look and behave, not its settings on your behalf.` };
  }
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
