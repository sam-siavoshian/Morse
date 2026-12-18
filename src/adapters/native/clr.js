// Official .NET 6-9 (CoreCLR) Managed Agent Client & DOTNET_STARTUP_HOOKS Helper.
//
// Lets Morse inspect and hook any modern .NET 6-9 application (Avalonia, WPF,
// WinForms, MAUI, Godot/.NET) by Namespace.Class.Method via Microsoft's documented
// DOTNET_STARTUP_HOOKS runtime hook + loopback JSON-lines control socket.

import net from "node:net";
import os from "node:os";
import path from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const CLR_DIR = fileURLToPath(new URL("../../../native/morse-clr/", import.meta.url));

export function clrAgentDllPath() {
  const candidates = [
    path.join(CLR_DIR, "bin", "Release", "net8.0", "MorseClrAgent.dll"),
    path.join(CLR_DIR, "build", "MorseClrAgent.dll"),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return candidates[0];
}

export function defaultClrPipe(pid = process.pid, platform = process.platform) {
  if (platform === "win32") return `\\\\.\\pipe\\morse-clr-${pid}`;
  return path.join(os.tmpdir(), `morse-clr-${pid}.sock`);
}

/**
 * Build launch environment variables to attach MorseClrAgent to a .NET 6-9 process
 * via Microsoft's official DOTNET_STARTUP_HOOKS contract.
 */
export function clrRelaunchEnv({
  agentDll = clrAgentDllPath(),
  pipePath = defaultClrPipe(),
  port = null,
  existingHooks = "",
  platform = process.platform,
} = {}) {
  const sep = platform === "win32" ? ";" : ":";
  const hooks = [existingHooks, agentDll].filter(Boolean).join(sep);
  return {
    DOTNET_STARTUP_HOOKS: hooks,
    ...(port ? { MORSE_CLR_PORT: String(port) } : { MORSE_CLR_PIPE: String(pipePath) }),
  };
}

/**
 * Connect to a running MorseClrAgent loopback socket (Unix socket path, named pipe,
 * or { host: "127.0.0.1", port }) and return typed JSON-lines RPC helpers.
 */
export async function connectClrAgent(endpoint, { timeoutMs = 5000 } = {}) {
  const socket = typeof endpoint === "string"
    ? net.createConnection(endpoint)
    : net.createConnection({ host: endpoint.host || "127.0.0.1", port: Number(endpoint.port) });

  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("CLR agent connect timed out")), timeoutMs);
    socket.once("connect", () => { clearTimeout(t); resolve(); });
    socket.once("error", (e) => { clearTimeout(t); reject(e); });
  });

  let seq = 0;
  let buf = "";
  const pending = new Map();

  socket.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        const slot = msg.id ? pending.get(msg.id) : pending.values().next().value;
        if (slot) {
          pending.delete(slot.id);
          if (msg.ok === false) slot.reject(new Error(msg.error || "CLR agent error"));
          else slot.resolve(msg.result);
        }
      } catch {}
    }
  });

  socket.on("close", () => {
    for (const slot of pending.values()) slot.reject(new Error("CLR agent disconnected"));
    pending.clear();
  });

  function call(op, params = {}) {
    const id = String(++seq);
    return new Promise((resolve, reject) => {
      pending.set(id, { id, resolve, reject });
      socket.write(JSON.stringify({ id, op, ...params }) + "\n");
    });
  }

  return {
    ping: () => call("ping"),
    listAssemblies: () => call("listAssemblies"),
    listTypes: (filter = "", limit = 200) => call("listTypes", { filter, limit }),
    listMethods: (type) => call("listMethods", { type }),
    hookMethod: (type, method, mode = "observe") => call("hookMethod", { type, method, mode }),
    unhook: (hookId) => call("unhook", { hookId }),
    close: () => { try { socket.destroy(); } catch {} },
  };
}

export default { clrAgentDllPath, defaultClrPipe, clrRelaunchEnv, connectClrAgent };
