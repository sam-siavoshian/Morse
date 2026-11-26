// The bridge between the `morse` MCP server (a child of the agent CLI) and the
// Morse service. The MCP server can't hold adapter/backend sessions itself, so
// every tool call is forwarded over a local socket to the service, which owns
// the real sessions. This file has both ends:
//
//   createToolHandlers(deps)              the handler table the service registers
//   startBridgeServer({ handlers, token, socketPath })  the service's socket listener
//   bridgeCall({ socketPath, token }, tool, args, signal)  the MCP server's client
//
// Wire protocol: newline-delimited JSON over a Unix domain socket (a named pipe
// on Windows). Each request is one line { id, token, tool, args }; each reply is
// one line { id, ok, result } or { id, ok:false, error }. The one-time token
// (passed to the child through an env var) authenticates the child; a line with
// the wrong token is dropped and the socket closed.

import net from "node:net";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import { boundText, safeStringify, MAX_RESULT_CHARS, MAX_IMAGE_BYTES } from "./tools.js";

// ---- Handler table (service side) -----------------------------------------
// deps shape the service must provide (see the report). Every method may be
// async. Missing capabilities (e.g. no web adapter) surface as a clean tool
// error, never a crash.

export function createToolHandlers(deps) {
  const need = (obj, pathStr) => {
    if (!obj) throw new ToolError(`${pathStr} is not available for this target.`);
    return obj;
  };
  const sessions = deps.sessions || {};

  const handlers = {
    async target_info() {
      return deps.target || null;
    },
    async dossier({ section = "summary" } = {}) {
      const d = deps.dossier || null;
      if (!d || section === "all") return d;
      if (section in d) return { [section]: d[section] };
      return d.summary ?? d;
    },
    async web_inspect(args = {}) {
      return need(sessions.web, "The web adapter").inspect(args);
    },
    async web_eval({ expression, awaitPromise } = {}) {
      if (!expression) throw new ToolError("web_eval needs an `expression`.");
      return need(sessions.web, "The web adapter").eval(expression, { awaitPromise });
    },
    async native_inspect(args = {}) {
      return need(sessions.native, "The native adapter").inspect(args);
    },
    async native_hook({ target, action } = {}) {
      if (!target || !action) throw new ToolError("native_hook needs `target` and `action`.");
      return need(sessions.native, "The native adapter").hook({ target, action });
    },
    async ui_tree(args = {}) {
      return need(sessions.ui, "The ui adapter").tree(args);
    },
    async ui_act(args = {}) {
      return need(sessions.ui, "The ui adapter").act(args);
    },
    async screenshot(args = {}) {
      const img = await need(sessions.ui, "The ui adapter").screenshot(args);
      return asImage(img);
    },
    async backend_deploy_feature({ dir } = {}) {
      if (!dir) throw new ToolError("backend_deploy_feature needs a `dir`.");
      const abs = resolveInWorkspace(deps.workspace, dir);
      return need(deps.backend, "The Morse Backend").deployFeature(abs);
    },
    async backend_call(args = {}) {
      return need(deps.backend, "The Morse Backend").call(args);
    },
    async backend_logs(args = {}) {
      return need(deps.backend, "The Morse Backend").logs(args);
    },
    async mod_preview({ parts } = {}) {
      if (!Array.isArray(parts) || !parts.length) throw new ToolError("mod_preview needs non-empty `parts`.");
      return need(deps.mods, "Mods").preview(parts);
    },
    async mod_revert({ handle } = {}) {
      if (!handle) throw new ToolError("mod_revert needs a `handle`.");
      return need(deps.mods, "Mods").revert(handle);
    },
    async mod_save({ title, parts, handle } = {}) {
      if (!title) throw new ToolError("mod_save needs a `title`.");
      return need(deps.mods, "Mods").save({ title, parts, handle });
    },
    async report({ message } = {}) {
      deps.emit?.({ type: "progress", text: String(message ?? "") });
      return { ok: true };
    },
    async ask_user({ question, choices } = {}) {
      if (!question) throw new ToolError("ask_user needs a `question`.");
      if (typeof deps.ask !== "function") throw new ToolError("Asking the person is not available in this session.");
      const answer = await deps.ask({ question: String(question), choices });
      return { answer };
    },
  };
  return handlers;
}

export class ToolError extends Error {}

