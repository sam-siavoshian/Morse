// The `morse` tools: the handler table Morse's tool loop (runners/loop.js)
// runs each tool call against, inside the service. Morse's models call these
// tools; they act on the person's own app through the adapter sessions, the
// mods and the Morse Backend, which the service owns.
//
//   createToolHandlers(deps)   the handler table
//   inWorkspace(workspace, p)  a path inside the session's workspace, or a ToolError

import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { existsSync, realpathSync, lstatSync, promises as fs } from "node:fs";
import { MAX_IMAGE_BASE64_CHARS, normalisePlan } from "./tools.js";
import { codeFor } from "../rea/code.js";
import { paths } from "../shared/paths.js";
import { sensitiveRoots as sharedSensitiveRoots, isSensitive, isAutorun } from "../../backend/src/sensitive.js";
import { checkParts, checkFeature, checkFile, formatProblems } from "./code-check.js";
import { perceiveImage, perceiveWindow } from "../vision/index.js";
import { synthesizeSignature } from "../adapters/native/sigscan.js";
import { refuseUrl, refuseCode, refuseCommand, refuseFile, refuseParts, contentOnly, OWN_PAGES_NOTE } from "./build-only.js";

export class ToolError extends Error {}

// Morse builds a request as code; the app's own settings, themes, extensions
// and flags are never the way (build-only.js). A reason is a refusal.
const built = (reason) => { if (reason) throw new ToolError(reason); };

const WEB_ACTIONS = new Set(["focus", "navigate", "reload", "move", "window", "downloads", "permission", "badge"]);

// ---- handler table (service side) -------------------------------------------
// deps, as runAgent passes them (see index.js for the full shape):
//   target, dossier, workspace (required), emit(event), ask({question, choices})
//   approveHost({ action: "run"|"read"|"write", command?, cwd?, env?, path? }) → true when the
//             person OKs it on the overlay's card, or at once when autopilot is on (the
//             service decides, src/service/sessions.js). Without it, the host tools refuse.
//   autopilot()? → true when Morse acts without asking (the `autonomy` setting): host_run then
//             takes long commands and any printable text, since no card has to show them.
//   sessions: { web:{inspect, eval, pages?, program?}, native:{inspect, hook}, ui:{tree, act, screenshot} }
//             web.pages() and web.program(action) are the adapter session's; when the
//             service passes only inspect, they go through inspect({what:"pages"}) and
//             inspect({what:"program", action}), which the web adapter answers too.
//   mods: { preview(parts), revert(handle), save({title}) }
//   backend: { deployFeature(absDir), call({feature, method, path, body, headers}), logs({feature, limit?}) }
//   code(file)?  → a CodeView (src/rea/code.js) for one binary; default: a
//                  shared one from codeFor(). Used by the native code tools.
// A missing capability is a ToolError the model can read, never a crash.

