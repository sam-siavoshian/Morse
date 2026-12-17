// Managed local AI / GPU compute daemons & shared model cache for Morse Backend.
//
// Features that declare capability "daemon" and `daemons: [...]` in feature.json
// can keep a local compute server (llama.cpp, whisper.cpp, Ollama, Python ML
// worker, FFmpeg pipeline) warm across requests, with health checks and
// automatic idle teardown so GPU memory is freed when idle.

import { spawn } from "node:child_process";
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
    const child = this.spawnImpl(spec.command, spec.args || [], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...this.env, MORSE_MODELS_DIR: modelsDir(this.env) },
    });
    const rec = { featureId, spec, child, startedAt: Date.now(), lastUsedAt: Date.now(), timer: null };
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
export async function callLocalAi(kind, opts = {}, { env = process.env, fetchImpl = fetch } = {}) {
  const base = String(opts.endpoint || env.MORSE_LOCAL_AI_URL || "http://127.0.0.1:11434/v1").replace(/\/+$/, "");
  if (!isLoopbackUrl(base)) throw new Error(`local AI endpoint must be loopback (got ${base})`);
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
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(Math.min(180_000, Number(opts.timeoutMs) || 60_000)),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!res.ok) throw new Error(json?.error?.message || `local AI HTTP ${res.status}: ${text.slice(0, 200)}`);
  return json ?? { text };
}

export default { modelsDir, listCachedModels, isLoopbackUrl, waitForHealth, DaemonManager, callLocalAi };
