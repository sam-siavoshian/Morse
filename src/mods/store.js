// The mod store: one JSON file per mod under paths.mods (~/.morse/mods).
//
// Atomic writes (temp file + rename), corrupt-file tolerant (a single bad file
// never breaks the list, and a write never silently clobbers data derived from
// an unreadable file). Salvaged from daemon/store.js + native-dbi/store.js.
//
// Alongside each mod's data this tracks a little run state for safe start
// (crashes), kept in the same file under `_state` so it travels with the mod but
// is stripped on export.

import { promises as fs } from "node:fs";
import path from "node:path";
import { paths } from "../shared/paths.js";

const safeName = id => String(id).replace(/[^A-Za-z0-9._-]/g, "_");
const parseJson = text => JSON.parse(String(text).replace(/^﻿/, ""));

export function createStore({ dir = paths.mods } = {}) {
  let tmpSeq = 0;

  async function ensureDir() { await fs.mkdir(dir, { recursive: true }).catch(() => {}); }

  async function writeAtomic(file, data) {
    await ensureDir();
    const tmp = `${file}.${process.pid}-${++tmpSeq}.tmp`;
    try { await fs.writeFile(tmp, data); await renameOver(tmp, file); }
    catch (e) { await fs.rm(tmp, { force: true }).catch(() => {}); throw e; }
  }
  async function renameOver(from, to) {
    try { return await fs.rename(from, to); }
    catch (e) { if (e.code !== "EEXIST" && e.code !== "EPERM") throw e; await fs.rm(to, { force: true }).catch(() => {}); return fs.rename(from, to); }
  }

  const fileFor = id => path.join(dir, `${safeName(id)}.json`);

  return {
    dir,

    // Every saved mod. A corrupt or unreadable file is skipped (reported in
    // `skipped`), never dropped silently and never breaking the rest.
    async list() {
      let names;
      try { names = await fs.readdir(dir); } catch (e) { if (e.code === "ENOENT") return { mods: [], skipped: [] }; throw e; }
      const mods = [], skipped = [];
      for (const n of names) {
        if (!n.endsWith(".json") || n.includes(".tmp")) continue;
        try { mods.push(parseJson(await fs.readFile(path.join(dir, n), "utf8"))); }
        catch (e) { skipped.push({ file: n, error: e.message }); }
      }
      mods.sort((a, b) => String(a?.createdAt ?? "").localeCompare(String(b?.createdAt ?? "")));
      return { mods, skipped };
    },

    async get(id) {
      try { return parseJson(await fs.readFile(fileFor(id), "utf8")); }
      catch (e) { if (e.code === "ENOENT") return null; throw e; }
    },

    async save(mod) {
      if (!mod || !mod.id) throw new Error("mod needs an id to save");
      await writeAtomic(fileFor(mod.id), JSON.stringify(mod, null, 2));
      return mod;
    },

    async remove(id) { await fs.rm(fileFor(id), { force: true }); return true; },

    // Merge a patch into a mod and save (used for state/active toggles).
    async update(id, patch) {
      const cur = await this.get(id);
      if (!cur) return null;
      const next = typeof patch === "function" ? patch(cur) : { ...cur, ...patch };
      return this.save(next);
    },
  };
}

export const store = createStore();
