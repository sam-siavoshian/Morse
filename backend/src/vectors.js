// Search by meaning, inside a feature's own SQLite database: ctx.vectors(name)
// keeps vectors (embeddings) with an id and a little metadata, and finds the
// nearest ones to a query. No server, no extension: one table, and an exact
// search over it in the feature's own thread. It stays fast to about 100,000
// vectors of 768 numbers (a few tens of milliseconds); past that, narrow with
// `filter` or keep one collection per kind of thing.
//
//   const notes = ctx.vectors("notes");
//   notes.put("n1", vector, { title: "Rent" });     // or putText(id, text, meta)
//   notes.search(queryVector, { limit: 5 })          // or searchText(query)
//     -> [{ id, score, meta }]  score: cosine similarity, 1 = same direction
//
// The *Text forms make the embeddings with `embed(texts) -> vectors`, by
// default ctx.ai.embed (the local model, "local_ai" capability). A feature
// that uses a hosted model passes its own embed function.

const TABLE = "_morse_vectors";
const NAME_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const MAX_DIM = 8192;
const MAX_META = 16 * 1024;

function unit(v) {
  const n = v?.length >>> 0;
  if (!n || n > MAX_DIM) throw new Error(`a vector is a list of 1 to ${MAX_DIM} numbers`);
  const out = new Float32Array(n);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const x = Number(v[i]);
    if (!Number.isFinite(x)) throw new Error("a vector holds only finite numbers");
    out[i] = x; sum += x * x;
  }
  if (!sum) throw new Error("a vector of zeros has no direction to search by");
  const k = 1 / Math.sqrt(sum);
  for (let i = 0; i < n; i++) out[i] *= k;
  return out;
}
function floats(blob) {
  const u8 = blob instanceof Uint8Array ? blob : new Uint8Array(blob);
  if (u8.byteOffset % 4 === 0) return new Float32Array(u8.buffer, u8.byteOffset, u8.byteLength >>> 2);
  return new Float32Array(u8.slice().buffer);
}
const bytes = (f32) => new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);

// The vectors from an embedding answer: an array of arrays, or OpenAI's and
// Ollama's { data: [{ embedding }] } / { embeddings: [...] }.
export function vectorsFrom(answer) {
  if (Array.isArray(answer) && (answer.length === 0 || Array.isArray(answer[0]) || ArrayBuffer.isView(answer[0]))) return answer;
  if (Array.isArray(answer?.data)) return answer.data.map((d) => d.embedding);
  if (Array.isArray(answer?.embeddings)) return answer.embeddings;
  throw new Error("the embedding answer has no vectors in it");
}

/** The ctx.vectors(name) store over a feature's guarded database. */
export function vectorStore(db, name, { embed } = {}) {
  if (!db) throw new Error("ctx.vectors keeps its vectors in the feature's database: add \"database\": true to feature.json");
  if (!NAME_RE.test(String(name))) throw new Error("a vector collection's name is 1-64 characters of [A-Za-z0-9_.:-]");
  db.exec(`CREATE TABLE IF NOT EXISTS ${TABLE} (collection TEXT NOT NULL, id TEXT NOT NULL, dim INTEGER NOT NULL, vec BLOB NOT NULL, meta TEXT, PRIMARY KEY (collection, id)) WITHOUT ROWID`);
  const q = {
    put: db.prepare(`INSERT INTO ${TABLE} (collection, id, dim, vec, meta) VALUES (?, ?, ?, ?, ?) ON CONFLICT(collection, id) DO UPDATE SET dim = excluded.dim, vec = excluded.vec, meta = excluded.meta`),
    del: db.prepare(`DELETE FROM ${TABLE} WHERE collection = ? AND id = ?`),
    get: db.prepare(`SELECT dim, vec, meta FROM ${TABLE} WHERE collection = ? AND id = ?`),
    all: db.prepare(`SELECT id, dim, vec, meta FROM ${TABLE} WHERE collection = ?`),
    count: db.prepare(`SELECT count(*) AS n FROM ${TABLE} WHERE collection = ?`),
    clear: db.prepare(`DELETE FROM ${TABLE} WHERE collection = ?`),
  };
  const idOf = (id) => { const s = String(id ?? ""); if (!s || s.length > 512) throw new Error("a vector's id is 1-512 characters"); return s; };
  const metaOf = (m) => { if (m == null) return null; const s = JSON.stringify(m); if (s.length > MAX_META) throw new Error("a vector's meta is at most 16 KiB of JSON"); return s; };
  const embedder = () => { if (typeof embed !== "function") throw new Error("putText and searchText need embeddings: declare \"local_ai\", or pass { embed: async (texts) => vectors } to ctx.vectors"); return embed; };

  const store = {
    put(id, vector, meta) { const v = unit(vector); q.put.run(name, idOf(id), v.length, bytes(v), metaOf(meta)); return true; },
    // Many at once, in one transaction: [{ id, vector, meta }].
    putMany(items) {
      const list = Array.isArray(items) ? items : [];
      db.exec("SAVEPOINT morse_vectors");
      try { for (const it of list) store.put(it.id, it.vector, it.meta); db.exec("RELEASE morse_vectors"); }
      catch (e) { db.exec("ROLLBACK TO morse_vectors"); db.exec("RELEASE morse_vectors"); throw e; }
      return list.length;
    },
    get(id) { const r = q.get.get(name, idOf(id)); return r ? { id: String(id), vector: Array.from(floats(r.vec)), meta: r.meta == null ? null : JSON.parse(r.meta) } : null; },
    delete(id) { return Number(q.del.run(name, idOf(id)).changes) > 0; },
    count() { return Number(q.count.get(name).n); },
    clear() { return Number(q.clear.run(name).changes); },
    // The `limit` nearest by cosine similarity, best first. filter(meta, id) keeps only some.
    search(vector, { limit = 10, minScore = -1, filter = null } = {}) {
      const v = unit(vector), k = Math.max(1, Math.min(500, Number(limit) || 10));
      const top = [];
      for (const r of q.all.iterate(name)) {
        if (r.dim !== v.length) continue;
        const meta = r.meta == null ? null : r.meta;
        if (filter && !filter(meta == null ? null : JSON.parse(meta), r.id)) continue;
        const f = floats(r.vec);
        let s = 0;
        for (let i = 0; i < f.length; i++) s += f[i] * v[i];
        if (s < minScore || (top.length === k && s <= top[k - 1].score)) continue;
        let at = top.length;
        while (at > 0 && top[at - 1].score < s) at--;
        top.splice(at, 0, { id: r.id, score: s, meta });
        if (top.length > k) top.pop();
      }
      return top.map((t) => ({ id: t.id, score: Math.round(t.score * 1e6) / 1e6, meta: t.meta == null ? null : JSON.parse(t.meta) }));
    },
    async putText(id, text, meta) {
      const [vec] = vectorsFrom(await embedder()([String(text)]));
      return store.put(id, vec, meta);
    },
    async searchText(query, opts) {
      const [vec] = vectorsFrom(await embedder()([String(query)]));
      return store.search(vec, opts);
    },
  };
  return Object.freeze(store);
}
