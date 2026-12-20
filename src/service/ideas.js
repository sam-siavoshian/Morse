// The ideas Morse's empty box types for the app in front, written by Morse's
// server (POST /v1/ideas, src/agent/ideas.js) and handed out a batch at a time.
//
//   const ideas = createIdeas({ account?, url?, fetch?, fetchBatch?, file?, now?, random?, waitMs?, log? })
//   await ideas.peek({ name, path })     -> { ideas, source }: at once, from what's here (the bar is
//                                           drawing and its session isn't open yet); never waits
//   await ideas.get(target, { built })   -> { ideas: [text], source: "model" | "list" }
//   ideas.warm(target, { built })        start a batch now (the bar is opening)
//   await ideas.flush()                  write what's waiting to `file` (tests; shutdown)
//
// Per app: a queue of ideas the server wrote, not shown yet, and the ideas
// shown lately. get() hands out the next batch from the queue, waiting up to
// waitMs for one on its way, then asks for the next one in the background, so
// the next time the box opens there are new ones ready. The ideas shown go to
// the server with each ask, so it doesn't write them again. An ask someone is
// waiting for (the bar opening with nothing ready) says quick, and the model
// answers in about 2 s; one for later takes its time and writes better ones.
//
// The first ideas mustn't wait for anything: peek() finds the app by the path
// the shell read when the shortcut was pressed (the app's bundle or program,
// learned from its earlier sessions) and hands out its queue, or the list, in
// a few ms. The queues are kept in `file` (0600), so they outlive a restart or
// an update: the ideas are ready on the first open after one too.
//
// Signed out, no server, offline, too many asks, or nothing back in time:
// the list in src/shared/ideas.json, leaving out what was shown lately. After
// a failed ask the server isn't asked again for a while (pauseFor), so a
// person offline or out of asks for today costs nothing and waits for nothing.

import { promises as fs } from "node:fs";
import path from "node:path";
import IDEAS from "../shared/ideas.json" with { type: "json" };
import { BATCH, FACT_LIMITS, cleanIdea, ideaKey } from "../agent/ideas.js";

const ASK_TIMEOUT_MS = 30_000;
const KEEP_APPS = 40;
const KEEP_QUEUE = BATCH * 2;
const KEEP_PATHS = 4;      // an app's bundle and program, a moved copy or two
const SAVE_AFTER_MS = 500; // changes close together are written once

// How long to wait before asking the server again, after `e`.
export function pauseFor(e) {
  const s = e?.status;
  if (e?.code === "signed_out" || e?.code === "no_server") return 30_000;
  if (s === 401 || s === 403) return 5 * 60_000;
  if (s === 429 || s === 503) return Math.max(60, Math.min(Number(e.retryAfter) || 60, 3600)) * 1000;
  return 60_000;
}

/** One batch from Morse's server: [text], each checked again here. Throws { code?, status?, retryAfter? }. */
export function cloudIdeas({ account, url, fetch: f = globalThis.fetch } = {}) {
  return async function fetchBatch(facts) {
    const base = (url ?? process.env.MORSE_CLOUD_URL ?? "").replace(/\/+$/, "");
    if (!base) throw Object.assign(new Error("Morse's server isn't set up in this copy of Morse."), { code: "no_server" });
    if (!account || typeof account.accessToken !== "function" || !(await account.signedIn?.().catch(() => false))) {
      throw Object.assign(new Error("Signed out."), { code: "signed_out" });
    }
    const token = await account.accessToken();
    const res = await f(`${base}/v1/ideas`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(facts),
      signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      throw Object.assign(new Error(`Morse's server answered ${res.status}.`), { status: res.status, retryAfter: Number(res.headers?.get?.("retry-after")) || undefined });
    }
    const body = await res.json().catch(() => null);
    return (Array.isArray(body?.ideas) ? body.ideas : []).map((i) => cleanIdea(i?.text)).filter(Boolean);
  };
}

const GROUPS = IDEAS.groups.map((g) => ({ match: new RegExp(g.match, "i"), ideas: g.ideas }));

