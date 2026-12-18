// Managed local AI / GPU compute daemons & shared model cache for Morse Backend.
//
// Features that declare capability "daemon" and `daemons: [...]` in feature.json
// can keep a local compute server (llama.cpp, whisper.cpp, Ollama, Python ML
// worker, FFmpeg pipeline) warm across requests, with health checks and
// automatic idle teardown so GPU memory is freed when idle.

import { spawn } from "node:child_process";
import { execEnv } from "./hostops.js";
import { promises as fs, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_IDLE_MS = 10 * 60 * 1000;
const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\])$/i;

export function modelsDir(env = process.env) {
  return env.MORSE_MODELS_DIR || path.join(os.homedir(), ".morse", "models");
}

export async function listCachedModels(env = process.env) {
  const dir = modelsDir(env);
  if (!existsSync(dir)) return { dir, models: [] };
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const models = [];
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    const full = path.join(dir, e.name);
    const st = await fs.stat(full).catch(() => null);
    models.push({
      name: e.name,
      path: full,
      isDir: e.isDirectory(),
      bytes: st ? st.size : 0,
    });
  }
  return { dir, models };
}

export function isLoopbackUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl));
    return (u.protocol === "http:" || u.protocol === "https:") && LOOPBACK_HOST.test(u.hostname);
  } catch {
    return false;
  }
}

export async function waitForHealth(healthUrl, { timeoutMs = 15_000, intervalMs = 150, fetchImpl = fetch } = {}) {
  if (!healthUrl) return true;
  if (!isLoopbackUrl(healthUrl)) throw new Error(`daemon healthUrl must be loopback: ${healthUrl}`);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetchImpl(healthUrl, { signal: AbortSignal.timeout(1500) });
      if (res.ok || res.status < 500) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`daemon did not become healthy at ${healthUrl} within ${timeoutMs}ms`);
}

export class DaemonManager {
  constructor({ env = process.env, spawnImpl = spawn, fetchImpl = fetch, log = () => {} } = {}) {
    this.env = env;
    this.spawnImpl = spawnImpl;
    this.fetchImpl = fetchImpl;
    this.log = log;
    this.running = new Map(); // `${featureId}:${name}` -> { child, spec, startedAt, lastUsedAt, timer }
  }

  #key(featureId, name) { return `${featureId}:${name}`; }

  #touch(key, rec) {
    rec.lastUsedAt = Date.now();
    if (rec.timer) clearTimeout(rec.timer);
    const idleMs = rec.spec.idleTimeoutMs || DEFAULT_IDLE_MS;
    rec.timer = setTimeout(() => {
      this.stopOne(rec.featureId, rec.spec.name);
    }, idleMs);
    rec.timer.unref?.();
  }

  async ensure(featureId, spec) {
    const key = this.#key(featureId, spec.name);
    const existing = this.running.get(key);
    if (existing && existing.child && !existing.child.killed && existing.child.exitCode == null) {
      this.#touch(key, existing);
      return { name: spec.name, running: true, pid: existing.child.pid, reused: true, healthUrl: spec.healthUrl || null };
    }
    // spec.program: the full path of a command the person allowed (the registry
    // checks the grant and finds it on PATH). The helper gets a plain
    // environment: never the backend's token or a feature's keys.
    if (!spec.program) throw new Error(`daemon "${spec.name}" has no program`);
    const child = this.spawnImpl(spec.program, spec.args || [], {
      stdio: "ignore",
      windowsHide: true,
      ...(spec.cwd ? { cwd: spec.cwd } : {}),
      env: execEnv(this.env, { MORSE_MODELS_DIR: modelsDir(this.env) }),
    });
    const rec = { featureId, spec, child, startedAt: Date.now(), lastUsedAt: Date.now(), timer: null };
    // A program that can't start reports here, not as a crash of the backend,
    // and isn't counted as running (its port no longer counts as the feature's).
    child.on?.("error", (e) => {
      this.log(`daemon ${featureId}:${spec.name} failed to start: ${e.message}`);
      if (rec.timer) clearTimeout(rec.timer);
      if (this.running.get(key) === rec) this.running.delete(key);
    });
    this.running.set(key, rec);
    child.on("exit", () => {
      if (rec.timer) clearTimeout(rec.timer);
      if (this.running.get(key) === rec) this.running.delete(key);
    });
    this.#touch(key, rec);
    if (spec.healthUrl) {
      try {
        await waitForHealth(spec.healthUrl, { timeoutMs: spec.startTimeoutMs || 15_000, fetchImpl: this.fetchImpl });
      } catch (e) {
        this.stopOne(featureId, spec.name);
        throw e;
      }
    }
    return { name: spec.name, running: true, pid: child.pid, reused: false, healthUrl: spec.healthUrl || null };
  }

  status(featureId, name) {
    const rec = this.running.get(this.#key(featureId, name));
    if (!rec || rec.child.killed || rec.child.exitCode != null) {
      return { name, running: false, pid: null };
    }
    return { name, running: true, pid: rec.child.pid, startedAt: rec.startedAt, lastUsedAt: rec.lastUsedAt, healthUrl: rec.spec.healthUrl || null };
  }

  stopOne(featureId, name) {
    const key = this.#key(featureId, name);
    const rec = this.running.get(key);
    if (!rec) return false;
    if (rec.timer) clearTimeout(rec.timer);
    this.running.delete(key);
    try { rec.child.kill("SIGTERM"); } catch {}
    return true;
  }

  stopForFeature(featureId) {
    for (const [key, rec] of [...this.running.entries()]) {
      if (rec.featureId === featureId) {
        if (rec.timer) clearTimeout(rec.timer);
        this.running.delete(key);
        try { rec.child.kill("SIGTERM"); } catch {}
      }
    }
  }

  stopAll() {
    for (const rec of this.running.values()) {
      if (rec.timer) clearTimeout(rec.timer);
      try { rec.child.kill("SIGTERM"); } catch {}
    }
    this.running.clear();
  }
}

