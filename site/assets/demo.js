// The Morse overlay on the website (site/pages.js demoFrame): the app's own
// overlay (app/ui/overlay.js) runs here as it does in Morse, and this stands
// in for the Morse service behind it, through the same bridge the app's
// preload gives it (window.morse, app/renderer/src/lib/bridge.ts).
//
// It opens the overlay over the demo's app. When the demo comes into view it
// types the request into the composer and presses Send, then says what Morse
// says while it builds: the steps, then the feature to try. Keep, Change and
// Undo answer the way they do in Morse, then the demo plays again. Every other
// control is shown but does nothing: the demo can't take a request of its own.
//
// The demo's words come from the page (#morse-demo, JSON). Nothing is sent
// anywhere and nothing is kept.
(() => {
  const demo = JSON.parse(document.getElementById("morse-demo").textContent);
  const listeners = new Map();
  const emit = (channel, payload) => { for (const fn of [...(listeners.get(channel) || [])]) fn(payload); };
  const say = (event) => emit("session.event", { event });

  // What the demo is doing right now, so a button press can end it.
  let timers = [];
  const later = (ms, fn) => { timers.push(setTimeout(fn, ms)); };
  const quiet = () => { for (const t of timers) clearTimeout(t); timers = []; };

  const mod = {
    id: `demo-${demo.id}`,
    title: demo.title,
    request: demo.request,
    parts: demo.parts.map((p) => (p.kind === "data"
      ? { kind: "ui", storage: true, summary: p.summary }
      : { kind: p.kind === "server" ? "backend" : "ui", summary: p.summary })),
  };

  function open() {
    emit("morse:open", {
      target: { name: demo.app, icon: demo.icon },
      capabilities: {},
      sessionId: "demo",
      settings: { catalog: demo.catalog, credits: { balance: demo.credits } },
    });
    emit("morse:mods", { mods: [] });
  }

  const STEP_MS = 1100;
  // Morse builds the demo's feature: its steps one by one, then the feature to try.
  function build() {
    const plan = (now) => demo.steps.map((title, i) => ({ title, state: i < now ? "done" : i === now ? "now" : "next" }));
    demo.steps.forEach((step, i) => {
      later(500 + i * STEP_MS, () => { say({ type: "plan", steps: plan(i) }); say({ type: "progress", line: step }); });
    });
    later(500 + demo.steps.length * STEP_MS, () => { say({ type: "plan", steps: plan(demo.steps.length) }); say({ type: "preview", summary: demo.blurb, mod }); say({ type: "done", summary: demo.blurb, mod }); });
  }

  // ---------------------------------------------------------------- playing the request

  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  // The composer is React's: set its value the way typing does, so React sees it.
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
  function type(text, then) {
    const box = document.querySelector("textarea");
    if (!box) return;
    let n = reduced ? text.length : 0;
    const step = () => {
      n = Math.min(text.length, n + 1);
      setValue.call(box, text.slice(0, n));
      box.dispatchEvent(new Event("input", { bubbles: true }));
      if (n < text.length) later(32, step); else later(450, () => document.querySelector('button[aria-label="Send"]')?.click());
    };
    step();
  }
  // From the top: a fresh overlay, the request typed in, then sent.
  function play() {
    quiet();
    open();
    later(600, () => type(demo.request, () => {}));
  }
  const again = (ms) => later(ms, play);

  window.morse = {
    platform: /Win/.test(navigator.userAgent) ? "win32" : /Mac/.test(navigator.userAgent) ? "darwin" : "linux",
    on(channel, fn) {
      if (!listeners.has(channel)) listeners.set(channel, new Set());
      listeners.get(channel).add(fn);
      return () => listeners.get(channel)?.delete(fn);
    },
    send(channel) {
      switch (channel) {
        case "morse:ready": open(); watch(); break;
        case "morse:submit": quiet(); build(); break;
        case "morse:keep": quiet(); later(700, () => { say({ type: "kept" }); again(1200); }); break;
        case "morse:undo": quiet(); later(600, () => { say({ type: "reverted" }); again(1800); }); break;
        default: break; // nothing else can reach here: the other controls are off
      }
    },
    invoke: () => Promise.reject(new Error("This is a demo.")),
  };

  // ---------------------------------------------------------------- only Keep, Change and Undo

  // Change only changes the overlay (it asks what to change), so the demo
  // hears it here: it shows that, then plays again.
  const LIVE = /^(Keep|Change|Undo)\b/;
  const live = (el) => el?.tagName === "BUTTON" && LIVE.test(el.textContent.trim());
  // Every other control is inert: it can't be clicked, focused or typed in.
  function lock() {
    for (const el of document.querySelectorAll("button, textarea, input, select, a[href], [role=switch], [role=menuitem], [tabindex]")) {
      if (live(el) === el.hasAttribute("inert")) el.toggleAttribute("inert", !live(el));
    }
  }
  if ("MutationObserver" in window) new MutationObserver(lock).observe(document.documentElement, { childList: true, subtree: true });
  addEventListener("click", (e) => {
    const button = e.target?.closest?.("button");
    if (e.isTrusted && live(button) && /^Change\b/.test(button.textContent.trim())) { quiet(); again(1600); }
  }, { capture: true });
  // Keys: moving between the three buttons and pressing one, nothing else
  // (the overlay's own keys, such as Esc to close, stay off).
  addEventListener("keydown", (e) => {
    if (!e.isTrusted || e.key === "Tab") return;
    if ((e.key === "Enter" || e.key === " ") && live(document.activeElement)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }, { capture: true });

  // The overlay puts the cursor in its composer, and on Keep when the feature
  // is ready. On the website that would pull the page to whichever demo spoke
  // last, so it only happens once someone is using this demo.
  const focus = HTMLElement.prototype.focus;
  HTMLElement.prototype.focus = function (options) {
    if (document.hasFocus()) focus.call(this, { ...options, preventScroll: true });
  };

  // The first play waits until the demo is in view.
  let played = false;
  function watch() {
    if (played) return;
    const go = () => { if (!played) { played = true; play(); } };
    if (!("IntersectionObserver" in window)) return go();
    const seen = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) { seen.disconnect(); go(); }
    }, { threshold: 0.6 });
    seen.observe(document.documentElement);
  }
})();
