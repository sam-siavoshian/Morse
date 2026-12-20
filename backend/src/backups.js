// Backups of a feature: its code and everything it stored, made before each
// new version of it is deployed, once a day when its data changed, and when
// asked. Putting one back returns the feature to exactly that moment, code
// and data together, so a migration that went wrong can be undone (a newer
// version's migrations don't run again over the old data).
//
//   <data>/backups/<id>/<stamp>-<reason>/
//     meta.json     { id, name, made, reason, bytes, migrations, print }
//     db.sqlite     the feature's database (SQLite's VACUUM INTO: one
//                   consistent copy, made while the feature runs)
//     kv.json       its ctx.kv rows
//     blobs.json    its ctx.blob rows; blob/ the bytes (hard links where the
//                   disk allows: a blob file is replaced, never changed)
//     code/         the feature's folder as deployed
//
// Kept: the newest KEEP_MIN always, others up to KEEP_MAX for KEEP_DAYS days.
// Removing a feature removes its backups with the rest of its data.

import { promises as fs } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { Worker } from "node:worker_threads";

export const KEEP_MIN = 3, KEEP_MAX = 12, KEEP_DAYS = 7;
const NAME_RE = /^\d{8}T\d{6}\d{3}Z-[a-z-]{1,24}$/;
const REASONS = new Set(["before-deploy", "daily", "by-hand", "before-restore"]);

export const isBackupName = (n) => typeof n === "string" && NAME_RE.test(n);

// SQLite's VACUUM INTO, off the server's thread (a big database takes a while).
const VACUUM = `
const { workerData, parentPort } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(workerData.src);
try { db.exec("PRAGMA busy_timeout = 5000"); db.prepare("VACUUM INTO ?").run(workerData.dest); parentPort.postMessage({ ok: true }); }
catch (e) { parentPort.postMessage({ ok: false, error: String(e && e.message || e) }); }
finally { db.close(); }`;
function vacuumInto(src, dest) {
  return new Promise((resolve, reject) => {
    const w = new Worker(VACUUM, { eval: true, workerData: { src, dest }, execArgv: ["--disable-warning=ExperimentalWarning"] });
    w.once("message", (m) => (m.ok ? resolve() : reject(new Error(m.error))));
    w.once("error", reject);
    w.once("exit", (code) => { if (code) reject(new Error(`copying the database stopped (${code})`)); });
  });
}

const exists = (p) => fs.stat(p).then(() => true, () => false);
// A copy of a file tree, by hard links where the disk allows.
async function linkTree(from, to) {
  let n = 0;
  await fs.mkdir(to, { recursive: true });
  for (const e of await fs.readdir(from, { withFileTypes: true })) {
    const a = path.join(from, e.name), b = path.join(to, e.name);
    if (e.isDirectory()) n += await linkTree(a, b);
    else if (e.isFile()) {
      if (e.name.endsWith(".tmp")) continue;
      try { await fs.link(a, b); } catch { await fs.copyFile(a, b); }
      n += (await fs.stat(b)).size;
    }
  }
  return n;
}
async function treeSize(dir) {
  let n = 0;
  for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const p = path.join(dir, e.name);
    n += e.isDirectory() ? await treeSize(p) : (await fs.stat(p).catch(() => ({ size: 0 }))).size;
  }
  return n;
}
function stamp(now = new Date()) { return now.toISOString().replace(/[-:]/g, "").replace(".", "").replace(/(\d{8}T\d{6})(\d{3})Z/, "$1$2Z"); }

export class Backups {
  constructor({ dataDir, featuresDir, db, dbFile, log = () => {} }) {
    this.root = path.join(dataDir, "backups");
    this.featuresDir = featuresDir;
    this.db = db;
    this.dbFile = dbFile;     // id -> the feature's database file
    this.log = log;
  }
  dir(id) { return path.join(this.root, id); }

  async list(id) {
    const out = [];
    for (const e of await fs.readdir(this.dir(id), { withFileTypes: true }).catch(() => [])) {
      if (!e.isDirectory() || !isBackupName(e.name)) continue;
      try { out.push(JSON.parse(await fs.readFile(path.join(this.dir(id), e.name, "meta.json"), "utf8"))); } catch {}
    }
    return out.sort((a, b) => (a.name < b.name ? 1 : -1));
  }