export function createToolHandlers(deps) {
  if (!deps?.workspace) throw new Error("createToolHandlers needs deps.workspace");
  const sessions = deps.sessions || {};
  const need = (cap, what) => {
    if (!cap) throw new ToolError(`${what} is not available for this app.`);
    return cap;
  };
  const required = (args, ...keys) => {
    for (const k of keys) if (args[k] == null || args[k] === "") throw new ToolError(`Missing \`${k}\`.`);
  };

  // A program action; its handle comes back as the plain id web_program undo takes.
  const webAction = async (action) => {
    const web = need(sessions.web, "The web adapter");
    const res = typeof web.program === "function" ? await web.program(action) : await web.inspect({ what: "program", action });
    return res && typeof res === "object" && res.handle && typeof res.handle === "object" ? { ...res, handle: res.handle.id } : res;
  };

  const targetNow = () => (typeof deps.currentTarget === "function" ? deps.currentTarget() : null) ?? deps.target ?? null;
  const webPages = async () => {
    const web = need(sessions.web, "The web adapter");
    return typeof web.pages === "function" ? web.pages() : web.inspect({ what: "pages" });
  };

  return {
    async target_info() { return targetNow(); },

    async dossier({ section = "summary" } = {}) {
      const d = (typeof deps.currentDossier === "function" ? deps.currentDossier() : null) || deps.dossier;
      if (!d) return { note: "REA has no dossier for this app yet (it may still be building one). Don't wait for it: find code with native_find_function / native_function_code, or the `rea` tools." };
      if (section === "all") return d;
      return { [section]: d[section] ?? null };
    },

    async web_inspect(args = {}) { return need(sessions.web, "The web adapter").inspect(args); },
    async web_modules(args = {}) {
      if (!args.query && args.module == null) throw new ToolError("web_modules needs `query` (text to find) or `module` (an id from a search).");
      const q = { what: "modules" };
      for (const k of ["query", "regex", "caseSensitive", "module", "offset", "limit", "page"]) if (args[k] != null) q[k] = args[k];
      return need(sessions.web, "The web adapter").inspect(q);
    },
    async web_endpoints(args = {}) {
      const q = { what: "endpoints" };
      for (const k of ["page", "filter", "reset", "limit"]) if (args[k] != null) q[k] = args[k];
      return need(sessions.web, "The web adapter").inspect(q);
    },
    async web_theme(args = {}) {
      const q = { what: "theme" };
      for (const k of ["page", "root", "sample"]) if (args[k] != null) q[k] = args[k];
      return need(sessions.web, "The web adapter").inspect(q);
    },
    async web_eval(args = {}) {
      required(args, "expression");
      built(refuseCode(args.expression));
      const web = need(sessions.web, "The web adapter");
      if (args.page) return web.inspect({ what: "eval", expression: String(args.expression), page: String(args.page) });
      return web.eval(String(args.expression));
    },
    async web_pages() {
      const res = await webPages();
      // A browser's own pages and bars are its interface too, open or not.
      return targetNow()?.kind === "browser" && res && typeof res === "object" ? { ...res, note: OWN_PAGES_NOTE } : res;
    },
    async web_open(args = {}) {
      required(args, "url");
      built(refuseUrl(args.url));
      return webAction({ kind: "open", url: String(args.url), ...(args.window != null && { window: args.window }), ...(args.background && { background: true }) });
    },
    async web_close(args = {}) {
      required(args, "page");
      return webAction({ kind: "close", page: String(args.page) });
    },
    async web_program(args = {}) {
      required(args, "action");
      const { action, ...rest } = args;
      if (action === "undo") {
        required(args, "handle");
        return webAction({ kind: "undo", handle: { adapter: "web", program: true, id: String(args.handle) } });
      }
      if (!WEB_ACTIONS.has(action)) throw new ToolError(`Unknown action \`${action}\`.`);
      if (action === "navigate") built(refuseUrl(args.url));
      return webAction({ kind: action, ...rest });
    },

    async native_inspect(args = {}) { return need(sessions.native, "The native adapter").inspect(args); },
    async native_hook(args = {}) {
      required(args, "target", "action");
      if (args.action.kind !== "observe") {
        throw new ToolError("native_hook only observes. To change behaviour, preview a native part with a 'replace' action through mod_preview.");
      }
      const r = await crashAware(deps, () => need(sessions.native, "The native adapter").hook({ target: args.target, action: args.action }));
      const check = await nativeCheck(deps, { waitMs: deps.nativeSettleMs ?? 300 });
      return check?.crashed ? { ...r, ...check } : r;
    },

    async ui_tree(args = {}) { return need(sessions.ui, "The ui adapter").tree(args); },
    async ui_act(args = {}) {
      required(args, "kind");
      const hasIdent = typeof args.identifier === "string" && args.identifier.length > 0;
      const hasPos = args.position && typeof args.position === "object" && Number.isFinite(args.position.x) && Number.isFinite(args.position.y);
      const pathless = ((args.kind === "type" || args.kind === "key") && (args.path == null || args.path === "")) || hasIdent || hasPos;
      if (!pathless) required(args, "path");
      let where = args.path == null || args.path === "" ? null : args.path;
      if (typeof where === "string") { try { where = JSON.parse(where); } catch {} }
      if (where != null && (!Array.isArray(where) || !where.every((i) => Number.isInteger(i) && i >= 0))) throw new ToolError("`path` must be a control's id from ui_tree, like \"[0,2]\".");
      const value = args.kind === "type" ? (args.text ?? args.value) : args.kind === "key" ? (args.combo ?? args.value) : args.value;
      return need(sessions.ui, "The ui adapter").act({
        kind: args.kind,
        ...(!hasIdent && !hasPos ? { path: where } : where != null ? { path: where } : {}),
        ...(hasIdent && { identifier: args.identifier }),
        ...(hasPos && { position: args.position }),
        ...(args.axAction && { axAction: String(args.axAction) }),
        value,
      });
    },
    async screenshot() { return asImage(await need(sessions.ui, "Screenshots").screenshot()); },

    async backend_deploy_feature(args = {}) {
      required(args, "dir");
      const backend = need(deps.backend, "The Morse Backend");
      const dir = inWorkspace(deps.workspace, args.dir);
      // Checked first (code-check.js): a feature whose code can't work isn't deployed.
      const pre = await checkFeature(dir);
      if (!pre.ok) throw new ToolError(`Not deployed: ${args.dir} has problems. Fix every error and deploy again.\n${formatProblems(pre.problems)}`);
      const res = await backend.deployFeature(dir);
      return withWarnings(res, pre.problems);
    },
    async backend_call(args = {}) {
      required(args, "feature", "path");
      const method = String(args.method || "GET").toUpperCase();
      const headers = { ...(args.headers || {}) };
      let body = args.body;
      if (method === "GET" || method === "HEAD") body = undefined;
      else if (body != null && typeof body !== "string") {
        body = JSON.stringify(body);
        if (!Object.keys(headers).some((h) => h.toLowerCase() === "content-type")) headers["content-type"] = "application/json";
      }
      const res = await need(deps.backend, "The Morse Backend").call({ feature: args.feature, path: args.path, method, body, headers });
      return readResponse(res);
    },
    async backend_logs(args = {}) {
      required(args, "feature");
      const logs = await need(deps.backend, "The Morse Backend").logs({ feature: args.feature, ...(args.limit && { limit: args.limit }) });
      return logs == null ? { feature: args.feature, logs: null, note: "No such feature is deployed." } : { feature: args.feature, logs };
    },

    async backend_backups(args = {}) {
      required(args, "feature");
      const action = args.action || "list";
      if (!["list", "make", "restore"].includes(action)) throw new ToolError("backend_backups: action is list, make or restore.");
      if (action === "restore" && !args.name) throw new ToolError("backend_backups: restore needs `name`, from action=list.");
      const backend = need(deps.backend, "The Morse Backend");
      if (typeof backend.backups !== "function") throw new ToolError("This Morse Backend keeps no backups.");
      return backend.backups({ feature: args.feature, action, ...(action === "restore" && { name: String(args.name) }) });
    },

    async backend_db(args = {}) {
      required(args, "feature");
      if (args.params != null && !Array.isArray(args.params)) throw new ToolError("backend_db: `params` is a list of values for the ? placeholders.");
      const backend = need(deps.backend, "The Morse Backend");
      if (typeof backend.db !== "function") throw new ToolError("This Morse Backend can't show a feature's database.");
      return backend.db({ feature: args.feature, ...(args.sql && { sql: String(args.sql) }), ...(args.params && { params: args.params }), ...(args.limit && { limit: args.limit }) });
    },

    async mod_preview(args = {}) {
      if (!Array.isArray(args.parts) || !args.parts.length) throw new ToolError("mod_preview needs a non-empty `parts` array.");
      const parts = args.parts.map((p) => (p?.kind === "backend" ? backendPart(deps.workspace, p) : p));
      built(refuseParts(parts));
      // Checked first (code-check.js): code with errors never reaches the app,
      // so a typo doesn't cost an attach, a crash or a revert.
      const pre = await checkAll(parts);
      if (!pre.ok) throw new ToolError(`Nothing was applied: the code has errors. Fix every error and preview again.\n${formatProblems(pre.problems)}`);
      const meta = {
        ...(args.scope ? { scope: args.scope } : {}),
        ...(Array.isArray(args.targets) ? { targets: args.targets } : {}),
        ...(Array.isArray(args.routes) ? { routes: args.routes } : {}),
        ...(args.find && typeof args.find === "object" ? { find: args.find } : {}),
      };
      const preview = () => need(deps.mods, "Mods").preview(parts, meta);
      const res = parts.some((p) => p?.kind === "native") ? await crashAware(deps, preview) : await preview();
      // An overlay is drawn by Morse, not the app: the app's accessibility tree
      // never holds it, so ui_tree can't confirm it. Say how to see it instead.
      let out = withWarnings(parts.some((p) => p?.kind === "ui" && p.overlay) ? { ...res, ui: res?.unseen ? OVERLAY_UNSEEN : OVERLAY_CHECK } : res, pre.problems);
      // A web part's code that threw once it ran (in a watch callback, a
      // listener, a timer): said now, with the line, instead of a change that
      // silently does nothing.
      if (parts.some((p) => p?.kind === "web" && p.js && p.via !== "webview")) {
        const web = await webErrors(deps, { waitMs: deps.webSettleMs ?? 800 });
        if (web) out = { ...out, web };
      }
      // A native part runs inside the app: say whether the app survived it and
      // how to confirm each hook took effect.
      // In a browser, parts that only change a website are not a change to the
      // browser: say so, in case the request was about the browser itself.
      const t = targetNow();
      if (t?.kind === "browser" && parts.some((p) => p?.kind === "web")) {
        const list = await webPages().catch(() => null);
        const reach = contentOnly(parts, { kind: t.kind, name: t.name || "the browser", pages: list?.pages, current: list?.current });
        if (reach) out = { ...out, reach };
      }
      if (!parts.some((p) => p?.kind === "native")) return out;
      const check = await nativeCheck(deps, { waitMs: deps.nativeSettleMs ?? 1500 });
      return check ? { ...out, native: check } : out;
    },

    async mod_revert(args = {}) {
      required(args, "handle");
      return need(deps.mods, "Mods").revert(args.handle);
    },
    async mod_save(args = {}) {
      required(args, "title");
      return need(deps.mods, "Mods").save({ title: String(args.title) });
    },
    async code_check(args = {}) {
      const given = ["parts", "dir", "path"].filter((k) => args[k] != null && args[k] !== "");
      if (!given.length) throw new ToolError("code_check needs `parts` (as for mod_preview), `dir` (a feature folder in your workspace) or `path` (a file in your workspace).");
      const results = [];
      if (args.parts != null) {
        if (!Array.isArray(args.parts) || !args.parts.length) throw new ToolError("`parts` must be a non-empty array of parts.");
        results.push(await checkAll(args.parts.map((p) => (p?.kind === "backend" && p.feature ? { ...p, dir: inWorkspace(deps.workspace, p.dir || p.feature) } : p))));
      }
      if (args.dir) results.push(await checkFeature(inWorkspace(deps.workspace, args.dir)));
      if (args.path) results.push(await checkFile(inWorkspace(deps.workspace, args.path), String(args.path)));
      const problems = results.flatMap((r) => r.problems);
      return { ok: results.every((r) => r.ok), problems, ...(problems.length ? {} : { note: "No problems found. This checks the code itself; whether it does the right thing still shows only in the running app." }) };
    },

    async report(args = {}) {
      const line = String(args.message ?? "").trim().slice(0, 300);
      if (line) deps.emit?.({ type: "progress", line });
      return { shown: !!line };
    },
    async plan(args = {}) {
      const steps = normalisePlan(args.steps);
      if (!steps) throw new ToolError("plan needs `steps`: a list of { title, state } with state done, now or next.");
      deps.emit?.({ type: "plan", steps });
      return { shown: steps.length };
    },
    async ask_user(args = {}) {
      required(args, "question");
      if (typeof deps.ask !== "function") throw new ToolError("The person cannot be asked in this session; decide yourself and say what you chose.");
      const choices = Array.isArray(args.choices) ? args.choices.map(String) : undefined;
      const answer = await deps.ask({ question: String(args.question), ...(choices && { choices }) });
      return { answer: answer ?? null };
    },

    ...nativeCodeHandlers(deps, { need, required }),
  };
}

