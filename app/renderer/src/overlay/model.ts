// The overlay's state, as a pure reducer over what the shell sends: the target
// (morse:open), the session's events (session.event) and this app's mods. No
// business logic: the service decides, this only keeps what to draw.

export type StepId = "read" | "backend" | "storage" | "wire" | "check";
export const STEP_ORDER: readonly StepId[] = ["read", "backend", "storage", "wire", "check"];

export interface Target { name?: string; kind?: string; icon?: string }
export interface Capabilities { web?: { ok?: boolean }; native?: { ok?: boolean }; ui?: { ok?: boolean } }
/** One of Morse's models, as the service lists it (src/agent/models.js modelList). */
export interface ModelInfo {
  id: string;
  provider: string;
  providerName: string;
  label: string;
  tier: "top" | "fast";
  note?: string;
  available: boolean;
  credits: { input: number; output: number } | null;
}
export interface Catalog { models: ModelInfo[]; defaultModel: string }
export interface Credits { balance: number; spent?: number }

/** Below this many credits the composer's credits label becomes "Add credits". */
export const LOW_CREDITS = 10;
export const lowOnCredits = (c?: Credits | null) => !!c && Number.isFinite(c.balance) && c.balance < LOW_CREDITS;

export interface Settings {
  effectiveHotkey?: string;
  hotkey?: string;
  reduceMotion?: boolean;
  agent?: string;
  model?: string;
  /** Morse's models and the person's credits, sent with the settings when the overlay opens. */
  catalog?: Catalog;
  credits?: Credits;
  [k: string]: unknown;
}

/** What the model menu shows as chosen: "model:<id>" for Morse's models, "agent:<name>" for the person's own agent. */
export function builderValue(settings: Settings): string {
  if (settings.agent === "openai") {
    const models = settings.catalog?.models || [];
    const id = models.some((m) => m.id === settings.model && m.available) ? settings.model : settings.catalog?.defaultModel;
    return `model:${id}`;
  }
  return `agent:${settings.agent || "auto"}`;
}

/** The settings a menu choice stands for. */
export function builderPatch(value: string, settings: Settings): { agent: string; model: string } {
  if (value.startsWith("model:")) return { agent: "openai", model: value.slice(6) };
  const agent = value.slice(6) || "auto";
  return { agent, model: settings.agent === "openai" ? "auto" : String(settings.model || "auto") };
}

export interface ModPart { kind: "web" | "native" | "ui" | "backend"; feature?: string; title?: string; summary?: string; storage?: boolean }
export interface Mod { id: string; title: string; request?: string; active?: boolean; parts?: ModPart[]; match?: { name?: string } }

export interface Question { id?: string; question: string; choices?: string[] }
export interface Permission {
  id?: string;
  kind: string;
  app?: string;
  /** A Morse Backend feature asking for what it needs (kind "feature"). */
  feature?: string;
  hosts?: string[];
  secrets?: string[];
  storage?: string | boolean;
  message?: string;
  name?: string;
  /** relaunch: a change kept from this session reopens the app the same way each time it starts. */
  again?: boolean;
}
export interface Preview { title: string; summary?: string; parts: ModPart[] }
export interface Failure { message: string; hint?: string; details?: string }

export type Screen = "closed" | "bar" | "working" | "question" | "permission" | "preview" | "error" | "mods";

export interface State {
  screen: Screen;
  /** The session could not be opened: Morse's service didn't answer. */
  offline: boolean;
  target: Target;
  caps: Capabilities;
  settings: Settings;
  request: string;
  /** What the composer starts with: the last request again after Try again, else nothing. */
  draft: string;
  /** "Change it": the next request refines the preview that is live. */
  changing: Preview | null;
  line: string;
  reached: StepId[];
  startedAt: number;
  question: Question | null;
  permission: Permission | null;
  preview: Preview | null;
  error: Failure | null;
  mods: Mod[] | null;
  busy: "keep" | "undo" | null;
  /** A quiet word in the bar after a run: finished with nothing to keep, or an undo's warning. */
  notice: { text: string; tone: "neutral" | "done" } | null;
}

export const initial: State = {
  screen: "closed", offline: false, target: {}, caps: {}, settings: {}, request: "", draft: "", changing: null,
  line: "", reached: [], startedAt: 0, question: null, permission: null, preview: null, error: null, mods: null, busy: null, notice: null,
};

export type AgentEvent = { type: string; [k: string]: any };

export type Action =
  | { type: "open"; target?: Target; capabilities?: Capabilities; settings?: Settings; sessionId?: string | null }
  | { type: "event"; event: AgentEvent; now?: number }
  | { type: "submit"; text: string; now?: number }
  | { type: "answered" }
  | { type: "change" }
  | { type: "back" }
  | { type: "retry" }
  | { type: "busy"; busy: "keep" | "undo" }
  | { type: "settings"; patch: Partial<Settings> }
  | { type: "mods"; mods: Mod[] }
  | { type: "show-mods"; mods?: Mod[] }
  | { type: "hide" }
  | { type: "render"; state: Screen; data?: Partial<State> };