const shuffle = (list, random) => {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

/** From the list: this kind of app's ideas first, then ones for any app, leaving out `seen` while there are others. */
export function listIdeas(appName, { seen = [], random = Math.random, n = BATCH } = {}) {
  const name = String(appName || "");
  const own = GROUPS.filter((g) => g.match.test(name)).flatMap((g) => g.ideas);
  const all = [...new Set([...shuffle(own, random), ...shuffle(IDEAS.anyApp, random)])];
  const shown = new Set(seen.map(ideaKey));
  const fresh = all.filter((i) => !shown.has(ideaKey(i)));
  return (fresh.length ? fresh : all).slice(0, n);
}

// One app, however it was opened: its stable id, else its program, else its name.
const appKey = (t = {}) => String(t.id || t.exe || t.name || "").toLowerCase();
// A path as the host and the service each spell it: no trailing slash, any case.
const pathKey = (p) => (typeof p === "string" && p && p.length <= 4096 ? p.replace(/[\\/]+$/, "").toLowerCase() : "");
const text = (v, max) => (typeof v === "string" && v && v.length <= max ? v : undefined);

// What get() needs to ask the server again for an app peek() found: no more than the facts send.
function factsTarget(t = {}) {
  return {
    name: String(t.name || "").slice(0, FACT_LIMITS.name),
    ...(text(t.id, FACT_LIMITS.id) ? { id: t.id } : {}),
    ...(text(t.kind, FACT_LIMITS.kind) ? { kind: t.kind } : {}),
    capabilities: { web: { ok: t.capabilities?.web?.ok === true }, audio: { ok: t.capabilities?.audio?.ok === true } },
  };
}

export function createIdeas({
  account = null, url, fetch, fetchBatch = cloudIdeas({ account, url, fetch }), file = null,
  now = () => Date.now(), random = Math.random, waitMs = 8000, log = () => {},
} = {}) {
  // appKey -> { queue: [text], seen: [text], asking: Promise | null, target, built: [text], paths: [pathKey] }
  const apps = new Map();
  const byPath = new Map(); // pathKey -> appKey
  let pausedUntil = 0;

  function drop(key) {
    const st = apps.get(key);
    if (!st) return;
    apps.delete(key);
    for (const p of st.paths) if (byPath.get(p) === key) byPath.delete(p);
  }

  function place(key, st) {
    apps.delete(key);
    apps.set(key, st); // to the end: most recently used last
    for (const p of st.paths) byPath.set(p, key);
    while (apps.size > KEEP_APPS) drop(apps.keys().next().value);
    return st;
  }

  // An app's state, made if new; a full target (from a session) also says
  // how to ask for it later and which paths find it.
  function stateOf(target) {
    const key = appKey(target);
    const st = apps.get(key) || { queue: [], seen: [], asking: null, target: null, built: [], paths: [] };
    if (target?.name) {
      st.target = factsTarget(target);
      const paths = [target.bundle, target.exe].map(pathKey).filter(Boolean);
      st.paths = [...new Set([...paths, ...st.paths])].slice(0, KEEP_PATHS);
    }
    return place(key, st);
  }

  // ---- kept on disk: { v: 1, apps: [{ key, target, built, queue, seen, paths }] }, oldest first
  const ideaList = (v, n) => (Array.isArray(v) ? v.slice(-n * 2).map(cleanIdea).filter(Boolean).slice(-n) : []);
  const loaded = (async () => {
    if (!file) return;
    try {
      const raw = JSON.parse(await fs.readFile(file, "utf8"));
      for (const a of (Array.isArray(raw?.apps) ? raw.apps : []).slice(-KEEP_APPS)) {
        const key = text(a?.key, 4096);
        if (!key || apps.has(key)) continue;
        place(key, {
          queue: ideaList(a.queue, KEEP_QUEUE),
          seen: ideaList(a.seen, FACT_LIMITS.seen),
          asking: null,
          target: a.target && text(a.target.name, FACT_LIMITS.name) ? factsTarget(a.target) : null,
          built: (Array.isArray(a.built) ? a.built : []).filter((b) => text(b, FACT_LIMITS.builtChars)).slice(0, FACT_LIMITS.built),
          paths: (Array.isArray(a.paths) ? a.paths : []).map(pathKey).filter(Boolean).slice(0, KEEP_PATHS),
        });
      }
    } catch (e) {
      if (e?.code !== "ENOENT") log("ideas", "couldn't read the kept ideas, starting again:", e?.message || e);
    }
  })();

  let saveTimer = null, writing = Promise.resolve();
  function write() {
    saveTimer = null;
    const body = JSON.stringify({ v: 1, apps: [...apps].map(([key, st]) => ({ key, target: st.target, built: st.built, queue: st.queue, seen: st.seen, paths: st.paths })) });
    writing = writing.then(async () => {
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.tmp-${process.pid}-${random().toString(36).slice(2)}`;
      try {
        await fs.writeFile(tmp, body, { mode: 0o600 });
        await fs.rename(tmp, file);
      } catch (e) {
        await fs.rm(tmp, { force: true }).catch(() => {});
        throw e;
      }
    }).catch((e) => log("ideas", "couldn't keep the ideas:", e?.message || e));
    return writing;
  }
  function save() {
    if (!file || saveTimer) return;
    saveTimer = setTimeout(write, SAVE_AFTER_MS);
    saveTimer.unref?.();
  }

  const factsFor = (target, st, built) => ({
    app: {
      name: String(target?.name || "this app"),
      // The bundle id, so the server knows which app this is; ideaFacts drops a hashed one.
      ...(typeof target?.id === "string" && !target.id.startsWith("exe:") ? { id: target.id } : {}),
      ...(typeof target?.kind === "string" ? { kind: target.kind } : {}),
    },
    reach: { web: target?.capabilities?.web?.ok === true, audio: target?.capabilities?.audio?.ok === true },
    built: (Array.isArray(built) ? built : []).filter((b) => typeof b === "string" && b).slice(0, FACT_LIMITS.built),
    seen: [...st.queue, ...st.seen].slice(-FACT_LIMITS.seen),
  });

  // One ask at a time per app, none while paused. Resolves when the queue has what came back.
  function ask(target, st, built, { quick = false } = {}) {
    if (st.asking || now() < pausedUntil || st.queue.length >= BATCH) return st.asking;
    st.asking = (async () => {
      try {
        const got = await fetchBatch({ ...factsFor(target, st, built), ...(quick ? { quick: true } : {}) });
        const known = new Set([...st.queue, ...st.seen].map(ideaKey));
        for (const text of got) {
          const k = ideaKey(text);
          if (!known.has(k)) { known.add(k); st.queue.push(text); }
        }
        st.queue.splice(KEEP_QUEUE);
        save();
      } catch (e) {
        pausedUntil = now() + pauseFor(e);
        if (e?.code !== "signed_out" && e?.code !== "no_server") log("ideas", e?.status || e?.name || "error", e?.message || e);
      } finally {
        st.asking = null;
      }
    })();
    return st.asking;
  }

  const remember = (st, shown) => {
    st.seen.push(...shown);
    st.seen.splice(0, Math.max(0, st.seen.length - FACT_LIMITS.seen));
    save();
  };
  const keepBuilt = (st, built) => {
    if (Array.isArray(built)) st.built = built.filter((b) => text(b, FACT_LIMITS.builtChars)).slice(0, FACT_LIMITS.built);
  };

  return {
    async peek({ name, path: p } = {}) {
      await loaded;
      const key = byPath.get(pathKey(p));
      const st = key && apps.get(key);
      if (!st) return { ideas: listIdeas(name, { random }), source: "list" };
      place(key, st);
      let ideas = st.queue.splice(0, BATCH), source = "model";
      if (!ideas.length) { ideas = listIdeas(st.target?.name || name, { seen: st.seen, random }); source = "list"; }
      remember(st, ideas);
      // The next batch: quick when these came from the list, so better ones reach this bar.
      if (st.target) ask(st.target, st, st.built, { quick: source === "list" })?.catch(() => {});
      return { ideas, source };
    },

    async warm(target, { built } = {}) {
      if (!target) return;
      await loaded;
      const st = stateOf(target);
      keepBuilt(st, built);
      ask(target, st, built, { quick: !st.queue.length })?.catch(() => {});
    },

    async get(target, { built } = {}) {
      await loaded;
      const st = stateOf(target || {});
      keepBuilt(st, built);
      const coming = ask(target || {}, st, built, { quick: !st.queue.length });
      if (!st.queue.length && coming) {
        let timer;
        await Promise.race([coming, new Promise((r) => { timer = setTimeout(r, waitMs); timer.unref?.(); })]);
        clearTimeout(timer);
      }
      let ideas = st.queue.splice(0, BATCH), source = "model";
      if (!ideas.length) { ideas = listIdeas(target?.name, { seen: st.seen, random }); source = "list"; }
      remember(st, ideas);
      // The next batch, for the next time the box opens.
      ask(target || {}, st, built)?.catch(() => {});
      return { ideas, source };
    },

    async flush() {
      await loaded;
      if (saveTimer) { clearTimeout(saveTimer); return write(); }
      return writing;
    },
  };
}

export default createIdeas;
