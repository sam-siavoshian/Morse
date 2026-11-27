// Program-level actions through the web adapter's debugging channel: what a
// Chromium-family program does with its pages and windows as a whole, rather
// than what one page shows. Internal to the web adapter.
//
//   createProgram(ctx) -> { act(action) -> result, undo(handleId), undoAll(), live() }
//
// ctx (from the adapter session):
//   root            the browser-level CDP session
//   pages()         the pages known now ([{ id, url, ... }])
//   page(ref)       a page by id or URL glob, or throws
//   windowOf(id)    { windowId, bounds } | null
//   sessionFor(id)  a CDP session on that page
//   waitForPage(id) resolves when the adapter has seen that new page
//
// action.kind (each returns { ok, ..., handle?, revertible }):
//   open      { url, window?: <window id>|"new", background? }   undo closes it
//   close     { page }                         undo reopens its URL in its window
//   focus     { page }                         brings the tab and its window forward
//   navigate  { page, url }                    undo goes back to the URL it had
//   reload    { page }
//   move      { page, window: <window id>|"new" }  reopens the URL in that window
//             and closes the old tab (the page reloads: Chromium's channel has no
//             way to move a live tab); undo moves it back the same way
//   window    { window? | page?, bounds?: { left, top, width, height },
//               state?: "normal"|"minimized"|"maximized"|"fullscreen" }
//             undo restores the window's previous bounds and state
//   downloads { behavior: "allow"|"deny"|"default", path? }   where downloads go,
//             while Morse is connected; undo puts the program's own behaviour back
//   permission { origin, name, setting: "granted"|"denied"|"prompt" }
//             one site permission for a site the person says is theirs, from a
//             short list (no camera, microphone, protected media or storage
//             access); an override that lasts while Morse is connected; undo
//             removes it
//   badge     { text }                         the dock badge (macOS); undo clears
//
// Nothing here turns off a security feature, reads browsing data, or changes
// the program's saved settings: every action is a live action on what is open,
// or a session override the channel itself scopes to Morse's connection.

import { classify } from "./pages.js";

export const ACTIONS = ["open", "close", "focus", "navigate", "reload", "move", "window", "downloads", "permission", "badge"];

// Site permissions Morse may set for a site the person owns. Nothing that
// reaches the camera, the microphone, the screen, protected media (DRM),
// payment handlers, devices or cross-site storage.
export const PERMISSIONS = new Set([
  "notifications", "geolocation", "clipboard-read", "clipboard-write", "window-management",
  "local-fonts", "idle-detection", "screen-wake-lock", "background-sync", "persistent-storage", "midi",
]);
const STATES = new Set(["normal", "minimized", "maximized", "fullscreen"]);

const fail = msg => { throw Object.assign(new Error(msg), { refused: true }); };

function checkUrl(url) {
  if (typeof url !== "string" || !url.trim()) fail("needs a `url`");
  const u = url.trim();
  if (/^\s*javascript:/i.test(u)) fail("a javascript: URL is code, not a page; put code in a web part");
  if (!/^[a-z][a-z0-9+.-]*:/i.test(u)) fail(`"${u}" is not a full URL (include the scheme, e.g. https://)`);
  return u;
}

function checkOrigin(origin) {
  let u;
  try { u = new URL(String(origin)); } catch { fail("`origin` must be a site's origin, like https://example.com"); }
  if (!/^https?:$/.test(u.protocol) || u.hostname.includes("*")) fail("`origin` must be one http(s) site, no wildcards");
  return u.origin;
}

