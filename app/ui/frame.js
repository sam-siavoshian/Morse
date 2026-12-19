// The sandboxed frame Morse runs added code in: a page a change to Morse added
// to the Morse window, and an interactive overlay part. The host serves this
// page with its own CSP (app/host/src/scheme.rs FRAME_CSP): an opaque origin
// of its own (sandbox), so nothing here reaches the page that framed it, its
// window.morse or the shell; no network at all; and eval, because the code
// arrives as a message from the page that framed it.
//
// A classic script on purpose: a module script is fetched with CORS, which a
// sandboxed frame's opaque origin can't pass.
//
// The page that framed it, and only that page, sends one message:
//   { type: "morse:frame-load", html, css, js, tokens }
// html goes into the body (its scripts and inline handlers don't run: the CSP
// allows neither); css after the kit's variables (tokens); js runs once, with
// a global `morse`:
//   morse.backend(id).get(path) / .post(path, body) / .call(path, { method, body, headers })
//   morse.ui.act(step) · morse.ui.tree(query) · morse.os.act(part) · morse.audio(part)
//   morse.emit(name, data) · morse.focus(on)
// Each call is a message to the framing page, which sends it on through its
// own bridge (parts:bridge or self:bridge); what is allowed is decided there,
// and by the service behind it, never here.
(function () {
  "use strict";
  // Only inside a Morse page's frame: as a window's page of its own it runs nothing.
  if (window.parent === window) return;
  var parent = window.parent;
  var started = false;
  var seq = 0;
  var pending = new Map();
  var MAX_PENDING = 64;

  function call(req) {
    return new Promise(function (resolve, reject) {
      if (pending.size >= MAX_PENDING) return reject(new Error("Too many calls at once. Wait for some to finish."));
      var rid = "r" + (++seq);
      pending.set(rid, { resolve: resolve, reject: reject });
      parent.postMessage({ type: "morse:bridge-req", rid: rid, req: req }, "*");
    });
  }

  function backend(feature) {
    var f = String(feature || "");
    return Object.freeze({
      call: function (path, init) {
        init = init || {};
        return call({ op: "backend", feature: f, path: path || "/", method: init.method || (init.body != null ? "POST" : "GET"), headers: init.headers, body: init.body });
      },
      fetch: function (path, init) { return this.call(path, init); },
      get: function (path) { return call({ op: "backend", feature: f, path: path || "/", method: "GET" }); },
      post: function (path, body) { return call({ op: "backend", feature: f, path: path || "/", method: "POST", body: body }); },
    });
  }

  var kit = Object.freeze({
    backend: backend,
    ui: Object.freeze({
      act: function (step) { return call({ op: "ui.act", step: step }); },
      tree: function (query) { return call(Object.assign({ op: "ui.tree" }, query || {})); },
    }),
    os: Object.freeze({ act: function (part) { return call({ op: "os.act", part: part }); } }),
    audio: function (part) { return call({ op: "audio", part: part }); },
    emit: function (name, data) { return call({ op: "event", name: name, data: data }); },
    focus: function (on) { parent.postMessage({ type: "morse:focus", on: !!on }, "*"); },
  });

  function load(d) {
    var style = document.createElement("style");
    style.textContent =
      ":root{" + String(d.tokens || "") + "}\n" +
      "*{box-sizing:border-box}\n" +
      "html,body{margin:0;padding:0;width:100%;min-height:100%;background:transparent;color:var(--foreground,inherit);" +
      "font-family:var(--font-sans,system-ui,sans-serif);font-size:13px}\n" +
      String(d.css || "");
    document.head.appendChild(style);
    document.body.innerHTML = String(d.html || "");
    Object.defineProperty(window, "morse", { value: kit, writable: false, configurable: false, enumerable: false });
    // An interactive overlay part takes the keyboard once the person presses in it, until Esc.
    if (d.interactive) {
      window.addEventListener("pointerdown", function () { kit.focus(true); });
      window.addEventListener("keydown", function (e) { if (e.key === "Escape") kit.focus(false); });
    }
    var js = String(d.js || "");
    if (!js) return;
    try {
      new Function(js)();
    } catch (err) {
      parent.postMessage({ type: "morse:frame-error", message: String((err && err.message) || err).slice(0, 500) }, "*");
    }
  }

  window.addEventListener("message", function (ev) {
    if (ev.source !== parent) return;
    var d = ev.data;
    if (!d || typeof d !== "object") return;
    if (d.type === "morse:frame-load") {
      if (started) return; // one page per frame: a new one gets a new frame
      started = true;
      load(d);
    } else if (d.type === "morse:bridge-res" && typeof d.rid === "string") {
      var p = pending.get(d.rid);
      if (!p) return;
      pending.delete(d.rid);
      if (d.error) p.reject(new Error(String(d.error)));
      else p.resolve(d.result);
    }
  });
  window.addEventListener("error", function (ev) {
    parent.postMessage({ type: "morse:frame-error", message: String(ev.message || "error").slice(0, 500) }, "*");
  });
  parent.postMessage({ type: "morse:frame-ready" }, "*");
})();
