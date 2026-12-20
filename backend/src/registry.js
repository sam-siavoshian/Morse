// The loaded features. Scans the features folder, validates each feature.json,
// and gives each feature a Supervisor plus the host operations it may use,
// every one scoped to that feature and checked against its manifest.
// Deploy swaps a feature in place (staged, rolled back if the new version does
// not load); remove unloads it and deletes its code and data.

import { promises as fs } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import net from "node:net";
import dns from "node:dns/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Supervisor, dropSpares } from "./supervisor.js";
import { validateManifest, ID_RE } from "./manifest.js";
import { transcribe as runTranscribe } from "./transcribe.js";
import { makeRedactor } from "./redact.js";
import { realInside, whichOnPath, runProgram, fileOp } from "./hostops.js";
import { DaemonManager, listCachedModels, callLocalAi } from "./daemons.js";
import { Backups, isBackupName } from "./backups.js";

const execFileAsync = promisify(execFile);
const GRANTS_WAIT_MS = 15_000;
// ctx.notify: what features asked to show, kept as events under a name no
// feature id can have (ids start with a letter or digit); the channel is the
// feature's id. The service reads them from GET /notifications.
export const NOTES_FEED = "_notes";
const NOTE_TITLE_MAX = 80, NOTE_BODY_MAX = 300;
// At most this many notifications per feature in any minute, so a loop can't
// fill the person's screen.
export const NOTES_PER_MINUTE = 5;
/** "12.2.3" (or "v12.2.3-pre") at least [12, 1, 0]. */
export function npmAtLeast(version, min) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(version || ""));
  if (!m) return false;
  const v = m.slice(1, 4).map(Number);
  for (let i = 0; i < 3; i++) { if (v[i] !== min[i]) return v[i] > min[i]; }
  return true;
}

// A feature's packages come from the npm registry by version, and nothing else:
// a git, URL, file or alias dependency is fetched by npm with its own install
// step (older npm runs a git dependency's scripts even with --ignore-scripts)
// and the person's git and SSH sign-ins. A lockfile could point anywhere too.
// A version or range as semver writes it ("1.2.3", "^3.23.0", ">=1 <2",
// "1.x", "1.0.0 - 2.0.0", "1 || 2", "*") or the "latest" tag. Nothing npm
// could read as a folder (".x", ".."), a tarball ("x.tgz"), a URL, git or an alias.
const SEMVER_PART = /^(?:\^|~|[<>]=?|=)?v?(?:\d+|[xX*])(?:\.(?:\d+|[xX*])){0,2}(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
function registrySpec(spec) {
  if (typeof spec !== "string" || spec.length > 128) return false;
  const s = spec.trim();
  // npm reads anything ending like an archive as a file to unpack ("1.0.0-a.tgz").
  // Both ours and npm's own test (npm-package-arg: /[.](?:tgz|tar.gz|tar)$/i, "." there matching anything).
  if (/\.(?:tgz|tar|tar\.gz|tar\.bz2|tar\.xz|zip)$/i.test(s) || /[.](?:tgz|tar.gz|tar)$/i.test(s) || /[\/:\\]/.test(s) || s.startsWith(".") || s.startsWith("~/")) return false;
  if (s === "latest" || s === "*" || s === "") return s !== "";
  return s.split("||").every((alt) => {
    const parts = alt.trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return false;
    if (parts.length === 3 && parts[1] === "-") return SEMVER_PART.test(parts[0]) && SEMVER_PART.test(parts[2]);
    return parts.every((p) => SEMVER_PART.test(p));
  });
}
const DEP_FIELDS = ["dependencies", "optionalDependencies", "peerDependencies", "devDependencies"];
const LOCKFILES = new Set(["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lockb", "bun.lock"]);
function packageErrors(files) {
  const errors = [];
  for (const rel of Object.keys(files)) {
    if (LOCKFILES.has(path.posix.basename(String(rel)).toLowerCase())) errors.push(`leave out "${rel}": Morse installs a feature's packages from package.json by version`);
  }
  let pkg;
  try { pkg = JSON.parse(fileText(files["package.json"])); } catch { return [...errors, "package.json is not valid JSON"]; }
  if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) return [...errors, "package.json must be an object"];
  for (const field of DEP_FIELDS) {
    const deps = pkg[field];
    if (deps == null) continue;
    if (typeof deps !== "object" || Array.isArray(deps)) { errors.push(`package.json ${field} must be an object`); continue; }
    for (const [name, spec] of Object.entries(deps)) {
      if (!registrySpec(spec)) errors.push(`package.json ${field}.${name}: "${spec}" isn't a version from the npm registry (git, URLs, files and aliases aren't allowed)`);
    }
  }
  for (const field of ["overrides", "resolutions", "workspaces", "bundleDependencies", "bundledDependencies"]) {
    if (pkg[field] != null) errors.push(`package.json "${field}" isn't supported in a feature`);
  }
  return errors;
}

/** packageErrors on the files as written to the staging folder, plus any package settings or lockfile there under any spelling. */
async function stagedPackageErrors(staging) {
  const errors = [];
  const walk = async (dir, rel = "") => {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      const low = e.name.toLowerCase();
      if (e.isSymbolicLink()) { errors.push(`"${r}" is a link`); continue; }
      if (e.isDirectory()) { if (!(rel === "" && low === "node_modules")) await walk(path.join(dir, e.name), r); continue; }
      if (PM_CONFIG.has(low)) errors.push(`"${r}" is package-manager settings, which a feature can't bring`);
      if (rel === "" && LOCKFILES.has(low)) errors.push(`leave out "${r}"`);
    }
  };
  await walk(staging);
  let text = null;
  try { text = await fs.readFile(path.join(staging, "package.json"), "utf8"); } catch {}
  if (text != null) errors.push(...packageErrors({ "package.json": text }));
  return errors;
}

