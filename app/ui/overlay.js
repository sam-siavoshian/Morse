// The overlay's renderer. One card that changes with the flow. It talks to the
// shell through the narrow `window.morse` bridge (preload.cjs): the shell sends
// the target and the session's events; the renderer sends the person's intent
// (submit, answer, keep, undo, cancel). No business logic lives here — the
// service decides everything; this just draws it in plain words.

const api = window.morse;
if (new URLSearchParams(location.search).has("shot")) document.body.classList.add("shot");
const $ = (sel, root = document) => root.querySelector(sel);
const bar = $("#bar");
const card = $("#card");
const partsLayer = $("#parts");

const S = {
  name: "bar",
  target: null,
  caps: null,
  settings: { agent: "auto", model: "auto", hotkey: "" },
  sessionId: null,
  log: [],
  current: "",
  startedAt: 0,
  question: null,
  permission: null,
  preview: null,
  error: null,
  mods: [],
};

// ---- inline marks ----------------------------------------------------------
// The radar: 4×4 pixels, corners off, inner four bright, outer eight dim. Fixed
// phases so screenshots are deterministic.
const OUTER = new Set([1, 2, 4, 7, 8, 11, 13, 14]);
const CORNER = new Set([0, 3, 12, 15]);
function radar(size = 16) {
  let r = "";
  const phases = [0, 0.2, 0.4, 0.6, 0.1, 0.5, 0.3, 0.7, 0.45, 0.15, 0.6, 0.25, 0.35, 0.55, 0.05, 0.65];
  for (let i = 0; i < 16; i++) {
    if (CORNER.has(i)) continue;
    const o = OUTER.has(i);
    r += `<rect x="${(i % 4) * 4}" y="${Math.floor(i / 4) * 4}" width="3" height="3" rx="1" class="${o ? "o" : "c"}" style="animation-delay:${phases[i]}s"/>`;
  }
  return `<svg class="radar" viewBox="0 0 15 15" width="${size}" height="${size}" fill="currentColor" aria-hidden="true">${r}</svg>`;
}
const I = {
  send: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h13M12 5l7 7-7 7"/></svg>`,
  stop: `<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>`,
  mic: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>`,
  check: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12l5 5L20 6"/></svg>`,
  share: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="M8.6 10.6l6.8-4M8.6 13.4l6.8 4"/></svg>`,
  trash: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>`,
};

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

// Keycaps for the hotkey hint.
function keycaps(combo) {
  const parts = String(combo || "").split("+").filter(Boolean).map((p) =>
    ({ Ctrl: "Ctrl", Alt: api.platform === "darwin" ? "⌥" : "Alt", Shift: "⇧", Meta: "⌘", Space: "Space" }[p] || p.replace(/^Key/, "").replace(/^Digit/, "")));
  return parts.map((p) => `<kbd>${esc(p)}</kbd>`).join("");
}

function capsLine(caps) {
  if (!caps) return "Say what you want changed";
  const ways = [];
  if (caps.web?.ok) ways.push("its interface and behavior");
  else if (caps.ui?.ok) ways.push("its buttons and layout");
  if (caps.native?.ok) ways.push("what it does under the hood");
  return ways.length ? `Change ${ways.join(" and ")}` : "Change what Morse can reach here";
}

// ---- render ----------------------------------------------------------------
function show() { bar.hidden = false; }
function hide() { bar.hidden = true; stopTimer(); }

let timer = null;
function startTimer() { stopTimer(); S.startedAt = Date.now(); timer = setInterval(paintElapsed, 250); }
function stopTimer() { if (timer) { clearInterval(timer); timer = null; } }
function paintElapsed() { const el = $(".elapsed"); if (el) el.textContent = `${((Date.now() - S.startedAt) / 1000).toFixed(0)}s`; }

function render() {
  switch (S.name) {
    case "bar": return renderBar();
    case "working": return renderWorking();
    case "question": return renderQuestion();
    case "permission": return renderPermission();
    case "preview": return renderPreview();
    case "error": return renderError();
    case "mods": return renderMods();
  }
}

function header() {
  const t = S.target || {};
  const icon = t.icon ? `<img src="${esc(t.icon)}" alt="" />` : radar(16);
  const model = (S.settings.model && S.settings.model !== "auto") ? S.settings.model : (S.settings.agent !== "auto" ? S.settings.agent : "Auto");
  return `<div class="head">
    <div class="appicon">${icon}</div>
    <div class="id">
      <span class="name">${esc(t.name || "This app")}</span>
      <span class="can">${esc(capsLine(S.caps))}</span>
    </div>
    <button class="chip" id="modelchip" title="Model">${esc(model)}</button>
  </div>`;
}

