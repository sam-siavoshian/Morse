// The parts layer: Morse's own windows that draw a mod's overlay parts (the
// buttons and panels the ui adapter declares, src/adapters/ui/overlay.js) over
// another app's window, and send the person's clicks back to the service.
//
// One parts window per app window (target id + pid). It covers the smallest
// rectangle that holds that app's parts, never the whole app, and is shaped to
// the parts themselves (setShape: X11's shape extension, Windows' window
// region), so everywhere between and around them the app keeps its clicks.
// Once drawn, the page reports where its parts actually are (a bar is often
// narrower than the room it was given) and the shape tightens to those.
// It never takes the keyboard (focusable: false): the app stays the active
// window, and Morse's ui adapter keeps acting on it. It follows the app's
// window (the adapter re-sends the bounds when it moves) and hides while the
// app is minimised, closed, or behind another app's window.
//
// The person can drag a part by its own surface (not its buttons): the page
// says when a press starts and ends (parts:drag), and the move itself comes
// from the OS pointer, read here, never from the page. The part follows the
// pointer, stays inside the app's window, and when it lets go the new spot
// goes to the service (ui.adjust), which keeps it in the change or the saved
// feature. A countdown's new length goes the same way (parts:set). The pointer
// comes from the host, so each step of a drag waits for it, one at a time.
//
// The pure half (layoutParts) is tested on its own: tests/app/parts.test.js.

import { shiftRegion } from "../src/adapters/ui/overlay.js";

export const PARTS_PAD = 12; // room around each part for its shadow, in DIPs
export const DRAG_SLOP = 3;  // DIPs the pointer moves before a press is a drag
export const DRAG_MAX_MS = 60_000; // a drag the page never ended stops by itself

// A pointer move in DIPs to the units the OS reports window bounds in.
export function toScreenDelta(screen, from, d, platform = process.platform) {
  if (platform === "win32" && screen?.dipToScreenPoint) {
    const a = screen.dipToScreenPoint(from), b = screen.dipToScreenPoint({ x: from.x + d.x, y: from.y + d.y });
    return { x: b.x - a.x, y: b.y - a.y };
  }
  if (platform !== "linux") return d;
  const f = screen?.getDisplayNearestPoint?.(from)?.scaleFactor || 1;
  return { x: d.x * f, y: d.y * f };
}

// Window bounds from the OS (X11/Windows: physical pixels; macOS: points) to
// the DIPs windows are placed in.
export function toDip(screen, r, platform = process.platform) {
  if (!r) return null;
  if (platform === "win32" && screen?.screenToDipRect) return screen.screenToDipRect(null, r);
  if (platform !== "linux") return r;
  const scale = (screen?.getAllDisplays?.() || []).find((d) => {
    const f = d.scaleFactor || 1, b = d.bounds;
    return r.x >= b.x * f && r.x < (b.x + b.width) * f && r.y >= b.y * f && r.y < (b.y + b.height) * f;
  })?.scaleFactor || 1;
  return scale === 1 ? r : { x: r.x / scale, y: r.y / scale, width: r.width / scale, height: r.height / scale };
}

// payloads: the ui.overlay notifications of one app window still shown.
// -> null (nothing to draw now) | { bounds, shape:[rect], parts:[{ id, overlay, rect }] }
// with bounds in screen DIPs, and shape and each rect relative to bounds.
export function layoutParts(payloads, { dip = (r) => r, pad = PARTS_PAD } = {}) {
  const live = payloads.filter((p) => p && p.visible !== false && p.region && p.bounds && p.frontmost !== false)
    .map((p) => ({ p, r: dip(p.region) }))
    .filter(({ r }) => r && r.width > 0 && r.height > 0);
  if (!live.length) return null;
  const x0 = Math.floor(Math.min(...live.map(({ r }) => r.x)) - pad);
  const y0 = Math.floor(Math.min(...live.map(({ r }) => r.y)) - pad);
  const x1 = Math.ceil(Math.max(...live.map(({ r }) => r.x + r.width)) + pad);
  const y1 = Math.ceil(Math.max(...live.map(({ r }) => r.y + r.height)) + pad);
  const rel = (r) => ({ x: Math.round(r.x - x0), y: Math.round(r.y - y0), width: Math.round(r.width), height: Math.round(r.height) });
  const parts = live.map(({ p, r }) => ({ id: p.id, overlay: p.overlay, rect: rel(r) }));
  const shape = parts.map(({ rect }) => ({ x: Math.max(0, rect.x - pad), y: Math.max(0, rect.y - pad), width: rect.width + pad * 2, height: rect.height + pad * 2 }));
  return { bounds: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 }, shape, parts };
}