// Files that change what a package manager runs or where it downloads from.
const PM_CONFIG = new Set([".npmrc", ".yarnrc", ".yarnrc.yml", ".pnpmrc", ".pnpmfile.cjs", "bunfig.toml"]);
// The env npm installs with: the service's own, minus npm settings and secrets.
function npmEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([k]) =>
    !/^npm_config_/i.test(k) && !/^(NODE_OPTIONS|NODE_AUTH_TOKEN)$/i.test(k) && !/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|COOKIE|SESSION|AUTH/i.test(k)));
}

const MAX_FETCH_BYTES = 64 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const BLOCKED_REQ_HEADERS = new Set(["host", "content-length", "connection", "transfer-encoding", "proxy-authorization"]);

export class Registry {
  constructor({ featuresDir, dataDir, db, secrets, transcribeCfg, env, log, onPush, onJobsChanged, lookup, restartBackoffMs }) {
    this.lookup = lookup || ((host) => dns.lookup(host, { all: true, verbatim: true }));
    this.featuresDir = featuresDir;
    this.dataDir = dataDir;
    this.db = db; // ServerDb
    this.secrets = secrets || {};      // MORSE_SECRET_<NAME> from the service's environment (development)
    this.featureKeys = {};             // { featureId: { name: value } }: what the person allowed each feature (PUT /keys)
    this.featureGrants = {};           // { featureId: { commands, paths, packages } }: what the person allowed it to run and use here (PUT /keys)
    this.transcribeCfg = transcribeCfg || {};
    this.env = env || process.env;
    this.log = log || (() => {});
    this.#refreshRedact();
    this.onPush = onPush || (() => {});
    this.onJobsChanged = onJobsChanged || (() => {});
    this.features = new Map(); // id -> Supervisor
    this.locks = new Map(); // id -> tail of that feature's deploy/remove chain
    this.sockets = new Map(); // featureId -> Map<wsId, { ws, queue, waiters }>
    this.wsSeq = 0;
    this.daemons = new DaemonManager({ env: this.env, log: this.log });
    this.restartBackoffMs = restartBackoffMs; // the waits before restarting a crashed worker (tests shorten them); default supervisor.js BACKOFF
    this.backups = new Backups({ dataDir, featuresDir, db, dbFile: (id) => this.#dbFile(id), log: this.log });
  }

  // Deploys and removes of one feature run one after another.
  #locked(id, fn) {
    const run = (this.locks.get(id) || Promise.resolve()).then(fn);
    const tail = run.catch(() => {});
    this.locks.set(id, tail);
    tail.then(() => { if (this.locks.get(id) === tail) this.locks.delete(id); });
    return run;
  }

  list() { return [...this.features.values()].map((s) => s.info()); }
  // The keys the person allowed each feature (src/backend/index.js pushes them
  // after every change). Kept in memory only, never in the environment or on
  // disk. Returns how many features have keys, or null for a bad shape.
  // What the person allowed each feature to run and use on this computer:
  // programs (host_exec), folders (fs_local, and where ctx.exec runs) and npm
  // packages. A deploy that asks for more is refused, and ctx.exec / ctx.localFs
  // check them again on every call, so no path around the approval card (a mod's
  // preview, a feature.json changed after the card, a list too long to show)
  // gets more than the person saw. Returns how many features, or null for a bad shape.
  setGrants(map) {
    if (!map || typeof map !== "object" || Array.isArray(map)) return null;
    const next = {};
    const strs = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string" && x.length <= 4096).slice(0, 256) : []);
    for (const [id, g] of Object.entries(map)) {
      // An entry that isn't a feature (an old or hand-edited grants file) is skipped, not fatal for the rest.
      if (!ID_RE.test(id) || !g || typeof g !== "object" || Array.isArray(g)) continue;
      next[id] = { hosts: strs(g.hosts).map((h) => h.toLowerCase()), commands: strs(g.commands), paths: strs(g.paths), packages: g.packages === true };
    }
    this.featureGrants = next;
    this.#grantsArrived();
    return Object.keys(next).length;
  }
  // Features start before the manager sends their grants: a call that needs
  // them waits a little for the first set instead of failing.
  #grantsArrived = () => {};
  #grantsReady = new Promise((r) => { this.#grantsArrived = r; });
  async #whenGrants() {
    await Promise.race([this.#grantsReady, new Promise((r) => setTimeout(r, GRANTS_WAIT_MS).unref?.())]);
  }
  /** The hosts the feature declared that the person also allowed. */
  #grantedHosts(manifest) {
    const g = this.featureGrants[manifest.id]?.hosts || [];
    return new Set((manifest.permissions.hosts || []).filter((h) => g.includes(String(h).toLowerCase())));
  }
  /** What manifest asks for beyond what the person allowed, in words; [] when nothing. */
  ungranted(manifest) {
    const g = this.featureGrants[manifest.id] || { hosts: [], commands: [], paths: [], packages: false };
    const caps = manifest.permissions.capabilities || [];
    const out = [];
    for (const h of manifest.permissions.hosts || []) if (!(g.hosts || []).includes(String(h).toLowerCase())) out.push(`connect to ${h}`);
    if (caps.includes("host_exec")) for (const c of manifest.permissions.commands || []) if (!g.commands.includes(c)) out.push(`run ${c}`);
    if (caps.includes("host_exec") || caps.includes("fs_local")) for (const p of manifest.permissions.paths || []) if (!g.paths.includes(p)) out.push(`use ${p}`);
    if (caps.includes("daemon")) for (const d of manifest.daemons || []) if (!g.commands.includes(d.command) && !out.includes(`run ${d.command}`)) out.push(`run ${d.command}`);
    if (caps.includes("packages") && !g.packages) out.push("install npm packages");
    return out;
  }

  setKeys(map) {
    if (!map || typeof map !== "object" || Array.isArray(map)) return null;
    const next = {};
    for (const [id, keys] of Object.entries(map)) {
      if (!keys || typeof keys !== "object" || Array.isArray(keys)) return null;
      const own = {};
      for (const [name, value] of Object.entries(keys)) {
        if (/^[a-z0-9_.-]{1,128}$/.test(name) && typeof value === "string" && value && value.length <= 8192) own[name] = value;
      }
      if (Object.keys(own).length) next[id] = own;
    }
    this.featureKeys = next;
    this.#refreshRedact();
    return Object.keys(next).length;
  }

  #refreshRedact() {
    const vals = new Set([...Object.values(this.secrets), ...Object.values(this.featureKeys).flatMap((k) => Object.values(k))]);
    for (const k of ["MORSE_OPENAI_API_KEY", "MORSE_BACKEND_TOKEN"]) if (this.env?.[k]) vals.add(this.env[k]);
    this.redactor = makeRedactor([...vals].filter((v) => typeof v === "string"));
  }

