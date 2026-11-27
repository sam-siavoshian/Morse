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
// The pure half (layoutParts) is tested on its own: tests/app/parts.test.js.

export const PARTS_PAD = 12; // room around each part for its shadow, in DIPs

// Window bounds from the OS (X11/Windows: physical pixels; macOS: points) to
// Electron's DIPs.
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
// onClick({ id, key }) -> Promise<{ ok, error? }> (the service's ui.click).
export function createPartsLayer({ BrowserWindow, screen, preload, url, onClick, platform = process.platform, log = () => {} }) {
  const shown = new Map();   // overlay id -> payload
  const windows = new Map(); // window key -> { win, ready, parts:Set<id> }
  const keyOf = (p) => `${p.targetId || "?"}|${p.pid || "?"}`;

  function windowFor(key) {
    let w = windows.get(key);
    if (w && !w.win.isDestroyed()) return w;
    const win = new BrowserWindow({
      show: false, frame: false, transparent: true, backgroundColor: "#00000000",
      resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
      skipTaskbar: true, hasShadow: false, focusable: false, acceptFirstMouse: true,
      webPreferences: { preload, contextIsolation: true, sandbox: true, nodeIntegration: false, devTools: false, backgroundThrottling: false },
    });
    win.removeMenu?.();
    win.setAlwaysOnTop(true, "floating");
    win.setVisibleOnAllWorkspaces?.(true);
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
    // The page's drawn rectangles (CSS px, relative to the window): the shape
    // becomes exactly those, plus room for their shadow.
    shape(sender, { rects } = {}) {
      const w = [...windows.values()].find((x) => !x.win.isDestroyed() && x.win.webContents === sender);
      if (!w || !Array.isArray(rects) || platform === "darwin" || typeof w.win.setShape !== "function") return;
      const shape = shapeFrom(rects, w.win.getBounds());
      if (shape.length) w.win.setShape(shape);
    },
    isPartsWindow: (sender) => [...windows.values()].some((x) => !x.win.isDestroyed() && x.win.webContents === sender),
    windows: () => [...windows.values()].map((x) => x.win),
    destroy() { for (const { win } of windows.values()) if (!win.isDestroyed()) win.destroy(); windows.clear(); shown.clear(); },
  };
}
