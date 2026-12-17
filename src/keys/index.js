// Saved keys and who may use them, for the service and the Morse Backend
// manager (one process: both reach the same vault).
//
//   vault()                 the person's saved keys (vault.js), opened once
//   grants                  which keys and sites the person allowed each feature
//     .all()                → { featureId: { hosts:[], secrets:[] } }
//     .add(id, { hosts, secrets })   merges into what was allowed
//     .dropFeature(id)      a removed feature keeps nothing
//     .dropKey(name)        → [featureId]: the features that lose it
//   featureSecrets()        → { featureId: { name: value } }: each feature's
//                           allowed keys that are saved, the only values the
//                           Morse Backend gets
//   usedBy(name)            → [featureId]
//   redactKeys(value)       value with every saved key wiped: what Morse's
//                           models read back from a feature never holds one

import { promises as fs } from "node:fs";
import path from "node:path";
import { paths } from "../shared/paths.js";
import { createVault } from "./vault.js";
import { makeRedactor } from "../../backend/src/redact.js";

let shared = null;
/** The saved keys of this Morse folder (MORSE_HOME). */
export function vault() {
  if (!shared || shared.home !== paths.home) shared = { home: paths.home, v: createVault({ home: paths.home }) };
  return shared.v;
}

const grantsFile = () => path.join(paths.backend, "granted.json");
let gq = Promise.resolve();
const serial = (fn) => { const next = gq.then(fn, fn); gq = next.catch(() => {}); return next; };

async function readGrants() {
  try { const v = JSON.parse(await fs.readFile(grantsFile(), "utf8")); return v && typeof v === "object" && !Array.isArray(v) ? v : {}; } catch { return {}; }
}
async function writeGrants(all) {
  await fs.mkdir(paths.backend, { recursive: true, mode: 0o700 });
  const tmp = `${grantsFile()}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(all, null, 2), { mode: 0o600 });
  await fs.rename(tmp, grantsFile());
}
const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);

export const grants = {
  all: () => serial(readGrants),
  add: (id, { hosts = [], secrets = [], commands = [], paths = [], packages = false } = {}) => serial(async () => {
    const all = await readGrants();
    const was = all[id] || {};
    const merge = (a, b) => [...new Set([...list(a), ...b])];
    all[id] = {
      hosts: merge(was.hosts, hosts), secrets: merge(was.secrets, secrets),
      ...((commands.length || list(was.commands).length) && { commands: merge(was.commands, commands) }),
      ...((paths.length || list(was.paths).length) && { paths: merge(was.paths, paths) }),
      ...((packages || was.packages === true) && { packages: true }),
    };
    await writeGrants(all);
  }),
  dropFeature: (id) => serial(async () => {
    const all = await readGrants();
    if (!Object.hasOwn(all, id)) return false;
    delete all[id];
    await writeGrants(all);
    return true;
  }),
  dropKey: (name) => serial(async () => {
    const all = await readGrants();
    const lost = [];
    for (const [id, g] of Object.entries(all)) {
      if (!list(g?.secrets).includes(name)) continue;
      all[id] = { ...g, secrets: list(g.secrets).filter((s) => s !== name) };
      lost.push(id);
    }
    if (lost.length) await writeGrants(all);
    return lost;
  }),
};

export async function usedBy(name) {
  const all = await grants.all();
  return Object.keys(all).filter((id) => list(all[id]?.secrets).includes(name)).sort();
}

/** Each feature's allowed keys that are saved: the only values the Morse Backend gets. */
/** { featureId: { commands, paths, packages } }: what each feature may run and use here, for the Morse Backend. */
export async function featureGrants() {
  const all = await grants.all();
  return Object.fromEntries(Object.entries(all).map(([id, g]) => [id, { hosts: list(g?.hosts), commands: list(g?.commands), paths: list(g?.paths), packages: g?.packages === true }]));
}

export async function featureSecrets(v = vault()) {
  const all = await grants.all();
  const out = {};
  for (const [id, g] of Object.entries(all)) {
    for (const name of list(g?.secrets)) {
      const value = await v.get(name);
      if (value) (out[id] ||= {})[name] = value;
    }
  }
  return out;
}

/** `value` with every saved key wiped ("‹key›"), deep through objects and arrays. */
export async function redactKeys(value, v = vault()) {
  let secrets = [];
  try {
    secrets = (await Promise.all((await v.names()).map((n) => v.get(n)))).filter((x) => typeof x === "string");
  } catch { return value; } // a locked vault: the server got no keys from it either
  if (!secrets.length) return value;
  const wipe = makeRedactor(secrets);
  const walk = (x, depth = 0) => {
    if (typeof x === "string") return wipe(x);
    if (depth > 20 || !x || typeof x !== "object") return x;
    if (Array.isArray(x)) return x.map((y) => walk(y, depth + 1));
    if (x instanceof Uint8Array) return x;
    return Object.fromEntries(Object.entries(x).map(([k, y]) => [k, walk(y, depth + 1)]));
  };
  return walk(value);
}