function asImage(img) {
  // Accepts { mime, base64 } | { data(base64), mimeType } | a Buffer.
  let base64, mime;
  if (Buffer.isBuffer(img)) { base64 = img.toString("base64"); mime = "image/png"; }
  else if (img && typeof img === "object") {
    base64 = img.base64 || img.data || "";
    mime = img.mime || img.mimeType || "image/png";
  } else throw new ToolError("screenshot returned no image.");
  if (base64.length > Math.ceil(MAX_IMAGE_BYTES * 1.37)) {
    return { __text: `[screenshot too large to return: ${base64.length} base64 chars]` };
  }
  return { __image: { data: base64, mimeType: mime } };
}

function resolveInWorkspace(workspace, dir) {
  if (!workspace) return dir; // no sandbox root known: trust the caller
  const abs = path.resolve(workspace, dir);
  const root = path.resolve(workspace);
  if (abs !== root && !abs.startsWith(root + path.sep)) {
    throw new ToolError("Feature folder must be inside your workspace.");
  }
  return abs;
}

// Turn a handler's return value into MCP tool-call content, bounded.
export function toMcpResult(value, { max = MAX_RESULT_CHARS } = {}) {
  if (value && value.__image) {
    return { content: [{ type: "image", data: value.__image.data, mimeType: value.__image.mimeType }] };
  }
  if (value && value.__text) {
    return { content: [{ type: "text", text: value.__text }] };
  }
  const { text, truncated } = boundText(value === undefined ? null : value, max);
  const content = [{ type: "text", text }];
  return truncated ? { content, isError: false } : { content };
}

// ---- Socket server (service side) -----------------------------------------

export function defaultSocketPath(id = crypto.randomBytes(6).toString("hex")) {
  if (process.platform === "win32") return `\\\\.\\pipe\\morse-agent-${id}`;
  return path.join(os.tmpdir(), `morse-agent-${id}.sock`);
}

// Dispatch one call against the handler table, bounded, never throwing out.
export async function dispatch(handlers, tool, args) {
  const fn = handlers[tool];
  if (typeof fn !== "function") {
    return { ok: false, error: `Unknown tool: ${tool}` };
  }
  try {
    const value = await fn(args || {});
    return { ok: true, result: value === undefined ? null : value };
  } catch (e) {
    return { ok: false, error: e?.message || String(e) };
  }
}

// Starts a listener. `handlers` is from createToolHandlers; `token` authenticates
// the child. Returns { socketPath, close() }. One connection at a time is
// expected (one MCP child), but it tolerates several.
export async function startBridgeServer({ handlers, token, socketPath = defaultSocketPath() }) {
  if (!token) throw new Error("startBridgeServer needs a token.");
  if (process.platform !== "win32") await fs.rm(socketPath, { force: true }).catch(() => {});

  const server = net.createServer((sock) => {
    sock.setEncoding("utf8");
    let buf = "";
    sock.on("data", async (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.token !== token) {
          try { sock.end(); } catch {}
          return;
        }
        const reply = await dispatch(handlers, msg.tool, msg.args);
        try { sock.write(JSON.stringify({ id: msg.id, ...reply }) + "\n"); } catch {}
      }
    });
    sock.on("error", () => {});
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => { server.removeListener("error", reject); resolve(); });
  });

  return {
    socketPath,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        if (process.platform !== "win32") fs.rm(socketPath, { force: true }).catch(() => {});
      }),
  };
}

// ---- Socket client (MCP server side) --------------------------------------
// One short-lived connection per call keeps the client trivial and robust; the
// MCP child makes at most one tool call at a time.

export function bridgeCall({ socketPath, token }, tool, args, signal) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(socketPath);
    let buf = "";
    const id = crypto.randomBytes(6).toString("hex");
    const onAbort = () => { try { sock.destroy(); } catch {}; reject(new Error("aborted")); };
    signal?.addEventListener("abort", onAbort, { once: true });
    const done = (fn) => { signal?.removeEventListener("abort", onAbort); try { sock.end(); } catch {}; fn(); };
    sock.setEncoding("utf8");
    sock.on("connect", () => sock.write(JSON.stringify({ id, token, tool, args }) + "\n"));
    sock.on("data", (chunk) => {
      buf += chunk;
      const i = buf.indexOf("\n");
      if (i < 0) return;
      let msg;
      try { msg = JSON.parse(buf.slice(0, i)); } catch { return done(() => reject(new Error("bad bridge reply"))); }
      if (msg.ok) done(() => resolve(msg.result));
      else done(() => reject(new ToolError(msg.error || "tool failed")));
    });
    sock.on("error", (e) => done(() => reject(e)));
    sock.on("close", () => { if (!buf) reject(new Error("bridge closed")); });
  });
}