export const OVERLAY_CHECK = "Morse draws this overlay in its own window on top of the app, so ui_tree never lists it. Look at it with screenshot.";
export const OVERLAY_UNSEEN = "Not on screen: Morse can't find a window of this app to draw this overlay over (it is closed, minimised or on another desktop), so nobody can see it and nothing about it is confirmed. " +
  "Morse draws it as soon as the window shows. Look with screenshot; if the window still can't be found when you finish, say so plainly, and don't say the change is there or works.";

// ---- checking code before it runs (code-check.js) ---------------------------

// Mod parts, and the feature folder of each backend part (already resolved to
// an absolute dir in the workspace by backendPart).
async function checkAll(parts) {
  const results = [checkParts(parts)];
  for (const p of parts) {
    if (p?.kind === "backend" && typeof p.dir === "string" && existsSync(path.join(p.dir, "feature.json"))) results.push(await checkFeature(p.dir));
  }
  const problems = results.flatMap((r) => r.problems);
  return { ok: results.every((r) => r.ok), problems };
}

// A result with the check's warnings (nothing when there are none).
function withWarnings(res, problems = []) {
  const warnings = problems.filter((p) => p.severity === "warning");
  if (!warnings.length) return res;
  const check = { warnings: formatProblems(warnings), note: "It ran, but these usually misbehave: fix them unless you are sure." };
  return res && typeof res === "object" && !Array.isArray(res) ? { ...res, check } : { result: res, check };
}

// What the previewed web parts threw once running, after a moment for their
// watch callbacks and first timers: { errors, note } | null.
async function webErrors(deps, { waitMs = 800 } = {}) {
  const inspect = deps.sessions?.web?.inspect;
  if (typeof inspect !== "function") return null;
  if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
  const r = await inspect({ what: "errors" }).catch(() => null);
  const errors = Array.isArray(r?.errors) ? r.errors : [];
  if (!errors.length) return null;
  return { errors, note: "Your web part's code threw while running (line numbers are in your part's js). The rest of the part still runs, but this path is broken: fix it and preview again. Read later errors with web_inspect what=errors after using the app (ui_act)." };
}

// ---- autopilot -----------------------------------------------------------------

async function autopilot(deps) {
  if (typeof deps.autopilot !== "function") return false;
  try { return (await deps.autopilot()) === true; } catch { return false; }
}

// A command's output for the model: all of it when short; else its start and
// its end, where a build or a test run says what went wrong.
export const OUTPUT_HEAD = 2000, OUTPUT_TAIL = 8000;
export function clipOutput(text) {
  const s = String(text ?? "");
  if (s.length <= OUTPUT_HEAD + OUTPUT_TAIL + 200) return s;
  return `${s.slice(0, OUTPUT_HEAD)}\n… [${s.length - OUTPUT_HEAD - OUTPUT_TAIL} characters left out] …\n${s.slice(-OUTPUT_TAIL)}`;
}

