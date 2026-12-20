// The overlay's state, as a pure reducer over what the shell sends: the target
// (morse:open), the session's events (session.event) and this app's mods. No
// business logic: the service decides, this only keeps what to draw.
//
// A session outlives the bar: closed, or another app's shown, it goes on in
// the service. Opened again, morse:open carries its `view` (the request on the
// go and the latest events that decide what is shown), which this folds in
// exactly as it folded them live.

/** One of the steps Morse made for this request (its plan tool), and where it is. */
export interface PlanStep { title: string; state: "done" | "now" | "next" }
const PLAN_STATES = ["done", "now", "next"];

export interface Target { name?: string; kind?: string; icon?: string }
export interface Capabilities { web?: { ok?: boolean }; native?: { ok?: boolean }; ui?: { ok?: boolean } }
/** One of Morse's models, as the service lists it (src/agent/models.js modelList). */
export interface ModelInfo {
  id: string;
  provider: string;
  providerName: string;
  /** The logo the menu shows for this model's maker ("openai", "zai"), or null. */
  mark?: string | null;
  label: string;
  tier: "top" | "fast";
  note?: string;
  available: boolean;
  credits: { input: number; output: number } | null;
}
export interface Catalog { models: ModelInfo[]; defaultModel: string }
/** Today's use of Morse's models against the day's limit, from Morse's server, and when that day (UTC) starts again. */
export interface Today { used: number; limit: number; resetsAt: string }
/**
 * needsSignIn: accounts are set up but the person is signed out, so this balance can't be spent: ask them to sign in.
 * today: missing when Morse's server couldn't say (the usage meter hides).
 */
export interface Credits { balance: number; spent?: number; needsSignIn?: boolean; today?: Today }

/**
 * What the usage meter shows: how much of what can be used today is used, in
 * percent, and when more comes. What can be used today is the day's limit, or
 * less when the account runs out first; then waiting won't bring more
 * (resetsAt null) and the way on is adding more.
 */
export interface Usage { percent: number; resetsAt: string | null }
export function usageOf(c?: Credits | null, now = Date.now()): Usage | null {
  const t = c?.today;
  if (!c || c.needsSignIn || !Number.isFinite(c.balance) || !t) return null;
  if (!(Number.isFinite(t.used) && t.used >= 0 && Number.isFinite(t.limit) && t.limit > 0 && Date.parse(t.resetsAt) > now)) return null;
  const leftToday = Math.max(0, t.limit - t.used);
  const balance = Math.max(0, c.balance);
  const runsOutFirst = balance <= 0 || balance < leftToday;
  const left = Math.min(leftToday, balance);
  const whole = t.used + left;
  // 100 only when nothing is left; a little use shows as 1, not 0.
  const percent = left <= 0 ? 100 : t.used <= 0 ? 0 : Math.min(99, Math.max(1, Math.round((t.used / whole) * 100)));
  return { percent, resetsAt: runsOutFirst ? null : t.resetsAt };
}

/** "Resets in 5 hr 12 min": when the day's limit starts again, from now. */
export function resetsIn(resetsAt: string, now = Date.now()): string {
  const min = Math.max(0, Math.ceil((Date.parse(resetsAt) - now) / 60_000));
  if (min < 1) return "Resets in under a minute";
  const h = Math.floor(min / 60), m = min % 60;
  return `Resets in ${h ? `${h} hr${m ? ` ${m} min` : ""}` : `${m} min`}`;
}

/** Below this many credits the composer's credits label becomes "Add credits". */
export const LOW_CREDITS = 10;
export const lowOnCredits = (c?: Credits | null) => !!c && !c.needsSignIn && Number.isFinite(c.balance) && c.balance < LOW_CREDITS;

export interface Settings {
  effectiveHotkey?: string;
  hotkey?: string;
  reduceMotion?: boolean;
  model?: string;
  /** Morse's models and the person's credits, sent with the settings when the overlay opens. */
  catalog?: Catalog;
  credits?: Credits;
  [k: string]: unknown;
}