  /** Text with every key this server holds (and its common encodings) replaced by "‹key›". */
  redact(text) { return this.redactor ? this.redactor(text) : String(text); }

  get(id) { return this.features.get(id) || null; }

  async loadAll() {
    let entries = [];
    try { entries = await fs.readdir(this.featuresDir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const dir = path.join(this.featuresDir, e.name);
      if (e.name.startsWith(".")) { await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); continue; } // a deploy that never finished
      try {
        const manifest = await readManifest(dir, e.name);
        const sup = this.#supervisor(manifest, dir);
        this.features.set(manifest.id, sup);
        this.db.syncSchedules(manifest.id, manifest.schedules);
        await sup.start().catch((err) => this.log(`feature ${manifest.id} failed to start: ${err.message}`));
      } catch (err) { this.log(`feature ${e.name} not loaded: ${err.message}`); }
    }
    this.onJobsChanged();
  }

  // Check a bundle without touching anything. -> { ok, manifest, errors, permissions }
  validate(id, bundle) {
    const files = bundle && typeof bundle.files === "object" && bundle.files ? bundle.files : null;
    if (!files) return { ok: false, errors: ['a deploy body is { "files": { "feature.json": "...", "handler.js": "...", ... } }'], permissions: null };
    let raw;
    try { raw = JSON.parse(fileText(files["feature.json"])); } catch { return { ok: false, errors: ["feature.json is missing or not valid JSON"], permissions: null }; }
    const v = validateManifest(raw);
    const errors = [...v.errors];
    if (!ID_RE.test(id)) errors.push(`"${id}" is not a valid feature id`);
    else if (v.manifest.id && v.manifest.id !== id) errors.push(`feature.json id "${v.manifest.id}" does not match the deploy path "${id}"`);
    // Each file once, by one spelling: "./package.json", "a//b" or a name that
    // differs only in case would land on the same file as the one checked.
    const seen = new Map();
    for (const rel of Object.keys(files)) {
      const norm = safeRel(rel);
      if (norm && norm !== rel) { errors.push(`file path "${rel}" must be written plainly, as "${norm}"`); continue; }
      // Plain ASCII names only: the disk's own idea of "the same name" (case,
      // Unicode folding and normalisation) then matches this check exactly.
      if (norm && !/^[A-Za-z0-9._@+/-]+$/.test(norm)) { errors.push(`file path "${rel}" must use only letters, digits and . _ - @ + /`); continue; }
      const key = norm ? norm.toLowerCase() : null;
      if (key && seen.has(key)) errors.push(`"${rel}" and "${seen.get(key)}" are the same file`);
      else if (key) seen.set(key, rel);
    }
    for (const rel of Object.keys(files)) {
      if (!safeRel(rel)) errors.push(`file path "${rel}" must be relative and stay inside the feature folder`);
      // Package-manager settings can name programs npm runs (git, a shell) or
      // swap the registry: a bundle never brings its own.
      else if (PM_CONFIG.has(path.posix.basename(safeRel(rel)).toLowerCase())) errors.push(`"${rel}" is package-manager settings, which a feature can't bring`);
    }
    if (v.manifest.handler && !(v.manifest.handler in files)) errors.push(`handler file "${v.manifest.handler}" is not in the bundle`);
    if ("package.json" in files) errors.push(...packageErrors(files));
    return { ok: errors.length === 0, manifest: v.manifest, errors, permissions: v.permissions };
  }

  deploy(id, bundle) {
    const v = this.validate(id, bundle);
    if (!v.ok) return Promise.resolve({ ok: false, errors: v.errors, permissions: v.permissions });
    const more = this.ungranted(v.manifest);
    if (more.length) return Promise.resolve({ ok: false, errors: [`the person hasn't allowed this feature to ${more.join(", ")}; deploy it with backend_deploy_feature so they're asked`], permissions: v.permissions });
    return this.#locked(id, () => this.#deploy(id, bundle, v));
  }

