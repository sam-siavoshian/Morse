// The set of loaded features. Scans the features dir, validates each
// feature.json, and gives each feature a Supervisor plus the *scoped,
// allowlisted* resources it may use. Deploy / reload / remove happen without
// restarting the server or disturbing other features.

import { promises as fs } from "node:fs";
import path from "node:path";
import { Supervisor } from "./supervisor.js";
import { KvStore, BlobStore } from "./store.js";
import { validateManifest } from "./manifest.js";
import { transcribe as runTranscribe } from "./transcribe.js";

const MAX_FETCH_BYTES = 64 * 1024 * 1024;
// Headers a feature may not set on an outbound fetch.
const BLOCKED_REQ_HEADERS = new Set(["host", "content-length", "connection", "proxy-authorization"]);

export class Registry {
  constructor(opts) {
    this.featuresDir = opts.featuresDir;
    this.dataDir = opts.dataDir;
    this.secrets = opts.secrets || {}; // { name: value } from Morse settings
    this.transcribeCfg = opts.transcribeCfg || {};
    this.env = opts.env || process.env;
    this.log = opts.log || (() => {});
    this.features = new Map(); // id -> Supervisor
  }

  list() { return [...this.features.values()].map((s) => s.info()); }
  get(id) { return this.features.get(id) || null; }
  logs(id) { const s = this.features.get(id); return s ? s.logs : null; }