/** The model the menu shows as chosen: the saved one while it is on the list, else the default. */
export function chosenModel(settings: Settings): string | undefined {
  const models = settings.catalog?.models || [];
  return models.some((m) => m.id === settings.model && m.available) ? settings.model : settings.catalog?.defaultModel;
}

export interface ModPart { kind: "web" | "native" | "ui" | "backend"; feature?: string; title?: string; summary?: string; storage?: boolean }
/** Where the person finds what a change added (the agent says; src/mods/schema.js normalizeFind). */
export interface Find { say?: string; selector?: string }
export interface Mod { id: string; title: string; request?: string; active?: boolean; parts?: ModPart[]; match?: { name?: string }; find?: Find }

export interface Question { id?: string; question: string; choices?: string[] }
export interface Permission {
  id?: string;
  kind: string;
  app?: string;
  /** A Morse Backend feature asking for what it needs (kind "feature"). */
  feature?: string;
  hosts?: string[];
  /** A feature's local commands, folders and npm packages (kind "feature"). */
  commands?: string[];
  paths?: string[];
  packages?: boolean;
  secrets?: string[];
  /** The keys it asks for that are saved already (the Morse window's Keys): used without typing them. */
  saved?: string[];
  /** Friendly names for its keys ({ openai_api_key: "OpenAI key" }). */
  labels?: Record<string, string>;
  /** It asks to hear the app's sound while it is on: the words to show ("Hear Spotify's sound while this feature is on"). */
  hear?: { app?: string; words?: string };
  storage?: string | boolean;
  /** Morse wants to run a command, or read or change a file outside its own folder (kind "host"). */
  action?: "run" | "read" | "write" | "clipboard" | "window";
  command?: string;
  cwd?: string;
  path?: string;
  /** The variables it sets for the command, as NAME=value. */
  env?: string[];
  message?: string;
  name?: string;
  /** also: a feature that runs outside the app, whenever Morse runs (scope "system"). */
  system?: boolean;
  /** relaunch: a change kept from this session reopens the app the same way each time it starts. */
  again?: boolean;
}
export interface Preview { title: string; summary?: string; parts: ModPart[]; where?: string }
/**
 * code: "out_of_credits" when the run stopped for want of credits (the card
 * then offers to add some); "signed_out" when it needs a Morse account (the
 * card offers to sign in).
 */
export interface Failure { message: string; hint?: string; details?: string; code?: "out_of_credits" | "signed_out" }

/** "pick": which app Morse works on (opened from the dock, the Start menu or a second launch, or from the app's name in the header). */
/** "signin": sign in to a Morse account, in the overlay (from the bar's "Sign in for free credits", or a run that needs it). */
export type Screen = "closed" | "pick" | "signin" | "bar" | "working" | "question" | "permission" | "preview" | "error" | "mods";

/** Screens the person opened on top of the session's own: its events go on underneath, and Back returns to it. */
const ASIDE: Screen[] = ["pick", "signin", "mods"];

/** A session open in Morse, as the shell lists it (newest first). */
export interface SessionInfo {
  id: string;
  pid?: number;
  name: string;
  icon?: string;
  /** The service's word for where it is (src/service/sessions.js nextState). */
  state: string;
  /** Its last request, one line. */
  request?: string;
  /** The one this overlay shows. */
  current?: boolean;
}

/** How a session reads at a glance, in a word and a tone; null when there is nothing to say. */
export function sessionStatus(state: string): { word: string; tone: "live" | "attention" | "success" | "danger" } | null {
  switch (state) {
    case "working": return { word: "Building", tone: "live" };
    case "question": case "permission": return { word: "Needs you", tone: "attention" };
    case "preview": return { word: "Try it", tone: "success" };
    case "error": return { word: "Didn’t work", tone: "danger" };
    default: return null;
  }
}

/** What the service keeps of a session for drawing it again (Session.view()). */
export interface SessionView { request?: string; startedAt?: number; events?: AgentEvent[] }

