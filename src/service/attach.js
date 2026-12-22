// One adapter attachment per running app and adapter, shared by everything in
// the daemon that needs it (each overlay session, the watcher), and detached
// when the last user lets go.
//
// Sharing matters for correctness, not just cost: an adapter's detach() leaves
// the app as it found it, which for the web adapter means clearing every Morse
// part in the page. Two attachments to the same page would undo each other's
// changes on detach. With one shared attachment, each user reverts only the
// handles it applied, and detach happens once, when nothing is left applied.

//
// The ui adapter's overlay parts are tracked here too, whoever applied them (a
// session's preview or the watcher's saved mod): every overlay event goes to
// onOverlay (the service broadcasts it as ui.overlay for the shell to draw),
// the ones on screen are listed by overlays(), and a click the shell reports
// is routed to the attachment that owns the overlay (click()), as is a move or
// a countdown's new length (adjust()).
export function createAttachments({ comp, log = () => {}, onOverlay = () => {}, onClick = () => {}, aside = null }) {
  const pool = new Map(); // key -> { promise, refs }
  const shown = new Map(); // overlay id -> { session, targetId, payload }

  function watchUi(session, target) {
    session.on?.("overlay", (payload) => {
      if (!payload?.id) return;
      if (payload.visible === false) shown.delete(payload.id);
      // `placed`: it has had a window to be drawn over, now or before.
      else shown.set(payload.id, { session, target, targetId: target.id, payload, placed: !!payload.region || shown.get(payload.id)?.placed === true });
      onOverlay({ targetId: target.id, pid: target.pid, ...payload });
    });
    session.on?.("click", (e) => onClick({ targetId: target.id, ...e }));
  }
  // A detached ui session's overlays are gone from the screen with it.
  function dropOverlays(session, target) {
    for (const [id, o] of shown) if (o.session === session) { shown.delete(id); onOverlay({ targetId: target.id, pid: target.pid, id, visible: false }); }
  }

  const keyOf = (target, name) => `${target.id}\u0000${target.pid}\u0000${name}`;

  // Attach (or share) `name` for this target. Resolves { session, release }.
  // The caller has already probed; attach errors reject and are not cached.
  async function acquire(target, name) {
    const key = keyOf(target, name);
    let slot = pool.get(key);
    if (!slot) {
      const adapter = comp.adapters.get(name);
      if (!adapter) throw new Error(`Morse has no ${name} adapter`);
      slot = { refs: 0, promise: (name === "ui" || name === "os") && aside ? adapter.attach(target, { aside }) : adapter.attach(target) };
      pool.set(key, slot);
      slot.promise.then(
        (s) => {
          s.on?.("detached", () => { if (pool.get(key) === slot) pool.delete(key); if (name === "ui") dropOverlays(s, target); });
          if (name === "ui") watchUi(s, target);
        },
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

  // A click on an element of an overlay on screen: the owning ui session runs it.
  async function click(overlayId, key) {
    const o = shown.get(overlayId);
    if (!o) throw Object.assign(new Error("That overlay isn't shown any more"), { code: "gone" });
    return o.session.click(overlayId, key);
  }

  // The person moved a part on screen, or set a countdown's length: the owning ui session changes it.
  function adjust(overlayId, change) {
    const o = shown.get(overlayId);
    if (!o) throw Object.assign(new Error("That overlay isn't shown any more"), { code: "gone" });
    if (typeof o.session.adjust !== "function") throw new Error("This part can't be moved");
    return o.session.adjust(overlayId, change);
  }

  // An interactive web overlay's bridge call (backend, ui.act, ui.tree, os.act, audio, event).
  async function bridge(overlayId, req) {
    const o = shown.get(overlayId);
    if (!o) throw Object.assign(new Error("That overlay isn't shown any more"), { code: "gone" });
    if (typeof o.session.callBridge !== "function") throw new Error("This overlay doesn't support bridge calls");
    return o.session.callBridge(overlayId, req, {
      osAct: async (part) => {
        const lease = await acquire(o.target, "os");
        try { return await lease.session.apply(part); }
        finally { await lease.release(); }
      },
      audioApply: async (part) => {
        const lease = await acquire(o.target, "audio");
        try { return await lease.session.apply(part); }
        finally { await lease.release(); }
      },
    });
  }

  // Has this overlay been on screen? false: its app's window was never found,
  // so it was never drawn. null: not an overlay shown now.
  const placed = (overlayId) => (shown.has(overlayId) ? shown.get(overlayId).placed : null);

  return {
    acquire,
    placed,
    click,
    adjust,
    bridge,
    overlays: () => [...shown.values()].map((o) => ({ targetId: o.targetId, ...o.payload })),
    get size() { return pool.size; },
  };
}