// A file's state before host_write changes it, copied to ~/.morse/backups/
// (paths.backups; deps.backupDir in tests), which outlives the session and its
// workspace. Each copy has a .from file naming where it came from. Copies
// older than BACKUP_DAYS go, then the oldest past BACKUP_BUDGET or
// BACKUP_FILES, so the folder stays bounded. Returns
// { file, from, restore } | { skipped } | null when there was nothing to keep.
// The folder is Morse's own, so host_read can't read it: a copy is put back
// with a command (restore), on a card when autopilot is off.
const MAX_BACKUP = 64 << 20, BACKUP_BUDGET = 512 << 20, BACKUP_FILES = 2000, BACKUP_DAYS = 30;
let backups = 0;
export async function backupFile(deps, target) {
  const st = await fs.stat(target).catch(() => null);
  if (!st?.isFile()) return null;
  if (st.size > MAX_BACKUP) return { skipped: `${path.basename(target)} is larger than ${MAX_BACKUP >> 20} MB, so no copy was kept` };
  const dir = path.resolve(deps.backupDir || paths.backups);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await pruneBackups(dir).catch(() => {});
  const name = `${Date.now()}-${process.pid}-${++backups}-${path.basename(target).replace(/[^\w.-]+/g, "_").slice(0, 80)}`;
  const file = path.join(dir, name);
  await fs.copyFile(target, file, fs.constants?.COPYFILE_EXCL ?? 1);
  await fs.chmod(file, 0o600);
  await fs.writeFile(`${file}.from`, target, { mode: 0o600, flag: "wx" });
  const q = (p) => (process.platform === "win32" ? `"${p}"` : `'${p.replace(/'/g, "'\\''")}'`);
  return { file, from: target, restore: process.platform === "win32" ? `copy /y ${q(file)} ${q(target)}` : `cp ${q(file)} ${q(target)}` };
}

export async function pruneBackups(dir, { now = Date.now(), days = BACKUP_DAYS, budget = BACKUP_BUDGET, files = BACKUP_FILES } = {}) {
  const names = (await fs.readdir(dir)).filter((n) => !n.endsWith(".from"));
  const entries = [];
  for (const n of names) {
    const st = await fs.lstat(path.join(dir, n)).catch(() => null);
    if (st?.isFile()) entries.push({ n, size: st.size, at: st.mtimeMs, t: Number(n.split("-")[0]) || st.mtimeMs });
  }
  entries.sort((a, b) => a.t - b.t); // oldest first
  let total = entries.reduce((s, e) => s + e.size, 0), count = entries.length;
  for (const e of entries) {
    const old = now - e.t > days * 86_400_000;
    if (!old && total <= budget && count < files) break;
    await fs.rm(path.join(dir, e.n), { force: true });
    await fs.rm(path.join(dir, `${e.n}.from`), { force: true });
    total -= e.size; count--;
  }
}

function inWorkspaceOk(deps, abs) {
  if (!deps.workspace) return false;
  try { inWorkspace(deps.workspace, path.relative(path.resolve(deps.workspace), abs)); return true; } catch { return false; }
}

// ---- native code tools --------------------------------------------------------
// REA's (or the quick index's) view of a binary, joined to the running process
// through the native adapter. The binary read is always the app's executable or
// a module loaded in its process, never an arbitrary path.

