// The Morse bar in the home page's hero (site/pages.js): it types ideas the
// way the app's empty box does (app/renderer/src/overlay/ideas.ts), while the
// app name and icon above it move from app to app. The ideas come from the
// JSON the build puts on the page (BAR_IDEAS in site/ideas.js, from
// src/shared/ideas.json).
//
// Typing is decoration: the bar is aria-hidden and has a fixed label, so a
// screen reader doesn't hear letters. It stops while the bar is off screen
// or the tab is hidden. With reduced motion, whole ideas swap every 4
// seconds instead.

// The app's timing, in ms (TIMING in ideas.ts; tests/site/site.test.js checks they agree).
export const TIMING = { type: 38, erase: 16, hold: 2400, gap: 350, first: 1500, swap: 4000 };

// What the box shows `ms` after it started, and which idea that is (an index
// into `ideas`, or -1 while `first` shows). The text is exactly what the
// app's placeholderAt shows at that moment. The index also covers the pause
// before an idea, so the app name can change while the box is empty.
export function typingAt(first, ideas, ms, { reduced = false } = {}) {
  if (!ideas.length) return { text: first, index: -1 };
  if (reduced) {
    if (ms < TIMING.first) return { text: first, index: -1 };
    const index = Math.floor((ms - TIMING.first) / TIMING.swap) % ideas.length;
    return { text: ideas[index], index };
  }
  let t = Math.max(0, ms);
  if (t < TIMING.first) return { text: first, index: -1 };
  t -= TIMING.first;
  const eraseFirst = first.length * TIMING.erase;
  if (t < eraseFirst) return { text: first.slice(0, first.length - Math.floor(t / TIMING.erase)), index: -1 };
  t -= eraseFirst;
  const span = (s) => TIMING.gap + s.length * TIMING.type + TIMING.hold + s.length * TIMING.erase;
  t %= ideas.reduce((sum, s) => sum + span(s), 0);
  for (let index = 0; index < ideas.length; index++) {
    const idea = ideas[index];
    const len = idea.length;
    if (t < TIMING.gap) return { text: "", index };
    t -= TIMING.gap;
    if (t < len * TIMING.type) return { text: idea.slice(0, Math.floor(t / TIMING.type) + 1), index };
    t -= len * TIMING.type;
    if (t < TIMING.hold) return { text: idea, index };
    t -= TIMING.hold;
    if (t < len * TIMING.erase) return { text: idea.slice(0, len - Math.floor(t / TIMING.erase)), index };
    t -= len * TIMING.erase;
  }
  return { text: "", index: -1 };
}

function shuffle(list, random) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// The order the bar shows every idea in: one kind of app after another, so
// the app name changes each time, with an idea for any app after every 3.
// The first kind stays first (the page shows its first app before this
// script runs). groups: [{ apps: [name], ideas: [text] }]; any: [text].
// Returns [{ app, text }], each idea once.
export function sequence(groups, any, random = Math.random) {
  const kinds = groups.filter((g) => g.apps.length && g.ideas.length).map((g) => ({ apps: g.apps, ideas: shuffle(g.ideas, random) }));
  const order = kinds.length ? [kinds[0], ...shuffle(kinds.slice(1), random)] : [];
  const extra = shuffle(any, random);
  const out = [];
  const rounds = Math.max(0, ...order.map((k) => k.ideas.length));
  for (let r = 0; r < rounds; r++) {
    for (const k of order) {
      if (r >= k.ideas.length) continue;
      out.push({ app: k.apps[r % k.apps.length], text: k.ideas[r] });
      if (out.length % 4 === 3 && extra.length) out.push({ app: out[out.length - 1].app, text: extra.shift() });
    }
  }
  for (const text of extra) out.push({ app: out.length ? out[out.length - 1].app : "", text });
  return out;
}

// On the page. data: { groups: [{ app, icon, ideas }], any: [text] }.
function start(bar, data) {
  const groups = (data.groups || []).map((g) => ({ apps: [g.app], ideas: g.ideas || [] }));
  const icons = new Map((data.groups || []).map((g) => [g.app, g.icon]));
  const steps = sequence(groups, data.any || []);
  if (!steps.length) return;
  const appEl = bar.querySelector("[data-idea-app]");
  const iconEl = bar.querySelector("[data-idea-icon]");
  const textEl = bar.querySelector("[data-idea-text]");
  const firstApp = steps[0].app;
  const first = `Add a feature to ${firstApp}`;
  const texts = steps.map((s) => s.text);
  const reducedQuery = window.matchMedia("(prefers-reduced-motion: reduce)");

  let elapsed = 0;
  let last = null;
  let frame = 0;
  let onScreen = false;
  let shown = { text: null, app: null };

  function paint() {
    const now = typingAt(first, texts, elapsed, { reduced: reducedQuery.matches });
    const app = now.index < 0 ? firstApp : steps[now.index].app;
    if (app !== shown.app) {
      appEl.textContent = app;
      iconEl.setAttribute("src", `/assets/img/apps/${icons.get(app)}.webp`);
      shown.app = app;
    }
    if (now.text !== shown.text) {
      textEl.textContent = now.text;
      shown.text = now.text;
    }
  }

  function tick(time) {
    // A long gap (the tab was hidden, the laptop slept) doesn't skip ahead.
    if (last !== null) elapsed += Math.min(time - last, 100);
    last = time;
    paint();
    frame = requestAnimationFrame(tick);
  }

  function update() {
    const run = onScreen && document.visibilityState === "visible";
    if (run && !frame) { last = null; frame = requestAnimationFrame(tick); }
    if (!run && frame) { cancelAnimationFrame(frame); frame = 0; }
  }

  bar.classList.add("is-live");
  paint();
  if ("IntersectionObserver" in window) {
    new IntersectionObserver((entries) => { onScreen = entries.some((e) => e.isIntersecting); update(); }).observe(bar);
  } else {
    onScreen = true;
  }
  document.addEventListener("visibilitychange", update);
  reducedQuery.addEventListener?.("change", () => { shown = { text: null, app: null }; paint(); });
  update();
}

if (typeof document !== "undefined") {
  const bar = document.querySelector("[data-ideas-bar]");
  const json = document.getElementById("bar-ideas");
  if (bar && json) {
    try { start(bar, JSON.parse(json.textContent)); } catch { /* the bar keeps its first text */ }
  }
}