export interface State {
  screen: Screen;
  /** The session could not be opened: Morse's service didn't answer. */
  offline: boolean;
  /**
   * The bar was drawn at the shortcut, before its session (morse:open with
   * pending); morse:session brings it. A request sent before then is `held`,
   * shown as working, and sent once the session is there.
   */
  pending: boolean;
  held: string | null;
  /** Shrunk to the small bar while Morse works (the shell sends morse:mini). */
  mini: boolean;
  /** Under pick, sign in or the features list: the session's own screen, where Back goes. */
  returnTo: Screen | null;
  target: Target;
  caps: Capabilities;
  settings: Settings;
  request: string;
  /** What the composer starts with: the last request again after Try again, else nothing. */
  draft: string;
  /** "Change it": the next request refines the preview that is live. */
  changing: Preview | null;
  line: string;
  /** Morse's own steps for this request, as it last said them; empty until it does. */
  plan: PlanStep[];
  startedAt: number;
  question: Question | null;
  permission: Permission | null;
  preview: Preview | null;
  error: Failure | null;
  mods: Mod[] | null;
  busy: "keep" | "undo" | null;
  /**
   * A word in the bar after a run: a quiet line for a stop or an undo, or, when
   * a run ended without adding anything, Morse's reply ("reply": an answer, or
   * why it couldn't add it). A reply is shown in full, never with a tick:
   * nothing was added, and it may say it couldn't be done.
   */
  notice: { text: string; tone: "neutral" | "done" | "reply" } | null;
}

export const initial: State = {
  screen: "closed", offline: false, pending: false, held: null, mini: false, returnTo: null, target: {}, caps: {}, settings: {}, request: "", draft: "", changing: null,
  line: "", plan: [], startedAt: 0, question: null, permission: null, preview: null, error: null, mods: null, busy: null, notice: null,
};

export type AgentEvent = { type: string; [k: string]: any };

export type Action =
  | { type: "open"; target?: Target; capabilities?: Capabilities; settings?: Settings; sessionId?: string | null; pick?: boolean; pending?: boolean; view?: SessionView | null; mini?: boolean }
  | { type: "mini"; on: boolean }
  /** The session for a bar drawn pending: what the service knows of the app, and the session (null: it couldn't open), with its view when it was open already. */
  | { type: "session"; target?: Target; capabilities?: Capabilities; settings?: Settings; sessionId?: string | null; view?: SessionView | null }
  /** A held request went to the shell (or was dropped: no session). */
  | { type: "sent" }
  | { type: "pick" }
  | { type: "signin" }
  | { type: "event"; event: AgentEvent; now?: number }
  /** Several events that came within one frame, in order, each with the time it came. */
  | { type: "events"; events: { event: AgentEvent; now: number }[] }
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
  | { type: "dismiss-notice" }
  | { type: "render"; state: Screen; data?: Partial<State> };

/** The plan as the overlay may draw it: short titles with a known state (the service checks it too). */
function planFrom(steps: unknown): PlanStep[] | null {
  if (!Array.isArray(steps)) return null;
  const out = steps
    .filter((st) => st && typeof st.title === "string" && st.title.trim())
    .slice(0, 7)
    .map((st) => ({ title: String(st.title).trim().slice(0, 80), state: (PLAN_STATES.includes(st.state) ? st.state : "next") as PlanStep["state"] }));
  return out.length ? out : null;
}

function previewFrom(event: AgentEvent): Preview {
  const mod = (event.mod || {}) as Partial<Mod>;
  const where = typeof mod.find?.say === "string" ? mod.find.say.trim().slice(0, 160) : "";
  return { title: mod.title || event.summary || "Your new feature", summary: event.mod ? event.summary : undefined, parts: Array.isArray(mod.parts) ? mod.parts : [], ...(where && { where }) };
}

/** Open a screen on top of the session's own, remembering it for Back (only the first: mods from pick goes back to the session). */
function aside(s: State, screen: Screen): State {
  return { ...s, screen, returnTo: ASIDE.includes(s.screen) ? s.returnTo : s.screen };
}

