// What Morse sends a model ahead of the conversation, in one place, for every
// runner that drives OpenAI's Responses API: the local one (runners/openai.js)
// and Morse's hosted server (cloud/), which builds them itself from the facts
// the app sends, so a changed copy of the app can't drop or rewrite them.
//
//   instructionsText({ target, dossier, mods })  the briefing, then every skill
//   developerMessage(text)                       the first item of `input`
//   modelTools()                                 Morse's tools + the workspace file tools
//   briefingContext(raw)                         only the facts the briefing reads,
//                                                cleaned so they stay data
//
// The instructions go first in `input` as a developer message, not in the
// top-level `instructions` field: models from GPT-6.2 on bill top-level
// instructions uncached on every step (see runners/openai.js). The text and
// the tool list must stay byte-identical across the steps of a run, so
// OpenAI's prompt cache keeps them.

import { buildBriefing } from "./briefing.js";
import { skillsText } from "./skills/index.js";
import { TOOL_DEFS, FILE_TOOLS } from "./tools.js";

export function instructionsText(context = {}) {
  return `${buildBriefing(context || {})}\n\n${skillsText()}`;
}

export function developerMessage(text) {
  return { role: "developer", content: [{ type: "input_text", text }] };
}

export function modelTools() {
  return [...TOOL_DEFS, ...FILE_TOOLS].map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.inputSchema }));
}

// ---------------------------------------------------------------- the facts

const str = (v, max) => (typeof v === "string" ? v.slice(0, max) : v == null ? undefined : String(v).slice(0, max));
// Words the briefing prints outside a fenced data block: one short token each.
const token = (v) => (typeof v === "string" && /^[A-Za-z0-9._+-]{1,32}$/.test(v) ? v : v == null ? undefined : "unknown");
// An adapter's reason is printed on the adapter's line: one line, plain characters.
const reason = (v) => (v == null ? undefined : String(v).replace(/[^\w .,:;()'/+-]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 160));

/** The target, dossier and saved mods as the briefing reads them, and nothing else. */
export function briefingContext(raw) {
  const t = raw?.target && typeof raw.target === "object" ? raw.target : {};
  const target = {};
  if (t.name != null) target.name = str(t.name, 200);
  if (t.version != null) target.version = str(t.version, 80);
  for (const k of ["kind", "format", "platform", "arch"]) if (t[k] != null) target[k] = token(t[k]);
  if (Array.isArray(t.runtimes)) {
    target.runtimes = t.runtimes.slice(0, 10).map((r) => (r && typeof r === "object"
      ? { type: str(r.type, 40), ...(r.version != null ? { version: str(r.version, 40) } : {}) }
      : { type: str(r, 40) }));
  }
  if (t.capabilities && typeof t.capabilities === "object") {
    target.capabilities = {};
    for (const k of ["web", "native", "ui"]) {
      const c = t.capabilities[k];
      if (!c || typeof c !== "object") continue;
      target.capabilities[k] = { ok: c.ok === true, ...(c.reason != null ? { reason: reason(c.reason) } : {}) };
    }
  }
  const d = raw?.dossier;
  const dossier = d && typeof d === "object" ? { summary: str(d.summary, 4000) ?? null } : null;
  const mods = (Array.isArray(raw?.mods) ? raw.mods : []).slice(0, 20).map((m) => ({
    title: str(m?.title || m?.id || "untitled", 120), active: m?.active !== false,
  }));
  return { target, dossier, mods };
}

export default { instructionsText, developerMessage, modelTools, briefingContext };