function nativeCodeHandlers(deps, { need, required }) {
  const native = () => need(deps.sessions?.native, "The native adapter");
  const codeOf = deps.code || ((file) => codeFor(file));
  const parse = (a, what = "address") => {
    const s = String(a ?? "").trim();
    if (!/^(0x)?[0-9a-f]+$/i.test(s)) throw new ToolError(`\`${what}\` must be a hex address like 0x101410.`);
    return BigInt(s.startsWith("0x") || s.startsWith("0X") ? s : "0x" + s);
  };
  const hex = (n) => "0x" + n.toString(16);

  // { file, module? } for the binary to read. Without `module`: the app's
  // executable (no process needed). With it: that loaded module's own file.
  const binary = async (module) => {
    if (!module) {
      if (!deps.target?.exe) throw new ToolError("This app has no executable path to read; pass `module`.");
      return { file: deps.target.exe, module: null };
    }
    const m = await native().inspect({ what: "module", module: String(module) });
    if (!m?.path) throw new ToolError(`No loaded module ${module}.`);
    return { file: m.path, module: m };
  };
  const view = async (module) => { const b = await binary(module); return { ...b, view: await codeOf(b.file) }; };

  return {
    async native_find_function(args = {}) {
      const by = ["string", "name", "ref"].filter((k) => args[k] != null && args[k] !== "");
      if (by.length !== 1) throw new ToolError("Give exactly one of `string`, `name` or `ref`.");
      const { file, view: v } = await view(args.module);
      const r = await v.find({ [by[0]]: by[0] === "ref" ? hex(parse(args.ref, "ref")) : String(args[by[0]]), regex: !!args.regex, limit: args.limit });
      // Many apps keep their code in their own libraries, not the executable
      // (a launcher of a few KB): nothing found there points at them.
      if (!args.module && !(r.functions || []).length) {
        const libs = await appLibraries(deps, native).catch(() => []);
        if (libs.length) return { binary: file, ...r, hint: `Nothing here. This app's own code may be in ${libs.map((l) => l.name).join(", ")}: search again with module set to one of them.` };
      }
      return { binary: file, ...r };
    },

    async native_function_code(args = {}) {
      required(args, "address");
      const { file, view: v } = await view(args.module);
      const r = await v.read(hex(parse(args.address)), { view: args.view || "pseudocode" });
      return { binary: file, ...r };
    },

    async native_resolve(args = {}) {
      required(args, "address");
      const addr = parse(args.address);
      const m = args.module ? (await binary(args.module)).module : await native().inspect({ what: "module" });
      if (!m?.path) throw new ToolError("The native adapter couldn't say where the app's executable is loaded.");
      const v = await codeOf(m.path);
      const imageBase = parse(await v.imageBase(), "imageBase");
      const offset = addr - imageBase;
      if (offset < 0n || (m.size && offset >= BigInt(m.size))) {
        throw new ToolError(`${hex(addr)} is outside ${m.name} (image base ${hex(imageBase)}, ${m.size} bytes loaded). Is it from another module? Pass \`module\`.`);
      }
      const base = parse(m.base, "base");
      return {
        module: m.name, path: m.path, base: hex(base), imageBase: hex(imageBase),
        offset: hex(offset), runtime: hex(base + offset),
        target: { kind: "offset", module: m.name, offset: hex(offset) },
      };
    },

    async native_call(args = {}) {
      required(args, "target");
      const action = { kind: "call" };
      for (const k of ["retType", "argTypes", "args", "thread", "when", "every", "times", "timeoutMs", "undo"]) if (args[k] !== undefined) action[k] = args[k];
      action.retType ??= "void"; action.argTypes ??= []; action.args ??= [];
      const r = await crashAware(deps, () => native().hook({ target: args.target, action }));
      if (r?.result && r.result.ok === false) throw new ToolError(`The call failed inside the app: ${r.result.error}`);
      const out = {
        handle: r?.handle ?? null,
        ...(r?.result && { result: r.result.value ?? null }),
        ...(r?.pending && { pending: true, note: "Waiting for its trigger; the result arrives in native_events." }),
        ...(action.every && { note: "Repeats are reported in native_events." }),
      };
      const check = await nativeCheck(deps, { waitMs: deps.nativeSettleMs ?? 500 });
      return check?.crashed ? { ...out, ...check } : out;
    },

    async native_events(args = {}) {
      const r = await native().inspect({ what: "events", ...(args.since != null && { since: args.since }), ...(args.id && { id: String(args.id) }), ...(args.limit && { limit: args.limit }) });
      // How often each hook has run: 0 hits after using the app means the hook
      // is on a function that path doesn't call.
      let gone = null;
      const hooks = await native().inspect({ what: "hooks" }).then((h) => h?.hooks, (e) => { if (GONE.test(e?.message || "")) gone = e.message; return null; });
      if (gone) return { ...r, crashed: true, warning: `The app is no longer running (${gone}): these are its last events. If your native code was in it, it most likely crashed it. Ask the person to reopen the app (ask_user); Morse follows the new process by itself.` };
      return Array.isArray(hooks) ? { ...r, hooks: args.id ? hooks.filter((h) => h.id === String(args.id)) : hooks } : r;
    },

    async os_act(args = {}) {
      required(args, "surface", "verb");
      return need(deps.sessions?.os, "The os adapter").act({
        surface: String(args.surface),
        verb: String(args.verb),
        ...(args.args && typeof args.args === "object" ? { args: args.args } : {}),
        ...(args.undo && typeof args.undo === "object" ? { undo: args.undo } : {}),
      });
    },

    async vision_inspect(args = {}) {
      // A picture outside the workspace is a file like any other: the person's OK
      // first, and never keys or Morse's own folder.
      if (args.imagePath) return perceiveImage(await hostFile(deps, args.imagePath, "read"));
      if (args.windowId != null) {
        // Another app's window can show anything (a password manager, mail):
        // the person sees which window and says yes first.
        const id = Number(args.windowId);
        if (!Number.isInteger(id) || id < 0) throw new ToolError("`windowId` must be a window number.");
        const win = (await deps.sessions?.system?.inspect?.({ what: "windows" }).catch(() => null))?.windows?.find?.((w) => String(w.id) === String(id));
        const name = win ? `${oneLineName(win.owner)}${win.title ? `: ${oneLineName(win.title)}` : ""}` : `Window ${id}`;
        await approve(deps, `window\0${id}`, { action: "window", path: name });
        return perceiveWindow(id);
      }
      const ui = deps.sessions?.ui;
      if (ui && typeof ui.screenshot === "function") {
        const shot = await ui.screenshot();
        if (shot?.base64) {
          // A folder of its own (mkdtemp, 0700): a name others can't guess or link ahead of time.
          const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morse-vision-"));
          const tmp = path.join(dir, "frame.png");
          try {
            await fs.writeFile(tmp, Buffer.from(shot.base64, "base64"), { mode: 0o600, flag: "wx" });
            return await perceiveImage(tmp);
          } finally { await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); }
        }
      }
      throw new ToolError("vision_inspect needs `imagePath`, `windowId`, or an attached ui screenshot session.");
    },

    async system_inspect(args = {}) {
      const system = need(deps.sessions?.system, "The system adapter");
      // What was copied can be a password: asked each time.
      if (args.what === "clipboard") await approve(deps, null, { action: "clipboard", path: "What you copied" });
      return system.inspect(args);
    },

    async network_inspect(args = {}) {
      return need(deps.sessions?.network, "The network adapter").inspect(args);
    },

    async pty_inspect(args = {}) {
      const pty = need(deps.sessions?.pty, "The pty adapter");
      // An open terminal can show anything (keys, a password prompt's
      // neighbours, private work): the person says yes first, each time.
      if (["tmux", "kitty", "iterm2"].includes(args.mode)) await approve(deps, null, { action: "window", path: `Your open ${args.mode} terminal${args.pane ? ` (${oneLineName(args.pane)})` : ""}` });
      return pty.inspect(args);
    },

    async native_scan_value(args = {}) {
      return native().inspect({ what: "scan-value", ...args });
    },

    async native_synthesize_sig(args = {}) {
      required(args, "hex");
      const clean = String(args.hex).replace(/[^0-9a-fA-F]/g, "");
      if (clean.length < 2 || clean.length % 2 !== 0) throw new ToolError("`hex` must contain an even number of hex digits.");
      const bytes = new Uint8Array(clean.length / 2);
      for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
      const arch = args.arch || deps.target?.arch || (process.arch === "arm64" ? "arm64" : "x64");
      return synthesizeSignature(bytes, { arch, maxBytes: args.maxBytes || 24 });
    },

    // Host shell and file tools: commands and files outside the session
    // workspace. Each command, and each file outside the workspace, is shown
    // to the person on the overlay's card first (approveHost), and runs only
    // with their OK; an OK holds for that exact command or file for the rest
    // of this session. Keys, sign-ins and Morse's own state are never read or
    // written, OK or not (sensitiveRoots). Inside the workspace, reads and
    // writes need no card.
    async host_run(args = {}) {
      required(args, "command");
      const command = String(args.command);
      if (!command.trim()) throw new ToolError("host_run needs a non-empty `command`.");
      built(refuseCommand(command));
      const auto = await autopilot(deps);
      // Invisible and reordering characters are refused either way: what ran must read as what it is in the log.
      if (HIDDEN_CHARS.test(command)) throw new ToolError("That command has invisible or control characters, which the person couldn't see on the card or in the log. Write it in plain characters.");
      if (auto) {
        // Autopilot: no card to fit on, so a script of any reasonable size.
        if (command.length > MAX_AUTO_COMMAND) throw new ToolError(`That command is longer than ${MAX_AUTO_COMMAND / 1000} KB. Write the script to a file in your workspace with workspace_write and run the file.`);
      } else {
        // The person reads all of it on the card: short, and nothing that hides or reorders text.
        if (command.length > MAX_COMMAND || command.split("\n").length > MAX_COMMAND_LINES) throw new ToolError(`That command is too long for the person to read (at most ${MAX_COMMAND} characters and ${MAX_COMMAND_LINES} lines). Split it into shorter commands.`);
        // Blank lines can push the part that matters out of sight on the card.
        // Plain printable ASCII, tabs and newlines only: every character draws exactly what it
        // is, so nothing on the card can look blank, look like another character, or reorder.
        if (!PLAIN_TEXT.test(command)) throw new ToolError("That command has characters other than plain ASCII letters, digits, punctuation, spaces, tabs and newlines, which the person might not see as they are. Write it in plain characters (for a file with other characters in its name, match it with a pattern).");
        if (/^\s*\n|\n\s*$|\n\s*\n\s*\n/.test(command)) throw new ToolError("That command has blank lines at its start or end, or several in a row. Write it without them.");
      }
      const cwd = args.cwd ? commandDir(deps, args.cwd) : (deps.workspace && existsSync(deps.workspace) ? deps.workspace : os.homedir());
      const timeout = Math.max(500, Math.min(Number(args.timeoutMs) || 30_000, auto ? MAX_AUTO_RUN_MS : 120_000));
      const extra = commandEnv(args.env);
      const env = { ...baseEnv(), ...extra };
      // The card shows every variable with its value: nothing it sets is hidden.
      // Asked every time: an OK for "sh build.sh" mustn't cover build.sh after it changes.
      await approve(deps, null, { action: "run", command, cwd, ...(Object.keys(extra).length && { env: Object.entries(extra).map(([k, v]) => `${k}=${v}`) }) });
      if (typeof deps.host?.run === "function") {
        const r = await deps.host.run({ command, cwd, timeoutMs: timeout, env, signal: deps.signal });
        return r && typeof r === "object" ? { ...r, stdout: clipOutput(r.stdout), stderr: clipOutput(r.stderr) } : r;
      }
      const shell = process.platform === "win32" ? (process.env.COMSPEC || "cmd.exe") : (process.env.SHELL || "/bin/sh");
      const shellArgs = process.platform === "win32" ? ["/d", "/s", "/c", command] : ["-c", command];
      return new Promise((resolve) => {
        execFile(shell, shellArgs, { cwd, env, timeout, signal: deps.signal, maxBuffer: 16 << 20, encoding: "utf8", windowsHide: true }, (err, stdout, stderr) => {
          const exitCode = err ? (typeof err.code === "number" ? err.code : 1) : 0;
          resolve({
            exitCode,
            stdout: clipOutput(String(stdout ?? "")),
            stderr: clipOutput(String(stderr ?? (err && !stderr ? err.message : ""))),
            timedOut: !!err?.killed,
          });
        });
      });
    },

    async host_read(args = {}) {
      required(args, "path");
      const targetPath = await hostFile(deps, args.path, "read");
      const encoding = args.encoding === "base64" ? "base64" : "utf8";
      let buf;
      try {
        buf = typeof deps.host?.read === "function" ? await deps.host.read(targetPath) : await fs.readFile(targetPath);
      } catch (e) {
        throw new ToolError(`Couldn't read ${targetPath}: ${e?.message || e}`);
      }
      const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf));
      if (encoding === "base64") return { path: targetPath, bytes: raw.length, encoding: "base64", content: raw.toString("base64") };
      const text = raw.toString("utf8");
      if (args.offset != null || args.limit != null) {
        const lines = text.split(/\r?\n/);
        const start = Math.max(0, (Number(args.offset) || 1) - 1);
        const count = args.limit != null ? Math.max(1, Number(args.limit)) : lines.length - start;
        return { path: targetPath, bytes: raw.length, totalLines: lines.length, offset: start + 1, content: lines.slice(start, start + count).join("\n") };
      }
      return { path: targetPath, bytes: raw.length, content: text };
    },

    async host_write(args = {}) {
      required(args, "path", "content");
      // Never a place that runs a program by itself later (a shell startup
      // file, a login item, git hooks…), whatever the mode: nobody may be
      // watching, and a page can try to talk the agent into it.
      const asked = resolveHostPath(args.path);
      if (!inWorkspaceOk(deps, asked) && (isAutorun(asked) || isAutorun(realHostPath(asked)))) {
        throw new ToolError(`Morse doesn't write ${asked}: it makes programs run by themselves (at login, in every new terminal, or on git commands). If the person asked for it, tell them the exact lines to add themselves.`);
      }
      const encoding = args.encoding === "base64" ? "base64" : "utf8";
      const data = encoding === "base64" ? Buffer.from(String(args.content), "base64") : Buffer.from(String(args.content), "utf8");
      // Never an extension's manifest, and never into another program's own
      // settings and data: Morse builds the feature as code (build-only.js).
      const outside = !inWorkspaceOk(deps, asked);
      if (outside) hostPath(args.path);   // keys, sign-ins and Morse's own folder say so first
      built(refuseFile(asked, data.toString("utf8"), { outside }));
      if (outside) built(refuseFile(realHostPath(asked), "", { outside: true }));
      const targetPath = await hostFile(deps, args.path, "write");
      // A file outside the workspace that already exists is copied to
      // ~/.morse/backups/ first, so a wrong write can be put back, after the
      // session too. No copy, no write: the change must stay reversible.
      let backup = null;
      if (!inWorkspaceOk(deps, targetPath)) {
        try { backup = await backupFile(deps, targetPath); }
        catch (e) { throw new ToolError(`Nothing was written: Morse couldn't keep a copy of ${targetPath} first (${e?.message || e}).`); }
      }
      // The person may have pressed Stop since they said yes, or since the copy was begun.
      const going = () => { if (deps.signal?.aborted) throw new ToolError("Nothing was written: the person stopped this request."); };
      going();
      try {
        if (typeof deps.host?.write === "function") {
          await deps.host.write(targetPath, data, { append: !!args.append });
        } else {
          await fs.mkdir(path.dirname(targetPath), { recursive: true });
          going();
          if (args.append) await fs.appendFile(targetPath, data);
          else await fs.writeFile(targetPath, data);
        }
      } catch (e) {
        throw e instanceof ToolError ? e : new ToolError(`Couldn't write ${targetPath}: ${e?.message || e}`);
      }
      return { path: targetPath, bytes: data.length, appended: !!args.append, ...(backup && { backup }) };
    },
  };
}

