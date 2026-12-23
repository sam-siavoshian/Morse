// The host-side (Node) Frida runner for the native adapter.
//
// Attaches to a process, loads the agent (agent.js) into it, and drives
// inspect / apply / revert / detach over Frida's rpc. It never patches files
// or elevates.
//
// `frida` isn't shipped with the app: frida.js finds it, or downloads it the
// first time attach() needs it. Can't be had ⇒ a clean diagnostic, never a
// throw at import time.
//
// Events: "mod" { level, id, message, extra } (a message from a hook),
//         "tap" { id, data } (an observe/advanced emit()),
//         "ui" { id, key, text } (morse.overlay.set: text for a ui overlay element),
//         "output" { fd, data } (stdio of a process WE spawned),
//         "detached" { reason } — exactly once,
//         "error" Error (only emitted when someone listens).

import { EventEmitter } from "node:events";
import { AGENT_SOURCE } from "./agent.js";
import { apart, left } from "./apart.js";
import { createNativeBackendBridge } from "./backend-bridge.js";
import { ensureFrida, fridaStatus, MESSAGES } from "./frida.js";

// The frida module, or null when it can't be had. Installs it when it's
// missing unless { install: false }.
export function loadFrida(opts) {
  return ensureFrida(opts).catch(() => null);
}

// Why Frida can't be used here, for the person (docs/WRITING.md).
export function fridaMissingMessage(status = fridaStatus()) {
  return status?.unavailable || MESSAGES.failed("it couldn't be loaded");
}

// Frida's first attach to a running process can time out while it waits for the
// process to stop for thread injection: on some kernels and container runtimes
// the first PTRACE_INTERRUPT stalls, yet the attempt leaves frida-agent primed,
// so the very next attach succeeds in milliseconds. Attaching to a process WE
// spawned (suspended) does not hit this. So the attach is retried a few times on
// exactly that transient stop-timeout, with a short pause between tries.
const ATTACH_RETRIES = 4;
const ATTACH_RETRY_MS = 200;
export const transientAttach = (e) => /timed out while waiting for stop|timed out while attaching/i.test(e?.message || "");
export async function attachWithRetry(device, pid, { retries = ATTACH_RETRIES, delayMs = ATTACH_RETRY_MS, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let last;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try { return await device.attach(pid); }
    catch (e) {
      last = e;
      if (attempt >= retries || !transientAttach(e)) throw e;
      await sleep(delayMs);
    }
  }
  throw last;
}

// Leaving an app waits for it only so long: one that hangs, or shows a dialog that a button of
// Morse's opened, doesn't say that Morse is out of it.
const ANSWER_MS = 10_000;
function answered(promise, ms) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("The app isn't answering, so Morse couldn't take this out of it. Quitting the app takes it out.")), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

export class NativeFridaSession extends EventEmitter {
  // fridaOpts: passed to ensureFrida (progress, for the download; tests set where it installs).
  constructor(target, { fetchImpl = fetch, fridaOpts = {}, answerMs = ANSWER_MS } = {}) {
    super();
    this.answerMs = answerMs;
    this.target = target;
    this.fridaOpts = fridaOpts;
    this.device = null; this.session = null; this.script = null;
    this.spawnedPid = null;
    this.ended = false;
    this.offs = [];        // signal disconnectors
    // morse.backend(feature) for injected code: the token stays here, in Node.
    // post() addresses the agent's script; it is a no-op until the script loads
    // and after detach, which is fine — a reply is only ever posted in response
    // to a live request from the agent.
    this._backend = createNativeBackendBridge({
      post: (m) => { if (this.script && !this.ended) this.script.post(m); },
      fetchImpl,
    });
  }

  // Let this mod's injected code reach one Morse Backend feature (a backend
  // part). Mirrors the web adapter's grantBackend: returns a release() that
  // revert/detach calls to take the channel back. `endpoint` is { url, token }.
  grantBackend(feature, endpoint) { return this._backend.grant(feature, endpoint); }