/** "Done" alone says nothing: say there is nothing to keep. */
function nothingAdded(summary: unknown): NonNullable<State["notice"]> {
  const text = typeof summary === "string" ? summary.trim() : "";
  if (!text || /^done\.?$/i.test(text)) return { text: "Done. Nothing to keep.", tone: "neutral" };
  return { text: /[.!?]$/.test(text) ? text : `${text}.`, tone: "reply" };
}

/**
 * A screen waiting on the person: a question, a permission, or the new feature
 * to keep, change or undo. Morse goes on working behind it (it checks its work
 * with a screenshot right after a preview, and calls tools in parallel with a
 * question), and none of that takes the screen away: only the person does.
 */
function holds(s: State): boolean {
  return (s.screen === "permission" && !!s.permission) || (s.screen === "question" && !!s.question) || (s.screen === "preview" && !!s.preview);
}

function working(s: State, now: number): State {
  return s.screen === "working" ? s : { ...s, screen: "working", startedAt: s.startedAt || now };
}

/** A session drawn again from its view: its request, then its events, as they came. */
// A view with something in it: a request, or what came of one.
const hasWork = (view?: SessionView | null): boolean => !!view && (!!view.request || (Array.isArray(view.events) && view.events.length > 0));

function resumed(s: State, view: SessionView): State {
  const events = Array.isArray(view.events) ? view.events.filter((e) => e && typeof e.type === "string").slice(0, 32) : [];
  if (typeof view.request === "string" && view.request) {
    s = reduce(s, { type: "submit", text: view.request, now: Number.isFinite(view.startedAt) && view.startedAt ? view.startedAt : Date.now() });
  }
  for (const event of events) s = reduce(s, { type: "event", event });
  return s;
}

