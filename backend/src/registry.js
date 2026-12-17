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
import { DaemonManager, listCachedModels, callLocalAi } from "./daemons.js";

const execFileAsync = promisify(execFile);

const MAX_FETCH_BYTES = 64 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const BLOCKED_REQ_HEADERS = new Set(["host", "content-length", "connection", "transfer-encoding", "proxy-authorization"]);

export class Registry {
  constructor({ featuresDir, dataDir, db, secrets, transcribeCfg, env, log, onPush, onJobsChanged, lookup }) {
    this.lookup = lookup || ((host) => dns.lookup(host, { all: true, verbatim: true }));
    this.featuresDir = featuresDir;
    this.dataDir = dataDir;
    this.db = db; // ServerDb
    this.secrets = secrets || {};      // MORSE_SECRET_<NAME> from the service's environment (development)
    this.featureKeys = {};             // { featureId: { name: value } }: what the person allowed each feature (PUT /keys)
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
    for (const rel of Object.keys(files)) if (!safeRel(rel)) errors.push(`file path "${rel}" must be relative and stay inside the feature folder`);
    if (v.manifest.handler && !(v.manifest.handler in files)) errors.push(`handler file "${v.manifest.handler}" is not in the bundle`);
    return { ok: errors.length === 0, manifest: v.manifest, errors, permissions: v.permissions };
  }

  deploy(id, bundle) {
    const v = this.validate(id, bundle);
    if (!v.ok) return Promise.resolve({ ok: false, errors: v.errors, permissions: v.permissions });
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
      // If the feature declares the "packages" capability and ships a package.json
      // without pre-bundled node_modules, install its local dependencies into staging.
      if (v.manifest.permissions.capabilities.includes("packages")
          && "package.json" in bundle.files
          && !(await exists(path.join(staging, "node_modules")))) {
        const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
        await execFileAsync(npmBin, ["install", "--omit=dev", "--no-audit", "--no-fund"], {
          cwd: staging,
          timeout: 120_000,
          maxBuffer: 8 << 20,
        });
      }
    } catch (e) {
      await fs.rm(staging, { recursive: true, force: true });
      return { ok: false, errors: [`could not write the bundle: ${e.message}`], permissions: v.permissions };
    }