// Drawn rectangles reported by the page -> a window shape: whole pixels, each
// grown by `pad` for its shadow, kept inside the window; nonsense dropped.
export function shapeFrom(rects, bounds, pad = PARTS_PAD) {
  const ok = (v) => Number.isFinite(v);
  return (Array.isArray(rects) ? rects : []).slice(0, 32)
    .filter((r) => r && ok(r.x) && ok(r.y) && ok(r.width) && ok(r.height) && r.width > 0 && r.height > 0)
    .map((r) => {
      const x = Math.max(0, Math.floor(r.x - pad)), y = Math.max(0, Math.floor(r.y - pad));
      return { x, y, width: Math.min(bounds.width - x, Math.ceil(r.width + pad * 2)), height: Math.min(bounds.height - y, Math.ceil(r.height + pad * 2)) };
    })
    .filter((r) => r.width > 0 && r.height > 0);
}

// The layer itself. electron: { BrowserWindow, screen }; url: the parts page;
// onClick({ id, key }) -> Promise<{ ok, error? }> (the service's ui.click);
// onAdjust({ id, offset? , timer? }) -> Promise (the service's ui.adjust);
// cursor() -> { x, y } or a promise of it: the OS pointer in DIPs; every(fn, ms) -> stop.
export function createPartsLayer({
  BrowserWindow, screen, url, onClick, onAdjust = async () => {}, onBridge = async () => ({ ok: false, error: "no bridge" }), platform = process.platform, log = () => {},
  cursor = () => screen.getCursorScreenPoint(), every = (fn, ms) => { const t = setInterval(fn, ms); return () => clearInterval(t); }, now = () => Date.now(),
}) {
  const shown = new Map();   // overlay id -> payload
  const windows = new Map(); // window key -> { win, ready, parts:Set<id> }
  let drag = null;           // { id, sender, started, from, offset, moved, busy, stop, until }
  const owner = (sender, id) => {
    const w = [...windows.values()].find((x) => !x.win.isDestroyed() && x.win.webContents === sender);
    return w && typeof id === "string" && w.ids.has(id) ? w : null;
  };

  // The interval's step: one at a time; a drag past its time, or whose part
  // went away, stops without saving.
  function tick(d) {
    if (drag !== d) return;
    if (now() > d.until || !shown.has(d.id)) return finish(false);
    if (!d.busy) d.busy = follow(d, cursor()).finally(() => { d.busy = null; });
    return d.busy;
  }

  // One step of a drag: the part where the pointer is (`reading`, asked for
  // when the step began), inside the window.
  async function follow(d, reading) {
    let start, at;
    try { [start, at] = await Promise.all([d.started, reading]); }
    catch (e) { log("part drag", e?.message || e); return; }
    if (drag !== d) return;
    const dip = { x: at.x - start.x, y: at.y - start.y };
    if (!d.moved && Math.hypot(dip.x, dip.y) < DRAG_SLOP) return;
    d.moved = true;
    const { region, bounds } = d.from;
    const to = shiftRegion(region, bounds, toScreenDelta(screen, start, dip, platform));
    d.offset = { x: d.base.x + (to.x - region.x), y: d.base.y + (to.y - region.y) };
    const p = { ...d.from, region: to, overlay: { ...d.from.overlay, offset: d.offset } };
    shown.set(d.id, p);
    redraw(keyOf(p));
  }

  function finish(save = true) {
    const d = drag;
    if (!d) return;
    drag = null;
    d.stop();
    if (!save || !d.moved) return;
    Promise.resolve().then(() => onAdjust({ id: d.id, offset: d.offset }))
      .then(() => log("part moved", d.id), (e) => log("part move", d.id, e?.message || e));
  }
  const keyOf = (p) => (p.windowId != null ? `${p.targetId || "?"}|${p.pid || "?"}|${p.windowId}` : `${p.targetId || "?"}|${p.pid || "?"}`);

  function windowFor(key) {
    let w = windows.get(key);
    if (w && !w.win.isDestroyed()) return w;
    const win = new BrowserWindow({
      show: false, frame: false, transparent: true, backgroundColor: "#00000000",
      resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
      skipTaskbar: true, hasShadow: false, focusable: false, acceptFirstMouse: true,
      listensOn: "parts:ready", // the parts wait until the page can draw them (host/electron.js)
    });
    win.setAlwaysOnTop(true, platform === "linux" ? "floating" : "screen-saver");
    win.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true });
    win.on("blur", () => { try { win.setFocusable?.(false); } catch {} });
    w = { win, ready: false, pending: null, ids: new Set() };
    windows.set(key, w);
    win.webContents.once("did-finish-load", () => { w.ready = true; if (w.pending) send(w, w.pending); });
    win.on("closed", () => windows.delete(key));
    win.loadURL(url);
    return w;
  }

  function send(w, layout) {
    if (!w.ready) { w.pending = layout; return; }
    w.win.webContents.send("morse:parts", { parts: layout.parts });
  }

  function redraw(key) {
    const mine = [...shown.values()].filter((p) => keyOf(p) === key);
    const layout = layoutParts(mine, { dip: (r) => toDip(screen, r, platform) });
    const w = windows.get(key);
    if (!layout) {
      if (w && !w.win.isDestroyed()) { w.ids.clear(); w.win.hide(); if (!mine.length) w.win.destroy(); }
      return;
    }
    const rec = windowFor(key);
    rec.ids = new Set(layout.parts.map((p) => p.id));
    rec.win.setBounds(layout.bounds);
    // Clicks between and around the parts go to the app underneath.
    if (platform !== "darwin" && typeof rec.win.setShape === "function") rec.win.setShape(layout.shape);
    send(rec, layout);
    if (!rec.win.isVisible()) rec.win.showInactive();
  }

  return {
    // One ui.overlay notification: draw, move or remove that part.
    update(payload) {
      if (!payload?.id) return;
      const prev = shown.get(payload.id);
      if (payload.visible === false) shown.delete(payload.id);
      else shown.set(payload.id, payload);
      const key = keyOf(payload.visible === false && prev ? prev : payload);
      redraw(key);
      if (prev && keyOf(prev) !== key) redraw(keyOf(prev));
    },
    // "Show me": these parts pulse in the windows that draw them (ids no
    // window draws are skipped).
    pulse(ids) {
      const want = new Set((Array.isArray(ids) ? ids : []).filter((x) => typeof x === "string"));
      const byKey = new Map();
      for (const id of want) {
        const p = shown.get(id);
        if (!p) continue;
        const k = keyOf(p);
        byKey.set(k, [...(byKey.get(k) || []), id]);
      }
      for (const [k, list] of byKey) {
        const w = windows.get(k);
        if (w && !w.win.isDestroyed()) w.win.webContents.send("parts:pulse", { ids: list });
      }
    },
    // Everything the service has on screen, e.g. after (re)connecting.
    reset(payloads = []) {
      const keys = new Set([...shown.values()].map(keyOf));
      shown.clear();
      for (const p of payloads) if (p?.id && p.visible !== false) { shown.set(p.id, p); keys.add(keyOf(p)); }
      for (const k of keys) redraw(k);
    },
    // A click from a parts window: only for a part that window draws.
    async click(sender, { id, key } = {}) {
      const w = [...windows.values()].find((x) => !x.win.isDestroyed() && x.win.webContents === sender);
      if (!w || typeof id !== "string" || typeof key !== "string" || !w.ids.has(id) || key.length > 200) return;
      let result;
      try { result = await onClick({ id, key }); }
      catch (e) { result = { ok: false, error: e?.message || String(e) }; }
      log("part click", id, key, result?.ok ? "ok" : result?.error);
      if (!w.win.isDestroyed()) w.win.webContents.send("parts:result", { id, key, ok: !!result?.ok, ...(result?.error && { error: String(result.error).slice(0, 200) }) });
    },
    // The person pressed on a part's surface (start) or let go (end). Only for
    // a part that window draws; where it goes comes from the OS pointer.
    drag(sender, { id, phase } = {}) {
      if (phase === "end") {
        const d = drag;
        if (!d || d.sender !== sender || d.id !== id) return;
        // Where the pointer is now is where it was let go: once any step under way is done.
        const last = Promise.resolve(cursor());
        last.catch(() => {}); // a failed read: the part stays where the last step put it
        Promise.resolve(d.busy).then(() => (drag === d ? follow(d, last) : undefined))
          .then(() => { if (drag === d) finish(true); }, (e) => { log("part drag", e?.message || e); if (drag === d) finish(false); });
        return;
      }
      if (phase !== "start" || !owner(sender, id)) return;
      const from = shown.get(id);
      if (!from?.region || !from.bounds) return;
      finish(true);
      const o = from.overlay?.offset;
      const base = o && Number.isFinite(o.x) && Number.isFinite(o.y) ? { x: o.x, y: o.y } : { x: 0, y: 0 };
      const d = { id, sender, started: Promise.resolve(cursor()), from, base, offset: base, moved: false, busy: null, until: now() + DRAG_MAX_MS, stop: () => {} };
      d.started.catch((e) => { log("part drag", e?.message || e); if (drag === d) finish(false); });
      drag = d;
      d.stop = every(() => tick(d), 16);
    },
    // A countdown's new length, set by the person on screen.
    async set(sender, { id, key, seconds } = {}) {
      if (!owner(sender, id) || typeof key !== "string" || !key || key.length > 200 || !Number.isInteger(seconds) || seconds < 1 || seconds > 86400) return;
      try { await onAdjust({ id, timer: { key, seconds } }); log("part set", id, key, seconds); }
      catch (e) { log("part set", id, e?.message || e); }
    },
    // The page's drawn rectangles (CSS px, relative to the window): the shape
    // becomes exactly those, plus room for their shadow.
    shape(sender, { rects } = {}) {
      const w = [...windows.values()].find((x) => !x.win.isDestroyed() && x.win.webContents === sender);
      if (!w || !Array.isArray(rects) || platform === "darwin" || typeof w.win.setShape !== "function") return;
      const shape = shapeFrom(rects, w.win.getBounds());
      if (shape.length) w.win.setShape(shape);
    },
    // Opt-in keyboard focus for interactive web overlays (inputs, search bars,
    // command palettes): stays non-focusable until requested and drops back on blur.
    focus(sender, { id, on } = {}) {
      const w = owner(sender, id) || [...windows.values()].find((x) => !x.win.isDestroyed() && x.win.webContents === sender);
      if (!w) return;
      try {
        w.win.setFocusable?.(!!on);
        if (on) w.win.focus?.();
        else w.win.blur?.();
      } catch {}
    },
    // Interactive web overlay bridge call -> service ui.bridge.
    async bridge(sender, { id, req } = {}) {
      if (!owner(sender, id)) return { ok: false, error: "overlay not owned by this window" };
      try { return await onBridge({ id, req: req && typeof req === "object" ? req : {} }); }
      catch (e) { return { ok: false, error: e?.message || String(e) }; }
    },
    isPartsWindow: (sender) => [...windows.values()].some((x) => !x.win.isDestroyed() && x.win.webContents === sender),
    windows: () => [...windows.values()].map((x) => x.win),
    destroy() { finish(false); for (const { win } of windows.values()) if (!win.isDestroyed()) win.destroy(); windows.clear(); shown.clear(); },
    get dragging() { return drag ? drag.id : null; },
  };
}
