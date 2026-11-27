// The store in memory: for tests and the local server. Same interface and
// same meaning as store/dynamo.js, which runs in AWS.
//
// A store holds items by key. An item is a flat object of numbers, strings
// and Buffers. `ttl` (epoch seconds) is when it may be dropped.
//
//   get(key)                              -> item | null
//   add(key, deltas, { ttl?, cap? })      -> { ok, item }   atomic add to number fields;
//        cap { field, max }: only if the field is missing or field + delta <= max
//   put(key, item, { ttl?, when? })       -> true | false   replace, if `when` holds
//   del(key, { when? })                   -> true | false
//
// when (a condition on the item as stored now):
//   { absent: true }                no item
//   { field, lt: value }            item[field] < value (false when the field is missing)
//   { field, eq: value }            item[field] === value
//   { or: [when, ...] }
//
// Like DynamoDB, an item past its ttl may still be there; every limit that
// depends on time keeps its own time field (expiresAt, claimUntil) or puts the
// time window in the key.

export function holds(item, when) {
  if (!when) return true;
  if (when.or) return when.or.some((w) => holds(item, w));
  if (when.absent) return item == null;
  if (item == null || !(when.field in item)) return false;
  const v = item[when.field];
  if ("lt" in when) return v < when.lt;
  if ("eq" in when) return v === when.eq;
  throw new Error("Unknown condition.");
}

export function createMemoryStore({ now = () => Date.now() } = {}) {
  const items = new Map();
  // Dropped once well past their ttl, so a long-running local server doesn't grow.
  const live = (key) => {
    const it = items.get(key);
    if (it && Number.isFinite(it.ttl) && it.ttl * 1000 + 3_600_000 < now()) { items.delete(key); return null; }
    return it ?? null;
  };
  const copy = (it) => (it ? { ...it } : null);

  return {
    kind: "memory",
    async get(key) { return copy(live(key)); },

    async add(key, deltas, { ttl, cap } = {}) {
      const cur = live(key);
      if (cap) {
        const v = cur?.[cap.field];
        if (v != null && v + (deltas[cap.field] || 0) > cap.max) return { ok: false, item: copy(cur) };
      }
      const next = { ...(cur || {}) };
      for (const [k, d] of Object.entries(deltas)) next[k] = Math.round(((next[k] || 0) + d) * 1e6) / 1e6;
      if (ttl != null) next.ttl = ttl;
      items.set(key, next);
      return { ok: true, item: copy(next) };
    },

    async put(key, item, { ttl, when } = {}) {
      if (!holds(live(key), when)) return false;
      items.set(key, { ...item, ...(ttl != null ? { ttl } : {}) });
      return true;
    },

    async del(key, { when } = {}) {
      if (!holds(live(key), when)) return false;
      items.delete(key);
      return true;
    },

    get size() { return items.size; },
  };
}

export default createMemoryStore;