/** Which part of the feature a tool call or a line is about. An event may say it (`step`). */
export function stepOf(event: AgentEvent): StepId | null {
  if (event.step && (STEP_ORDER as string[]).includes(event.step)) return event.step as StepId;
  const name = String(event.name || "");
  const words = `${event.label || ""} ${event.line || ""}`.toLowerCase();
  if (/storage|database|table|\bkv\b|\bblob\b/.test(name) || /storage|database|\btable\b|store /.test(words)) return "storage";
  if (/^backend_/.test(name) || /backend/.test(words)) return "backend";
  if (/^(dossier|target_info|ui_tree|web_inspect|native_inspect)$/.test(name) || /learning how|reading how|how .* works/.test(words)) return "read";
  if (/^(web_eval|native_hook|ui_act|mod_preview)$/.test(name) || /wiring|adding .* to the app/.test(words)) return "wire";
  if (/^(screenshot|mod_check)$/.test(name) || /checking|testing/.test(words)) return "check";
  return null;
}

function reach(reached: StepId[], step: StepId | null): StepId[] {
  if (!step || reached.includes(step)) return reached;
  return [...reached, step];
}

function previewFrom(event: AgentEvent): Preview {
  const mod = (event.mod || {}) as Partial<Mod>;
  return { title: mod.title || event.summary || "Your new feature", summary: event.mod ? event.summary : undefined, parts: Array.isArray(mod.parts) ? mod.parts : [] };
}

/** "Done" alone says nothing: say there is nothing to keep. */
function doneWords(summary: unknown): string {
  const text = typeof summary === "string" ? summary.trim() : "";
  if (!text || /^done\.?$/i.test(text)) return "Done. Nothing to keep.";
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

function working(s: State, now: number): State {
  return s.screen === "working" ? s : { ...s, screen: "working", startedAt: s.startedAt || now };
}

export function reduce(s: State, a: Action): State {
  switch (a.type) {
    case "open":
      return {
        ...initial,
        screen: "bar",
        offline: !a.sessionId,
        target: a.target || {},
        caps: a.capabilities || {},
        settings: { ...s.settings, ...(a.settings || {}) },
      };
    case "submit":
      return { ...s, screen: "working", request: a.text, draft: "", line: "", reached: [], startedAt: a.now ?? Date.now(), error: null, question: null, permission: null, preview: null, notice: null };
    case "answered":
      return { ...s, screen: "working", question: null, permission: null };
    case "change":
      return { ...s, screen: "bar", changing: s.preview };
    case "back":
      return { ...s, screen: "bar" };
    case "retry":
      return { ...s, screen: "bar", error: null, draft: s.request };
    case "busy":
      return { ...s, busy: a.busy };
    case "settings":
      return { ...s, settings: { ...s.settings, ...a.patch } };
    case "mods":
      return { ...s, mods: a.mods };
    case "show-mods":
      return { ...s, screen: "mods", mods: a.mods ?? s.mods ?? [] };
    case "hide":
      return { ...s, screen: "closed", busy: null };
    case "render":
      return { ...s, ...(a.data || {}), screen: a.state };
    case "event": {
      const e = a.event;
      const now = a.now ?? Date.now();
      switch (e.type) {
        case "progress":
        case "tool": {
          const line = String(e.type === "tool" ? e.label || e.name || "" : e.line || "");
          // The agent keeps working while a question or permission waits on the
          // person (it calls tools in parallel): the prompt stays until answered.
          if ((s.screen === "permission" && s.permission) || (s.screen === "question" && s.question)) return { ...s, line: line || s.line, reached: reach(s.reached, stepOf(e)) };
          return { ...working(s, now), line: line || s.line, reached: reach(s.reached, stepOf(e)) };
        }
        case "question":
          return { ...s, screen: "question", question: { id: e.id, question: String(e.question || ""), choices: Array.isArray(e.choices) ? e.choices : undefined } };
        case "permission":
          return { ...s, screen: "permission", permission: { ...(e.permission || {}), id: e.id } };
        case "preview":
          return { ...s, screen: "preview", preview: previewFrom(e), changing: null, busy: null };
        case "done": {
          // A run on Morse's models says what it cost; the balance shown follows.
          const spent = Number(e.usage?.credits);
          if (Number.isFinite(spent) && spent > 0 && s.settings.credits) {
            s = { ...s, settings: { ...s.settings, credits: { ...s.settings.credits, balance: Math.round((s.settings.credits.balance - spent) * 100) / 100 } } };
          }
          return e.mod
            ? { ...s, screen: "preview", preview: previewFrom(e), busy: null, changing: null }
            : { ...s, screen: "bar", changing: null, busy: null, notice: { text: doneWords(e.summary), tone: "done" } };
        }
        case "error":
          return { ...s, screen: "error", busy: null, error: { message: String(e.message || ""), hint: e.hint, details: e.details } };
        case "cancelled":
          return { ...s, screen: "bar", busy: null, preview: null, changing: null, notice: { text: "Stopped. Nothing changed.", tone: "neutral" } };
        case "reverted":
          return { ...s, screen: "bar", busy: null, preview: null, changing: null, notice: { text: e.warning ? String(e.warning) : "Undone.", tone: e.warning ? "neutral" : "done" } };
        case "kept":
          return { ...s, screen: "closed", busy: null };
        default:
          return s;
      }
    }
  }
}

/** The live steps of the feature being built: done, the one on now, the rest next. */
export function stepStates(reached: StepId[]): Record<StepId, "done" | "now" | "next"> {
  const last = reached.reduce((max, id) => Math.max(max, STEP_ORDER.indexOf(id)), 0);
  const out = {} as Record<StepId, "done" | "now" | "next">;
  STEP_ORDER.forEach((id, i) => { out[id] = i < last ? "done" : i === last ? "now" : "next"; });
  return out;
}
