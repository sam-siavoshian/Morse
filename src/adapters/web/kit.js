// The page-side tracked kit for the web adapter's `js` parts.
//
// Mod JS runs against this small kit so that EVERYTHING it creates — elements,
// event listeners, timers, intervals, animation frames, MutationObservers and
// stylesheets — is tracked per mod id and fully undone when the mod is reverted.
// "Close the app and it's gone" holds within a session too: revert() leaves the
// page as if the mod never ran.
//
// This is the salvaged core of v1's core/kit.js, rewritten compact and WITHOUT
// any injected Morse UI (the overlay is a separate window another engineer
// owns). It is a stringified IIFE evaluated in the page's main world. Idempotent.
//
// `morse.backend(featureId)` routes to the Morse Backend THROUGH the adapter
// (see backend-bridge.js): the page never sees the bearer token, and the fetch
// happens in Node, so the page's CSP never applies to it.

function installKit() {
  if (globalThis.morse && globalThis.morse.__kit) return;
  const W = globalThis, D = W.document;
  // Per-mod bucket of things to undo.
  const mods = new Map(); // id -> { cleanups:[], errors:[] }
  const bucket = id => { let c = mods.get(id); if (!c) mods.set(id, c = { cleanups: [], errors: [] }); return c; };
  const add = (id, fn) => { bucket(id).cleanups.push(fn); };

  function api(id) {
    const self = {
      // Create an element; it is removed on revert. Marked data-morse so the
      // observer and cleanup can find it.
      el(tag, props, ...kids) {
        const e = D.createElement(tag);
        e.setAttribute("data-morse", id);
        if (props) for (const k in props) {
          if (k === "style" && props[k] && typeof props[k] === "object") Object.assign(e.style, props[k]);
          else if (k.startsWith("on") && typeof props[k] === "function") self.on(e, k.slice(2).toLowerCase(), props[k]);
          else if (k in e) { try { e[k] = props[k]; } catch { e.setAttribute(k, props[k]); } }
          else e.setAttribute(k, props[k]);
        }
        for (const kid of kids.flat()) if (kid != null) e.append(kid.nodeType ? kid : D.createTextNode(String(kid)));
        add(id, () => e.remove());
        return e;
      },
      // Add a stylesheet; removed on revert.
      css(text) {
        const s = D.createElement("style");
        s.setAttribute("data-morse-css", id);
        s.textContent = text;
        (D.head || D.documentElement).append(s);
        add(id, () => s.remove());
        return s;
      },
      on(target, type, fn, opts) {
        target.addEventListener(type, fn, opts);
        add(id, () => { try { target.removeEventListener(type, fn, opts); } catch {} });
        return fn;
      },
      // Run fn on every current and future element matching selector; the
      // observer is disconnected on revert.
      watch(selector, fn) {
        const seen = new WeakSet();
        const scan = root => { for (const el of (root.querySelectorAll ? root.querySelectorAll(selector) : [])) if (!seen.has(el)) { seen.add(el); try { fn(el); } catch (e) { bucket(id).errors.push(e); } } };
        scan(D);
        const obs = new W.MutationObserver(muts => { for (const m of muts) { for (const n of m.addedNodes) if (n.nodeType === 1) { if (n.matches && n.matches(selector) && !seen.has(n)) { seen.add(n); try { fn(n); } catch (e) { bucket(id).errors.push(e); } } scan(n); } } });
        obs.observe(D.documentElement, { childList: true, subtree: true });
        add(id, () => obs.disconnect());
        return obs;
      },
      observe(target, fn, init) {
        const obs = new W.MutationObserver(fn);
        obs.observe(target, init || { childList: true, subtree: true });
        add(id, () => obs.disconnect());
        return obs;
      },
      setTimeout(fn, ms, ...a) { const h = W.setTimeout(fn, ms, ...a); add(id, () => W.clearTimeout(h)); return h; },
      setInterval(fn, ms, ...a) { const h = W.setInterval(fn, ms, ...a); add(id, () => W.clearInterval(h)); return h; },
      raf(fn) { const h = W.requestAnimationFrame(fn); add(id, () => W.cancelAnimationFrame(h)); return h; },
      $(sel, root) { return (root || D).querySelector(sel); },
      $$(sel, root) { return Array.from((root || D).querySelectorAll(sel)); },
      // Register an arbitrary teardown for anything the above doesn't cover.
      cleanup(fn) { if (typeof fn === "function") add(id, fn); },
      // Route to the Morse Backend THROUGH the adapter (token stays in Node).
      backend(featureId) { return backend(featureId); },
    };
    return self;
  }

  // Backend access, id-independent (same channel the per-mod api uses).
  const backend = featureId => ({
    call(path, init) { return W.__morseBackendCall(featureId, path || "", init || {}); },
    get(path) { return W.__morseBackendCall(featureId, path || "", { method: "GET" }); },
    post(path, body) { return W.__morseBackendCall(featureId, path || "", { method: "POST", body: body != null ? JSON.stringify(body) : undefined, headers: { "content-type": "application/json" } }); },
  });

  globalThis.morse = {
    __kit: true,
    backend,
    // Run a mod's JS. Reverts any previous run of the same id first.
    __run(id, fn) {
      this.__off(id);
      bucket(id);
      try { const m = api(id); fn(m); return { ok: true }; }
      catch (e) { bucket(id).errors.push(e); this.__off(id); return { ok: false, error: String(e && e.message || e) }; }
    },
    // Undo everything a mod created, in reverse order.
    __off(id) {
      const c = mods.get(id);
      if (!c) return;
      c.cleanups.reverse().forEach(fn => { try { fn(); } catch {} });
      mods.delete(id);
    },
    __ids() { return Array.from(mods.keys()); },
    __status(id) { const c = mods.get(id); return c ? { ok: c.errors.length === 0, errors: c.errors.map(String), n: c.cleanups.length } : null; },
  };
}

export const KIT_SOURCE = `(${installKit.toString()})();`;

// Wrap a mod's JS body so it runs inside the kit under an id.
export function wrapJs(id, js) {
  const sid = JSON.stringify(String(id));
  return `${KIT_SOURCE}\nglobalThis.morse.__run(${sid}, function (morse) {\n${js}\n});`;
}

// Install one CSS part: a tracked <style> the adapter can remove by id.
export function cssSource(id, css) {
  const sid = JSON.stringify(String(id));
  return `${KIT_SOURCE}\nglobalThis.morse.__run(${sid}, function (morse) { morse.css(${JSON.stringify(String(css))}); });`;
}

// Remove one mod's effects by id (CSS or JS).
export function offSource(id) {
  return `globalThis.morse && globalThis.morse.__off(${JSON.stringify(String(id))});`;
}