  // What the feature's data looks like now, to tell whether a daily backup is needed.
  async #print(id) {
    const st = async (f) => { const s = await fs.stat(f).catch(() => null); return s ? `${s.size}@${Math.floor(s.mtimeMs)}` : "-"; };
    const file = this.dbFile(id);
    return `${await st(file)}|${await st(file + "-wal")}|${this.db.dataPrint(id)}`;
  }

  // One backup now. With ifChanged, none when nothing changed since the last one.
  async make(id, reason = "by-hand", { ifChanged = false } = {}) {
    if (!REASONS.has(reason)) throw new Error(`not a backup reason: ${reason}`);
    const print = await this.#print(id);
    if (ifChanged && !this.db.changed.has(id)) {
      const last = (await this.list(id))[0];
      if (last && last.print === print) return { skipped: true, latest: last.name };
    }
    this.db.changed.delete(id);
    const name = `${stamp()}-${reason}`;
    const tmp = path.join(this.root, `.making-${id}-${crypto.randomBytes(4).toString("hex")}`);
    try {
      await fs.mkdir(tmp, { recursive: true, mode: 0o700 });
      let bytes = 0, migrations = [];
      const file = this.dbFile(id);
      if (await exists(file)) {
        await vacuumInto(file, path.join(tmp, "db.sqlite"));
        bytes += (await fs.stat(path.join(tmp, "db.sqlite"))).size;
        migrations = await readMigrations(path.join(tmp, "db.sqlite"));
      }
      const kv = this.db.kvRows(id), blobs = this.db.blobRows(id);
      await fs.writeFile(path.join(tmp, "kv.json"), JSON.stringify(kv));
      await fs.writeFile(path.join(tmp, "blobs.json"), JSON.stringify(blobs));
      bytes += kv.reduce((n, r) => n + r.v.length, 0);
      if (blobs.length && await exists(this.db.blobDir(id))) bytes += await linkTree(this.db.blobDir(id), path.join(tmp, "blob"));
      if (await exists(path.join(this.featuresDir, id))) await linkTree(path.join(this.featuresDir, id), path.join(tmp, "code"));
      const meta = { id, name, made: Date.now(), reason, bytes, migrations, print };
      await fs.writeFile(path.join(tmp, "meta.json"), JSON.stringify(meta));
      await fs.mkdir(this.dir(id), { recursive: true, mode: 0o700 });
      await fs.rename(tmp, path.join(this.dir(id), name));
      await this.prune(id);
      return meta;
    } catch (e) {
      await fs.rm(tmp, { recursive: true, force: true });
      this.db.changed.add(id);
      throw e;
    }
  }

  // The newest KEEP_MIN always; the rest while there are no more than KEEP_MAX and they're under KEEP_DAYS old.
  async prune(id, now = Date.now()) {
    const all = await this.list(id);
    const gone = all.filter((b, i) => i >= KEEP_MIN && (i >= KEEP_MAX || now - b.made > KEEP_DAYS * 86_400_000));
    for (const b of gone) await fs.rm(path.join(this.dir(id), b.name), { recursive: true, force: true });
    return gone.map((b) => b.name);
  }

  // Put the feature's code and data back as they were in backup `name`. The
  // caller has stopped the feature and starts it again afterwards.
  async restore(id, name) {
    if (!isBackupName(name)) throw new Error(`not a backup name: ${JSON.stringify(name)}`);
    const src = path.join(this.dir(id), name);
    const meta = JSON.parse(await fs.readFile(path.join(src, "meta.json"), "utf8").catch(() => { throw new Error(`feature "${id}" has no backup "${name}"`); }));
    // Code: the folder as it was (swapped in whole).
    if (await exists(path.join(src, "code"))) {
      const dir = path.join(this.featuresDir, id), staged = path.join(this.featuresDir, `.restore-${id}-${crypto.randomBytes(4).toString("hex")}`);
      await linkTree(path.join(src, "code"), staged);
      await fs.rm(dir, { recursive: true, force: true });
      await fs.rename(staged, dir);
    }
    // Database: the copy, with no journal of the newer one left beside it.
    const file = this.dbFile(id);
    for (const suffix of ["", "-wal", "-shm"]) await fs.rm(file + suffix, { force: true });
    if (await exists(path.join(src, "db.sqlite"))) {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.copyFile(path.join(src, "db.sqlite"), file);
    }
    // kv and blobs.
    const kv = JSON.parse(await fs.readFile(path.join(src, "kv.json"), "utf8"));
    const blobs = JSON.parse(await fs.readFile(path.join(src, "blobs.json"), "utf8"));
    await fs.rm(this.db.blobDir(id), { recursive: true, force: true });
    if (await exists(path.join(src, "blob"))) await linkTree(path.join(src, "blob"), this.db.blobDir(id));
    this.db.replaceRows(id, kv, blobs);
    this.db.changed.add(id);
    return meta;
  }

  async drop(id) { await fs.rm(this.dir(id), { recursive: true, force: true }); }
  async sizeOf(id) { return treeSize(this.dir(id)); }
}

// The migrations a database copy has applied, by name (none for a database without Morse's table).
async function readMigrations(file) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare("SELECT name FROM _morse_migrations ORDER BY name").all().map((r) => r.name); }
  catch { return []; }
  finally { db.close(); }
}
