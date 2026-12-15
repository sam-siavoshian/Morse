// The person's saved keys (OpenAI, Anthropic, ...), for the features Morse
// builds. One file, ~/.morse/keys.vault (0600), encrypted with AES-256-GCM
// under a master key kept in the system's keychain (keychain.js). Only the
// service opens it; values leave it for one place only, the Morse Backend,
// and only the ones the person allowed each feature (src/backend/index.js).
//
// createVault({ home, platform?, env?, run?, legacyFile? }) →
//   protection()           "keychain" | "file" | null (nothing saved yet)
//   list()                 [{ name, provider, label, hint, addedAt, updatedAt }]  never a value
//   names()                [name]
//   get(name)              the value, or null (service only)
//   set(name, value, { provider? })   → { name, created }
//   remove(name)           → { removed }
//
// A vault the keychain won't open (locked, the key gone) throws a VaultError
// with code "locked"; nothing is ever written over it, so no saved key is
// lost by a passing failure. The first open moves the plain-text
// ~/.morse/backend/secrets.json that earlier versions kept into the vault.

import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { KEY_NAME, MAX_KEY_VALUE, keyLabel, providerById, providerByName } from "./providers.js";
import { pickStore, storeFor } from "./keychain.js";

const VERSION = 1;
const AAD = Buffer.from("morse-keys-v1");

export class VaultError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

/** The last characters of a key, enough to tell two apart and no more. */
export function hintFor(value) {
  const v = String(value || "");
  return v.length >= 12 ? `…${v.slice(-4)}` : "…";
}

export function createVault({ home, platform = process.platform, env = process.env, run, legacyFile, now = () => Date.now() } = {}) {
  if (!home) throw new Error("createVault needs the Morse folder");
  const file = path.join(home, "keys.vault");
  const legacy = legacyFile ?? path.join(home, "backend", "secrets.json");
  const storeOpts = { home, platform, env, ...(run && { run }) };
  let open = null;   // { key, store, keys } once read
  let queue = Promise.resolve();
  // One change at a time, in order: two saves at once can't lose either.
  const serial = (fn) => { const next = queue.then(fn, fn); queue = next.catch(() => {}); return next; };

  async function readFileOrNull() {
    try { return await fs.readFile(file, "utf8"); } catch (e) { if (e.code === "ENOENT") return null; throw e; }
  }

  function decrypt(raw, key) {
    let box;
    try { box = JSON.parse(raw); } catch { throw new VaultError("Morse's saved keys file is damaged.", "damaged"); }
    if (box?.v !== VERSION) throw new VaultError("Morse's saved keys file is from a newer Morse.", "version");
    try {
      const d = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(box.iv, "base64"));
      d.setAAD(AAD);
      d.setAuthTag(Buffer.from(box.tag, "base64"));
      const plain = Buffer.concat([d.update(Buffer.from(box.data, "base64")), d.final()]).toString("utf8");
      const keys = JSON.parse(plain)?.keys;
      return keys && typeof keys === "object" ? keys : {};
    } catch {
      throw new VaultError("Morse can't open your saved keys: the key that locks them doesn't match.", "locked");
    }
  }

  async function load() {
    if (open) return open;
    const raw = await readFileOrNull();
    if (raw != null) {
      let kind;
      try { kind = JSON.parse(raw)?.store; } catch { throw new VaultError("Morse's saved keys file is damaged.", "damaged"); }
      const store = storeFor(kind === "keychain" ? "keychain" : "file", storeOpts);
      let key;
      try { key = await store.read(); } catch (e) { throw new VaultError(`Morse can't open your saved keys. ${e.message}`, "locked"); }
      if (!key) throw new VaultError("Morse can't open your saved keys: the key that locks them is missing.", "locked");
      open = { key, store, keys: decrypt(raw, key) };
    } else {
      open = { key: null, store: null, keys: {} };
      await migrate();
    }
    return open;
  }

  async function persist() {
    if (!open.key) {
      // The first save: a new master key, in the keychain when there is one.
      const store = await pickStore(storeOpts);
      const key = crypto.randomBytes(32);
      await store.write(key);
      const back = await store.read();
      if (!back || !back.equals(key)) throw new VaultError("Morse couldn't keep the key that locks your saved keys.", "store");
      open.key = key; open.store = store;
    }
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv("aes-256-gcm", open.key, iv);
    c.setAAD(AAD);
    const data = Buffer.concat([c.update(JSON.stringify({ keys: open.keys }), "utf8"), c.final()]);
    const box = { v: VERSION, store: open.store.kind, iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), data: data.toString("base64") };
    await fs.mkdir(home, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(box), { mode: 0o600 });
    await fs.rename(tmp, file);
    await fs.chmod(file, 0o600).catch(() => {});
  }

  // Earlier versions kept typed keys in plain text: move them in, then remove that file.
  async function migrate() {
    let old;
    try { old = JSON.parse(await fs.readFile(legacy, "utf8")); } catch { return; }
    let moved = 0;
    for (const [k, v] of Object.entries(old && typeof old === "object" ? old : {})) {
      const name = String(k).toLowerCase();
      if (!KEY_NAME.test(name) || typeof v !== "string" || !v.trim() || v.length > MAX_KEY_VALUE) continue;
      const t = now();
      open.keys[name] = { value: v.trim(), provider: providerByName(name)?.id || null, addedAt: t, updatedAt: t };
      moved++;
    }
    if (moved) await persist();
    await fs.rm(legacy, { force: true });
  }

  const view = (name, k) => ({
    name, provider: k.provider || null, label: keyLabel(name), hint: hintFor(k.value), addedAt: k.addedAt, updatedAt: k.updatedAt,
  });

  return {
    file,
    async protection() { const o = await serial(load); return o.store?.kind || null; },
    async list() {
      const o = await serial(load);
      return Object.keys(o.keys).sort().map((n) => view(n, o.keys[n]));
    },
    async names() { return Object.keys((await serial(load)).keys).sort(); },
    async get(name) {
      const o = await serial(load);
      return Object.hasOwn(o.keys, name) ? o.keys[name].value : null;
    },
    set(name, value, { provider } = {}) {
      const n = String(name ?? "").trim().toLowerCase();
      if (!KEY_NAME.test(n)) return Promise.reject(new VaultError("A key's name can only use letters, digits, . _ and -.", "invalid"));
      const v = typeof value === "string" ? value.trim() : "";
      if (!v) return Promise.reject(new VaultError("Paste the key first.", "invalid"));
      if (v.length > MAX_KEY_VALUE) return Promise.reject(new VaultError("That key is too long.", "invalid"));
      const p = provider == null ? providerByName(n)?.id || null : providerById(provider)?.id || null;
      return serial(async () => {
        await load();
        const was = open.keys[n];
        const t = now();
        open.keys[n] = { value: v, provider: p ?? was?.provider ?? null, addedAt: was?.addedAt ?? t, updatedAt: t };
        try { await persist(); } catch (e) { if (was) open.keys[n] = was; else delete open.keys[n]; throw e; }
        return { name: n, created: !was };
      });
    },
    remove(name) {
      const n = String(name ?? "").trim().toLowerCase();
      return serial(async () => {
        await load();
        if (!Object.hasOwn(open.keys, n)) return { removed: false };
        const was = open.keys[n];
        delete open.keys[n];
        try { await persist(); } catch (e) { open.keys[n] = was; throw e; }
        return { removed: true };
      });
    },
  };
}