  async loadAll() {
    let entries = [];
    try { entries = await fs.readdir(this.featuresDir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      try { await this.#loadFrom(path.join(this.featuresDir, e.name), e.name); }
      catch (err) { this.log(`feature ${e.name} failed to load: ${err.message}`); }
    }
  }

  // Load (or reload) a feature already sitting in a directory. Returns its info.
  async #loadFrom(dir, dirName) {
    const raw = JSON.parse(await fs.readFile(path.join(dir, "feature.json"), "utf8"));
    const { ok, manifest, errors, permissions } = validateManifest(raw);
    if (!ok) throw new Error(`invalid feature.json: ${errors.join("; ")}`);
    if (dirName && manifest.id !== dirName) throw new Error(`feature id "${manifest.id}" must match folder "${dirName}"`);
    await this.#swap(manifest, dir);
    return { ...this.features.get(manifest.id).info(), permissions };
  }

  async #swap(manifest, dir) {
    const old = this.features.get(manifest.id);
    if (old) await old.stop();
    const sup = new Supervisor(manifest, dir, this.#deps(manifest));
    this.features.set(manifest.id, sup);
    await sup.start().catch((e) => this.log(`feature ${manifest.id}: ${e.message}`));
  }

  // Validate a manifest without loading (for the UI permission prompt).
  previewManifest(raw) { return validateManifest(raw); }

  // Deploy from a bundle: { files: { "feature.json": string, "handler.js": string, ... } }
  // or from a directory already under the features dir: { path }.
  async deploy(id, bundle) {
    let dir;
    if (bundle && bundle.files) {
      const pre = validateManifest(safeJson(bundle.files["feature.json"]));
      if (!pre.ok) return { ok: false, errors: pre.errors, permissions: pre.permissions };
      if (pre.manifest.id !== id) return { ok: false, errors: [`bundle id "${pre.manifest.id}" != "${id}"`], permissions: pre.permissions };
      dir = path.join(this.featuresDir, id);
      await fs.rm(dir, { recursive: true, force: true });
      await fs.mkdir(dir, { recursive: true });
      for (const [rel, content] of Object.entries(bundle.files)) {
        const dest = path.join(dir, rel);
        if (!dest.startsWith(dir + path.sep) && dest !== path.join(dir, rel)) throw new Error("bundle path escapes feature dir");
        const norm = path.normalize(dest);
        if (!norm.startsWith(dir + path.sep)) throw new Error("bundle path escapes feature dir");
        await fs.mkdir(path.dirname(norm), { recursive: true });
        await fs.writeFile(norm, Buffer.isBuffer(content) ? content : (typeof content === "string" && /^base64:/.test(content) ? Buffer.from(content.slice(7), "base64") : String(content)));
      }
    } else if (bundle && bundle.path) {
      const src = path.isAbsolute(bundle.path) ? bundle.path : path.join(this.featuresDir, bundle.path);
      dir = path.join(this.featuresDir, id);
      if (path.resolve(src) !== path.resolve(dir)) { await fs.rm(dir, { recursive: true, force: true }); await copyDir(src, dir); }
    } else {
      return { ok: false, errors: ["deploy needs { files } or { path }"], permissions: null };
    }
    try {
      const info = await this.#loadFrom(dir, id);
      return { ok: true, feature: info, permissions: info.permissions };
    } catch (e) {
      return { ok: false, errors: [e.message], permissions: null };
    }
  }

  async remove(id) {
    const s = this.features.get(id);
    if (!s) return false;
    await s.stop();
    this.features.delete(id);
    await fs.rm(path.join(this.featuresDir, id), { recursive: true, force: true }).catch(() => {});
    return true;
  }

  async stopAll() { for (const s of this.features.values()) await s.stop(); }

  // The scoped, allowlisted resources a given feature's workers may reach.
  #deps(manifest) {
    const id = manifest.id;
    const allowedHosts = new Set(manifest.permissions.hosts);
    const allowedSecrets = new Set(manifest.permissions.secrets);
    const canTranscribe = manifest.permissions.capabilities.includes("transcribe");
    return {
      kv: new KvStore(this.dataDir, id),
      blob: new BlobStore(this.dataDir, id),
      log: (line) => this.log(line),
      secrets: (name) => {
        if (!allowedSecrets.has(name)) throw new Error(`secret "${name}" is not declared in permissions.secrets`);
        const v = this.secrets[name];
        if (v == null) throw new Error(`secret "${name}" is not configured in Morse settings`);
        return v;
      },
      transcribe: (audio, opts) => {
        if (!canTranscribe) throw new Error(`feature "${id}" did not declare the "transcribe" capability`);
        return runTranscribe(audio, opts, this.transcribeCfg, this.env);
      },
      fetch: async ({ url, method, headers, body }) => {
        let u;
        try { u = new URL(url); } catch { throw new Error(`invalid URL: ${url}`); }
        if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error(`blocked protocol ${u.protocol}`);
        const hostKey = u.port ? `${u.hostname}:${u.port}` : u.hostname;
        if (!allowedHosts.has(u.hostname) && !allowedHosts.has(hostKey)) throw new Error(`host "${u.hostname}" is not in this feature's permissions.hosts`);
        const outHeaders = {};
        for (const [k, v] of Object.entries(headers || {})) if (!BLOCKED_REQ_HEADERS.has(k.toLowerCase())) outHeaders[k] = v;
        const res = await fetch(u, { method: method || "GET", headers: outHeaders, body: body ? Buffer.from(body) : undefined });
        const buf = Buffer.from(await readCapped(res, MAX_FETCH_BYTES));
        const hdrs = {}; res.headers.forEach((v, k) => (hdrs[k] = v));
        const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
        return { status: res.status, ok: res.ok, headers: hdrs, body: ab };
      },
    };
  }
}

async function readCapped(res, max) {
  const reader = res.body?.getReader?.();
  if (!reader) return new Uint8Array(await res.arrayBuffer());
  const chunks = []; let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) { try { await reader.cancel(); } catch {} throw new Error(`fetch response exceeded ${max} bytes`); }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c)));
}
async function copyDir(src, dst) {
  await fs.mkdir(dst, { recursive: true });
  for (const e of await fs.readdir(src, { withFileTypes: true })) {
    const s = path.join(src, e.name), d = path.join(dst, e.name);
    if (e.isDirectory()) await copyDir(s, d);
    else await fs.copyFile(s, d);
  }
}
function safeJson(s) { try { return typeof s === "string" ? JSON.parse(s) : s; } catch { return {}; } }
