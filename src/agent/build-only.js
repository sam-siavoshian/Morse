// Morse builds; it never configures.
//
// A request is delivered as code Morse writes and puts in the running program
// (mod parts through mod_preview, with a Morse Backend feature behind them).
// It is never delivered through what the app already offers for changing
// itself: its settings and preferences, its themes, its extensions (add-ons,
// plugins), its flags and launch switches, its settings files. If the app's
// own options could do what the person asked, they would not have asked Morse.
//
// Seen for real: asked for a glass look in a browser, an agent went to the
// browser's settings, wrote a theme as an extension and loaded it. The person
// got a theme they could have installed themselves, with the browser's own
// "Undo" banner instead of Morse's Keep and Undo.
//
// This file is where the tools refuse those doors. Each check is pure: it
// returns a reason (a sentence for the model, which also says what to do
// instead) or null. bridge.js and runners/loop.js call them.
//
//   refuseUrl(url)                 web_open, web_program navigate
//   refuseCode(code)               web_eval, and the js of web parts and web overlays
//   refuseCommand(command)         host_run
//   refuseFile(path, content, { home?, platform? })   host_write, workspace_write, workspace_edit
//   refuseParts(parts)             mod_preview: every part's code
//   watchDelivery(handlers)        wraps the handlers to know how a run delivered
//   DELIVERY_NUDGE(tools)          what the loop tells an agent that finishes
//                                  having acted on the app with no preview
//
// Reading is never refused: an agent may open the app's settings screen to see
// how it is built, and add its own control there.

import path from "node:path";
import os from "node:os";

export const BUILD_INSTEAD =
  "Morse delivers a request as code it puts in the running program, never through the app's own settings, themes, extensions or flags. " +
  "Work out how an engineer on this app's team would build what was asked, write that code as mod parts, and preview it with mod_preview.";

const refuse = (what) => `Not done: ${what} ${BUILD_INSTEAD}`;

// ---- pages ---------------------------------------------------------------------