function resolveHostPath(p) {
  const s = String(p || "").trim();
  if (!s) throw new ToolError("A non-empty file path is required.");
  if (s === "~") return os.homedir();
  if (s.startsWith("~/") || s.startsWith("~\\")) return path.resolve(os.homedir(), s.slice(2));
  return path.resolve(s);
}

// Where a path really leads: the deepest part of it that exists, with its
// links followed, and the rest on top. A link can't walk a path out of where
// it says it is.
function realHostPath(abs) {
  let probe = abs, rest = "";
  for (;;) {
    try { return path.join(realpathSync(probe), rest); }
    catch {
      if (lstatOk(probe)) throw new ToolError(`"${abs}" is a link to nowhere; Morse won't follow it.`);
      const up = path.dirname(probe);
      if (up === probe) return abs;
      rest = rest ? path.join(path.basename(probe), rest) : path.basename(probe);
      probe = up;
    }
  }
}

// Never read or written by the host tools, approved or not: sign-in keys,
// saved passwords and tokens, and Morse's own state (backend/src/sensitive.js).
// The session workspace, inside Morse's folder, is checked first and stays usable.
export const sensitiveRoots = () => sharedSensitiveRoots({ morse: paths.home });

/** A directory or file the host tools may use: resolved, links followed, never a sensitive place. */
function hostPath(p) {
  const real = realHostPath(resolveHostPath(p));
  if (isSensitive(real, sensitiveRoots()) || isSensitive(resolveHostPath(p), sensitiveRoots())) throw new ToolError(`Morse doesn't touch ${real}: it holds keys, sign-ins or Morse's own settings. Find another way.`);
  return real;
}

