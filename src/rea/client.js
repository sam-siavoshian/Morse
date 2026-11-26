// ReaClient — MCP over stdio to `rea mcp`: newline-delimited JSON-RPC 2.0,
// written by hand (no SDK dependency).
//
//   start()                 spawn + initialize handshake
//   listTools()             tools/list (cached)
//   call(name, args, opts)  tools/call → the parsed result; opts { timeoutMs, signal }
//   stop()                  kill the child and fail anything in flight
//
// A call that finds the child dead (it crashed earlier) restarts it first; a
// crash *during* a call restarts and retries that call once. REA's tools only
// read, so a retry is safe. A timeout or tool error never restarts anything.
// Requests the server sends to the client (ping, roots/list…) are answered so
// they can't be mistaken for responses.

import { spawn } from "node:child_process";

const PROTOCOL_VERSION = "2024-11-05";
const MAX_RESTARTS = 3; // consecutive, reset by any successful call

export class ReaClient {
  constructor({ command, args = ["mcp"], env = process.env, cwd, stderrLimit = 64 * 1024, onLog, startTimeoutMs = 60000 } = {}) {
    if (!command) throw new Error("ReaClient needs a command (see reaCommand())");
    Object.assign(this, { command, args, env, cwd, stderrLimit, onLog, startTimeoutMs });
    this.proc = null;
    this.stderr = "";
    this.id = 0;
    this.pending = new Map();
    this.tools = null;
    this.serverInfo = null;
    this.restarts = 0;
    this.starting = null;
    this.closed = false;
  }

  async start() {
    this.closed = false;
    this.#spawn();
    try {
      const init = await this.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "morse", version: "2" },
      }, { timeoutMs: this.startTimeoutMs });
      this.serverInfo = init?.serverInfo || null;
    } catch (e) {
      this.#kill();
      const tail = this.stderr.trim().split("\n").slice(-3).join(" | ");
      throw new Error(`couldn't start REA (${this.command}): ${e.message}${tail ? ` — ${tail}` : ""}`);
    }
    this.#send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
    return this;
  }

  #spawn() {
    const proc = spawn(this.command, this.args, { env: this.env, cwd: this.cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.proc = proc;
    let buf = "";
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", d => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) this.#onLine(line);
      }
    });
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", d => {
      this.stderr = (this.stderr + d).slice(-this.stderrLimit);
      if (this.onLog) for (const line of d.split("\n")) if (line.trim()) this.onLog(line.trim());
    });
    // Writing to a child that already exited raises EPIPE on stdin; without a
    // listener that would crash the daemon.
    proc.stdin.on("error", () => {});
    proc.on("error", e => this.#onGone(proc, e.message));
    proc.on("exit", (code, signal) => this.#onGone(proc, `exited (code ${code}${signal ? `, ${signal}` : ""})`));
  }

  #onLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.method) {
      // A request from the server: answer it (ping is the one we support).
      if (msg.id != null) {
        this.#send(msg.method === "ping"
          ? { jsonrpc: "2.0", id: msg.id, result: {} }
          : { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `client does not support ${msg.method}` } });
      }
      return;
    }
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    p.done();
    if (msg.error) p.reject(Object.assign(new Error(msg.error.message || "REA error"), { rpc: msg.error }));
    else p.resolve(msg.result);
  }

  // A child exited or failed to spawn. Only the current child's death fails
  // the requests in flight; a late exit of a replaced child changes nothing.
  #onGone(proc, why) {
    if (proc !== this.proc) return;
    this.proc = null;
    const err = Object.assign(new Error(`REA ${why}`), { crashed: true });
    for (const p of this.pending.values()) { p.done(); p.reject(err); }
    this.pending.clear();
  }

  #send(msg) {
    try { this.proc?.stdin.write(JSON.stringify(msg) + "\n"); } catch {}
  }

  #kill() {
    const proc = this.proc;
    this.proc = null;
    for (const p of this.pending.values()) { p.done(); p.reject(new Error("REA client stopped")); }
    this.pending.clear();
    if (!proc) return;
    try { proc.stdin.end(); } catch {}
    try { proc.kill("SIGKILL"); } catch {}
  }

  request(method, params, { timeoutMs = 120000, signal } = {}) {
    if (!this.proc) return Promise.reject(Object.assign(new Error("REA is not running"), { crashed: true }));
    if (signal?.aborted) return Promise.reject(Object.assign(new Error(`REA ${method} cancelled`), { cancelled: true }));
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const cancel = reason => {
        this.pending.delete(id);
        done();
        this.#send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason } });
      };
      const timer = setTimeout(() => { cancel("timeout"); reject(new Error(`REA ${method} timed out after ${timeoutMs}ms`)); }, timeoutMs);
      const onAbort = () => { cancel("cancelled"); reject(Object.assign(new Error(`REA ${method} cancelled`), { cancelled: true })); };
      const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, { resolve, reject, done });
      this.#send({ jsonrpc: "2.0", id, method, params });
    });
  }

  async listTools({ force = false } = {}) {
    if (this.tools && !force) return this.tools;
    await this.#ensureUp();
    this.tools = (await this.request("tools/list", {}))?.tools || [];
    return this.tools;
  }

  async call(name, args = {}, opts = {}) {
    await this.#ensureUp();
    let res;
    try {
      res = await this.request("tools/call", { name, arguments: args }, opts);
    } catch (e) {
      if (!e.crashed || this.closed) throw e;
      await this.#ensureUp();
      res = await this.request("tools/call", { name, arguments: args }, opts);
    }
    this.restarts = 0;
    return parseToolResult(res);
  }

  // Concurrent calls that find the child dead share one restart.
  async #ensureUp() {
    if (this.closed) throw new Error("REA client is closed");
    if (this.proc && !this.starting) return;
    if (!this.starting) {
      if (this.restarts >= MAX_RESTARTS) throw new Error(`REA keeps crashing (restarted ${MAX_RESTARTS} times); giving up`);
      this.restarts++;
      this.starting = this.start().finally(() => { this.starting = null; });
    }
    await this.starting;
  }

  async stop() {
    this.closed = true;
    this.#kill();
  }
}

// A tools/call result → its data: structuredContent when present, else the
// first text part parsed as JSON (REA's form), else the text. An isError
// result throws with REA's message.
export function parseToolResult(res) {
  const text = Array.isArray(res?.content) ? res.content.find(c => c?.type === "text")?.text : undefined;
  if (res?.isError) throw Object.assign(new Error(toolErrorMessage(text) || "REA tool error"), { toolError: true, result: res });
  if (res?.structuredContent != null) return res.structuredContent;
  if (text === undefined) return res ?? null;
  try { return JSON.parse(text); } catch { return text; }
}

// REA reports a tool error as JSON text: { error: { code, message, … } }.
function toolErrorMessage(text) {
  if (!text) return "";
  try { const e = JSON.parse(text)?.error; if (e?.message) return e.code ? `${e.message} (${e.code})` : e.message; } catch {}
  return text;
}