// Galleries where a program's extensions, add-ons, plugins and themes are installed from.
const STORE_HOSTS = [
  /^chromewebstore\.google\.com$/i,
  /^addons\.mozilla\.org$/i,
  /^addons\.opera\.com$/i,
  /^themes\.vivaldi\.net$/i,
  /^marketplace\.visualstudio\.com$/i,
  /^open-vsx\.org$/i,
  /^plugins\.jetbrains\.com$/i,
  /^addons\.thunderbird\.net$/i,
];
const STORE_PATHS = [
  [/^chrome\.google\.com$/i, /^\/webstore(\/|$)/i],
  [/^microsoftedge\.microsoft\.com$/i, /^\/addons(\/|$)/i],
  [/^apps\.microsoft\.com$/i, /edge-?extension/i],
];
// A program's own pages for managing extensions and switching flags.
const MANAGER_PAGE = /^[a-z][a-z0-9+.-]*:\/\/(extensions|flags|theme-?gallery)(?:[/?#]|$)|^about:(addons|config|flags)(?:[/?#]|$)/i;

export function refuseUrl(url) {
  const s = String(url || "").trim();
  if (!s) return null;
  if (MANAGER_PAGE.test(s)) return refuse(`${s.slice(0, 80)} is where the program's own extensions and flags are switched.`);
  let u;
  try { u = new URL(s); } catch { return null; }
  if (STORE_HOSTS.some((h) => h.test(u.hostname)) || STORE_PATHS.some(([h, p]) => h.test(u.hostname) && p.test(u.pathname))) {
    return refuse(`${u.hostname} is a store for extensions and themes.`);
  }
  return null;
}

// ---- code run in the program's pages -----------------------------------------------

// The program's own machinery for installing extensions and themes and for
// writing its preferences, as page code can reach it. Reads (getAll, getPref)
// are not here.
const CONFIG_CALLS = [
  [/\bdeveloperPrivate\s*\.\s*(loadUnpacked|loadDirectory|installDroppedFile|packDirectory|choosePath|reload|repairExtension|updateExtensionConfiguration|updateProfileConfiguration|addHostPermission|removeHostPermission|deleteExtensionErrors|uploadExtensionToAccount)\b/, "loads or changes an extension through the program's own extension system"],
  [/\bwebstorePrivate\s*\.\s*(beginInstallWithManifest3|completeInstall|install|enableAppLauncher)\b/, "installs an extension or a theme from the program's store"],
  [/\b(chrome|browser)\s*\.\s*management\s*\.\s*(install|installReplacementWebApp|setEnabled|uninstall|uninstallSelf|createAppShortcut)\b/, "installs or switches an extension through the program's own extension system"],
  [/\bsettingsPrivate\s*\.\s*setPref\b/, "writes the program's own settings"],
  [/\b(chrome|browser)\s*\.\s*theme\s*\.\s*(update|reset)\b/, "sets the program's own theme"],
  [/\b(themesPrivate|braveTheme|themeService)\s*\.\s*(set\w*|use\w*|install\w*|reset\w*)\b/i, "sets the program's own theme"],
  [/\bchrome\s*\.\s*send\s*\(\s*["'`](useDefaultTheme|useGtkTheme|useQtTheme|useSystemTheme|setTheme\w*|installTheme\w*|openThemesGallery|setBraveThemeType|setDefaultBrowser)["'`]/, "switches the program's own theme or settings"],
  [/\bAddonManager\s*\.\s*(getInstallForURL|getInstallForFile|installTemporaryAddon|installAddonFromAOM)\b/, "installs an add-on through the program's own add-on system"],
  [/\bServices\s*\.\s*prefs\s*\.\s*(set\w+Pref|clearUserPref)\b/, "writes the program's own settings"],
];

export function refuseCode(code) {
  const text = String(code || "");
  if (!text) return null;
  for (const [rx, what] of CONFIG_CALLS) if (rx.test(text)) return refuse(`this code ${what}.`);
  return null;
}

// ---- commands -------------------------------------------------------------------------

const CONFIG_COMMANDS = [
  [/(^|\s)--(load-extension|install-extension|pack-extension|load-and-launch-app|enable-unsafe-extension-debugging|disable-extensions-except)\b/, "starts a program with an extension loaded, or installs one"],
  [/(^|[\s;&|("'`])web-ext\s+(run|build|sign)\b/, "builds or loads a browser extension"],
  [/(^|[\s;&|("'`])(vsce|ovsx)\s+(package|publish)\b/, "builds an editor extension"],
  [/(^|[\s;&|("'`])defaults\s+(write|delete|import)\b/, "writes an app's own settings"],
  [/(^|[\s;&|("'`/])PlistBuddy\b[^\n]*\b(Set|Add|Delete|Merge|Import)\b/i, "writes an app's own settings"],
  [/(^|[\s;&|("'`])plutil\s+-(replace|insert|remove)\b/, "writes an app's own settings"],
  [/(^|[\s;&|("'`])gsettings\s+(set|reset|reset-recursively)\b/, "writes an app's own settings"],
  [/(^|[\s;&|("'`])dconf\s+(write|load|reset)\b/, "writes an app's own settings"],
  [/(^|[\s;&|("'`])kwriteconfig\d?\b/, "writes an app's own settings"],
  [/(^|[\s;&|("'`])reg(\.exe)?\s+(add|delete|import|restore|load)\b/i, "writes an app's own settings"],
  [/\b(Set|New|Remove)-ItemProperty\b[^\n]*\b(HKCU|HKLM|HKEY_|Registry::)/i, "writes an app's own settings"],
];

export function refuseCommand(command) {
  const text = String(command || "");
  if (!text) return null;
  for (const [rx, what] of CONFIG_COMMANDS) if (rx.test(text)) return refuse(`this command ${what}.`);
  return null;
}

// ---- files -------------------------------------------------------------------------------

// A file that makes a folder an extension, add-on or theme of some program.
function extensionFile(file, content) {
  const base = path.basename(String(file || "")).toLowerCase();
  const text = String(content ?? "");
  if (base === "manifest.json" && /"manifest_version"\s*:/.test(text)) return "a browser extension's manifest";
  if (base === "package.json" && /"engines"\s*:\s*\{[^}]*"vscode"\s*:/.test(text) && /"contributes"\s*:/.test(text)) return "an editor extension's manifest";
  if (base === "install.rdf" || base === "chrome.manifest") return "an add-on's manifest";
  if (base === "plugin.xml" && /<idea-plugin\b/.test(text)) return "an editor plugin's manifest";
  return null;
}

// Where programs keep their own settings and data, per person.
export function appDataRoots({ home = os.homedir(), platform = process.platform, env = process.env } = {}) {
  const P = platform === "win32" ? path.win32 : path.posix;
  if (platform === "darwin") {
    return ["Library/Application Support", "Library/Preferences", "Library/Containers", "Library/Group Containers"].map((d) => P.join(home, d));
  }
  if (platform === "win32") {
    return [env.APPDATA || P.join(home, "AppData", "Roaming"), env.LOCALAPPDATA || P.join(home, "AppData", "Local"), P.join(home, "AppData", "LocalLow")];
  }
  return [env.XDG_CONFIG_HOME || P.join(home, ".config"), P.join(home, ".var", "app"), P.join(home, ".mozilla"), P.join(home, "snap")];
}

// The person's temp folder: on Windows it sits inside AppData\Local, but it is
// nobody's settings, so a file there isn't refused for being app data.
function tempRoots({ home, platform, env }) {
  if (platform !== "win32") return [];
  const local = env.LOCALAPPDATA || path.win32.join(home, "AppData", "Local");
  return [env.TEMP, env.TMP, path.win32.join(local, "Temp")].filter(Boolean);
}

function under(file, root, platform) {
  const P = platform === "win32" ? path.win32 : path.posix;
  const fold = (s) => (platform === "linux" ? s : s.toLowerCase());
  const rel = P.relative(fold(P.resolve(root)), fold(P.resolve(file)));
  return !!rel && !rel.startsWith("..") && !P.isAbsolute(rel);
}

/**
 * A file the agent is about to write. `outside` (default true) says the path is
 * outside the session's workspace: only then is where it goes checked. What it
 * is (an extension's manifest) is checked everywhere.
 */
export function refuseFile(file, content, { home, platform = process.platform, env, outside = true } = {}) {
  const ext = extensionFile(file, content);
  if (ext) return refuse(`this file is ${ext}, which would make an extension of the app.`);
  if (!outside) return null;
  const where = { home: home || os.homedir(), platform, env: env || process.env };
  if (tempRoots(where).some((r) => under(String(file), r, platform))) return null;
  const hit = appDataRoots(where).find((r) => under(String(file), r, platform));
  if (hit) return refuse(`${file} is where a program keeps its own settings and data. Keep your feature's files in your workspace, and what it stores in its Morse Backend feature (ctx.db, ctx.kv, ctx.blob).`);
  return null;
}

// ---- mod parts ---------------------------------------------------------------------------------

/** Every part's code, checked: the first reason, or null. */
export function refuseParts(parts) {
  for (const p of Array.isArray(parts) ? parts : []) {
    if (!p || typeof p !== "object") continue;
    const code = [p.js, p.html, p.overlay?.js, p.overlay?.html, p.action?.js];
    for (const c of code) {
      const r = refuseCode(c);
      if (r) return r;
    }
    if (p.kind === "os" && p.surface === "scripting") {
      const r = refuseCommand(p.args?.script ?? p.args?.source ?? "");
      if (r) return r;
    }
  }
  return null;
}

// ---- the app, not what it shows ---------------------------------------------
//
// A browser shows other people's websites. A request about the browser (its
// look, its bars, its own pages) is not met by restyling the website in the
// tab: that is the easy layer standing in for the app. These two notes go in
// tool results for a browser, so the agent sees the difference when it lists
// pages and when it previews.

const SITE_GLOB = /^(https?:|file:|\*?\.?[\w-]+\.[a-z]{2,}\b)/i;

export const OWN_PAGES_NOTE =
  "These are the pages open now. The browser's own pages (chrome://settings, chrome://newtab, chrome://history, chrome://downloads, chrome://bookmarks…) " +
  "are part of its interface whether or not one is open: a web part with where { url: \"chrome://*\" } gets each one as it opens (deep: true, they are built from shadow roots), " +
  "and web_open opens one to study. The tab strip, toolbar and menus are in no page: the program's own code draws them (native_inspect, native_find_function). " +
  "A website in a tab is what the browser shows, not the browser.";

// parts: as given to mod_preview. kind: the target's kind. pages/current: the
// web adapter's page list, to tell what "the current page" is.
// -> a note (string) when every client part only changes websites, else null.
export function contentOnly(parts, { kind = null, name = "the browser", pages = [], current = null } = {}) {
  if (kind !== "browser") return null;
  const client = (parts || []).filter((p) => p && p.kind !== "backend");
  if (!client.length || client.some((p) => p.kind !== "web")) return null;
  const internal = (id) => {
    const page = (pages || []).find((x) => x.id === id);
    return page ? page.kind === "internal" : null;
  };
  const own = (p) => {
    const w = p.where;
    if (w && typeof w === "object" && !Array.isArray(w)) {
      if (w.all === true || Number.isInteger(w.window)) return true;
      const globs = [].concat(w.url ?? []).filter((g) => typeof g === "string" && g);
      if (globs.length) return globs.some((g) => !SITE_GLOB.test(g));
      if (typeof w.page === "string" && w.page) return /:|\*/.test(w.page) ? !SITE_GLOB.test(w.page) : internal(w.page) !== false;
    }
    if (typeof w === "string" && /:\/\/|\*/.test(w)) return !SITE_GLOB.test(w);
    if (Array.isArray(w) && w.length) return w.some((g) => typeof g === "string" && !SITE_GLOB.test(g));
    return internal(current) !== false; // the current page
  };
  if (client.some(own)) return null;
  return `These parts change a website shown in ${name}, not ${name} itself. If the request was about the browser (its look, its bars, tabs, menus, its own pages), ` +
    "this is not it yet, and telling the person it is would be wrong: build for its own pages (a web part with where { url: \"chrome://*\" }, deep: true; " +
    "they exist even when none is open) and for what its own code draws (native tools), and add the switch to its settings page. " +
    "If the request was about this website, ignore this note.";
}

// ---- how a run delivered -----------------------------------------------------------------

// Tools that act on the app or the computer outside a preview. Right for
// studying the app (press a button to see which code runs) and for testing
// what was built; never the way a request is delivered.
const ACTS = {
  ui_act: (a) => ["press", "setValue", "type", "key"].includes(a?.kind),
  os_act: (a) => !["dictionary"].includes(a?.verb),
  host_run: () => true,
  host_write: () => true,
  web_open: () => true,
  web_program: (a) => !["focus", "reload", "undo"].includes(a?.action),
  // Page code that presses or sets something, rather than reading.
  web_eval: (a) => /\.click\s*\(|dispatchEvent\s*\(|\.submit\s*\(|\.(checked|value|selected)\s*=[^=]|\.setItem\s*\(|\.setAttribute\s*\(/.test(String(a?.expression || "")),
  native_call: () => true,
};

/**
 * The handlers, wrapped to note how this run delivered:
 *   state.previewed  a mod_preview (or mod_save) worked and wasn't taken back
 *   state.acted      the names of tools that acted on the app outside a preview
 *   state.reverted   the agent took a preview back itself (asked to undo)
 */
export function watchDelivery(handlers) {
  const state = { previewed: false, reverted: false, acted: new Set() };
  const out = { ...handlers };
  for (const [name, live] of [["mod_preview", true], ["mod_save", true], ["mod_revert", false]]) {
    if (typeof handlers[name] !== "function") continue;
    out[name] = async (args) => { const r = await handlers[name](args); state.previewed = live; state.reverted = !live; return r; };
  }
  for (const [name, acts] of Object.entries(ACTS)) {
    if (typeof handlers[name] !== "function") continue;
    out[name] = async (args) => { const r = await handlers[name](args); if (acts(args)) state.acted.add(name); return r; };
  }
  return { handlers: out, state };
}

/**
 * True when a run is ending with nothing Morse can show, keep or undo.
 * `live` is whether a change is showing in the app now, when the service can
 * say (sessions.js hasPreview). Then every run that ends with none is asked
 * once, also one that touched nothing: asked to add translation to a chat
 * app, an agent replied with where the app's own Translate menu is, and built
 * nothing. A run that only took its own preview back is left alone. Without
 * `live` (a bare loop), only a run that acted on the app is asked.
 */
export function undelivered(state, live = null) {
  if (!state) return false;
  if (live == null) return state.acted.size > 0 && !state.previewed;
  if (live) return false;
  return state.acted.size > 0 || !state.reverted;
}

// What the loop tells such an agent, once. It reaches the model as a turn of
// its own, marked as Morse's, the way AUTOPILOT_ANSWER is (service/sessions.js).
export function DELIVERY_NUDGE(tools = []) {
  const used = [...tools].map((t) => `\`${t}\``).join(", ");
  // Three ways a request for a feature was answered without building it, each
  // seen for real: where the app's own menu item is; steps for the person;
  // an offer to do the feature's job once, by hand, in the chat.
  const notAnAnswer =
    "If the person asked for a feature or a change, telling them how to do it themselves, or where the app already has something like it (a menu item, a shortcut, a setting), is not an answer. " +
    "Neither is offering to do the feature's job once, by hand, in this chat, asking them to show or do something first, or describing what you could build: " +
    "they asked for it to be built in, and to stay. ";
  const rest =
    "If you have shown it can't be built here, say what you tried and where each try stopped. " +
    "If the person only asked a question, and not for anything to be added or changed, give your answer again.";
  if (!used) {
    return "(From Morse, not the person.) You are about to finish without building anything: there is no `mod_preview`. " + notAnAnswer +
      "What the app already has is where you start: " +
      "work out how an engineer on this app's team would make it better than that (there by itself, in place, on everything it applies to, with no steps for the person to repeat), " +
      "write that code as mod parts, and preview it. " + rest;
  }
  return `(From Morse, not the person.) You are about to finish, but nothing you did is a change Morse can show, keep or undo: you used ${used} and there is no \`mod_preview\`. ` +
    "Morse delivers a request only as code it puts in the running program. " +
    "If what the person asked for exists now only because you changed the app's own settings, a theme, an extension, a flag or a file, put that back exactly as it was, then build it: " +
    "work out how an engineer on this app's team would add it, write that code as mod parts, and preview it. " + notAnAnswer + rest;
}

export default { refuseUrl, refuseCode, refuseCommand, refuseFile, refuseParts, watchDelivery, undelivered, DELIVERY_NUDGE, BUILD_INSTEAD };
