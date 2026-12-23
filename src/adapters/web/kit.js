// The page-side kit for the web adapter's parts.
//
// Mod code runs against this small kit so that what it creates through it —
// elements, stylesheets, event listeners, timers, intervals, animation frames,
// MutationObservers, plus any teardown it registers with cleanup() — is
// tracked per part id and undone when the part is reverted. What mod code does
// to the page directly, outside the kit (say, `el.remove()` on an app element),
// is not tracked; the kit cannot know how to undo it. Mods are written against
// the kit for that reason.
//
// The kit lives in the page's main world under one non-enumerable global,
// `__morseKit`, so it never collides with an app's own `morse` (or anything
// else). Mod code receives its per-part API as the parameter `morse`.
// dispose() reverts every part and deletes the global, which is what detach()
// uses to leave the page as it was found.

function installKit() {
  const W = globalThis;
  if (W.__morseKit) return;
  // The document is looked up per part run, never kept: when a window's first,
  // empty document is replaced by a same-origin page (a popup, a new window),
  // the browser keeps the window — and this kit — but swaps the document.
  const parts = new Map(); // id -> { cleanups: [fn], errors: [{ message, line?, column? }], count, line0 }
  // A part's last start: { doc } is the document it ran in, also when its code threw; {} waits
  // for the DOM. A newer start or off() takes its place, and one that lost it never runs.
  const starts = new Map();

  const record = id => { let r = parts.get(id); if (!r) parts.set(id, r = { cleanups: [], errors: [], count: 0, line0: 0 }); return r; };
  const track = (id, fn) => { record(id).cleanups.push(fn); };
  // Where in a part's own js an error was thrown: each part's code is
  // evaluated under "//# sourceURL=morse-part-<id>.js", so its frames name it;
  // line0 is how many lines of Morse's wrapper come before the part's first.
  const PART_FRAME = /morse-part-([^\s:()]+)\.js:(\d+)(?::(\d+))?/;
  const frameOf = (stack) => { const m = PART_FRAME.exec(String(stack || "")); if (!m) return null; let id = m[1]; try { id = decodeURIComponent(id); } catch {} return { id, line: +m[2], column: m[3] ? +m[3] : null }; };
  const MAX_ERRORS = 20;
  const note = (id, e, frame) => {
    const r = parts.get(id);
    if (!r) return;
    r.count++;
    if (r.errors.length >= MAX_ERRORS) return;
    const f = frame || frameOf(e && e.stack);
    const line = f && f.id === id ? f.line - r.line0 : null;
    r.errors.push({ message: String((e && e.message) || e).slice(0, 500), ...(line > 0 ? { line, ...(f.column ? { column: f.column } : {}) } : {}) });
  };
  const fail = (id, e) => { record(id); note(id, e); };
  // Anything a part's code throws later (a listener, a timer, an observer, a
  // promise nobody caught) reaches the page as an uncaught error; the part
  // whose frame is on its stack gets it recorded. The page's own errors don't
  // name a part and are left alone.
  const onError = ev => {
    const f = frameOf(ev && ev.error && ev.error.stack) || (ev && /morse-part-/.test(String(ev.filename)) ? frameOf(`${ev.filename}:${ev.lineno}:${ev.colno}`) : null);
    if (f && parts.has(f.id)) note(f.id, ev.error || ev.message, f);
  };
  const onRejection = ev => {
    const reason = ev && ev.reason;
    const f = frameOf(reason && reason.stack);
    if (f && parts.has(f.id)) note(f.id, reason, f);
  };
  W.addEventListener("error", onError, true);
  W.addEventListener("unhandledrejection", onRejection, true);

  function api(id) {
    const D = W.document;
    const m = {
      // An element marked data-morse=<id>; removed on revert.
      el(tag, props, ...kids) {
        const e = D.createElement(tag);
        e.setAttribute("data-morse", id);
        for (const k in props || {}) {
          const v = props[k];
          if (k === "style" && v && typeof v === "object") Object.assign(e.style, v);
          else if (k.startsWith("on") && typeof v === "function") m.on(e, k.slice(2).toLowerCase(), v);
          else if (k in e) { try { e[k] = v; } catch { e.setAttribute(k, v); } }
          else e.setAttribute(k, v);
        }
        for (const kid of kids.flat()) if (kid != null) e.append(kid.nodeType ? kid : D.createTextNode(String(kid)));
        track(id, () => e.remove());
        return e;
      },
      // A <style>; removed on revert. Inserted as soon as the document has a
      // root element (a part re-run on a new document starts before it does).
      css(text) {
        const s = D.createElement("style");
        s.setAttribute("data-morse-css", id);
        s.textContent = String(text);
        const mount = () => (D.head || D.documentElement).append(s);
        if (D.documentElement) mount();
        else {
          const obs = new W.MutationObserver(() => { if (D.documentElement) { obs.disconnect(); mount(); } });
          obs.observe(D, { childList: true });
          track(id, () => obs.disconnect());
        }
        track(id, () => s.remove());
        return s;
      },
      on(target, type, fn, opts) {
        target.addEventListener(type, fn, opts);
        track(id, () => target.removeEventListener(type, fn, opts));
        return fn;
      },
      // fn on every current and future element matching selector.
      watch(selector, fn) {
        const seen = new WeakSet();
        const visit = el => { if (seen.has(el)) return; seen.add(el); try { fn(el); } catch (e) { fail(id, e); } };
        const scan = root => {
          if (root.matches && root.matches(selector)) visit(root);
          if (root.querySelectorAll) for (const el of root.querySelectorAll(selector)) visit(el);
        };
        scan(D);
        const obs = new W.MutationObserver(muts => { for (const mu of muts) for (const n of mu.addedNodes) if (n.nodeType === 1) scan(n); });
        obs.observe(D.documentElement || D, { childList: true, subtree: true });
        track(id, () => obs.disconnect());
        return obs;
      },
      observe(target, fn, init) {
        const obs = new W.MutationObserver(fn);
        obs.observe(target, init || { childList: true, subtree: true });
        track(id, () => obs.disconnect());
        return obs;
      },
      setTimeout(fn, ms, ...a) { const h = W.setTimeout(fn, ms, ...a); track(id, () => W.clearTimeout(h)); return h; },
      setInterval(fn, ms, ...a) { const h = W.setInterval(fn, ms, ...a); track(id, () => W.clearInterval(h)); return h; },
      raf(fn) { const h = W.requestAnimationFrame(fn); track(id, () => W.cancelAnimationFrame(h)); return h; },
      $(sel, root) { return (root || D).querySelector(sel); },
      $$(sel, root) { return Array.from((root || D).querySelectorAll(sel)); },
      // Through open shadow roots too (a program's own pages and many apps
      // are built from web components, whose insides a plain selector misses).
      $deep(sel, root) { return deepAll(root || D, sel, 1)[0] || null; },
      $$deep(sel, root) { return deepAll(root || D, sel, Infinity); },
      // CSS that applies inside every shadow root as well as the document:
      // the ones there now and every one created later (each gets its own
      // tracked <style>); removed on revert.
      cssDeep(text) {
        const css = String(text);
        const added = [];
        const add = root => {
          const s = D.createElement("style");
          s.setAttribute("data-morse-css", id);
          s.textContent = css;
          root.append(s);
          added.push(s);
        };
        m.css(css);
        const stop = onShadowRoot(add);
        for (const r of shadowRoots(D)) add(r);
        track(id, () => { stop(); for (const s of added) s.remove(); });
      },
      cleanup(fn) { if (typeof fn === "function") track(id, fn); },
      // The Morse Backend, through the adapter (the token stays in Node). Only
      // features a mod declared (a backend part) are reachable.
      backend(featureId) { return backendApi(featureId, id); },
      // Hearing the app, for a feature the person allowed to (capability
      // app_audio): say where playback is and Morse sends what it hears to the
      // feature's "audio" route. start({ track, positionMs }), mark({ track,
      // positionMs, playing }) on play, pause, seek or a new track, stop().
      audio(featureId) { return audioApi(featureId); },
    };
    // The program capability, through the adapter — list and open the program's
    // own tabs. Present ONLY when this part declared `program` on its web part:
    // Morse injected a secret capability token into this part's record, which
    // this closure carries into each call (program-bridge.js). A part that
    // didn't declare it has no `morse.program` at all, and the token never
    // reaches the page's own globals, so arbitrary page scripts can't use it.
    const token = parts.get(id)?.program;
    if (token) m.program = programApi(token);
    return m;
  }

  // Shadow roots as they are created: one patch of attachShadow shared by
  // every part that asks, taken out when the last one stops listening.
  const shadowListeners = new Set();
  let nativeAttach = null, patched = null;
  function onShadowRoot(fn) {
    const proto = W.Element.prototype;
    if (!patched) {
      nativeAttach = proto.attachShadow;
      patched = function attachShadow(init) {
        const root = nativeAttach.call(this, init);
        for (const f of shadowListeners) { try { f(root); } catch {} }
        return root;
      };
      proto.attachShadow = patched;
    }
    shadowListeners.add(fn);
    return () => {
      shadowListeners.delete(fn);
      if (!shadowListeners.size && patched) {
        if (proto.attachShadow === patched) proto.attachShadow = nativeAttach;
        patched = nativeAttach = null;
      }
    };
  }

  // Every open shadow root at or below node (an element or a document).
  function shadowRoots(node) {
    const out = [];
    const walk = n => {
      if (n.shadowRoot) { out.push(n.shadowRoot); walk(n.shadowRoot); }
      for (const c of n.children || []) walk(c);
    };
    if (node) walk(node.nodeType === 9 ? node.documentElement || node : node);
    return out;
  }
  function deepAll(root, sel, max) {
    const out = [];
    for (const r of [root, ...shadowRoots(root)]) {
      for (const el of r.querySelectorAll(sel)) { out.push(el); if (out.length >= max) return out; }
    }
    return out;
  }

  const call = (featureId, path, init) => {
    if (typeof W.__morseBackendCall !== "function") return Promise.reject(new Error("The Morse Backend isn't connected to this page."));
    return W.__morseBackendCall(featureId, path || "", init || {});
  };
  const backendApi = (featureId, partId) => ({
    call: (path, init) => call(featureId, path, init),
    get: path => call(featureId, path, { method: "GET" }),
    // post(path, value): a JSON value is sent as JSON; a string or bytes
    // (ArrayBuffer, typed array, Blob) as they are.
    post: (path, body) => {
      const raw = typeof body === "string" || body instanceof W.ArrayBuffer || W.ArrayBuffer.isView(body) || (W.Blob && body instanceof W.Blob);
      return call(featureId, path, raw ? { method: "POST", body } : { method: "POST", body: body != null ? JSON.stringify(body) : undefined, headers: { "content-type": "application/json" } });
    },
    ws: (path = "/_morse/ws") => {
      if (typeof W.__morseBackendWs !== "function") throw new Error("Streaming WebSocket bridge isn't connected to this page.");
      const sock = W.__morseBackendWs(featureId, path);
      if (partId) track(partId, () => sock.close());
      return sock;
    },
  });

  const audioApi = featureId => {
    const say = (action, o) => call(featureId, "/_morse/audio", { method: "POST", body: JSON.stringify({ ...(o || {}), action }), headers: { "content-type": "application/json" } })
      .then(r => (r && r.ok === false ? Promise.reject(new Error((r.body && r.body.error) || r.error || "Morse can't hear the app")) : r && r.body));
    return { start: o => say("start", o), mark: o => say("mark", o), stop: () => say("stop") };
  };

  // The program capability (program-bridge.js). Each call carries this part's
  // secret token; the Node side checks it, so a page script that never got the
  // token (every script but this mod's) can't reach it.
  const programCall = (token, action, args) => {
    if (typeof W.__morseProgramCall !== "function") return Promise.reject(new Error("Morse's program capability isn't available on this page."));
    return W.__morseProgramCall(token, action, args || {});
  };
  // morse.program.tabs: list() -> [{ id, title, url, windowId }] of the
  // program's own pages (no page content); open(url) -> { id, windowId, url };
  // close(id) -> { closed, id } (only a tab this feature opened); focus(id) ->
  // { focused, id }.
  const programApi = token => ({
    tabs: {
      list: () => programCall(token, "tabs.list").then(r => r.tabs),
      open: url => programCall(token, "tabs.open", { url: String(url) }).then(r => r.tab),
      close: id => programCall(token, "tabs.close", { id: String(id) }),
      focus: id => programCall(token, "tabs.focus", { id: String(id) }),
    },
  });

  function off(id) { starts.delete(id); return undo(id); }
  function undo(id) {
    const r = parts.get(id);
    if (!r) return false;
    parts.delete(id);
    for (const fn of r.cleanups.reverse()) { try { fn(); } catch {} }
    return true;
  }

  // Run one part's body. Returns {ok} or {ok:false, error}; a body that throws
  // (now, or by rejecting its promise) is fully undone. opts.program is this
  // part's program-capability token (kit code reads it back in api()); it is
  // kept on the part's record, never on a page global.
  function run(id, fn, opts) {
    off(id);
    starts.set(id, { doc: W.document });
    const r = record(id);
    if (opts && opts.program) r.program = String(opts.program);
    if (opts && opts.line0 > 0) r.line0 = opts.line0;
    let out;
    try { out = fn(api(id)); }
    catch (e) { const at = lineIn(r, e); undo(id); return { ok: false, error: String((e && e.message) || e), ...(at && { line: at }) }; }
    if (out && typeof out.then === "function") {
      return Promise.resolve(out).then(() => ({ ok: true }), e => { const at = lineIn(r, e); if (parts.get(id) === r) undo(id); return { ok: false, error: String((e && e.message) || e), ...(at && { line: at }) }; });
    }
    return { ok: true };
  }
  // The line in a part's own js that threw, when its frame is on the stack.
  function lineIn(r, e) {
    const f = frameOf(e && e.stack);
    const line = f ? f.line - r.line0 : 0;
    return line > 0 ? line : null;
  }

  // Run when the DOM exists: a part re-run on a fresh document is evaluated
  // before the page's own markup is parsed. The source may come twice while the page loads
  // (see onNewDocumentSource): part id starts once.
  function whenReady(fn, id) {
    const D = W.document, mine = {};
    starts.set(id, mine);
    const go = () => { if (starts.get(id) === mine) fn(); };
    if (D.readyState === "loading") D.addEventListener("DOMContentLoaded", go, { once: true });
    else go();
  }

  function dispose() {
    for (const id of Array.from(parts.keys())) off(id);
    starts.clear();
    W.removeEventListener("error", onError, true);
    W.removeEventListener("unhandledrejection", onRejection, true);
    delete W.__morseKit;
    delete W.__morseBackendCall;
    delete W.__morseBackendResolve;
    delete W.__morseBackendDoc;
    try { delete W.__morseBackendBinding; } catch {}
    delete W.__morseProgramCall;
    delete W.__morseProgramResolve;
    try { delete W.__morseProgramBinding; } catch {}
  }

  Object.defineProperty(W, "__morseKit", {
    configurable: true, enumerable: false, writable: false,
    value: Object.freeze({ run, off, whenReady, dispose, ids: () => Array.from(parts.keys()),
      // whether part id's code ran in the current document
      has: id => { const s = starts.get(id); return !!s && s.doc === W.document; },
      status: id => { const r = parts.get(id); return r ? { errors: r.errors.map(e => ({ ...e })), count: r.count, tracked: r.cleanups.length } : null; } }),
  });
}