export function reduce(s: State, a: Action): State {
  switch (a.type) {
    case "open": {
      const opened: State = {
        ...initial,
        screen: a.pick ? "pick" : "bar",
        pending: !!a.pending && !a.pick,
        offline: !a.sessionId && !(a.pending && !a.pick),
        mini: !a.pick && a.mini === true,
        target: a.target || {},
        caps: a.capabilities || {},
        settings: { ...s.settings, ...(a.settings || {}) },
      };
      return a.view && !a.pick && a.sessionId ? resumed(opened, a.view) : opened;
    }
    case "mini":
      return s.screen === "closed" ? s : { ...s, mini: a.on };
    case "session": {
      // Only for the bar it was opened for: closed or opened again since, it's not this one's.
      if (!s.pending) return s;
      const next: State = {
        ...s,
        pending: false,
        offline: !a.sessionId,
        target: { ...s.target, ...(a.target || {}) },
        caps: a.capabilities || {},
        settings: { ...s.settings, ...(a.settings || {}) },
      };
      if (!a.sessionId || !hasWork(a.view)) return next;
      // The app had a session going: drawn where it was. A request typed in the
      // meantime isn't sent over it; it waits in the box for later.
      const back = resumed({ ...initial, screen: "bar", target: next.target, caps: next.caps, settings: next.settings, mods: s.mods }, a.view!);
      return { ...back, draft: s.held ?? s.draft };
    }
    case "sent":
      return { ...s, held: null };
    case "submit":
      // Before the session is there, the request waits in `held` (the overlay sends it once it is).
      return { ...s, screen: "working", request: a.text, draft: "", line: "", plan: [], startedAt: a.now ?? Date.now(), error: null, question: null, permission: null, preview: null, notice: null, held: s.pending ? a.text : null };
    case "answered":
      return { ...s, screen: "working", question: null, permission: null };
    case "change":
      return { ...s, screen: "bar", changing: s.preview };
    case "back":
      return { ...s, screen: s.returnTo ?? "bar", returnTo: null };
    case "signin":
      // Between runs only: signing in changes how the next run is paid for.
      // Signed in from a run that needed it, Back is the bar, to send it again.
      if (s.screen === "error") return { ...s, screen: "signin", returnTo: "bar" };
      return s.screen === "bar" || s.screen === "mods" ? aside(s, "signin") : s;
    case "pick":
      // Another app, or another session, any time: this one goes on in the background.
      return s.screen === "pick" || s.screen === "signin" || s.screen === "closed" ? s : aside(s, "pick");
    case "dismiss-notice":
      return { ...s, notice: null };
    case "retry":
      return { ...s, screen: "bar", error: null, draft: s.request };
    case "busy":
      return { ...s, busy: a.busy };
    case "settings":
      return { ...s, settings: { ...s.settings, ...a.patch } };
    case "mods":
      return { ...s, mods: a.mods };
    case "show-mods":
      return { ...aside(s, "mods"), mods: a.mods ?? s.mods ?? [] };
    case "hide":
      return { ...s, screen: "closed", busy: null, mini: false, returnTo: null };
    case "render":
      return { ...s, ...(a.data || {}), screen: a.state };
    case "events":
      return a.events.reduce((st, { event, now }) => reduce(st, { type: "event", event, now }), s);
    case "event": {
      // Under a screen the person opened, the session's own screen follows its
      // events out of sight; that screen stays until they go back (kept closes all).
      if (ASIDE.includes(s.screen) && s.returnTo && a.event.type !== "kept") {
        const under = reduce({ ...s, screen: s.returnTo, returnTo: null }, a);
        return { ...under, screen: s.screen, returnTo: under.screen };
      }
      const e = a.event;
      const now = a.now ?? Date.now();
      switch (e.type) {
        case "progress":
        case "tool": {
          const line = String(e.type === "tool" ? e.label || e.name || "" : e.line || "");
          // The same state back when nothing on screen changes, so nothing is drawn again.
          const at = holds(s) ? s : working(s, now);
          return line && line !== at.line ? { ...at, line } : at;
        }
        case "plan": {
          const plan = planFrom(e.steps);
          if (!plan) return s;
          if (holds(s)) return { ...s, plan };
          return { ...working(s, now), plan };
        }
        case "question":
          return { ...s, screen: "question", question: { id: e.id, question: String(e.question || ""), choices: Array.isArray(e.choices) ? e.choices : undefined } };
        case "permission":
          return { ...s, screen: "permission", permission: { ...(e.permission || {}), id: e.id } };
        case "preview":
          return { ...s, screen: "preview", preview: previewFrom(e), changing: null, busy: null };
        case "done": {
          // A run on Morse's models says what it cost; the balance and today's usage follow.
          const spent = Number(e.usage?.credits);
          if (Number.isFinite(spent) && spent > 0 && s.settings.credits) {
            const c = s.settings.credits;
            const today = c.today ? { ...c.today, used: Math.round((c.today.used + spent) * 100) / 100 } : undefined;
            s = { ...s, settings: { ...s.settings, credits: { ...c, balance: Math.round((c.balance - spent) * 100) / 100, ...(today && { today }) } } };
          }
          return e.mod
            ? { ...s, screen: "preview", preview: previewFrom(e), busy: null, changing: null }
            : { ...s, screen: "bar", changing: null, busy: null, notice: nothingAdded(e.summary) };
        }
        case "error":
          return { ...s, screen: "error", busy: null, error: { message: String(e.message || ""), hint: e.hint, details: e.details, ...((e.code === "out_of_credits" || e.code === "signed_out") && { code: e.code as Failure["code"] }) } };
        case "cancelled":
          return { ...s, screen: "bar", busy: null, preview: null, changing: null, notice: { text: "Stopped. Nothing changed.", tone: "neutral" } };
        case "reverted":
          return { ...s, screen: "bar", busy: null, preview: null, changing: null, notice: { text: e.warning ? String(e.warning) : "Undone.", tone: e.warning ? "neutral" : "done" } };
        case "kept":
          return { ...s, screen: "closed", busy: null, mini: false, returnTo: null };
        // A session drawn again: a prompt shown earlier was answered since, and the work went on.
        case "answered":
          return s.screen === "question" || s.screen === "permission" || s.screen === "preview" ? { ...s, screen: "working", question: null, permission: null } : s;
        default:
          return s;
      }
    }
  }
}

