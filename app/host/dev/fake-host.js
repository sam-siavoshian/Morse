// An in-process stand-in for the native host (docs/dev/native-host.md), for
// tests: it speaks the protocol as JSON lines through a transport that
// app/host/electron.js takes with useTransport(), records every request,
// answers them as the host would, keeps each window's state, and can send any
// event. Nothing here draws anything.
//
//   const host = createFakeHost();
//   useTransport(host.transport);          // before main.js or shots.js loads
//   await host.waitFor("win.create", (p) => p.page === "overlay");
//   host.emit("shortcut", { accelerator });
//   await host.invoke(winId, "keys:list");  // a page's invoke; resolves with the reply

// Pages that say when they listen (app/shell.js, app/parts.js: listensOn). What
// comes sooner is lost, even once they have loaded.
const LISTENS_ON = { overlay: "morse:ready", parts: "parts:ready" };

export function createFakeHost({
  hello = {}, displays = [{ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 25, width: 1440, height: 875 }, scaleFactor: 2, primary: true }],
  cursor = { x: 300, y: 300 }, answers = {}, pids = [],
} = {}) {
  const calls = [];              // { m, p } in the order the shell sent them
  const windows = new Map();     // id -> { page, url, query, bounds, visible, focused, destroyed, sent: [{ channel, payload }], mouse }
  const waiters = [];            // { test, resolve }
  const replies = new Map();     // reqId -> resolve, for the page invokes the test made
  let toShell = () => {}, closeShell = () => {}, nextReq = 1;
  // answers: tests may change it at any time (host.answers["shortcut.register"] = false).
  const host = { calls, windows, displays, cursor, answers, exited: null, written: [], drainNeeded: false };

  // The host's side of each method. `answers[m]` (a value or a function of the params) wins.
  const base = {
    "host.hello": () => ({ version: "2.0.0", platform: process.platform, arch: process.arch, isPackaged: false, resourcesPath: "/nowhere", userData: "/nowhere/userData", pid: 1, argv: ["Morse"], openedAtLogin: false, ...hello }),
    "screen.cursor": () => ({ ...host.cursor }),
    "screen.displays": () => host.displays,
    "win.create": (p) => {
      windows.set(p.id, { page: p.page, url: p.url, query: p.query, params: p, bounds: { x: p.x ?? 0, y: p.y ?? 0, width: p.width, height: p.height }, visible: !!p.show, focused: false, destroyed: false, sent: [], mouse: null });
      // The page loads and its bridge says it's ready; a page in LISTENS_ON then says it listens.
      if (!host.holdPages) setImmediate(() => host.loadPage(p.id));
      return null;
    },
    "win.setBounds": (p) => { const w = win(p.id); w.bounds = { x: p.x, y: p.y, width: p.width, height: p.height }; return null; },
    "win.getBounds": (p) => ({ ...win(p.id).bounds }),
    "win.show": (p) => { win(p.id).visible = true; focus(p.id); return null; },
    "win.showInactive": (p) => { win(p.id).visible = true; return null; },
    "win.hide": (p) => { const w = win(p.id); w.visible = false; if (w.focused) { w.focused = false; winEvent(p.id, "blur"); } return null; },
    "win.focus": (p) => { if (win(p.id).focusable !== false) focus(p.id); return null; },
    "win.blur": (p) => { const w = win(p.id); if (w.focused) { w.focused = false; winEvent(p.id, "blur"); } return null; },
    "win.destroy": (p) => { win(p.id).destroyed = true; return null; },
    "win.state": (p) => { const w = win(p.id); return { visible: w.visible, focused: w.focused, destroyed: w.destroyed }; },
    "win.setIgnoreMouseEvents": (p) => { win(p.id).mouse = { ignore: p.ignore, forward: p.forward }; return null; },
    // As on macOS: a panel made unfocusable gives the keyboard back to the app in front.
    "win.setFocusable": (p) => { const w = win(p.id); w.focusable = p.focusable; if (!p.focusable && w.focused) { w.focused = false; winEvent(p.id, "blur"); } return null; },
    "win.setShape": (p) => { win(p.id).shape = p.rects; return null; },
    // As the host: a page that isn't there yet gets nothing.
    "win.send": (p) => { if (win(p.id).listens) win(p.id).sent.push({ channel: p.channel, payload: p.payload }); return null; },
    "ipc.reply": (p) => { replies.get(p.reqId)?.(p); replies.delete(p.reqId); return null; },
    "tray.create": () => null, "tray.setMenu": () => null, "tray.popUp": () => null,
    "shortcut.register": () => true, "shortcut.unregister": () => null, "shortcut.unregisterAll": () => null,
    "clipboard.writeText": () => null,
    "notify.show": () => null,
    "app.fileIcon": () => null,
    "app.setLoginItem": () => null,
    "app.getLoginItem": () => ({ openAtLogin: false, wasOpenedAtLogin: false }),
    "app.openExternal": () => null,
    "app.pids": () => pids,
    "perm.accessibility": () => ({ trusted: true }),
    // No app in front that the host can name (as on Linux): tests set answers["app.frontmost"].
    "app.frontmost": () => null,
    "app.activate": () => ({ activated: true }),
    "app.quit": () => { setImmediate(() => host.close()); return null; },
    "update.check": () => ({ available: false }),
    "update.download": () => null,
    "update.install": () => null,
  };

  function win(id) {
    const w = windows.get(id);
    if (!w) throw new Error(`no window ${id}`);
    return w;
  }
  function focus(id) {
    for (const [other, w] of windows) if (other !== id && w.focused) { w.focused = false; winEvent(other, "blur"); }
    const w = win(id);
    if (!w.focused) { w.focused = true; winEvent(id, "focus"); }
  }
  function winEvent(id, type) { host.emit("win.event", { win: id, type }); }

  function onRequest(line) {
    const { id, m, p } = JSON.parse(line);
    calls.push({ m, p });
    for (const w of [...waiters]) if (w.test({ m, p })) { waiters.splice(waiters.indexOf(w), 1); w.resolve({ m, p }); }
    setImmediate(() => {
      try {
        const a = Object.hasOwn(host.answers, m) ? host.answers[m] : base[m];
        if (a === undefined) throw new Error(`unknown method ${m}`);
        const r = typeof a === "function" ? a(p) : a;
        Promise.resolve(r).then((value) => send({ id, r: value ?? null }), (e) => send({ id, e: e?.message || String(e) }));
      } catch (e) { send({ id, e: e?.message || String(e) }); }
    });
  }
  function send(msg) { if (host.exited === null) toShell(JSON.stringify(msg)); }

  host.transport = {
    start(onLine, onClose) { toShell = onLine; closeShell = onClose; },
    write(line) {
      host.written.push(line);
      for (const l of line.split("\n")) if (l) onRequest(l);
      return !host.drainNeeded;
    },
    onDrain(fn) { host.drain = () => { host.drainNeeded = false; fn(); }; },
    exit(code) { host.exited = code; },
  };

  // Pages load by themselves, unless the test holds them (host.holdPages = true) and loads them.
  host.loadPage = (id, { ready = true } = {}) => {
    const w = win(id);
    if (!LISTENS_ON[w.page]) w.listens = true;
    winEvent(id, "did-finish-load"); winEvent(id, "ready-to-show");
    if (LISTENS_ON[w.page] && ready) host.pageReady(id);
  };
  host.pageReady = (id) => { const w = win(id); w.listens = true; host.ipc(id, LISTENS_ON[w.page] || "morse:ready"); };

  // An event from the host.
  host.emit = (ev, p = {}) => send({ ev, p });
  // A page's window.morse.send / invoke from window `id`, as the host forwards it.
  host.ipc = (id, channel, payload) => host.emit("ipc", { win: id, channel, ...(payload !== undefined && { payload }) });
  host.invoke = (id, channel, payload) => new Promise((resolve) => {
    const reqId = nextReq++;
    replies.set(reqId, resolve);
    host.emit("ipc", { win: id, channel, reqId, ...(payload !== undefined && { payload }) });
  });
  // The first request (from now, or already made when `past`) that matches.
  host.waitFor = (m, test = () => true, { past = false, timeout = 5000 } = {}) => {
    const match = ({ m: got, p }) => got === m && test(p || {});
    if (past) { const hit = calls.find(match); if (hit) return Promise.resolve(hit); }
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { waiters.splice(waiters.indexOf(entry), 1); reject(new Error(`no ${m} within ${timeout} ms`)); }, timeout);
      const entry = { test: match, resolve: (c) => { clearTimeout(t); resolve(c); } };
      waiters.push(entry);
    });
  };
  host.callsOf = (m) => calls.filter((c) => c.m === m).map((c) => c.p);
  host.windowOf = (page) => [...windows.entries()].find(([, w]) => w.page === page && !w.destroyed)?.[0];
  // The host quits (or crashes): the shell's stdin closes.
  host.close = () => { if (host.exited === null) closeShell(); };
  return host;
}