export const KIT_SOURCE = `(${installKit.toString()})();`;

const q = s => JSON.stringify(String(s));

// The body a part runs: CSS becomes one tracked <style>; JS runs with the
// per-part API as `morse`. Kept as a function expression so a syntax error in
// mod JS is a compile error of this expression (reported, nothing applied).
function partFunction(part) {
  if (part.kind === "css") return `function (morse) { morse.${part.deep ? "cssDeep" : "css"}(${q(part.css)}); }`;
  return `function (morse) {\n${part.js}\n}`;
}

// The third argument to run(): the part's options, carrying its program token
// when it has one, and line0: the lines of the source before the part's own
// first line (the function's opening line included), so an error's line in the
// evaluated source maps back to the agent's js. The token is Node-built and
// reaches the page only inside these evaluate/new-document sources (never
// readable by page scripts).
const runOpts = (programToken, line0) => {
  const o = [programToken ? `program: ${q(programToken)}` : null, line0 > 0 ? `line0: ${line0}` : null].filter(Boolean);
  return o.length ? `, { ${o.join(", ")} }` : "";
};
const linesIn = (text) => text.split("\n").length - 1;
// Frames of a part's code name this file, which is how the kit tells which
// part an uncaught error came from (installKit, frameOf).
export const partSourceUrl = (id) => `morse-part-${encodeURIComponent(String(id))}.js`;
const sourceUrl = (id) => `\n//# sourceURL=${partSourceUrl(id)}`;