  async #deploy(id, bundle, v) {
    const finalDir = path.join(this.featuresDir, id);
    const rand = crypto.randomBytes(4).toString("hex");
    const staging = path.join(this.featuresDir, `.staging-${id}-${rand}`);
    const backup = path.join(this.featuresDir, `.previous-${id}-${rand}`);
    await fs.mkdir(this.featuresDir, { recursive: true });
    try {
      for (const [rel, content] of Object.entries(bundle.files)) {
        const dest = path.join(staging, ...safeRel(rel).split("/"));
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await fs.writeFile(dest, fileBytes(content));
      }
      // What npm will read is what's on disk now: checked again from there.
      if (v.manifest.permissions.capabilities.includes("packages")) {
        const onDisk = await stagedPackageErrors(staging);
        if (onDisk.length) throw new Error(onDisk.join("; "));
      }
      // If the feature declares the "packages" capability and ships a package.json
      // without pre-bundled node_modules, install its local dependencies into staging.
      if (v.manifest.permissions.capabilities.includes("packages")
          && "package.json" in bundle.files
          && !(await exists(path.join(staging, "node_modules")))) {
        const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
        // --ignore-scripts: a package's install scripts would run as the
        // person, outside every limit the feature has. Packages that need a
        // build step aren't supported; ship them built.
        // npm reads no settings but these: empty user and global files (not
        // the person's ~/.npmrc, which may hold their tokens), no npm_config_*
        // from the service's env, and nothing secret-looking in its env.
        // npm before 12.1 runs a git dependency's scripts (fetched as a tarball, no git
        // needed) even with --ignore-scripts (pacote's git fetcher): refuse to install with it.
        const npmVersion = await execFileAsync(npmBin, ["--version"], { env: npmEnv(), timeout: 20_000 }).then((r) => String(r.stdout).trim(), () => "");
        if (!npmAtLeast(npmVersion, [12, 1, 0])) {
          throw new Error(`installing a feature's npm packages needs npm 12.1 or newer (this computer has ${npmVersion || "no npm"}); update npm, or ship the feature with its node_modules already in place`);
        }
        const empty = [path.join(staging, ".morse-empty-npmrc"), path.join(staging, ".morse-empty-npmrc-global")];
        for (const f of empty) await fs.writeFile(f, "");
        // --git: a program that isn't there, so a git dependency anywhere in the
        // tree (older npm runs its scripts even with --ignore-scripts) fails.
        const noGit = path.join(staging, ".morse-no-git", "git");
        await execFileAsync(npmBin, ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", `--userconfig=${empty[0]}`, `--globalconfig=${empty[1]}`, `--git=${noGit}`], {
          cwd: staging,
          env: npmEnv(),
          timeout: 120_000,
          maxBuffer: 8 << 20,
        });
        for (const f of empty) await fs.rm(f, { force: true });
      }
    } catch (e) {
      await fs.rm(staging, { recursive: true, force: true });
      return { ok: false, errors: [`could not write the bundle: ${e.message}`], permissions: v.permissions };
    }

    const old = this.features.get(id);
    if (old) await old.stop();
    // Code and data as they were, before the new version's migrations run (backups.js).
    let saved = null;
    if (old) {
      try { saved = (await this.backups.make(id, "before-deploy")).name; }
      catch (e) { this.log(`feature ${id}: no backup before this deploy: ${e.message}`); }
    }
    const hadDir = await exists(finalDir);
    if (hadDir) await fs.rename(finalDir, backup);
    await fs.rename(staging, finalDir);
    const sup = this.#supervisor(v.manifest, finalDir);
    this.features.set(id, sup);
    try {
      await sup.start();
    } catch (e) {
      // Put the previous version back exactly as it was.
      await sup.stop();
      await fs.rm(finalDir, { recursive: true, force: true });
      if (hadDir) await fs.rename(backup, finalDir);
      if (old) {
        const back = this.#supervisor(old.manifest, finalDir);
        this.features.set(id, back);
        await back.start().catch(() => {});
      } else this.features.delete(id);
      return { ok: false, errors: [e.message], permissions: v.permissions, rolledBack: !!old };
    }
    if (hadDir) await fs.rm(backup, { recursive: true, force: true });
    this.db.syncSchedules(id, v.manifest.schedules);
    this.onJobsChanged();
    return { ok: true, feature: sup.info(), permissions: v.permissions, ...(saved && { backup: saved }) };
  }

  // ---- backups (backups.js) ---------------------------------------------------
  backupsOf(id) { return this.backups.list(id); }
  backupNow(id) {
    if (!this.features.has(id)) return Promise.reject(Object.assign(new Error(`no feature "${id}"`), { status: 404 }));
    return this.#locked(id, () => this.backups.make(id, "by-hand"));
  }
  // Once a day, each feature whose data changed since its newest backup.
  async dailyBackups(now = Date.now()) {
    const made = [];
    for (const id of [...this.features.keys()]) {
      try {
        const last = (await this.backups.list(id))[0];
        if (last && now - last.made < 20 * 3_600_000) continue;
        const r = await this.#locked(id, () => this.backups.make(id, "daily", { ifChanged: true }));
        if (!r.skipped) made.push(r.name);
      } catch (e) { this.log(`feature ${id}: daily backup failed: ${e.message}`); }
    }
    return made;
  }
  // The feature back as it was in backup `name`, code and data. A backup of
  // how it is now is made first, so this can be undone the same way.
  restore(id, name) { return this.#locked(id, () => this.#restore(id, name)); }
  async #restore(id, name) {
    const s = this.features.get(id);
    if (!s) throw Object.assign(new Error(`no feature "${id}"`), { status: 404 });
    if (!isBackupName(name)) throw Object.assign(new Error(`not a backup name: ${JSON.stringify(name)}`), { status: 400 });
    const code = path.join(this.backups.dir(id), name, "code");
    const manifest = await readManifest(code, id).catch((e) => { throw Object.assign(new Error(`feature "${id}" has no backup "${name}" to put back (${e.message})`), { status: 404 }); });
    const more = this.ungranted(manifest);
    if (more.length) throw Object.assign(new Error(`that version needs the person to allow it to ${more.join(", ")} again; deploy it with backend_deploy_feature instead`), { status: 409 });
    this.#closeSocketsFor(id);
    this.daemons.stopForFeature(id);
    await s.stop();
    const undo = await this.backups.make(id, "before-restore");
    const meta = await this.backups.restore(id, name);
    const sup = this.#supervisor(manifest, path.join(this.featuresDir, id));
    this.features.set(id, sup);
    this.db.syncSchedules(id, manifest.schedules);
    this.onJobsChanged();
    try { await sup.start(); }
    catch (e) { return { ok: false, id, restored: meta.name, undo: undo.name, error: `put back, but it didn't start: ${e.message}` }; }
    return { ok: true, id, restored: meta.name, migrations: meta.migrations, undo: undo.name, feature: sup.info() };
  }

  // Unload, and delete the feature's code, database, kv, blobs, jobs and events.
  remove(id) { return this.#locked(id, () => this.#remove(id)); }

  async #remove(id) {
    const s = this.features.get(id);
    if (!s) return false;
    this.#closeSocketsFor(id);
    this.daemons.stopForFeature(id);
    await s.stop();
    this.features.delete(id);
    await fs.rm(path.join(this.featuresDir, id), { recursive: true, force: true });
    for (const suffix of ["", "-wal", "-shm"]) await fs.rm(this.#dbFile(id) + suffix, { force: true });
    await this.db.dropFeature(id);
    await this.backups.drop(id);
    return true;
  }

  async stopAll() {
    for (const id of [...this.sockets.keys()]) this.#closeSocketsFor(id);
    this.daemons.stopAll();
    await Promise.all([...this.features.values()].map((s) => s.stop()), dropSpares());
  }

  #dbFile(id) { return path.join(this.dataDir, "db", `${id}.sqlite`); }

  #supervisor(manifest, dir) {
    return new Supervisor(manifest, dir, {
      dbFile: this.#dbFile(manifest.id),
      // A feature's process.env: nothing of the server's (no token, no keys).
      workerEnv: { NODE_ENV: "production", ...(this.env.TZ ? { TZ: this.env.TZ } : {}) },
      log: (line) => this.log(line),
      redact: (text) => this.redact(text),
      hostOp: (op, args) => this.#hostOp(manifest, op, args),
      backoffMs: this.restartBackoffMs,
    });
  }

  // One system notification for the person (ctx.notify). Checked here, in
  // the server, so a feature can't skip the checks by talking to its worker.
  #notify(manifest, a) {
    const id = manifest.id;
    if (!manifest.permissions.capabilities.includes("notify")) throw new Error(`feature "${id}" did not declare the "notify" capability`);
    const clean = (v) => String(v ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
    const title = clean(a.title), body = clean(a.body);
    if (!title) throw new Error("ctx.notify needs a title");
    if (title.length > NOTE_TITLE_MAX) throw new Error(`ctx.notify: the title is longer than ${NOTE_TITLE_MAX} characters`);
    if (body.length > NOTE_BODY_MAX) throw new Error(`ctx.notify: the body is longer than ${NOTE_BODY_MAX} characters`);
    const tag = a.tag == null ? null : String(a.tag);
    if (tag != null && !/^[a-zA-Z0-9_.:-]{1,40}$/.test(tag)) throw new Error("ctx.notify: tag must be 1-40 characters of [a-zA-Z0-9_.:-]");
    const now = Date.now();
    this.noteTimes ||= new Map();
    const recent = (this.noteTimes.get(id) || []).filter((t) => now - t < 60_000);
    if (recent.length >= NOTES_PER_MINUTE) throw new Error(`ctx.notify: more than ${NOTES_PER_MINUTE} notifications in a minute; this one wasn't shown`);
    recent.push(now);
    this.noteTimes.set(id, recent);
    const ev = this.db.pushEvent(NOTES_FEED, id, { title, body, ...(tag && { tag }) });
    this.onPush(NOTES_FEED, ev);
    return ev.seq;
  }

  async #hostOp(manifest, op, a) {
    const id = manifest.id, db = this.db;
    switch (op) {
      // kv.get, kv.list, blob.list, jobs.get and jobs.list answer with JSON
      // text; the feature's worker parses it (handler-api.js), so this thread doesn't.
      case "kv.get": return db.kvGetJson(id, a.k);
      case "kv.set": return db.kvSet(id, a.k, a.v);
      case "kv.delete": return db.kvDelete(id, a.k);
      case "kv.list": return db.kvListJson(id, a.prefix || "");
      case "blob.put": return db.blobPut(id, a.k, Buffer.from(a.buf instanceof ArrayBuffer ? a.buf : new ArrayBuffer(0)));
      case "blob.get": { const b = await db.blobGet(id, a.k); return b ? b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) : null; }
      case "blob.delete": return db.blobDelete(id, a.k);
      case "blob.list": return db.blobListJson(id, a.prefix || "");
      case "jobs.schedule": {
        if (!manifest.jobs.includes(a.job)) throw new Error(`"${a.job}" is not in this feature's jobs (feature.json "jobs")`);
        const o = a.opts && typeof a.opts === "object" ? a.opts : {};
        const at = o.at != null ? (typeof o.at === "number" ? o.at : Date.parse(o.at)) : Date.now() + (Number(o.delayMs) || 0);
        if (!Number.isFinite(at)) throw new Error("jobs.schedule: `at` must be a Date, an epoch ms number or an ISO date string");
        const jid = db.scheduleJob(id, { job: a.job, payload: a.payload, runAt: at, key: o.key == null ? null : String(o.key), maxAttempts: Math.max(1, Math.min(10, Math.floor(Number(o.attempts) || 3))) });
        this.onJobsChanged();
        return jid;
      }
      case "jobs.cancel": return db.cancelJob(id, String(a.id));
      case "jobs.get": return db.getJobJson(id, String(a.id));
      case "jobs.list": return db.listJobsJson(id, a.filter || {});
      case "push": { const ev = db.pushEvent(id, a.channel, a.data); this.onPush(id, ev); return ev.seq; }
      case "notify": return this.#notify(manifest, a);
      case "secrets.get": {
        const name = String(a.name).toLowerCase();
        if (!manifest.permissions.secrets.includes(name)) throw new Error(`secret "${a.name}" is not declared in permissions.secrets`);
        // Only a key the person allowed THIS feature: another feature that names the same key gets nothing from this one's grant.
        const own = this.featureKeys[id];
        const value = own && Object.hasOwn(own, name) ? own[name] : this.secrets[name];
        if (value == null) throw new Error(`secret "${a.name}" isn't available to this feature: the person hasn't saved it, or hasn't allowed this feature to use it`);
        return value;
      }
      case "transcribe": {
        if (!manifest.permissions.capabilities.includes("transcribe")) throw new Error(`feature "${id}" did not declare the "transcribe" capability`);
        return runTranscribe(Buffer.from(a.audio instanceof ArrayBuffer ? a.audio : new ArrayBuffer(0)), a.opts || {}, this.transcribeCfg, this.env);
      }
      case "fetch": return this.#fetch(manifest, a);
      case "exec": return this.#exec(manifest, a);
      case "fs.read":
      case "fs.write":
      case "fs.list": return this.#localFs(manifest, op, a);
      case "ws.open":
      case "ws.send":
      case "ws.recv":
      case "ws.close": return this.#wsOp(manifest, op, a);
      case "daemon.ensure":
      case "daemon.status":
      case "daemon.stop": return this.#daemonOp(manifest, op, a);
      case "ai.models":
      case "ai.chat":
      case "ai.embed": return this.#localAiOp(manifest, op, a);
      default: throw new Error(`unknown host op ${op}`);
    }
  }

  // ctx.daemon: a helper the feature keeps running (a local model server). Its
  // command is one the person allowed, like any ctx.exec command.
  async #daemonOp(manifest, op, a) {
    if (!manifest.permissions.capabilities.includes("daemon")) {
      throw new Error(`feature "${manifest.id}" did not declare the "daemon" capability`);
    }
    const name = String(a?.name || "");
    const spec = (manifest.daemons || []).find((d) => d.name === name);
    if (!spec) throw new Error(`daemon "${name}" is not declared in feature.json "daemons"`);
    if (op === "daemon.status") return this.daemons.status(manifest.id, name);
    if (op === "daemon.stop") return this.daemons.stopOne(manifest.id, name);
    if (op !== "daemon.ensure") throw new Error(`unknown daemon op ${op}`);
    await this.#whenGrants();
    if (!(this.featureGrants[manifest.id]?.commands || []).includes(spec.command)) throw new Error(`the person hasn't allowed this feature to run ${spec.command}`);
    const program = await whichOnPath(spec.command, this.env);
    if (!program) throw new Error(`command "${spec.command}" isn't installed on this computer`);
    return this.daemons.ensure(manifest.id, { ...spec, program, cwd: path.join(this.featuresDir, manifest.id) });
  }

  // ctx.ai: a local model server on this computer. Only the one the person set
  // (MORSE_LOCAL_AI_URL, Ollama's port by default) or one the feature's own
  // helpers answer on: never another local port the feature picks.
  async #localAiOp(manifest, op, a) {
    if (!manifest.permissions.capabilities.includes("local_ai")) {
      throw new Error(`feature "${manifest.id}" did not declare the "local_ai" capability`);
    }
    if (op === "ai.models") return listCachedModels(this.env);
    if (op !== "ai.chat" && op !== "ai.embed") throw new Error(`unknown ai op ${op}`);
    // A helper's port counts only while this feature's helper is running.
    const own = (manifest.daemons || []).filter((d) => d.healthUrl && this.daemons.status(manifest.id, d.name).running).map((d) => new URL(d.healthUrl).origin);
    return callLocalAi(op === "ai.chat" ? "chat" : "embed", a || {}, { env: this.env, allowedOrigins: own });
  }

  // In Docker mode the backend's container can't see this computer's programs
  // or folders: the host broker does the work there, after checking the
  // person's grants again on its own side.
  #broker() { return !!(this.env.MORSE_HOST_BROKER_URL && this.env.MORSE_HOST_BROKER_TOKEN); }

  // ctx.exec: run a declared local command via execFile (or the host broker in Docker mode).
  async #exec(manifest, { command, args = [], opts = {} }) {
    if (!manifest.permissions.capabilities.includes("host_exec")) {
      throw new Error(`feature "${manifest.id}" did not declare the "host_exec" capability`);
    }
    // A bare name the person allowed, found on PATH here: never a path the
    // feature picks (an allowed "git" must not mean /tmp/evil/git).
    const allowed = manifest.permissions.commands || [];
    const name = String(command || "");
    if (!name || /[\\/]/.test(name) || !allowed.includes(name)) {
      throw new Error(`command "${command}" is not allowed by permissions.commands (give the bare name, like "ffmpeg")`);
    }
    await this.#whenGrants();
    if (!(this.featureGrants[manifest.id]?.commands || []).includes(name)) throw new Error(`the person hasn't allowed this feature to run ${name}`);
    const timeoutMs = Math.min(manifest.limits.timeoutMs, Math.max(100, Number(opts?.timeoutMs) || manifest.limits.timeoutMs));
    const argv = Array.isArray(args) ? args.map(String) : [];
    let r;
    if (this.#broker()) {
      r = await this.#callHostBroker(manifest.id, "exec", { command: name, args: argv, ...(opts?.cwd ? { cwd: String(opts.cwd) } : {}), timeoutMs });
    } else {
      const program = await whichOnPath(name, this.env);
      if (!program) throw new Error(`command "${name}" isn't installed on this computer`);
      // It runs in the feature's own folder, or in one of the folders it was allowed.
      let cwd = path.join(this.featuresDir, manifest.id);
      if (opts?.cwd) {
        cwd = await realInside(String(opts.cwd), this.#grantedPaths(manifest), this.#ownDirs());
        if (!cwd) throw new Error(`cwd "${opts.cwd}" is outside permissions.paths`);
      }
      r = await runProgram(program, argv, { cwd, timeoutMs, env: this.env });
    }
    return { ok: !!r?.ok, code: Number.isInteger(r?.code) ? r.code : 1, stdout: this.redact(String(r?.stdout || "")), stderr: this.redact(String(r?.stderr || "")) };
  }

  // The backend's own folders: every feature's code and data. Never a feature's fs_local or exec folder.
  #ownDirs() { return [this.featuresDir, this.dataDir].filter(Boolean).map((d) => path.resolve(d)); }

  // The folders the feature declared that the person also allowed.
  #grantedPaths(manifest) {
    const g = this.featureGrants[manifest.id]?.paths || [];
    return (manifest.permissions.paths || []).filter((p) => g.includes(p));
  }

  // ctx.localFs: bounded file access inside the folders the feature declared and the person allowed.
  async #localFs(manifest, op, a) {
    if (!manifest.permissions.capabilities.includes("fs_local")) {
      throw new Error(`feature "${manifest.id}" did not declare the "fs_local" capability`);
    }
    if (op !== "fs.read" && op !== "fs.write" && op !== "fs.list") throw new Error(`unknown fs op ${op}`);
    await this.#whenGrants();
    const asked = path.resolve(String(a?.path || ""));
    const args = { path: asked, ...(a?.encoding === "base64" ? { encoding: "base64" } : {}), ...(op === "fs.write" ? { data: String(a?.data ?? "") } : {}) };
    if (this.#broker()) return this.#callHostBroker(manifest.id, op, args);
    // Compared where the path really leads, links followed: a link inside an
    // allowed folder can't reach outside it.
    const target = await realInside(asked, this.#grantedPaths(manifest), this.#ownDirs());
    if (!target) throw new Error(`path "${asked}" is outside permissions.paths`);
    return fileOp(op, target, args);
  }

  // Asks the host broker to do op for feature id. It reads the person's grants
  // itself: nothing here says what is allowed.
  async #callHostBroker(feature, op, args) {
    const res = await fetch(`${String(this.env.MORSE_HOST_BROKER_URL).replace(/\/+$/, "")}/op`, {
      method: "POST",
      redirect: "error",
      headers: {
        authorization: `Bearer ${this.env.MORSE_HOST_BROKER_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ op, feature, args }),
      signal: AbortSignal.timeout(130_000),
    });
    const data = await res.json().catch(() => ({ ok: false, error: `host broker HTTP ${res.status}` }));
    if (!res.ok || data.ok === false) throw new Error(data.error || `host broker HTTP ${res.status}`);
    return data.result;
  }

  // ctx.ws: persistent outbound WebSocket scoped to manifest.permissions.hosts.
  async #wsOp(manifest, op, a) {
    if (!manifest.permissions.capabilities.includes("realtime")) {
      throw new Error(`feature "${manifest.id}" did not declare the "realtime" capability`);
    }
    let map = this.sockets.get(manifest.id);
    if (!map) { map = new Map(); this.sockets.set(manifest.id, map); }

    if (op === "ws.open") {
      let u;
      try { u = new URL(String(a?.url || "")); } catch { throw new Error(`invalid WebSocket URL: ${a?.url}`); }
      if (u.protocol !== "ws:" && u.protocol !== "wss:") throw new Error(`blocked protocol ${u.protocol}`);
      await this.#whenGrants();
      const allowed = this.#grantedHosts(manifest);
      if (!allowed.has(u.hostname) && !allowed.has(u.host)) throw new Error(`host "${u.host}" is not in this feature's permissions.hosts, or the person hasn't allowed it`);
      await this.#checkAddress(u.hostname.replace(/^\[|\]$/g, ""));
      const WS = globalThis.WebSocket;
      if (!WS) throw new Error("WebSocket client is not available in this Node runtime");
      const wsId = `ws_${++this.wsSeq}`;
      const ws = new WS(u.href);
      const rec = { ws, queue: [], waiters: [] };
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("WebSocket connect timed out")), 10_000);
        ws.addEventListener("open", () => { clearTimeout(t); resolve(); }, { once: true });
        ws.addEventListener("error", () => { clearTimeout(t); reject(new Error("WebSocket connection failed")); }, { once: true });
      });
      ws.addEventListener("message", (ev) => {
        const msg = typeof ev.data === "string" ? ev.data : String(ev.data);
        const w = rec.waiters.shift();
        if (w) w(msg);
        else { rec.queue.push(msg); if (rec.queue.length > 500) rec.queue.shift(); }
        const pushed = this.db.pushEvent(manifest.id, `ws:${wsId}`, msg);
        this.onPush(manifest.id, pushed);
      });
      ws.addEventListener("close", () => {
        map.delete(wsId);
        while (rec.waiters.length) rec.waiters.shift()(null);
      });
      map.set(wsId, rec);
      return wsId;
    }

    const rec = map.get(String(a?.id || ""));
    if (!rec) throw new Error(`no open WebSocket "${a?.id}"`);
    if (op === "ws.send") { rec.ws.send(String(a?.data ?? "")); return true; }
    if (op === "ws.close") { map.delete(String(a.id)); try { rec.ws.close(); } catch {} return true; }
    if (op === "ws.recv") {
      if (rec.queue.length) return JSON.stringify(rec.queue.shift());
      const ms = Math.max(50, Math.min(30_000, Number(a?.timeoutMs) || 5000));
      const val = await new Promise((resolve) => {
        const t = setTimeout(() => {
          const idx = rec.waiters.indexOf(onMsg);
          if (idx >= 0) rec.waiters.splice(idx, 1);
          resolve(null);
        }, ms);
        const onMsg = (m) => { clearTimeout(t); resolve(m); };
        rec.waiters.push(onMsg);
      });
      return JSON.stringify(val);
    }
    throw new Error(`unknown ws op ${op}`);
  }

  #closeSocketsFor(id) {
    const map = this.sockets.get(id);
    if (!map) return;
    for (const rec of map.values()) { try { rec.ws.close(); } catch {} }
    this.sockets.delete(id);
  }

  // ctx.fetch: only declared hosts, every redirect hop re-checked, bounded.
  async #fetch(manifest, { url, method, headers, body }) {
    await this.#whenGrants();
    const allowed = this.#grantedHosts(manifest);
    const outHeaders = {};
    for (const [k, v] of Object.entries(headers && typeof headers === "object" ? headers : {})) if (!BLOCKED_REQ_HEADERS.has(k.toLowerCase())) outHeaders[k] = String(v);
    let u, res, m = String(method || "GET").toUpperCase(), b = body instanceof ArrayBuffer ? Buffer.from(body) : undefined;
    const signal = AbortSignal.timeout(manifest.limits.timeoutMs);
    for (let hop = 0; ; hop++) {
      try { u = new URL(u ? res.headers.get("location") : url, u); } catch { throw new Error(`invalid URL: ${url}`); }
      if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error(`blocked protocol ${u.protocol}`);
      if (!allowed.has(u.hostname) && !allowed.has(u.host)) throw new Error(`host "${u.host}" is not in this feature's permissions.hosts, or the person hasn't allowed it`);
      await this.#checkAddress(u.hostname.replace(/^\[|\]$/g, ""));
      res = await fetch(u, { method: m, headers: outHeaders, body: b, redirect: "manual", signal });
      if (![301, 302, 303, 307, 308].includes(res.status) || !res.headers.get("location")) break;
      if (hop >= MAX_REDIRECTS) throw new Error("too many redirects");
      await res.body?.cancel();
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && m === "POST")) { m = "GET"; b = undefined; }
    }
    const buf = await readCapped(res, MAX_FETCH_BYTES);
    const hdrs = {}; res.headers.forEach((v, k) => (hdrs[k] = v));
    return { status: res.status, ok: res.ok, headers: hdrs, body: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
  }

  // A declared name must not lead to this computer or its network: a name
  // that resolves to a loopback, private or link-local address is refused (a
  // feature that means to reach a local program declares the address itself,
  // like "127.0.0.1:11434"). Link-local and unspecified addresses (cloud
  // metadata, 0.0.0.0) are refused even when declared.
  async #checkAddress(hostname) {
    if (net.isIP(hostname)) {
      if (alwaysBlocked(hostname)) throw new Error(`address ${hostname} can't be reached from a feature`);
      return;
    }
    if (hostname === "localhost") return;
    let addrs;
    try { addrs = await this.lookup(hostname); } catch (e) { throw new Error(`can't find ${hostname}: ${e.code || e.message}`); }
    for (const a of Array.isArray(addrs) ? addrs : [addrs]) {
      const ip = typeof a === "string" ? a : a?.address;
      if (ip && (alwaysBlocked(ip) || privateAddress(ip))) throw new Error(`host "${hostname}" resolves to ${ip}, an address on this computer or its local network; declare that address itself if the feature should reach it`);
    }
  }
}

const v4 = (ip) => ip.split(".").map(Number);
function mapped(ip) { const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip); return m ? m[1] : null; }
export function alwaysBlocked(ip) {
  const x = mapped(ip) || ip;
  if (net.isIPv4(x)) { const [a, b] = v4(x); return a === 0 || (a === 169 && b === 254); }
  const l = x.toLowerCase();
  return l === "::" || /^fe[89ab]/.test(l);
}
export function privateAddress(ip) {
  const x = mapped(ip) || ip;
  if (net.isIPv4(x)) {
    const [a, b] = v4(x);
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  const l = x.toLowerCase();
  return l === "::1" || /^f[cd]/.test(l);
}

async function readManifest(dir, dirName) {
  const raw = JSON.parse(await fs.readFile(path.join(dir, "feature.json"), "utf8"));
  const { ok, manifest, errors } = validateManifest(raw);
  if (!ok) throw new Error(`invalid feature.json: ${errors.join("; ")}`);
  if (manifest.id !== dirName) throw new Error(`feature id "${manifest.id}" must match its folder "${dirName}"`);
  return manifest;
}

// "a/b.js" -> "a/b.js"; anything absolute, with "..", backslashes or a leading dot-folder -> null.
function safeRel(rel) {
  if (typeof rel !== "string" || !rel || rel.includes("\0") || rel.includes("\\") || rel.startsWith("/") || /^[a-zA-Z]:/.test(rel)) return null;
  const segs = rel.split("/").filter((s) => s && s !== ".");
  if (!segs.length || segs.some((s) => s === "..")) return null;
  return segs.join("/");
}
// A bundle file is a UTF-8 string, or { base64: "..." } for binary content.
function fileBytes(c) {
  if (typeof c === "string") return Buffer.from(c, "utf8");
  if (c && typeof c === "object" && typeof c.base64 === "string") return Buffer.from(c.base64, "base64");
  throw new Error("each bundle file must be a string or { base64 }");
}
function fileText(c) { return fileBytes(c).toString("utf8"); }
async function exists(p) { try { await fs.access(p); return true; } catch { return false; } }
async function readCapped(res, max) {
  const chunks = []; let total = 0;
  if (!res.body) return Buffer.alloc(0);
  for await (const value of res.body) {
    total += value.length;
    if (total > max) throw new Error(`fetch response exceeded ${max} bytes`);
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}