function renderBar() {
  card.innerHTML = `${header()}
  <div class="input">
    <textarea class="ask" id="ask" rows="1" placeholder="Tell Morse what to change…" aria-label="What would you like to change?"></textarea>
    <button class="iconbtn mic" id="mic" title="Hold to talk" aria-label="Voice input">${I.mic}</button>
    <button class="iconbtn go" id="go" title="Run" aria-label="Run" disabled>${I.send}</button>
  </div>
  <div class="foot">
    <span class="hint">Press ${keycaps(S.settings.hotkey)} over any app</span>
    <span class="hint"><kbd>Enter</kbd> run · <kbd>Esc</kbd> close</span>
  </div>`;
  const ask = $("#ask");
  const go = $("#go");
  ask.addEventListener("input", () => { go.disabled = !ask.value.trim(); });
  ask.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submit(); }
  });
  go.addEventListener("click", submit);
  $("#modelchip").addEventListener("click", () => api.send("morse:settings"));
  setTimeout(() => ask.focus(), 0);
}

function renderWorking() {
  const lines = S.log.slice(-4);
  card.innerHTML = `<div class="work">
    <div class="worktop">
      ${radar(18)}
      <span class="now">${esc(S.current || "Working")}</span>
      <span class="elapsed">0s</span>
      <button class="iconbtn" id="cancel" title="Stop" aria-label="Stop">${I.stop}</button>
    </div>
    <div class="log">${lines.map((l, i) => `<div class="line ${i === lines.length - 1 ? "cur" : ""}">${esc(l)}</div>`).join("")}</div>
  </div>`;
  $("#cancel").addEventListener("click", () => api.send("morse:cancel"));
  paintElapsed();
}

function renderQuestion() {
  const q = S.question || {};
  const choices = Array.isArray(q.choices) && q.choices.length;
  card.innerHTML = `<div class="panel">
    <div class="q">${esc(q.question || "")}</div>
    ${choices
      ? `<div class="choices">${q.choices.map((c) => `<button class="btn choice" data-v="${esc(c)}">${esc(c)}</button>`).join("")}</div>`
      : `<div class="answerrow"><input id="answer" autofocus placeholder="Type your answer…" aria-label="Your answer" /><button class="btn primary" id="answersend">Answer</button></div>`}
  </div>`;
  if (choices) card.querySelectorAll(".choice").forEach((b) => b.addEventListener("click", () => answer({ answer: b.dataset.v })));
  else {
    const inp = $("#answer");
    const send = () => answer({ answer: inp.value.trim() });
    inp.addEventListener("keydown", (e) => { if (e.key === "Enter") send(); });
    $("#answersend").addEventListener("click", send);
    setTimeout(() => inp.focus(), 0);
  }
}

function renderPermission() {
  const p = S.permission || {};
  card.innerHTML = `<div class="perm">
    <span class="eyebrow"><span class="key"></span>Permission needed</span>
    <div class="title">${esc(permTitle(p))}</div>
    <div class="why">${esc(permWhy(p))}</div>
    <div class="actions">
      <button class="btn primary" id="allow">${esc(permAllow(p))}</button>
      <button class="btn" id="deny">Not now</button>
    </div>
  </div>`;
  $("#allow").addEventListener("click", () => answer({ id: p.id, grant: true }));
  $("#deny").addEventListener("click", () => answer({ id: p.id, grant: false }));
  setTimeout(() => $("#allow").focus(), 0);
}

function renderPreview() {
  const m = S.preview || {};
  card.innerHTML = `<div class="preview">
    <div class="done"><span class="check">${I.check}</span><span class="ptitle">${esc(m.title || "Change ready")}</span></div>
    <div class="psum">${esc(m.summary || "It's live in the app. Keep it, ask for a change, or undo.")}</div>
    <div class="actions">
      <button class="btn primary" id="keep">Keep</button>
      <button class="btn" id="change">Change it</button>
      <button class="btn danger" id="undo">Undo</button>
    </div>
  </div>`;
  $("#keep").addEventListener("click", () => api.send("morse:keep"));
  $("#undo").addEventListener("click", () => api.send("morse:undo"));
  $("#change").addEventListener("click", () => { S.name = "bar"; render(); const a = $("#ask"); if (a) a.placeholder = "What should be different?"; });
  setTimeout(() => $("#keep").focus(), 0);
}

function renderError() {
  const e = S.error || {};
  card.innerHTML = `<div class="err">
    <span class="eyebrow"><span class="key"></span>Didn't work</span>
    <div class="msg">${esc(e.message || "Something went wrong.")}</div>
    <div class="fix">${esc(e.hint || "Point at the exact part and say it another way.")}</div>
    <div class="actions">
      <button class="btn primary" id="retry">Try again</button>
      <button class="btn" id="dismiss">Close</button>
    </div>
  </div>`;
  $("#retry").addEventListener("click", () => { S.name = "bar"; render(); });
  $("#dismiss").addEventListener("click", () => api.send("morse:close"));
  setTimeout(() => $("#retry").focus(), 0);
}