/**
 * Call a local OpenAI-compatible inference server (Ollama, llama.cpp, vLLM, MLX).
 * Strictly limited to loopback endpoints so keys/data never leave the machine.
 */
export async function callLocalAi(kind, opts = {}, { env = process.env, fetchImpl = fetch, allowedOrigins = [] } = {}) {
  const fallback = String(env.MORSE_LOCAL_AI_URL || "http://127.0.0.1:11434/v1").replace(/\/+$/, "");
  const base = String(opts.endpoint || fallback).replace(/\/+$/, "");
  if (!isLoopbackUrl(base)) throw new Error(`local AI endpoint must be loopback (got ${base})`);
  // Only the server the person set, or one of the feature's own helpers: a
  // feature can't aim this at another program's local port.
  const u = new URL(base);
  if (u.username || u.password || u.search || u.hash || base.includes("#") || base.includes("?") || !/^(\/[A-Za-z0-9._-]+)*\/?$/.test(u.pathname)) {
    throw new Error("local AI endpoint must be a plain http://127.0.0.1:<port>/<path> address");
  }
  const origin = u.origin;
  if (base !== fallback && !allowedOrigins.includes(origin)) {
    throw new Error(`local AI endpoint ${origin} isn't the local AI server or one of this feature's daemons`);
  }
  const route = kind === "embed" ? "/embeddings" : "/chat/completions";
  const body = kind === "embed"
    ? { model: opts.model || "nomic-embed-text", input: opts.input }
    : {
      model: opts.model || "llama3.2",
      messages: Array.isArray(opts.messages) ? opts.messages : [{ role: "user", content: String(opts.prompt || "") }],
      ...(opts.temperature != null ? { temperature: opts.temperature } : {}),
      ...(opts.maxTokens != null ? { max_tokens: opts.maxTokens } : {}),
      stream: false,
    };
  const res = await fetchImpl(base + route, {
    method: "POST",
    redirect: "error",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(Math.min(180_000, Number(opts.timeoutMs) || 60_000)),
  });
  const text = await readCapped(res, MAX_AI_BYTES);
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!res.ok) throw new Error(json?.error?.message || `local AI HTTP ${res.status}: ${text.slice(0, 200)}`);
  return json ?? { text };
}

const MAX_AI_BYTES = 16 << 20;
async function readCapped(res, max) {
  if (!res.body?.getReader) return String(await res.text()).slice(0, max);
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { await reader.cancel().catch(() => {}); throw new Error(`local AI answer is larger than ${max} bytes`); }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

export default { modelsDir, listCachedModels, isLoopbackUrl, waitForHealth, DaemonManager, callLocalAi };