    const old = this.features.get(id);
    if (old) await old.stop();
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
    return { ok: true, feature: sup.info(), permissions: v.permissions };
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
    });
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

  async #daemonOp(manifest, op, a) {
    if (!manifest.permissions.capabilities.includes("daemon")) {
      throw new Error(`feature "${manifest.id}" did not declare the "daemon" capability`);
    }
    const name = String(a?.name || "");
    const spec = (manifest.daemons || []).find((d) => d.name === name);
    if (!spec) throw new Error(`daemon "${name}" is not declared in feature.json "daemons"`);
    if (op === "daemon.ensure") return this.daemons.ensure(manifest.id, spec);
    if (op === "daemon.status") return this.daemons.status(manifest.id, name);
    if (op === "daemon.stop") return this.daemons.stopOne(manifest.id, name);
    throw new Error(`unknown daemon op ${op}`);
  }

  async #localAiOp(manifest, op, a) {
    if (!manifest.permissions.capabilities.includes("local_ai")) {
      throw new Error(`feature "${manifest.id}" did not declare the "local_ai" capability`);
    }
    if (op === "ai.models") return listCachedModels(this.env);
    if (op === "ai.chat") return callLocalAi("chat", a || {}, { env: this.env });
    if (op === "ai.embed") return callLocalAi("embed", a || {}, { env: this.env });
    throw new Error(`unknown ai op ${op}`);
  }

  // ctx.exec: run a declared local command via execFile (or host broker in Docker mode).
  async #exec(manifest, { command, args = [], opts = {} }) {
    if (!manifest.permissions.capabilities.includes("host_exec")) {
      throw new Error(`feature "${manifest.id}" did not declare the "host_exec" capability`);
    }
    const allowed = manifest.permissions.commands || [];
    const base = path.basename(String(command || ""));
    if (!base || (!allowed.includes("*") && !allowed.includes(base))) {
      throw new Error(`command "${command}" is not allowed by permissions.commands`);
    }
    if (this.env.MORSE_HOST_BROKER_URL && this.env.MORSE_HOST_BROKER_TOKEN) {
      const r = await this.#callHostBroker("exec", { command, args, opts }, manifest.permissions);
      return {
        ...r,
        stdout: this.redact(r.stdout || ""),
        stderr: this.redact(r.stderr || ""),
      };
    }
    const timeout = Math.min(manifest.limits.timeoutMs, Math.max(100, Number(opts?.timeoutMs) || manifest.limits.timeoutMs));
    try {
      const r = await execFileAsync(String(command), Array.isArray(args) ? args.map(String) : [], {
        timeout,
        maxBuffer: 8 << 20,
        windowsHide: true,
        ...(opts?.cwd ? { cwd: String(opts.cwd) } : {}),
      });
      return { ok: true, code: 0, stdout: this.redact(r.stdout || ""), stderr: this.redact(r.stderr || "") };
    } catch (e) {
      return {
        ok: false,
        code: typeof e.code === "number" ? e.code : 1,
        stdout: this.redact(e.stdout || ""),
        stderr: this.redact(e.stderr || e.message || ""),
      };
    }
  }

  // ctx.localFs: bounded file access inside manifest.permissions.paths (or host broker in Docker mode).
  async #localFs(manifest, op, a) {
    if (!manifest.permissions.capabilities.includes("fs_local")) {
      throw new Error(`feature "${manifest.id}" did not declare the "fs_local" capability`);
    }
    const roots = (manifest.permissions.paths || []).map((p) => path.resolve(p));
    const target = path.resolve(String(a?.path || ""));
    const inside = roots.some((r) => target === r || target.startsWith(r + path.sep));
    if (!inside) throw new Error(`path "${target}" is outside permissions.paths`);
    if (this.env.MORSE_HOST_BROKER_URL && this.env.MORSE_HOST_BROKER_TOKEN) {
      return this.#callHostBroker(op, a, manifest.permissions);
    }
    if (op === "fs.read") {
      const buf = await fs.readFile(target);
      return a.encoding === "base64" ? buf.toString("base64") : buf.toString("utf8");
    }
    if (op === "fs.write") {
      const buf = a.encoding === "base64" ? Buffer.from(String(a.data || ""), "base64") : Buffer.from(String(a.data || ""), "utf8");
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, buf);
      return true;
    }
    if (op === "fs.list") {
      const entries = await fs.readdir(target, { withFileTypes: true });
      return JSON.stringify(entries.map((e) => ({ name: e.name, dir: e.isDirectory() })));
    }
    throw new Error(`unknown fs op ${op}`);
  }

  async #callHostBroker(op, args, permissions) {
    const res = await fetch(`${String(this.env.MORSE_HOST_BROKER_URL).replace(/\/+$/, "")}/op`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.env.MORSE_HOST_BROKER_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ op, args, permissions }),
      signal: AbortSignal.timeout(120_000),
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
      const allowed = new Set(manifest.permissions.hosts);
      if (!allowed.has(u.hostname) && !allowed.has(u.host)) throw new Error(`host "${u.host}" is not in this feature's permissions.hosts`);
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
    const allowed = new Set(manifest.permissions.hosts);
    const outHeaders = {};
    for (const [k, v] of Object.entries(headers && typeof headers === "object" ? headers : {})) if (!BLOCKED_REQ_HEADERS.has(k.toLowerCase())) outHeaders[k] = String(v);
    let u, res, m = String(method || "GET").toUpperCase(), b = body instanceof ArrayBuffer ? Buffer.from(body) : undefined;
    const signal = AbortSignal.timeout(manifest.limits.timeoutMs);
    for (let hop = 0; ; hop++) {
      try { u = new URL(u ? res.headers.get("location") : url, u); } catch { throw new Error(`invalid URL: ${url}`); }
      if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error(`blocked protocol ${u.protocol}`);
      if (!allowed.has(u.hostname) && !allowed.has(u.host)) throw new Error(`host "${u.host}" is not in this feature's permissions.hosts`);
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
