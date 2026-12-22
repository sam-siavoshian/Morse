import test from "node:test";
import assert from "node:assert/strict";
import { validateOverlayPart, normaliseOverlay, isWebOverlay } from "../../src/adapters/ui/overlay.js";
import uiAdapter from "../../src/adapters/ui/index.js";
import osAdapter from "../../src/adapters/os/index.js";
import { createPartsLayer } from "../../app/parts.js";

test("web overlay parts validate, normalise, and preserve interactive flag", () => {
  const part = {
    kind: "ui",
    overlay: {
      mode: "web",
      title: "Quick Palette",
      anchor: "top-right",
      width: 320,
      height: 220,
      interactive: true,
      html: "<input id='q' />",
      css: "#q { width: 100%; }",
      js: "document.getElementById('q').focus();",
    },
  };
  assert.equal(validateOverlayPart(part).ok, true);
  assert.equal(isWebOverlay(part.overlay), true);
  const norm = normaliseOverlay(part.overlay);
  assert.equal(norm.mode, "web");
  assert.equal(norm.interactive, true);
  assert.deepEqual(norm.elements, []);

  assert.equal(validateOverlayPart({ kind: "ui", overlay: { mode: "web" } }).ok, false);
});

test("ui session grantBackend + callBridge proxies backend, ui.act, os.act, and emits overlay-event", async () => {
  const requests = [];
  const fakeFetch = async (url, init) => {
    requests.push({ url, init });
    return { ok: true, status: 200, text: async () => JSON.stringify({ items: [1, 2] }) };
  };
  const session = await uiAdapter.attach(
    { id: "com.apple.Notes", name: "Notes", pid: 100, platform: "darwin" },
    {
      platform: "darwin",
      fetchImpl: fakeFetch,
      run: async () => JSON.stringify({ x: 0, y: 0, w: 800, h: 600 }),
    },
  );
  const { handle } = await session.apply({
    kind: "ui",
    overlay: { mode: "web", html: "<div>hi</div>", interactive: true },
  });
  // The Backend's root, as src/mods/apply.js grants it (backend.ensureRunning's endpoint).
  const release = session.grantBackend("search", { url: "http://127.0.0.1:4321", token: "secret-tok" });

  const res = await session.callBridge(handle.id, {
    op: "backend",
    feature: "search",
    path: "/query",
    method: "POST",
    body: { q: "notes" },
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.json, { items: [1, 2] });
  assert.equal(requests[0].url, "http://127.0.0.1:4321/f/search/query");
  assert.equal(requests[0].init.headers.authorization, "Bearer secret-tok");

  const events = [];
  session.on("overlay-event", (e) => events.push(e));
  await session.callBridge(handle.id, { op: "event", name: "pick", data: { id: 9 } });
  assert.deepEqual(events, [{ id: handle.id, name: "pick", data: { id: 9 } }]);

  const osSeen = [];
  const osRes = await session.callBridge(handle.id, { op: "os.act", part: { kind: "os", surface: "scripting", verb: "run" } }, {
    osAct: async (part) => { osSeen.push(part); return { ok: true }; },
  });
  assert.equal(osRes.ok, true);
  assert.equal(osSeen.length, 1);

  release();
  await assert.rejects(() => session.callBridge(handle.id, { op: "backend", feature: "search", path: "/query" }), /not granted/);
  await session.detach();
});

// Real failure (Finder, 2.1.24): a search page Morse wrote called
// morse.os.act({ surface, verb, args }), as the guide shows it, and every
// search was refused because the part didn't also say kind: "os".
test("morse.os.act(part) in an added page runs without the part repeating its kind", async () => {
  const session = await uiAdapter.attach({ id: "com.apple.finder", name: "Finder", pid: 100, platform: "darwin" }, {
    platform: "darwin", run: async () => JSON.stringify({ x: 0, y: 0, w: 800, h: 600 }),
  });
  const { handle } = await session.apply({ kind: "ui", overlay: { mode: "web", interactive: true, html: "<form></form>" } });
  const os = await osAdapter.attach({ id: "com.apple.finder", name: "Finder", platform: "darwin" }, {
    platform: "darwin", run: async () => ({ ok: true, stdout: "a line\n" }),
  });
  const part = { surface: "scripting", verb: "run", args: { script: 'return "a line"' } };
  const r = await session.callBridge(handle.id, { op: "os.act", part }, { osAct: (p) => os.apply(p) });
  assert.equal(r.ok, true);
  assert.equal(r.output, "a line");
  // Still checked: a part that names no surface is refused, not run.
  await assert.rejects(() => session.callBridge(handle.id, { op: "os.act" }, { osAct: (p) => os.apply(p) }), /surface must be/);
  await os.detach();
  await session.detach();
});

// The token the bridge adds is the Backend's own: a path must never leave
// the feature's routes for the management API (/features, /keys) or another
// feature's data. Failing before featureUrl: "../keys" reached /keys with it.
test("ui callBridge keeps every backend call under its feature's routes, with only safe headers", async () => {
  const requests = [];
  const fakeFetch = async (url, init) => { requests.push({ url, init }); return { ok: true, status: 200, text: async () => "{}" }; };
  const session = await uiAdapter.attach({ id: "com.apple.Notes", name: "Notes", pid: 100, platform: "darwin" },
    { platform: "darwin", fetchImpl: fakeFetch, run: async () => JSON.stringify({ x: 0, y: 0, w: 800, h: 600 }) });
  const { handle } = await session.apply({ kind: "ui", overlay: { mode: "web", html: "<div>hi</div>" } });
  session.grantBackend("search", { url: "http://127.0.0.1:4321/", token: "secret-tok" });
  for (const bad of ["../keys", "/../features", "..%2fkeys", "%2e%2e/keys", "..\\keys", "http://evil.example/x", "javascript:alert(1)", "../other/data"]) {
    await assert.rejects(() => session.callBridge(handle.id, { op: "backend", feature: "search", path: bad }), /isn't allowed/, bad);
  }
  assert.equal(requests.length, 0, "nothing left the bridge");
  await session.callBridge(handle.id, { op: "backend", feature: "search", path: "/a/b?q=1", method: "post", body: "x",
    headers: { authorization: "Bearer forged", cookie: "c", host: "evil", "x-mine": "1", "content-type": "text/plain", accept: "text/plain" } });
  assert.equal(requests[0].url, "http://127.0.0.1:4321/f/search/a/b?q=1");
  assert.equal(requests[0].init.method, "POST");
  assert.deepEqual(requests[0].init.headers, { "x-mine": "1", "content-type": "text/plain", accept: "text/plain", authorization: "Bearer secret-tok" });
  await assert.rejects(() => session.callBridge(handle.id, { op: "backend", feature: "../keys", path: "/" }), /not granted/);
  await session.detach();
});

test("createPartsLayer supports opt-in focus, fullscreen visibility, and bridge calls", async () => {
  const wins = [];
  class FakeWin {
    constructor(opts) {
      this.opts = opts;
      this.focusable = opts.focusable;
      this.focused = false;
      this.destroyed = false;
      this.visible = false;
      this.bounds = { x: 0, y: 0, width: 100, height: 100 };
      this.events = {};
      this.wsArgs = null;
      this.aotArgs = null;
      this.webContents = {
        once: (ev, fn) => { if (ev === "did-finish-load") fn(); },
        send: () => {},
      };
      wins.push(this);
    }
    on(ev, fn) { this.events[ev] = fn; }
    setAlwaysOnTop(...a) { this.aotArgs = a; }
    setVisibleOnAllWorkspaces(...a) { this.wsArgs = a; }
    setBounds(b) { this.bounds = b; }
    getBounds() { return this.bounds; }
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    showInactive() { this.visible = true; }
    hide() { this.visible = false; }
    destroy() { this.destroyed = true; }
    loadURL() {}
    setFocusable(v) { this.focusable = v; }
    focus() { this.focused = true; }
    blur() { this.focused = false; }
  }

  const bridged = [];
  const layer = createPartsLayer({
    BrowserWindow: FakeWin,
    screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
    preload: "/tmp/p.cjs",
    url: "morse://parts",
    platform: "darwin",
    onClick: async () => ({ ok: true }),
    onBridge: async (p) => { bridged.push(p); return { ok: true, echoed: p.req.op }; },
  });

  layer.update({
    id: "ov-1",
    targetId: "com.apple.Notes",
    pid: 100,
    visible: true,
    overlay: { mode: "web", html: "<input />", interactive: true, elements: [] },
    bounds: { x: 0, y: 0, width: 800, height: 600 },
    region: { x: 400, y: 40, width: 320, height: 200 },
  });

  const w = wins[0];
  assert.deepEqual(w.aotArgs, [true, "screen-saver"]);
  assert.deepEqual(w.wsArgs, [true, { visibleOnFullScreen: true }]);
  assert.equal(w.focusable, false);

  layer.focus(w.webContents, { id: "ov-1", on: true });
  assert.equal(w.focusable, true);
  assert.equal(w.focused, true);

  w.events.blur();
  assert.equal(w.focusable, false);

  const res = await layer.bridge(w.webContents, { id: "ov-1", req: { op: "backend" } });
  assert.deepEqual(res, { ok: true, echoed: "backend" });
  assert.equal(bridged.length, 1);

  layer.destroy();
});
