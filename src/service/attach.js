// One adapter attachment per running app and adapter, shared by everything in
// the daemon that needs it (each overlay session, the watcher), and detached
// when the last user lets go.
//
// Sharing matters for correctness, not just cost: an adapter's detach() leaves
// the app as it found it, which for the web adapter means clearing every Morse
// part in the page. Two attachments to the same page would undo each other's
// changes on detach. With one shared attachment, each user reverts only the
// handles it applied, and detach happens once, when nothing is left applied.

export function createAttachments({ comp, log = () => {} }) {
  const pool = new Map(); // key -> { promise, refs }

  const keyOf = (target, name) => `${target.id}\u0000${target.pid}\u0000${name}`;

  // Attach (or share) `name` for this target. Resolves { session, release }.
  // The caller has already probed; attach errors reject and are not cached.
  async function acquire(target, name) {
    const key = keyOf(target, name);
    let slot = pool.get(key);
    if (!slot) {
      const adapter = comp.adapters.get(name);
      if (!adapter) throw new Error(`Morse has no ${name} adapter`);
      slot = { refs: 0, promise: adapter.attach(target) };
      pool.set(key, slot);
      slot.promise.then(
        (s) => s.on?.("detached", () => { if (pool.get(key) === slot) pool.delete(key); }),
        () => { if (pool.get(key) === slot) pool.delete(key); },
      );
    }
    slot.refs++;
    let session;
    try { session = await slot.promise; } catch (e) { slot.refs--; throw e; }
    let released = false;
    return {
      session,
      async release() {
        if (released) return; released = true;
        if (--slot.refs > 0 || pool.get(key) !== slot) return;
        pool.delete(key);
        try { await session.detach?.(); } catch (e) { log("detach", name, e?.message || e); }
      },
    };
  }

  return {
    acquire,
    get size() { return pool.size; },
  };
}