/** Where a command runs: the workspace or a folder in it as is; elsewhere, never a sensitive place. */
function commandDir(deps, p) {
  if (deps.workspace) {
    try { return inWorkspace(deps.workspace, path.relative(path.resolve(deps.workspace), resolveHostPath(p))); } catch {}
  }
  return hostPath(p);
}

/** A file for host_read/host_write: in the workspace as is; elsewhere, not sensitive and OK'd by the person. */
async function hostFile(deps, p, action) {
  const abs = resolveHostPath(p);
  if (deps.workspace) {
    try { return inWorkspace(deps.workspace, path.relative(path.resolve(deps.workspace), abs)); } catch {}
  }
  const real = hostPath(p);
  await approve(deps, `${action}\0${real}`, { action, path: real });
  return real;
}

// A window's app or title, short and on one line, for the card.
const oneLineName = (s) => String(s || "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim().slice(0, 120);

// The person's OK, once per exact command or file for this session.
const approvals = new WeakMap();
// key null: asked every time.
async function approve(deps, key, permission) {
  let seen = approvals.get(deps);
  if (!seen) approvals.set(deps, (seen = new Set()));
  if (key != null && seen.has(key)) return;
  if (typeof deps.approveHost !== "function") throw new ToolError("This needs the person's OK, and they can't be asked in this session. Do it inside your workspace instead.");
  if (!(await deps.approveHost(permission))) throw new ToolError("The person said no. Don't ask again for the same thing; find another way or tell them what you need and why.");
  if (key != null) seen.add(key);
}

// The environment a command gets: the service's own, minus anything that
// looks like a key, token or password (Morse's account, its model keys).
const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|COOKIE|SESSION|AUTH|SUPABASE|STRIPE/i;
function baseEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !SECRET_NAME.test(k)));
}
// What the model may add: settings from this short list, which change output
// and language but name no program, file or folder for the command to load.
// Anything else goes in the command itself, where the person reads it.
const SAFE_ENV = /^(LANG|LANGUAGE|LC_[A-Z]+|TZ|NO_COLOR|FORCE_COLOR|CLICOLOR(_FORCE)?|COLORTERM|TERM|COLUMNS|LINES|CI|DEBUG|VERBOSE|PYTHONUNBUFFERED|PYTHONIOENCODING|PYTHONDONTWRITEBYTECODE|NODE_ENV|RUST_BACKTRACE|RUST_LOG|RUST_LOG_STYLE)$/;
const MAX_COMMAND = 2000, MAX_COMMAND_LINES = 30, MAX_ENV = 8, MAX_ENV_VALUE = 256;
const MAX_AUTO_COMMAND = 64_000, MAX_AUTO_RUN_MS = 600_000;
// Control characters (but tab and newline), bidi controls, zero-width and other invisible marks.
const HIDDEN_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u115f\u1160\u180e\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb]/;
const PLAIN_TEXT = /^[\x20-\x7e\t\n]*$/;
// A setting's value: words, never a path to a file (TZ=/some/file, LC_ALL=../x).
const SAFE_ENV_VALUE = /^(?!\/)(?!.*\.\.)[\w.@:+,=\/-]*$/;
function commandEnv(env) {
  if (env == null) return {};
  if (typeof env !== "object" || Array.isArray(env)) throw new ToolError("`env` is an object of NAME: value strings.");
  const entries = Object.entries(env);
  if (entries.length > MAX_ENV) throw new ToolError(`Set at most ${MAX_ENV} variables.`);
  const out = {};
  for (const [k, v] of entries) {
    if (!SAFE_ENV.test(k)) throw new ToolError(`Morse doesn't set ${k} for a command. Only ${"LANG, LC_*, TZ, NO_COLOR, FORCE_COLOR, TERM, CI, DEBUG, NODE_ENV"} and a few like them are set this way; put anything else in the command itself, where the person sees it.`);
    if (typeof v !== "string" || v.length > MAX_ENV_VALUE || HIDDEN_CHARS.test(v)) throw new ToolError(`${k} must be a plain string of at most ${MAX_ENV_VALUE} characters.`);
    if (!SAFE_ENV_VALUE.test(v)) throw new ToolError(`${k} must be a plain value like "en_US.UTF-8" or "Europe/Paris", not a path to a file.`);
    out[k] = v;
  }
  return out;
}

