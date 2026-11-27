// The `morse` tools, and the socket that carries them from the agent's process
// tree back into the Morse service.
//
// The `morse` MCP server runs as a child of the agent CLI and owns nothing; the
// service owns the adapter sessions, the mods and the backend. So every tool
// call travels: agent CLI → mcp-server.js (stdio) → this socket → the handler
// table below, inside the service.
//
//   createToolHandlers(deps)                    the handler table (service side)
//   startBridgeServer({ handlers, token })      the listener (service side)
//   bridgeCall({ socketPath, token }, tool, args, signal)   the client (MCP side)
//   toMcpResult(value)                          a handler value as MCP content
//
// Wire: newline-delimited JSON on a Unix socket (a named pipe on Windows), one
// connection per call. Request { id, token, tool, args }; reply { id, ok, result }
// or { id, ok:false, error }. A wrong token closes the connection unanswered.

import net from "node:net";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { existsSync, realpathSync, lstatSync, promises as fs } from "node:fs";
import { resultText, MAX_IMAGE_BASE64_CHARS } from "./tools.js";
import { codeFor } from "../rea/code.js";

export class ToolError extends Error {}

const WEB_ACTIONS = new Set(["focus", "navigate", "reload", "move", "window", "downloads", "permission", "badge"]);

// ---- handler table (service side) -------------------------------------------
// deps, as runAgent passes them (see index.js for the full shape):
//   target, dossier, workspace (required), emit(event), ask({question, choices})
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

  return {
    async target_info() { return (typeof deps.currentTarget === "function" ? deps.currentTarget() : null) ?? deps.target ?? null; },

    async dossier({ section = "summary" } = {}) {
      const d = (typeof deps.currentDossier === "function" ? deps.currentDossier() : null) || deps.dossier;
      if (!d) return { note: "REA has no dossier for this app yet (it may still be building one). Don't wait for it: find code with native_find_function / native_function_code, or the `rea` tools." };
      if (section === "all") return d;
      return { [section]: d[section] ?? null };
    },

    async web_inspect(args = {}) { return need(sessions.web, "The web adapter").inspect(args); },
    async web_eval(args = {}) {
      required(args, "expression");
      const web = need(sessions.web, "The web adapter");
      if (args.page) return web.inspect({ what: "eval", expression: String(args.expression), page: String(args.page) });
      return web.eval(String(args.expression));
    },
    async web_pages() {
      const web = need(sessions.web, "The web adapter");
      return typeof web.pages === "function" ? web.pages() : web.inspect({ what: "pages" });
    },
    async web_open(args = {}) {
      required(args, "url");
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
      const pathless = (args.kind === "type" || args.kind === "key") && (args.path == null || args.path === "");
      if (!pathless) required(args, "path");
      let where = pathless ? null : args.path;
      if (typeof where === "string") { try { where = JSON.parse(where); } catch {} }
      if (!pathless && (!Array.isArray(where) || !where.every((i) => Number.isInteger(i) && i >= 0))) throw new ToolError("`path` must be a control's id from ui_tree, like \"[0,2]\".");
      const value = args.kind === "type" ? (args.text ?? args.value) : args.kind === "key" ? (args.combo ?? args.value) : args.value;
      return need(sessions.ui, "The ui adapter").act({ kind: args.kind, path: where, value });
    },
    async screenshot() { return asImage(await need(sessions.ui, "Screenshots").screenshot()); },

    async backend_deploy_feature(args = {}) {
      required(args, "dir");
      return need(deps.backend, "The Morse Backend").deployFeature(inWorkspace(deps.workspace, args.dir));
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

    async mod_preview(args = {}) {
      if (!Array.isArray(args.parts) || !args.parts.length) throw new ToolError("mod_preview needs a non-empty `parts` array.");
      const parts = args.parts.map((p) => (p?.kind === "backend" ? backendPart(deps.workspace, p) : p));
      const preview = () => need(deps.mods, "Mods").preview(parts);
      const res = parts.some((p) => p?.kind === "native") ? await crashAware(deps, preview) : await preview();
      // A native part runs inside the app: say whether the app survived it and
      // how to confirm each hook took effect.
      if (!parts.some((p) => p?.kind === "native")) return res;
      const check = await nativeCheck(deps, { waitMs: deps.nativeSettleMs ?? 1500 });
      return check ? { ...res, native: check } : res;
    },
    async mod_revert(args = {}) {
      required(args, "handle");
      return need(deps.mods, "Mods").revert(args.handle);
    },
    async mod_save(args = {}) {
      required(args, "title");
      return need(deps.mods, "Mods").save({ title: String(args.title) });
    },

    async report(args = {}) {
      const line = String(args.message ?? "").trim().slice(0, 300);
      if (line) deps.emit?.({ type: "progress", line });
      return { shown: !!line };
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
  };
}

// After native code went into the app: is the app still running, and what
// does each hook report? { hooks, note } | { crashed: true, warning } | null.
const GONE = /not running|detached|no longer|exited|process .* (is )?gone|has terminated|crash/i;
export async function nativeCheck(deps, { waitMs = 1500 } = {}) {
  const inspect = deps.sessions?.native?.inspect;
  if (typeof inspect !== "function") return null;
  if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
  try {
    const r = await inspect({ what: "hooks" });
    const hooks = Array.isArray(r?.hooks) ? r.hooks : null;
    if (!hooks) return null;
    const broken = hooks.filter((h) => h.errors > 0);
    return {
      hooks,
      note: broken.length
        ? `${broken.length} hook(s) threw: ${broken.map((h) => `${h.id}: ${h.lastError}`).join("; ")}. Fix the body and preview again.`
        : "Installed. `hits` counts how often each hook has run. Now make the app do the thing (ui_act on the control that triggers it), then read native_events: hits still 0 means the hook is on a function that path doesn't call.",
    };
  } catch (e) {
    const msg = e?.message || String(e);
    if (!GONE.test(msg)) return null;
    return {
      crashed: true,
      warning: `The app stopped right after this change (${msg}). The native code you just added most likely crashed it: a wrong argument or return type, reading a bad pointer, or calling UI functions off the app's main thread (an advanced script runs on Morse's thread; wrap UI work in morse.main(fn)). Nothing of it remains. Ask the person to reopen the app (ask_user); Morse follows the new process by itself. Then try a smaller change and confirm each step with native_events.`,
    };
  }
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

// A handler value as MCP tools/call content, text bounded, and fenced as app
// data when `tool` reads the app (tools.js APP_DATA_TOOLS).
export function toMcpResult(value, tool = null) {
  if (value && typeof value === "object" && value.__image) {
    return { content: [{ type: "image", data: value.__image.data, mimeType: value.__image.mimeType }] };
  }
  return { content: [{ type: "text", text: resultText(tool, value) }] };
}

// Run one call against the handler table. Never throws.
export async function dispatch(handlers, tool, args) {
  const fn = Object.hasOwn(handlers, tool) ? handlers[tool] : null;
  if (typeof fn !== "function") return { ok: false, error: `Unknown tool: ${tool}` };
  try {
    const value = await fn(args && typeof args === "object" ? args : {});
    return { ok: true, result: value === undefined ? null : value };
  } catch (e) {
    return { ok: false, error: e?.message || String(e) };
  }
}

// ---- listener (service side) ------------------------------------------------

const MAX_LINE = 16 * 1024 * 1024;

export function defaultSocketPath(id = crypto.randomBytes(8).toString("hex")) {
  if (process.platform === "win32") return `\\\\.\\pipe\\morse-agent-${id}`;
  return path.join(os.tmpdir(), `morse-agent-${id}.sock`);
}

function tokenMatches(given, token) {
  const a = Buffer.from(String(given ?? "")), b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Returns { socketPath, close() }. close() also drops connections still waiting
// on a reply (an unanswered ask_user), so it always resolves.
export async function startBridgeServer({ handlers, token, socketPath = defaultSocketPath() }) {
  if (!token) throw new Error("startBridgeServer needs a token.");
  if (process.platform !== "win32") await fs.rm(socketPath, { force: true });
  const sockets = new Set();

  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    sock.on("error", () => {});
    sock.setEncoding("utf8");
    let buf = "";
    let busy = false;
    sock.on("data", async (chunk) => {
      buf += chunk;
      if (buf.length > MAX_LINE) { sock.destroy(); return; }
      if (busy) return;
      busy = true;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let msg;
        try { msg = JSON.parse(line); } catch { sock.destroy(); return; }
        if (!tokenMatches(msg?.token, token)) { sock.destroy(); return; }
        const reply = await dispatch(handlers, msg.tool, msg.args);
        if (sock.destroyed) return;
        sock.write(JSON.stringify({ id: msg.id, ...reply }) + "\n");
      }
      busy = false;
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => { server.removeListener("error", reject); resolve(); });
  });
  if (process.platform !== "win32") await fs.chmod(socketPath, 0o600);

  let closing = null;
  return {
    socketPath,
    close() {
      closing ??= new Promise((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }).then(() => (process.platform === "win32" ? undefined : fs.rm(socketPath, { force: true })));
      return closing;
    },
  };
}

// ---- client (MCP server side) -----------------------------------------------
// No timeout of its own: ask_user legitimately waits for a person. The call
// ends when the service answers, the socket closes, or `signal` aborts.

export function bridgeCall({ socketPath, token }, tool, args, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (fn, v) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      sock.destroy();
      fn(v);
    };
    const onAbort = () => settle(reject, new Error("The call was cancelled."));
    const sock = net.connect(socketPath);
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const id = crypto.randomBytes(6).toString("hex");
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("connect", () => sock.write(JSON.stringify({ id, token, tool, args: args || {} }) + "\n"));
    sock.on("data", (chunk) => {
      buf += chunk;
      const i = buf.indexOf("\n");
      if (i < 0) return;
      let msg;
      try { msg = JSON.parse(buf.slice(0, i)); } catch { return settle(reject, new Error("Morse sent an unreadable reply.")); }
      if (msg.ok) settle(resolve, msg.result);
      else settle(reject, new ToolError(msg.error || "The tool failed."));
    });
    const gone = () => settle(reject, new Error("Morse is no longer running this session; stop and report what you have."));
    sock.on("error", gone);
    sock.on("close", gone);
  });
}