function renderMods() {
  const mods = S.mods || [];
  card.innerHTML = `<div class="mods">
    <h3>${esc(S.target?.name || "This app")} · mods</h3>
    ${mods.length ? mods.map((m) => `<div class="modrow" data-id="${esc(m.id)}">
      <button class="toggle" role="switch" aria-pressed="${m.active !== false}" aria-label="Turn ${esc(m.title)} ${m.active !== false ? "off" : "on"}" data-act="toggle"></button>
      <div class="mtitle"><b>${esc(m.title)}</b><small>${esc(m.request || "")}</small></div>
      <div class="m-actions">
        <button class="ghost" title="Share" data-act="share" aria-label="Share ${esc(m.title)}">${I.share}</button>
        <button class="ghost" title="Remove" data-act="remove" aria-label="Remove ${esc(m.title)}">${I.trash}</button>
      </div>
    </div>`).join("") : `<div class="empty">No mods here yet. Press the hotkey and ask for a change.</div>`}
  </div>`;
  card.querySelectorAll(".modrow").forEach((row) => {
    const id = row.dataset.id;
    row.querySelectorAll("[data-act]").forEach((b) => b.addEventListener("click", () => api.send("morse:mod", { action: b.dataset.act, id })));
  });
}

function permTitle(p) {
  return { relaunch: "Reopen this app once", accessibility: "Let Morse control this app", automation: "Let Morse control this app", native: "Look inside this app", hosts: "Reach the internet", secret: "A secret is needed" }[p.kind] || "Morse needs your permission";
}
function permWhy(p) {
  return {
    relaunch: "To change this app, Morse needs to close and reopen it once. Save your work first — nothing else changes.",
    accessibility: "macOS asks for Accessibility permission so Morse can read and drive this app's buttons and menus.",
    automation: "macOS asks for permission so Morse can control this app.",
    native: "This is the first time Morse looks inside this app's code. It only reads; it changes nothing until you keep a change.",
    hosts: `This feature wants to reach ${(p.hosts || []).join(", ")}. It runs on your computer and only talks to these.`,
    secret: `This feature needs ${p.name || "a secret"} to work. It stays on your computer.`,
  }[p.kind] || p.message || "Allow this to continue.";
}
function permAllow(p) { return { relaunch: "Reopen it", accessibility: "Open Settings", automation: "Allow", native: "Allow", hosts: "Allow", secret: "Add it" }[p.kind] || "Allow"; }

// ---- actions ---------------------------------------------------------------
function submit() {
  const ask = $("#ask");
  const text = ask?.value.trim();
  if (!text) return;
  S.log = []; S.current = "Thinking"; S.name = "working"; render(); startTimer();
  api.send("morse:submit", { text });
}
function answer(value) { api.send("morse:answer", value); S.name = "working"; S.current = "Working"; render(); }

// ---- event handling --------------------------------------------------------
function onEvent(e) {
  switch (e.type) {
    case "progress": S.log.push(e.line); S.current = e.line; if (S.name !== "working") { S.name = "working"; startTimer(); } render(); break;
    case "tool": S.current = e.label || e.name; S.log.push(e.label || e.name); if (S.name !== "working") { S.name = "working"; startTimer(); } render(); break;
    case "question": S.question = e; S.name = "question"; stopTimer(); render(); break;
    case "permission": S.permission = { ...e.permission, id: e.id }; S.name = "permission"; stopTimer(); render(); break;
    case "preview": S.preview = { title: e.mod?.title, summary: e.summary }; S.name = "preview"; stopTimer(); render(); break;
    case "done": S.preview = { title: e.summary || "Done", summary: "" }; if (e.mod) { S.name = "preview"; } else { S.name = "bar"; } stopTimer(); render(); break;
    case "error": S.error = e; S.name = "error"; stopTimer(); render(); break;
    case "cancelled": case "reverted": S.name = "bar"; render(); break;
    case "kept": hide(); break;
  }
}

// ---- bridge ----------------------------------------------------------------
api.on("morse:open", ({ target, capabilities, settings, sessionId }) => {
  S.target = target; S.caps = capabilities; S.settings = { ...S.settings, ...settings }; S.sessionId = sessionId;
  S.name = "bar"; S.log = []; S.preview = S.error = S.question = S.permission = null;
  show(); render();
});
api.on("session.event", ({ event }) => onEvent(event));
api.on("morse:mods", ({ mods }) => { S.mods = mods; });
api.on("morse:show-mods", ({ mods }) => { S.mods = mods || S.mods; S.name = "mods"; show(); render(); });
api.on("morse:hide", () => hide());
// Screenshot/dev helper: force a state with given data.
api.on("morse:render", ({ state, data }) => { Object.assign(S, data || {}); S.name = state; show(); render(); });

// Esc closes; click-through is toggled by the shell as the pointer enters/leaves.
document.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.preventDefault(); api.send("morse:close"); } });
bar.addEventListener("mouseenter", () => api.send("morse:interactive", { on: true }));
bar.addEventListener("mouseleave", () => api.send("morse:interactive", { on: false }));

// Tell the shell we're ready (it may show immediately).
api.send?.("morse:ready");