  // Attach and load the agent. { ok } | { ok:false, reason, diagnostics }.
  // `spawn` ({ program, argv?, env?, cwd?, stdio? }) starts the program under Frida instead of
  // attaching to target.pid: same hooking path, used where the OS refuses
  // attach-to-running (a container's ptrace policy). The spawned process is
  // ours, and detach() ends it.
  async attach({ spawn = null } = {}) {
    let frida;
    try { frida = await ensureFrida(this.fridaOpts); }
    catch (e) { return { ok: false, reason: "frida-missing", diagnostics: e.message }; }
    const pid0 = spawn ? spawn.program : this.target.pid;
    try {
      this.device = await frida.getLocalDevice();
      if (spawn) {
        const onOutput = (pid, fd, data) => { if (pid === this.spawnedPid) this.emit("output", { fd, data: data ? Buffer.from(data).toString("utf8") : "" }); };
        this.device.output.connect(onOutput);
        this.offs.push(() => this.device.output.disconnect(onOutput));
        this.spawnedPid = await this.device.spawn(spawn.program, { argv: spawn.argv || [spawn.program], stdio: spawn.stdio || "pipe", ...(spawn.env && { env: spawn.env }), ...(spawn.cwd && { cwd: spawn.cwd }) });
        this.session = await attachWithRetry(this.device, this.spawnedPid);
      } else {
        await apart(this.target.pid, { ms: this.answerMs });
        this.session = await attachWithRetry(this.device, this.target.pid);
      }
      const onDetached = reason => this.#end(String(reason));
      this.session.detached.connect(onDetached);
      this.offs.push(() => this.session?.detached.disconnect(onDetached));

      this.script = await this.session.createScript(AGENT_SOURCE);
      const onMessage = m => this.#onMessage(m);
      this.script.message.connect(onMessage);
      this.offs.push(() => this.script?.message.disconnect(onMessage));
      await this.script.load();
      if (this.spawnedPid != null) await this.device.resume(this.spawnedPid);
    } catch (e) {
      await this.detach().catch(() => {});
      return { ok: false, reason: "attach-failed", diagnostics: `Couldn't instrument ${pid0}: ${e.message}` };
    }
    return { ok: true };
  }

  get pid() { return this.spawnedPid ?? this.target.pid; }

  #onMessage(m) {
    if (m?.type === "send" && m.payload?.type === "morse:backend") {
      this._backend.handle(m.payload);   // the host does the HTTP and posts the reply back
    } else if (m?.type === "send" && m.payload?.type === "mod") {
      const p = m.payload;
      this.emit("mod", { level: p.level, id: p.id, message: p.message, extra: p.extra });
    } else if (m?.type === "send" && m.payload?.type === "morse:ui") {
      this.emit("ui", { id: m.payload.part ?? null, key: String(m.payload.key ?? ""), text: String(m.payload.text ?? "") });
    } else if (m?.type === "send" && m.payload?.type === "tap") {
      this.emit("tap", { id: m.payload.id, data: m.payload.data });
    } else if (m?.type === "error" && this.listenerCount("error")) {
      this.emit("error", new Error(`agent: ${m.description || m.stack || "script error"}`));
    }
  }

  #live() { if (!this.script || this.ended) throw new Error("the native adapter is detached"); return this.script.exports; }

  inspect(query) { return this.#live().inspect(query || {}); }

  // Every installed hook and call: [{ id, kind, address?, hits?, errors?, lastError? }].
  status() { return this.#live().status(); }

  // Per-spec results [{ id, status: "applied"|"errored", error? }]; a spec that
  // errors is isolated and reverted inside the target.
  apply(specs) { return this.#live().apply(specs); }

  // Write to the stdin of a process we spawned (stdio: "pipe").
  async input(data) {
    if (this.spawnedPid == null || this.ended) throw new Error("input only goes to a process the native adapter spawned");
    await this.device.input(this.spawnedPid, Buffer.from(String(data)));
  }

  async revert(id) {
    if (this.ended) return true; // the process (or our connection to it) is gone, and with it every hook
    const r = await this.#live().revert(id);
    return r?.ok !== false;
  }

  // Revert every hook, unload the agent, detach. A process we spawned is ended;
  // one we attached to keeps running, as found. Idempotent.
  async detach() {
    const script = this.script, session = this.session, here = session && this.spawnedPid == null;
    // Told to apart.js as it begins: whoever comes meanwhile waits.
    let out;
    if (here) left(this.target.pid, [new Promise((resolve) => { out = resolve; })]);
    try { await this.#leave(script, session, here); } finally { out?.(); }
  }

  async #leave(script, session, here) {
    if (script && !this.ended) {
      try { await answered(script.exports.detach(), this.answerMs); } catch (e) { if (this.listenerCount("error")) this.emit("error", e); }
    }
    // When it doesn't answer, closing the connection has Frida take the hooks out once the app runs again.
    const unloaded = script?.unload();
    try { await answered(unloaded, this.answerMs / 5); } catch {}
    const detached = session?.detach();
    if (here) left(this.target.pid, [unloaded, detached]);
    try { await answered(detached, this.answerMs / 5); } catch {}
    if (this.spawnedPid != null) { try { await this.device.kill(this.spawnedPid); } catch {} }
    this.#end("requested");
  }

  #end(reason) {
    if (this.ended) return;
    this.ended = true;
    this._backend.dispose();   // drop every grant; nothing persists in the target
    for (const off of this.offs.splice(0)) { try { off(); } catch {} }
    if (this.session && this.spawnedPid == null) left(this.target.pid);
    this.script = null; this.session = null;
    this.emit("detached", { reason });
  }
}