export function createProgram(ctx) {
  const { root } = ctx;
  const done = new Map(); // handle id -> { kind, undo }
  let seq = 0;
  const overrides = new Map(); // handle id -> { origin, name, setting }

  const record = (kind, undo, extra = {}) => {
    const id = `program-${++seq}-${Date.now().toString(36)}`;
    done.set(id, { kind, undo });
    return { handle: { adapter: "web", program: true, id }, revertible: true, ...extra };
  };

  async function open(url, win, background = false) {
    const params = { url, background: !!background };
    if (win === "new") params.newWindow = true;
    else if (Number.isInteger(win)) {
      // New tabs open in the program's last active window: make it that one.
      const inWin = [];
      for (const p of ctx.pages()) if ((await ctx.windowOf(p.id))?.windowId === win) inWin.push(p);
      if (!inWin.length) fail(`no window ${win} with a page in it`);
      await root.send("Target.activateTarget", { targetId: inWin[0].id }).catch(() => {});
    }
    // Blank first: the channel attaches a page opened with a URL only after its
    // document exists, so parts scoped to new pages would miss its start.
    // A blank page is paused before anything runs; once Morse has set it up,
    // it goes to the address.
    const r = await root.send("Target.createTarget", { ...params, url: "about:blank" }).catch(e => fail(`the program didn't open a page: ${e.message}`));
    await ctx.waitForPage(r.targetId);
    if (url !== "about:blank") {
      const s = await ctx.sessionFor(r.targetId);
      const nav = await s.send("Page.navigate", { url }).catch(e => ({ errorText: e.message }));
      if (nav?.errorText && !/ERR_ABORTED/.test(nav.errorText)) fail(`the page didn't load ${url}: ${nav.errorText}`);
    }
    const w = await ctx.windowOf(r.targetId);
    return { id: r.targetId, window: w?.windowId ?? null };
  }

  // Closed means gone from the program's targets, not just asked: a busy
  // program (an internal page mid-load, a slow CI machine) can leave the page
  // open after the first request. Ask again once, then report the truth.
  async function close(id) {
    const gone = async () => !((await root.send("Target.getTargets").catch(() => null))?.targetInfos || []).some(t => t.targetId === id);
    for (let attempt = 0; attempt < 2; attempt++) {
      await root.send("Target.closeTarget", { targetId: id }).catch(() => {});
      for (let i = 0; i < 30; i++) {
        if (await gone()) return true;
        await new Promise(r => setTimeout(r, 100));
      }
    }
    return gone();
  }

  async function bounds(windowId) {
    return (await root.send("Browser.getWindowBounds", { windowId }).catch(e => fail(`can't read window ${windowId}: ${e.message}`))).bounds;
  }
  async function setBounds(windowId, b) {
    const cur = await bounds(windowId);
    const { windowState, ...rect } = b;
    const hasRect = Object.keys(rect).length > 0;
    if (hasRect && cur.windowState !== "normal") await root.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
    if (hasRect) await root.send("Browser.setWindowBounds", { windowId, bounds: { ...rect, windowState: "normal" } });
    if (windowState && (windowState !== "normal" || !hasRect)) await root.send("Browser.setWindowBounds", { windowId, bounds: { windowState } });
  }

  async function reapplyOverrides() {
    await root.send("Browser.resetPermissions", {}).catch(() => {});
    for (const o of overrides.values()) {
      await root.send("Browser.setPermission", { permission: { name: o.name }, setting: o.setting, origin: o.origin }).catch(() => {});
    }
  }

  const handlers = {
    async open(a) {
      const url = checkUrl(a.url);
      const win = a.window === "new" ? "new" : Number.isInteger(a.window) ? a.window : null;
      const p = await open(url, win, a.background);
      return record("open", () => close(p.id), { ok: true, page: p.id, window: p.window });
    },

    async close(a) {
      const page = ctx.page(a.page);
      const w = await ctx.windowOf(page.id);
      const url = page.url;
      if (!(await close(page.id))) fail("the program didn't close that page");
      return record("close", async () => { await open(url, w?.windowId ?? null); return true; },
        { ok: true, closed: page.id, note: "Undo reopens the same address in the same window; the page's history and unsaved input are not restored." });
    },

    async focus(a) {
      const page = ctx.page(a.page);
      await root.send("Target.activateTarget", { targetId: page.id }).catch(e => fail(`the program didn't focus it: ${e.message}`));
      const w = await ctx.windowOf(page.id);
      if (w && w.bounds?.windowState === "minimized") await root.send("Browser.setWindowBounds", { windowId: w.windowId, bounds: { windowState: "normal" } }).catch(() => {});
      return { ok: true, page: page.id, revertible: false };
    },

    async navigate(a) {
      const page = ctx.page(a.page);
      const url = checkUrl(a.url);
      const before = page.url;
      const s = await ctx.sessionFor(page.id);
      const r = await s.send("Page.navigate", { url });
      if (r?.errorText) fail(`navigation failed: ${r.errorText}`);
      return record("navigate", async () => { const s2 = await ctx.sessionFor(page.id); await s2.send("Page.navigate", { url: before }); return true; }, { ok: true, page: page.id, from: before, to: url });
    },

    async reload(a) {
      const page = ctx.page(a.page);
      await (await ctx.sessionFor(page.id)).send("Page.reload", {});
      return { ok: true, page: page.id, revertible: false };
    },

    async move(a) {
      const page = ctx.page(a.page);
      const dest = a.window === "new" ? "new" : Number.isInteger(a.window) ? a.window : fail("`window` must be a window id or \"new\"");
      const from = await ctx.windowOf(page.id);
      if (from && from.windowId === dest) return { ok: true, page: page.id, window: dest, revertible: false, note: "already in that window" };
      const url = page.url;
      const moved = await open(url, dest);
      await close(page.id);
      let current = moved.id;
      return record("move", async () => {
        if (!ctx.pages().some(p => p.id === current)) return true; // closed since; nothing to move back
        const back = await open(url, from?.windowId ?? null);
        await close(current);
        current = back.id;
        return true;
      }, { ok: true, page: moved.id, window: moved.window, was: page.id,
        note: "The tab was reopened in that window at the same address (its id changed); Chromium's channel can't carry a live tab across windows, so the page reloaded." });
    },

    async window(a) {
      let windowId = Number.isInteger(a.window) ? a.window : null;
      if (windowId == null) {
        const page = ctx.page(a.page);
        windowId = (await ctx.windowOf(page.id))?.windowId ?? fail("this program doesn't report windows for its pages");
      }
      const next = {};
      for (const k of ["left", "top", "width", "height"]) if (a.bounds && Number.isInteger(a.bounds[k])) next[k] = a.bounds[k];
      if (a.state != null) { if (!STATES.has(a.state)) fail(`state must be one of ${[...STATES].join(", ")}`); next.windowState = a.state; }
      if (!Object.keys(next).length) fail("give `bounds` and/or `state`");
      const before = await bounds(windowId);
      await setBounds(windowId, next);
      return record("window", async () => { await setBounds(windowId, before); return true; }, { ok: true, window: windowId, bounds: await bounds(windowId), before });
    },

    async downloads(a) {
      const behavior = a.behavior || (a.path ? "allow" : null);
      if (!["allow", "deny", "default"].includes(behavior)) fail("behavior must be allow, deny or default");
      if (behavior === "allow" && (typeof a.path !== "string" || !/^(\/|[A-Za-z]:[\\/])/.test(a.path))) fail("`path` must be an absolute folder");
      await root.send("Browser.setDownloadBehavior", { behavior, ...(behavior === "allow" && { downloadPath: a.path }) })
        .catch(e => fail(`the program didn't take it: ${e.message}`));
      return record("downloads", async () => { await root.send("Browser.setDownloadBehavior", { behavior: "default" }); return true; },
        { ok: true, behavior, ...(a.path && { path: a.path }), note: "Lasts while Morse is connected to the program; undo or detach puts its own download behaviour back." });
    },

    async permission(a) {
      const origin = checkOrigin(a.origin);
      const name = String(a.name || "");
      if (!PERMISSIONS.has(name)) fail(`Morse sets only these site permissions: ${[...PERMISSIONS].join(", ")}`);
      const setting = a.setting || "granted";
      if (!["granted", "denied", "prompt"].includes(setting)) fail("setting must be granted, denied or prompt");
      await root.send("Browser.setPermission", { permission: { name }, setting, origin }).catch(e => fail(`the program didn't take it: ${e.message}`));
      const res = record("permission", async () => { overrides.delete(res.handle.id); await reapplyOverrides(); return true; },
        { ok: true, origin, name, setting, note: "An override for while Morse is connected; it doesn't change the program's saved site settings." });
      overrides.set(res.handle.id, { origin, name, setting });
      return res;
    },

    async badge(a) {
      const text = String(a.text ?? "").slice(0, 8);
      await root.send("Browser.setDockTile", { badgeLabel: text }).catch(e => fail(`the program has no badge to set: ${e.message}`));
      return record("badge", async () => { await root.send("Browser.setDockTile", { badgeLabel: "" }).catch(() => {}); return true; }, { ok: true, text });
    },
  };

  // Runtime primitives for a SAVED feature's own code, through the program
  // bridge (program-bridge.js). Unlike the handlers above (the agent's
  // web_open / web_program actions, which record an undo so the session can
  // reverse them), these are the FEATURE acting at runtime: like a backend
  // call, nothing here is added to the mod's revert set. A feature sees only
  // id/title/url/windowId of the program's own pages — never page content,
  // cookies or other sites' data — and opens/closes/focuses through the same
  // channel the agent's actions use. Ownership of a closed tab is enforced by
  // the caller (program-bridge.js tracks which tabs each grant opened).
  const feature = {
    // Writable top-level pages, as id/title/url/windowId. Pages Morse never
    // touches — passwords, payment pages (access "none"), the program's own
    // security settings (access "read"), DevTools, extension pages — are left
    // out, so a feature cannot even learn they are open.
    async listTabs() {
      const out = [];
      for (const info of ctx.pages()) {
        if (info.type !== "page" && info.type !== "webview") continue;
        const c = classify(info);
        if (c.access !== "write" || c.kind === "extension") continue;
        const w = await ctx.windowOf(info.id);
        out.push({ id: info.id, title: info.title || "", url: info.url || "", windowId: w?.windowId ?? null });
      }
      return out;
    },
    async openTab(url) {
      const u = checkUrl(url);
      const p = await open(u, null, false);
      return { id: p.id, windowId: p.window, url: u };
    },
    async closeTab(id) {
      if (!id) return false;
      return close(String(id));
    },
    async focusTab(id) {
      if (!id || !ctx.pages().some(p => p.id === String(id))) return false;
      await root.send("Target.activateTarget", { targetId: String(id) });
      const w = await ctx.windowOf(String(id));
      if (w && w.bounds?.windowState === "minimized") await root.send("Browser.setWindowBounds", { windowId: w.windowId, bounds: { windowState: "normal" } }).catch(() => {});
      return true;
    },
  };

  return {
    feature,
    async act(action = {}) {
      const kind = action?.kind;
      if (kind === "undo") return { ok: await this.undo(action.handle?.id || action.handle) };
      if (!Object.hasOwn(handlers, kind)) fail(`unknown program action: ${kind}. One of: ${ACTIONS.join(", ")}`);
      return handlers[kind](action);
    },
    // true when undone (or already gone), false when it could not be.
    async undo(id) {
      const d = done.get(id);
      if (!d) return true;
      done.delete(id);
      try { return (await d.undo()) !== false; } catch { return false; }
    },
    async undoAll() {
      for (const id of [...done.keys()].reverse()) await this.undo(id);
    },
    live() { return [...done.entries()].map(([id, d]) => ({ id, kind: d.kind })); },
  };
}

