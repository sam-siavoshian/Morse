// The person's credits on this computer: the balance, and what each run used.
// Kept at ~/.morse/credits.json (0600).
//
//   const credits = createCredits({ file?, starter? })
//   await credits.get()                 -> { balance, spent, history: [...last 50] }
//   await credits.canSpend()            -> true while the balance is above zero
//   await credits.charge({ model, usage, note? }) -> { charged, balance }
//   await credits.grant(amount, note)   -> { balance }   (a purchase, a refund, the starter credits)
//
// This ledger is the app's side only. Anyone can edit a file on their own
// computer, so once Morse sells credits the balance that counts lives on
// Morse's server, which also holds the OpenAI key and does the charging; this
// file then mirrors it. Until that server exists, this is where credits live.

import { promises as fs } from "node:fs";
import path from "node:path";
import { paths } from "../shared/paths.js";
import { creditsFor, modelById } from "../agent/models.js";

// New installs start with this many credits ($1 at 1 credit = $0.01).
export const STARTER_CREDITS = 100;
const HISTORY = 50;
const round = (v) => Math.round(v * 100) / 100;

export function createCredits({ file = paths.credits, starter = STARTER_CREDITS } = {}) {
  let cache = null;
  let writing = Promise.resolve();

  async function load() {
    if (cache) return cache;
    try {
      const raw = JSON.parse(await fs.readFile(file, "utf8"));
      if (raw && Number.isFinite(raw.balance)) {
        cache = { balance: raw.balance, spent: Number.isFinite(raw.spent) ? raw.spent : 0, history: Array.isArray(raw.history) ? raw.history.slice(-HISTORY) : [] };
        return cache;
      }
    } catch {}
    cache = { balance: starter, spent: 0, history: starter ? [{ at: Date.now(), kind: "grant", amount: starter, note: "Starter credits" }] : [] };
    await save(cache);
    return cache;
  }

  async function save(state) {
    const run = writing.then(async () => {
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
      await fs.writeFile(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
      await fs.rename(tmp, file);
    });
    writing = run.catch(() => {});
    await run;
  }

  return {
    async get() { const s = await load(); return { balance: round(s.balance), spent: round(s.spent), history: [...s.history] }; },
    async canSpend() { return (await load()).balance > 0; },
    async charge({ model, usage, note } = {}) {
      if (!modelById(model)) throw new Error(`Unknown model ${model}.`);
      const s = await load();
      const charged = creditsFor(model, usage);
      s.balance = round(s.balance - charged);
      s.spent = round(s.spent + charged);
      s.history = [...s.history, { at: Date.now(), kind: "run", model, amount: -charged, usage, ...(note ? { note } : {}) }].slice(-HISTORY);
      await save(s);
      return { charged, balance: s.balance };
    },
    async grant(amount, note = "") {
      if (!Number.isFinite(amount) || amount <= 0) throw new Error("A grant must be a positive number of credits.");
      const s = await load();
      s.balance = round(s.balance + amount);
      s.history = [...s.history, { at: Date.now(), kind: "grant", amount, note }].slice(-HISTORY);
      await save(s);
      return { balance: s.balance };
    },
    get file() { return file; },
  };
}
