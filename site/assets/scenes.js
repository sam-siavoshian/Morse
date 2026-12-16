// The demo scenes on the home page (site/pages.js, DEMOS). Each scene is a
// loop of steps; data-steps says how long each step shows, in ms. Inside it:
//
//   data-at="2" or "2-3"   gets the class "on" from step 2 (to step 3)
//   data-type-at="3"       types its data-text at step 3 (cleared after
//                          data-until, if set)
//   data-count-at="3"      counts from data-from to data-to at step 3
//   data-by-step="a|b|c"   shows the value for the current step
//
// Scenes are decoration (aria-hidden; each figure's caption says what
// happens). A scene plays only while it's on screen and the tab is visible.
// With reduced motion it shows its last step and stays there. It only ever
// sets text and classes.

const TYPE_MS = 42;
const COUNT_MS = 1100;

function range(spec, last) {
  const [a, b] = String(spec).split("-").map(Number);
  return [a, Number.isFinite(b) ? b : last];
}

const format = (n) => Math.round(n).toLocaleString("en-US");

export function createScene(root, { reduced = false, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const steps = (root.getAttribute("data-steps") || "").split(",").map(Number).filter((n) => n > 0);
  const last = steps.length - 1;
  let step = 0;
  let timers = []; // the step clock
  let anim = []; // typing and counting within the current step
  let playing = false;

  const later = (fn, ms) => { timers.push(setTimer(fn, ms)); };
  const animate = (fn, ms) => { anim.push(setTimer(fn, ms)); };
  const stopAnim = () => { for (const t of anim) clearTimer(t); anim = []; };
  const stopTimers = () => { for (const t of timers) clearTimer(t); timers = []; stopAnim(); };

  // Puts the scene at `n`. animate: type and count as they would play;
  // otherwise show where they end.
  function show(n, play) {
    stopAnim();
    step = n;
    root.setAttribute("data-step", String(n));
    for (const el of root.querySelectorAll("[data-at]")) {
      const [a, b] = range(el.getAttribute("data-at"), last);
      el.classList.toggle("on", n >= a && n <= b);
    }
    for (const el of root.querySelectorAll("[data-by-step]")) {
      const values = el.getAttribute("data-by-step").split("|");
      el.textContent = values[Math.min(n, values.length - 1)] ?? "";
    }
    for (const el of root.querySelectorAll("[data-type-at]")) {
      const at = Number(el.getAttribute("data-type-at"));
      const until = el.hasAttribute("data-until") ? Number(el.getAttribute("data-until")) : last;
      const text = el.getAttribute("data-text") || "";
      if (n < at || n > until) el.textContent = "";
      else if (n === at && play) {
        el.textContent = "";
        for (let i = 1; i <= text.length; i++) animate(() => { el.textContent = text.slice(0, i); }, i * TYPE_MS);
      } else el.textContent = text;
    }
    for (const el of root.querySelectorAll("[data-count-at]")) {
      const at = Number(el.getAttribute("data-count-at"));
      const from = Number(el.getAttribute("data-from")) || 0;
      const to = Number(el.getAttribute("data-to")) || 0;
      if (n < at) el.textContent = format(from);
      else if (n === at && play) {
        const frames = 24;
        for (let i = 1; i <= frames; i++) {
          const t = i / frames;
          animate(() => { el.textContent = format(from + (to - from) * (1 - (1 - t) ** 3)); }, (COUNT_MS * i) / frames);
        }
      } else el.textContent = format(to);
    }
  }

  function next() {
    later(() => {
      if (step >= last) {
        // Fade out, then start over.
        root.classList.add("is-resetting");
        later(() => { root.classList.remove("is-resetting"); show(0, true); next(); }, 450);
      } else {
        show(step + 1, true);
        next();
      }
    }, steps[step]);
  }

  return {
    get step() { return step; },
    play() {
      if (playing || !steps.length) return;
      playing = true;
      if (reduced) { show(last, false); return; }
      show(step, false);
      next();
    },
    pause() {
      if (!playing) return;
      playing = false;
      stopTimers();
      root.classList.remove("is-resetting");
      if (!reduced) show(step, false);
    },
  };
}

if (typeof document !== "undefined") {
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const scenes = [...document.querySelectorAll("[data-scene]")].map((root) => {
    root.classList.add("is-live");
    return { root, scene: createScene(root, { reduced }), onScreen: false };
  });
  const update = () => {
    for (const s of scenes) {
      if (s.onScreen && document.visibilityState === "visible") s.scene.play();
      else s.scene.pause();
    }
  };
  if ("IntersectionObserver" in window) {
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        const s = scenes.find((x) => x.root === e.target);
        if (s) s.onScreen = e.isIntersecting;
      }
      update();
    }, { threshold: 0.35 });
    for (const s of scenes) io.observe(s.root);
  } else {
    for (const s of scenes) s.onScreen = true;
  }
  document.addEventListener("visibilitychange", update);
  update();
}
