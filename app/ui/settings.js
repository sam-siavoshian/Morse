const api = window.morse;
const form = document.getElementById("form");
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

document.getElementById("mark").innerHTML = radar();
function radar() {
  const OUT = new Set([1, 2, 4, 7, 8, 11, 13, 14]), C = new Set([0, 3, 12, 15]);
  let r = "";
  for (let i = 0; i < 16; i++) { if (C.has(i)) continue; r += `<rect x="${(i % 4) * 4}" y="${Math.floor(i / 4) * 4}" width="3" height="3" rx="1" opacity="${OUT.has(i) ? 0.5 : 1}"/>`; }
  return `<svg viewBox="0 0 15 15" fill="currentColor">${r}</svg>`;
}

const KEY = (combo) => String(combo || "").split("+").filter(Boolean).map((p) => `<kbd>${esc({ Alt: api.platform === "darwin" ? "⌥" : "Alt", Meta: "⌘", Shift: "⇧" }[p] || p.replace(/^Key/, ""))}</kbd>`).join("");

let S = {};
function render() {
  const sel = (id, label, hint, value, opts) => `<div class="row"><div class="lbl"><b>${label}</b><small>${hint}</small></div>
    <select data-k="${id}">${opts.map(([v, t]) => `<option value="${v}" ${v === value ? "selected" : ""}>${esc(t)}</option>`).join("")}</select></div>`;
  form.innerHTML = `
  <div class="group">
    <div class="row"><div class="lbl"><b>Shortcut</b><small>Opens Morse over the app you're in</small></div><div class="hotkey">${KEY(S.effectiveHotkey)}</div></div>
  </div>
  <div class="group">
    ${sel("agent", "Agent", "The coding agent Morse writes with", S.agent, [["auto", "Automatic"], ["claude-code", "Claude Code"], ["codex", "Codex"], ["anthropic", "Anthropic API"], ["openai", "OpenAI API"]])}
    ${sel("model", "Model", "Leave on Automatic to let Morse choose", S.model, [["auto", "Automatic"], ["opus", "Opus"], ["sonnet", "Sonnet"]])}
  </div>
  <div class="group">
    ${sel("backendMode", "Morse Backend", "Where features that need a backend run", S.backendMode, [["auto", "Automatic"], ["docker", "Docker"], ["node", "Node process"], ["off", "Off"]])}
    ${sel("transcription", "Voice", "Transcription for voice input", S.transcription, [["auto", "Automatic"], ["local", "On this computer"], ["openai", "OpenAI"], ["off", "Off"]])}
  </div>
  <div class="group">
    <div class="row"><div class="lbl"><b>Start at login</b><small>Keep Morse ready in the background</small></div>
      <button class="switch" role="switch" aria-checked="${!!S.startAtLogin}" data-k="startAtLogin"></button></div>
  </div>`;
  form.querySelectorAll("select").forEach((el) => el.addEventListener("change", () => api.send("settings:set", { [el.dataset.k]: el.value })));
  form.querySelectorAll(".switch").forEach((el) => el.addEventListener("click", () => { const v = el.getAttribute("aria-checked") !== "true"; el.setAttribute("aria-checked", v); api.send("settings:set", { [el.dataset.k]: v }); }));
}

api.on("settings:state", (s) => { S = s || {}; render(); });
render();
api.send("settings:ready");