// Source to run a part in the CURRENT document now. Evaluates to {ok,error?}
// (or a promise of it for an async body).
export function runNowSource(id, part, programToken) {
  const head = `${KIT_SOURCE}\nglobalThis.__morseKit.run(${q(id)}, `;
  return `${head}${partFunction(part)}${runOpts(programToken, linesIn(head) + 1)});${sourceUrl(id)}`;
}

// Source registered for every NEW document (reloads, navigations): top frame
// only, after the DOM exists for JS. Errors land in the kit's status.
// guard: { url?, block? } RegExp sources the document's URL must match / must
// not match. A part scoped to some pages is registered on every page it may
// reach and the document decides, so a tab that navigates into or out of the
// pattern gets or loses the part with its next document.
//
// The same source is safe to evaluate again in the current document (the
// adapter does after a navigation): it runs the part only where it isn't
// running yet. A window's first, empty document (about:blank) that a
// same-origin page then replaces keeps its window, and the browser runs
// new-document scripts once for both; so on about:blank the source also waits
// for the next document's DOMContentLoaded (a window listener survives the swap).
export function onNewDocumentSource(id, part, guard = {}, programToken) {
  const tests = ["!(globalThis.__morseKit && globalThis.__morseKit.has(" + q(id) + "))"];
  if (guard.url) tests.push(`new RegExp(${q(guard.url)}, "i").test(location.href)`);
  if (guard.block) tests.push(`!new RegExp(${q(guard.block)}, "i").test(location.href)`);
  const call = `globalThis.__morseKit.run(${q(id)}, `;
  const head = `if (globalThis.top === globalThis) {
  const go = () => {
    if (!(${tests.join(" && ")})) return;
    ${KIT_SOURCE}
    ${part.kind === "css" ? call : `globalThis.__morseKit.whenReady(() => ${call}`}`;
  const body = `${partFunction(part)}${runOpts(programToken, linesIn(head) + 1)})`;
  return `${head}${body}${part.kind === "css" ? ";" : `, ${q(id)});`}
  };
  if (location.href === "about:blank") addEventListener("DOMContentLoaded", go, { capture: true, once: true });
  go();
}${sourceUrl(id)}`;
}

// Remove one part's effects in the current document.
export function offSource(id) {
  return `!!(globalThis.__morseKit && globalThis.__morseKit.off(${q(id)}))`;
}

// Revert everything and remove the kit's globals from the current document.
export const DISPOSE_SOURCE = `globalThis.__morseKit && globalThis.__morseKit.dispose(); true`;
