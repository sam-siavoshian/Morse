// The Morse overlay on the website (site/pages.js demoFrame): the app's own
// overlay (app/ui/overlay.js) runs here as it does in Morse, and this stands
// in for the Morse service behind it, through the same bridge the app's
// preload gives it (window.morse, app/renderer/src/lib/bridge.ts).
//
// It opens the overlay over the demo's app. When the demo comes into view it
// types the request into the composer and presses Send, as a person would.
// Then it says what Morse says while it builds: the steps (the plan) and what
// it is doing, then the feature to try. From there everything works the way
// it does in Morse: Keep, Change, Undo, Stop, Close, the model menu and the
// features list. Any other request gets a plain reply: the website can't
// build it, Morse can.
//
// The demo's words come from the page (#morse-demo, JSON). Nothing is sent
// anywhere and nothing is kept.
(() => {
  const demo = JSON.parse(document.getElementById("morse-demo").textContent);
  const listeners = new Map();
  const emit = (channel, payload) => { for (const fn of [...(listeners.get(channel) || [])]) fn(payload); };
  const say = (event) => emit("session.event", { event });

  // What Morse is doing right now, so Stop, Close or a new request can end it.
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
  let mods = [];
  const credits = { balance: demo.credits };

  function open() {
    emit("morse:open", {
      target: { name: demo.app, icon: demo.icon },
      capabilities: {},
      sessionId: "demo",
      settings: { catalog: demo.catalog, credits },
    });
    emit("morse:mods", { mods });
  }

  const STEP_MS = 1100;
  // Morse builds the demo's feature: its steps one by one, then the feature to try.
  function build() {
    const plan = (now) => demo.steps.map((title, i) => ({ title, state: i < now ? "done" : i === now ? "now" : "next" }));
    later(500, () => { say({ type: "plan", steps: plan(0) }); say({ type: "progress", line: demo.steps[0] }); });
    demo.steps.forEach((step, i) => {
      if (i) later(500 + i * STEP_MS, () => { say({ type: "plan", steps: plan(i) }); say({ type: "progress", line: step }); });
    });
    later(500 + demo.steps.length * STEP_MS, () => { say({ type: "plan", steps: plan(demo.steps.length) }); say({ type: "preview", summary: demo.blurb, mod }); });
  }

  // Anything else: the website can't build it, so it says so.
  function reply() {
    later(400, () => say({ type: "progress", line: "Reading your request" }));
    later(1300, () => say({ type: "done", summary: `This is a demo, so it can only build what it shows. Get Morse to build that in ${demo.app} on your computer.` }));
  }

  const same = (a, b) => String(a || "").trim().toLowerCase() === String(b || "").trim().toLowerCase();

  window.morse = {
    platform: /Win/.test(navigator.userAgent) ? "win32" : /Mac/.test(navigator.userAgent) ? "darwin" : "linux",
    on(channel, fn) {
      if (!listeners.has(channel)) listeners.set(channel, new Set());
      listeners.get(channel).add(fn);
      return () => listeners.get(channel)?.delete(fn);
    },
    send(channel, payload) {
      switch (channel) {
        case "morse:ready": open(); watch(); break;
        case "morse:submit":
          quiet(); stopTyping();
          if (same(payload?.text, demo.request)) build(); else reply();
          break;
        case "morse:cancel": quiet(); later(200, () => say({ type: "cancelled" })); break;
        case "morse:keep":
          quiet();
          later(700, () => {
            mods = [...mods.filter((m) => m.id !== mod.id), { ...mod, active: true }];
            say({ type: "kept" });
            later(1200, open);
          });
          break;
        case "morse:undo": quiet(); later(600, () => say({ type: "reverted" })); break;
        case "morse:close": quiet(); stopTyping(); emit("morse:hide"); later(900, open); break;
        case "morse:mod": {
          const id = payload?.id;
          if (payload?.action === "toggle") mods = mods.map((m) => (m.id === id ? { ...m, active: m.active === false } : m));
          else if (payload?.action === "remove") mods = mods.filter((m) => m.id !== id);
          emit("morse:mods", { mods });
          break;
        }
        default: break; // settings, size, drag, interactive: nothing to do on a web page
      }
    },
    invoke: () => Promise.reject(new Error("This is a demo.")),
  };

  // The overlay puts the cursor in its composer, and on Keep when the feature
  // is ready. On the website that would pull the page to whichever demo spoke
  // last, so it only happens once someone is using this demo.
  const focus = HTMLElement.prototype.focus;
  HTMLElement.prototype.focus = function (options) {
    if (document.hasFocus()) focus.call(this, { ...options, preventScroll: true });
  };

  // ---------------------------------------------------------------- the first request, typed in view

  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  let touched = false; // the person used this demo: no more typing for them
  let typing = 0;
  const stopTyping = () => { clearTimeout(typing); typing = 0; };
  for (const type of ["pointerdown", "keydown"]) addEventListener(type, () => { touched = true; stopTyping(); }, { capture: true });

  // The composer is React's: set its value the way typing does, so React sees it.
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
  function type(text, then) {
    const box = document.querySelector("textarea");
    if (!box || touched) return;
    let n = reduced ? text.length : 0;
    const step = () => {
      if (touched) return;
      n = Math.min(text.length, n + 1);
      setValue.call(box, text.slice(0, n));
      box.dispatchEvent(new Event("input", { bubbles: true }));
      typing = n < text.length ? setTimeout(step, 32) : setTimeout(then, 450);
    };
    step();
  }
  const send = () => { if (!touched) document.querySelector('button[aria-label="Send"]')?.click(); };

  let played = false;
  function watch() {
    if (played) return;
    const go = () => {
      if (played || touched) return;
      played = true;
      typing = setTimeout(() => type(demo.request, send), 600);
    };
    if (!("IntersectionObserver" in window)) return go();
    const seen = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) { seen.disconnect(); go(); }
    }, { threshold: 0.6 });
    seen.observe(document.documentElement);
  }
})();
