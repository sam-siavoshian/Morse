// ReaClient — MCP over stdio to `rea-agents mcp`, a small JSON-RPC 2.0 client
// written by hand (no SDK dependency, per ARCHITECTURE.md). It handles:
//   - initialize + notifications/initialized handshake
//   - tools/list and tools/call with per-call timeouts
//   - cancellation (notifications/cancelled + local reject)
//   - stderr capture (REA logs JSON lines to stderr)
//   - clean shutdown, and one automatic restart if the child crashes
//
// MCP's stdio framing is newline-delimited JSON. REA speaks exactly that.
// Nothing here instruments or modifies a target: REA is read-only by design.

import { spawn } from "node:child_process";

const PROTOCOL_VERSION = "2024-11-05";

export class ReaClient {
  // resolve(): { command, args, env } — from provision.reaCommand(). Passing it
  // in keeps the client independent of how REA is located.
  constructor({ command, args = ["mcp"], env = process.env, cwd, stderrLimit = 64 * 1024, onLog } = {}) {
    if (!command) throw new Error("ReaClient needs a command (see reaCommand())");
    this.command = command;
    this.args = args;
    this.env = env;
    this.cwd = cwd;
    this.stderrLimit = stderrLimit;
    this.onLog = onLog;
    this.proc = null;
    this.buf = "";
    this.stderr = "";
    this.id = 0;
    this.pending = new Map();
    this.tools = null;
    this.serverInfo = null;
    this.started = false;
    this.restarts = 0;
    this.maxRestarts = 1;
    this.closed = false;
  }

  async start() {
    this.closed = false;
    await this.#spawn();
    const init = await this.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "morse", version: "2" },
    });
    this.serverInfo = init?.serverInfo || null;
    this.#notify("notifications/initialized", {});
    this.started = true;
    return this;
  }

  #spawn() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const proc = spawn(this.command, this.args, { env: this.env, cwd: this.cwd, stdio: ["pipe", "pipe", "pipe"] });
      proc.stdout.setEncoding("utf8");
      proc.stdout.on("data", d => this.#onData(d));
      proc.stderr.setEncoding("utf8");
      proc.stderr.on("data", d => {
        this.stderr = (this.stderr + d).slice(-this.stderrLimit);
        if (this.onLog) for (const line of String(d).split("\n")) if (line.trim()) this.onLog(line.trim());
      });
      proc.on("error", e => { if (!settled) { settled = true; reject(new Error(`couldn't start REA (${this.command}): ${e.message}`)); } });
      proc.on("exit", (code, signal) => this.#onExit(code, signal));
      this.proc = proc;
      // stdout 'data' or a tick means it's up; the first request will confirm.
      setImmediate(() => { if (!settled && this.proc) { settled = true; resolve(); } });
    });
  }

  #onData(chunk) {
    this.buf += chunk;
    let nl;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id == null) continue; // a server notification; ignored
      const p = this.pending.get(msg.id);
      if (!p) continue;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(Object.assign(new Error(msg.error.message || "rea error"), { rpc: msg.error }));
      else p.resolve(msg.result);
    }
  }

  #onExit(code, signal) {
    const err = new Error(`REA mcp exited (code ${code}${signal ? `, ${signal}` : ""})`);
    for (const { reject, timer } of this.pending.values()) { clearTimeout(timer); reject(err); }
    this.pending.clear();
    this.proc = null;
    this.started = false;
  }

  #notify(method, params) {
    try { this.proc?.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n"); } catch {}
  }

  request(method, params, { timeoutMs = 120000, signal } = {}) {
    if (!this.proc) return Promise.reject(new Error("REA is not running"));
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.#notify("notifications/cancelled", { requestId: id, reason: "timeout" });
        reject(new Error(`REA ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      const onAbort = () => {
        this.pending.delete(id);
        clearTimeout(timer);
        this.#notify("notifications/cancelled", { requestId: id, reason: "cancelled" });
        reject(Object.assign(new Error(`REA ${method} cancelled`), { cancelled: true }));
      };
      if (signal) {
        if (signal.aborted) return onAbort();
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.pending.set(id, { resolve, reject, timer });
      try { this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); }
      catch (e) { this.pending.delete(id); clearTimeout(timer); reject(e); }
    });
  }

  async listTools({ force = false } = {}) {
    if (this.tools && !force) return this.tools;
    const res = await this.request("tools/list", {});
    this.tools = res?.tools || [];
    return this.tools;
  }

  // Call a tool and return its structured result. REA returns results as a
  // text content part holding JSON; we parse it. A tool error throws with the
  // RPC error attached. If the child isn't up (it crashed on an earlier call),
  // it is restarted first; a crash during this call gets one restart + retry.
  async call(name, args = {}, opts = {}) {
    await this.#ensureUp(false);
    let res;
    try {
      res = await this.request("tools/call", { name, arguments: args }, opts);
    } catch (e) {
      // Only a crash (the child is gone) warrants a restart+retry. A timeout or
      // a tool error leaves the process healthy — rethrow without restarting,
      // so a slow call never orphans a running child.
      if (this.closed || e.cancelled || this.proc) throw e;
      await this.#ensureUp(true);
      res = await this.request("tools/call", { name, arguments: args }, opts);
    }
    this.restarts = 0; // a successful call clears the restart budget
    return parseToolResult(res);
  }

  // Make sure the child is running, restarting it if it died. `force` means a
  // restart is required even if a (stale) handle exists. Bounded so a server
  // that crashes on startup can't loop forever.
  async #ensureUp(force) {
    if (this.closed) throw new Error("REA client is closed");
    if (this.proc && !force) return;
    if (this.restarts >= this.maxRestarts + 4) throw new Error("REA keeps crashing on restart; giving up");
    this.restarts++;
    await this.start();
  }

  async stop() {
    this.closed = true;
    const proc = this.proc;
    this.proc = null;
    this.started = false;
    for (const { reject, timer } of this.pending.values()) { clearTimeout(timer); reject(new Error("REA client stopped")); }
    this.pending.clear();
    if (!proc) return;
    // Kill and let Node's natural 'close'/'exit' flow reap the child and
    // release its stdio handles (destroying them by hand strands the handles).
    try { proc.stdin.end(); } catch {}
    try { proc.kill("SIGKILL"); } catch {}
  }
}

// REA tool result → structured JSON (or text, or the raw result).
export function parseToolResult(res) {
  if (res && res.isError) {
    const text = contentText(res);
    throw Object.assign(new Error(text || "REA tool error"), { toolError: true, result: res });
  }
  if (res?.structuredContent != null) return res.structuredContent;
  const content = res?.content;
  if (Array.isArray(content)) {
    const json = content.find(c => c.type === "json" || c.json != null);
    if (json) return json.json ?? json.data ?? null;
    const text = content.find(c => c.type === "text");
    if (text) { try { return JSON.parse(text.text); } catch { return text.text; } }
  }
  return res ?? null;
}

function contentText(res) {
  const t = Array.isArray(res?.content) ? res.content.find(c => c.type === "text") : null;
  return t?.text || "";
}