// After native code went into the app: is the app still running, and what
// does each hook report? { hooks, note } | { crashed: true, warning } | null.
const GONE = /not running|detached|no longer|exited|process .* (is )?gone|has terminated|crash/i;
export async function nativeCheck(deps, { waitMs = 1500, everyMs = 100, graceMs = 250 } = {}) {
  const inspect = deps.sessions?.native?.inspect;
  if (typeof inspect !== "function") return null;
  // Asked again every everyMs until waitMs is up, and done early once a hook
  // has thrown, or every hook has run and the app is still up graceMs later.
  const end = Date.now() + waitMs;
  let hooks = null, allRanAt = null;
  for (;;) {
    try {
      const r = await inspect({ what: "hooks" });
      hooks = Array.isArray(r?.hooks) ? r.hooks : null;
    } catch (e) {
      const msg = e?.message || String(e);
      if (!GONE.test(msg)) return null;
      return {
        crashed: true,
        warning: `The app stopped right after this change (${msg}). The native code you just added most likely crashed it: a wrong argument or return type, reading a bad pointer, or calling UI functions off the app's main thread (an advanced script runs on Morse's thread; wrap UI work in morse.main(fn)). Nothing of it remains. Ask the person to reopen the app (ask_user); Morse follows the new process by itself. Then try a smaller change and confirm each step with native_events.`,
      };
    }
    const now = Date.now();
    if (!hooks || now >= end || hooks.some((h) => h.errors > 0)) break;
    if (hooks.length && hooks.every((h) => h.hits > 0)) { allRanAt ??= now; if (now - allRanAt >= graceMs) break; }
    await new Promise((r) => setTimeout(r, Math.min(everyMs, end - now)));
  }
  if (!hooks) return null;
  const broken = hooks.filter((h) => h.errors > 0);
  return {
    hooks,
    note: broken.length
      ? `${broken.length} hook(s) threw: ${broken.map((h) => `${h.id}: ${h.lastError}`).join("; ")}. Fix the body and preview again.`
      : "Installed. `hits` counts how often each hook has run. Now make the app do the thing (ui_act on the control that triggers it), then read native_events: hits still 0 means the hook is on a function that path doesn't call.",
  };
}

// The app's own libraries: loaded modules named after the executable (or
// installed beside it, outside the system's library folders).
export async function appLibraries(deps, native) {
  const exe = deps.target?.exe;
  if (!exe) return [];
  const stem = path.basename(exe).replace(/\.(exe|app)$/i, "").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (stem.length < 3) return [];
  const mods = await native().inspect({ what: "modules" });
  const dir = path.dirname(exe);
  return (Array.isArray(mods) ? mods : []).filter((m) => m?.path && m.path !== exe && (
    m.name.toLowerCase().replace(/[^a-z0-9]/g, "").includes(stem) || path.dirname(m.path) === dir && !/^\/(usr\/)?lib/.test(dir)
  )).slice(0, 5).map((m) => ({ name: m.name, path: m.path }));
}

// A native step that failed because the app died says so, instead of
// Frida's bare "script is destroyed".
async function crashAware(deps, fn) {
  try { return await fn(); }
  catch (e) {
    const check = await nativeCheck(deps, { waitMs: 200 }).catch(() => null);
    if (check?.crashed) throw new ToolError(`${e?.message || e}. ${check.warning}`);
    throw e;
  }
}

const lstatOk = (p) => { try { lstatSync(p); return true; } catch { return false; } };

// Resolve a path the agent gave against its workspace; refuse anything outside,
// by ".." or through a symbolic link: the deepest part of the path that exists
// is resolved to its real place, which must still be inside the workspace.
export function inWorkspace(workspace, rel) {
  const root = path.resolve(workspace);
  const abs = path.resolve(root, String(rel));
  const outside = () => new ToolError(`"${rel}" is outside your workspace.`);
  const within = (r, p) => p === r || p.startsWith(r + path.sep);
  if (!within(root, abs)) throw outside();
  let realRoot;
  try { realRoot = realpathSync(root); } catch { return abs; } // no workspace yet: nothing to follow
  let probe = abs, rest = "";
  for (;;) {
    let real = null;
    try { real = realpathSync(probe); } catch { if (lstatOk(probe)) throw outside(); } // a link to nowhere: writing would follow it
    if (real != null) { if (!within(realRoot, path.join(real, rest))) throw outside(); return abs; }
    if (probe === root) return abs;
    rest = rest ? path.join(path.basename(probe), rest) : path.basename(probe);
    probe = path.dirname(probe);
  }
}

// A backend part names a feature; the mods layer deploys it from `dir`. Point
// `dir` at the feature's folder in the workspace (by default, the folder named
// after the feature) so the deploy never resolves against the service's cwd.
function backendPart(workspace, part) {
  if (!part.feature) throw new ToolError("A backend part needs `feature` (the feature id).");
  const dir = inWorkspace(workspace, part.dir || part.feature);
  if (!existsSync(path.join(dir, "feature.json"))) throw new ToolError(`No feature.json in ${part.dir || part.feature}/ in your workspace.`);
  return { ...part, dir };
}

// What a backend call returns, for the model: the manager's { ok, status,
// headers, body } (or a raw fetch Response) as { ok, status, contentType, body }.
async function readResponse(res) {
  if (!res || typeof res.status !== "number") return res;
  if (typeof res.text === "function") {
    const contentType = res.headers?.get?.("content-type") || null;
    const text = await res.text();
    let body = text;
    if (/json/i.test(contentType || "")) { try { body = JSON.parse(text); } catch {} }
    return { ok: res.ok ?? res.status < 400, status: res.status, contentType, body };
  }
  const h = res.headers || {};
  return { ok: res.ok ?? res.status < 400, status: res.status, contentType: res.contentType ?? h["content-type"] ?? null, body: res.body ?? null };
}

function asImage(img) {
  let data, mimeType = "image/png";
  if (Buffer.isBuffer(img)) data = img.toString("base64");
  else if (img && typeof img === "object") {
    data = img.base64 || img.data || (Buffer.isBuffer(img.png) ? img.png.toString("base64") : img.png);
    mimeType = img.mime || img.mimeType || mimeType;
  }
  if (!data || typeof data !== "string") throw new ToolError(img?.reason || "No screenshot is available for this app; read it with ui_tree or web_inspect.");
  if (data.length > MAX_IMAGE_BASE64_CHARS) throw new ToolError(`The screenshot is too large to return (${data.length} base64 characters).`);
  return { __image: { data, mimeType } };
}
