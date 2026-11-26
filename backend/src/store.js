// Per-feature key-value and blob stores, owned by the parent (trusted) process
// and reached by a feature only through ctx.kv / ctx.blob RPCs. Everything is
// scoped by feature id: a feature can never name another feature's keys or
// files. Persisted under <data>/kv/<id>.json and <data>/blob/<id>/.

import { promises as fs } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const MAX_KEY = 512;
const MAX_VALUE_BYTES = 1 * 1024 * 1024; // 1 MiB per kv value
const MAX_BLOB_BYTES = 64 * 1024 * 1024;

function safeKey(k) {
  if (typeof k !== "string" || !k.length || k.length > MAX_KEY) throw new Error("invalid key");
  if (k.includes("\0")) throw new Error("invalid key");
  return k;
}
// A filesystem-safe name for a blob key that can't escape the feature's dir.
function blobFile(dir, k) {
  safeKey(k);
  const hash = crypto.createHash("sha256").update(k).digest("hex");
  return path.join(dir, hash);
}

export class KvStore {
  #file; #data = null; #writing = Promise.resolve();
  constructor(dir, id) { this.#file = path.join(dir, "kv", `${id}.json`); }
  async #load() {
    if (this.#data) return this.#data;
    try { this.#data = JSON.parse(await fs.readFile(this.#file, "utf8")); }
    catch { this.#data = {}; }
    return this.#data;
  }
  async #flush() {
    const data = this.#data;
    this.#writing = this.#writing.then(async () => {
      await fs.mkdir(path.dirname(this.#file), { recursive: true });
      const tmp = this.#file + ".tmp";
      await fs.writeFile(tmp, JSON.stringify(data));
      await fs.rename(tmp, this.#file);
    }).catch(() => {});
    return this.#writing;
  }
  async get(k) { return (await this.#load())[safeKey(k)] ?? null; }
  async set(k, v) {
    safeKey(k);
    const s = JSON.stringify(v ?? null);
    if (Buffer.byteLength(s) > MAX_VALUE_BYTES) throw new Error("kv value too large (max 1 MiB)");
    (await this.#load())[k] = JSON.parse(s);
    await this.#flush();
    return true;
  }
  async delete(k) { delete (await this.#load())[safeKey(k)]; await this.#flush(); return true; }
  async list(prefix = "") {
    const d = await this.#load();
    return Object.keys(d).filter((k) => k.startsWith(prefix)).sort();
  }
}

export class BlobStore {
  #dir;
  constructor(dir, id) { this.#dir = path.join(dir, "blob", id); }
  async put(k, buf) {
    const file = blobFile(this.#dir, k);
    const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    if (data.length > MAX_BLOB_BYTES) throw new Error("blob too large (max 64 MiB)");
    await fs.mkdir(this.#dir, { recursive: true });
    const tmp = file + ".tmp";
    await fs.writeFile(tmp, data);
    await fs.rename(tmp, file);
    // Keep a name -> key map so list() can return real keys.
    await this.#index(k);
    return true;
  }
  async get(k) {
    try { return await fs.readFile(blobFile(this.#dir, k)); }
    catch { return null; }
  }
  async delete(k) {
    try { await fs.unlink(blobFile(this.#dir, k)); } catch {}
    const idx = await this.#readIndex();
    delete idx[crypto.createHash("sha256").update(safeKey(k)).digest("hex")];
    await this.#writeIndex(idx);
    return true;
  }
  async list(prefix = "") {
    const idx = await this.#readIndex();
    return Object.values(idx).filter((k) => k.startsWith(prefix)).sort();
  }
  async #index(k) { const idx = await this.#readIndex(); idx[crypto.createHash("sha256").update(k).digest("hex")] = k; await this.#writeIndex(idx); }
  async #readIndex() { try { return JSON.parse(await fs.readFile(path.join(this.#dir, "index.json"), "utf8")); } catch { return {}; } }
  async #writeIndex(idx) { await fs.mkdir(this.#dir, { recursive: true }); await fs.writeFile(path.join(this.#dir, "index.json"), JSON.stringify(idx)); }
}
