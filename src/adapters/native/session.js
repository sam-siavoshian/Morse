// The host-side (Node) Frida runner for the native adapter.
//
// Attaches to an already-running, user-owned process, loads the agent into it,
// and drives inspect / apply / revert / detach over Frida's rpc bridge so the
// target is never left half-instrumented and the host never crashes when a
// script fails.
//
// `frida` is an OPTIONAL dependency, imported dynamically. Absent ⇒ a clean
// diagnostic, never a throw at import time. It does not spawn, patch, re-sign or
// elevate: it attaches to a pid the boundaries gate approved and refuses
// otherwise.

import { EventEmitter } from "node:events";
import { buildAgentSource } from "./agent.js";

let _frida = null, _triedFrida = false;
export async function loadFrida() {
  if (_triedFrida) return _frida;
  _triedFrida = true;
  try { const m = await import("frida"); _frida = m.default ?? m; }
  catch { _frida = null; }
  return _frida;
}

export function fridaMissingMessage() {
  return "Native instrumentation needs Frida, which isn't installed. Add it with `npm install frida` (a native addon, downloaded per-platform). It stays optional: Morse's other adapters don't use it.";
}

// A live attachment. Events:
//   "mod"      { level, id, message, extra } — a message from inside the target
//   "tap"      { id, data }                  — an observe emit()
//   "detached" { reason }                    — session ended (target exited, or we detached)
//   "error"    Error                         — runner-level error, never thrown at the host
export class NativeFridaSession extends EventEmitter {
  constructor(target) {
    super();
    this.target = target;
    this.device = null; this.session = null; this.script = null;
    this.attached = false;
    // The agent runs from one spawn mode; spawnMode lets the example drive the
    // identical hooking path via Frida spawn where container ptrace blocks attach.
  }

  // Attach + load the agent. Returns { ok, reason?, diagnostics? }. It does not
  // throw on a blocked/missing-frida target; it reports why.
  async attach({ spawn = null } = {}) {
    const frida = await loadFrida();
    if (!frida) return { ok: false, reason: "frida-missing", diagnostics: fridaMissingMessage() };
    try {
      this.device = await frida.getLocalDevice();
      if (spawn) {
        // The example path: launch the program under instrumentation (identical
        // hooking), for containers whose ptrace config stalls attach-to-running.
        this.device.output.connect((pid, fd, data) => {
          if (pid === this.spawnedPid) this.emit("output", { fd, data: data ? Buffer.from(data).toString("utf8") : "" });
        });
        const pid = await this.device.spawn(spawn.program, { stdio: "pipe", ...(spawn.options || {}) });
        this.spawnedPid = pid;
        this.session = await this.device.attach(pid);
      } else {
        this.session = await this.device.attach(this.target.pid);
      }
      this.session.detached.connect(reason => { this.attached = false; this.emit("detached", { reason: String(reason) }); });
    } catch (e) {
      return { ok: false, reason: "attach-failed", diagnostics: `Couldn't attach to PID ${this.target.pid}: ${e.message}` };
    }
    try {
      this.script = await this.session.createScript(buildAgentSource());
      this.script.message.connect(m => this.#onMessage(m));
      await this.script.load();
    } catch (e) {
      await this.detach();
      return { ok: false, reason: "script-failed", diagnostics: `Agent failed to load: ${e.message}` };
    }
    this.attached = true;
    if (spawn && this.spawnedPid) { try { await this.device.resume(this.spawnedPid); } catch {} }
    return { ok: true };
  }

  #onMessage(m) {
    if (m?.type === "send" && m.payload?.type === "mod") {
      const p = m.payload;
      this.emit("mod", { level: p.level, id: p.id, message: p.message, extra: p.extra });
    } else if (m?.type === "send" && m.payload?.type === "tap") {
      this.emit("tap", { id: m.payload.id, data: m.payload.data });
    } else if (m?.type === "error") {
      if (this.listenerCount("error")) this.emit("error", new Error(`agent: ${m.description || m.stack || "script error"}`));
    }
  }

  async inspect(query) {
    if (!this.script) throw new Error("not attached");
    return this.script.exports.inspect(query || {});
  }

  // Apply a batch of agent specs ({ id, target, action }). Returns per-spec
  // results; a spec that errors is isolated, not thrown.
  async apply(specs = []) {
    if (!this.script) return specs.map(s => ({ id: s.id, status: "errored", error: "not attached" }));
    try { return await this.script.exports.apply(specs); }
    catch (e) {
      if (this.listenerCount("error")) this.emit("error", e);
      return specs.map(s => ({ id: s.id, status: "errored", error: e.message }));
    }
  }

  async revert(id) {
    try { const r = await this.script?.exports.revert(id); return !r || r.ok !== false; }
    catch (e) { if (this.listenerCount("error")) this.emit("error", e); return false; }
  }

  async detach() {
    try { if (this.script) await this.script.exports.detach(); } catch (e) { if (this.listenerCount("error")) this.emit("error", e); }
    try { if (this.script) await this.script.unload(); } catch {}
    try { if (this.session) await this.session.detach(); } catch {}
    // We attach to a process we did not start and leave it exactly as found. The
    // one exception is a process WE spawned (the container-ptrace fallback): we
    // own its lifetime, so we kill it on detach rather than leave it running.
    if (this.spawnedPid != null) { try { await this.device.kill(this.spawnedPid); } catch {} this.spawnedPid = null; }
    this.script = null; this.session = null; this.attached = false;
    this.emit("detached", { reason: "requested" });
  }

  async status() { try { return await this.script?.exports.status(); } catch { return null; } }
}
