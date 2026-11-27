// What the Morse window draws, from what the shell sends it.
//
// settings:state  the service's settings (settings.get), as today.
// morse:state     { backend: { running, mode }, features: Feature[] }: the Morse
//                 Backend and the features it hosts, sent in answer to
//                 tray:action { action: "backend.status" | "backend.start" |
//                 "backend.stop" | "feature.remove", id? }.

export interface Settings {
  effectiveHotkey?: string;
  hotkey?: string;
  agent?: string;
  model?: string;
  backendMode?: string;
  transcription?: string;
  startAtLogin?: boolean;
  loginSet?: boolean;
  reduceMotion?: boolean;
  /** "Share usage and crash reports": on unless set to false. */
  telemetry?: boolean;
}

/** A feature's state, as the Morse Backend's supervisor names it (backend/src/supervisor.js). */
export type FeatureState = "idle" | "starting" | "running" | "restarting" | "disabled";

export interface Feature {
  id: string;
  title: string;
  description?: string;
  /** The app whose mod uses it, when the service knows. */
  app?: string;
  state: FeatureState;
  permissions?: { hosts?: string[]; secrets?: string[]; capabilities?: string[] };
  /** Data it keeps, in a few words ("2.4 MB, 312 boards"). */
  stored?: string;
  lastError?: string | null;
}

export interface Backend { running: boolean; mode?: string }

export interface BackendView { backend: Backend; features: Feature[] }

export const FEATURE_STATUS: Record<FeatureState, { tone: "live" | "neutral" | "info" | "attention" | "idle"; word: string }> = {
  running: { tone: "live", word: "Running" },
  idle: { tone: "neutral", word: "Ready" },
  starting: { tone: "info", word: "Starting" },
  restarting: { tone: "info", word: "Restarting" },
  disabled: { tone: "attention", word: "Crashed" },
};

/** The backend payload the shell sends, made safe to draw. */
export function readBackend(p: any): BackendView | null {
  if (!p || typeof p !== "object" || !p.backend) return null;
  const features = Array.isArray(p.features) ? p.features : [];
  return {
    backend: { running: !!p.backend.running, mode: p.backend.mode },
    features: features
      .filter((f: any) => f && f.id)
      .map((f: any) => ({ ...f, title: f.title || f.id, state: (f.state in FEATURE_STATUS ? f.state : "idle") as FeatureState })),
  };
}

// ---------------------------------------------------------------- the Morse account
// account:state   { account, offers }: account.status and billing.plans, sent
//                 on settings:ready, when the window gets focus, and after each
//                 account:action (invoke: sendCode, verify, signOut, checkout,
//                 portal, status; it answers { ok, ... } or { error }).
// settings:page   { page }: show that page ("account"), e.g. from the overlay's "Add credits".

export interface Account {
  /** SUPABASE_URL and SUPABASE_ANON_KEY are set for the service. */
  configured: boolean;
  signedIn: boolean;
  email?: string | null;
  /** The plan's key and name, while it is active. */
  plan?: string | null;
  planName?: string | null;
  /** When the plan renews (ISO), or ends when cancelAtPeriodEnd. */
  renews?: string | null;
  cancelAtPeriodEnd?: boolean;
  /** Credits left: the account's when signed in, this computer's otherwise. null: not known now. */
  balance?: number | null;
  /** Signed in, but the account couldn't be reached. */
  offline?: boolean;
}

/** A plan (credits each month) or a pack (credits once). */
export interface Offer { key: string; name: string; usd: number; credits: number }
export interface Offers { plans: Offer[]; packs: Offer[] }
export interface AccountView { account: Account; offers: Offers }

const isOffer = (o: any): o is Offer => !!o && typeof o.key === "string" && typeof o.name === "string" && Number.isFinite(o.usd) && Number.isFinite(o.credits);

/** The account payload the shell sends, made safe to draw. */
export function readAccount(p: any): AccountView | null {
  const a = p?.account;
  if (!a || typeof a !== "object") return null;
  return {
    account: {
      configured: a.configured !== false,
      signedIn: !!a.signedIn,
      email: typeof a.email === "string" ? a.email : null,
      plan: typeof a.plan === "string" ? a.plan : null,
      planName: typeof a.planName === "string" ? a.planName : null,
      renews: typeof a.renews === "string" ? a.renews : null,
      cancelAtPeriodEnd: !!a.cancelAtPeriodEnd,
      balance: Number.isFinite(a.balance) ? a.balance : null,
      offline: !!a.offline,
    },
    offers: {
      plans: Array.isArray(p?.offers?.plans) ? p.offers.plans.filter(isOffer) : [],
      packs: Array.isArray(p?.offers?.packs) ? p.offers.packs.filter(isOffer) : [],
    },
  };
}

export const creditCount = (n: number) =>
  `${new Intl.NumberFormat("en", { maximumFractionDigits: Math.abs(n) < 10 ? 2 : 0 }).format(n)} ${n === 1 ? "credit" : "credits"}`;
export const dollars = (usd: number) => `$${new Intl.NumberFormat("en", { maximumFractionDigits: 2 }).format(usd)}`;
export function shortDate(iso: string) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : new Intl.DateTimeFormat("en", { month: "short", day: "numeric" }).format(d);
}

// update:state  Morse's own updates (app/updater.js), for the Settings row.
export type UpdateState = "off" | "idle" | "checking" | "downloading" | "up-to-date" | "ready";
export interface UpdateView {
  version: string;
  state: UpdateState;
  /** The version found, downloading or ready. */
  next: string | null;
  /** The person chose Restart while Morse was working: it restarts when it's done. */
  restartPending: boolean;
}

const UPDATE_STATES: readonly UpdateState[] = ["off", "idle", "checking", "downloading", "up-to-date", "ready"];

/** The update payload the shell sends, made safe to draw. */
export function readUpdate(p: any): UpdateView | null {
  if (!p || typeof p !== "object" || typeof p.version !== "string") return null;
  const state = UPDATE_STATES.includes(p.state) ? (p.state as UpdateState) : "idle";
  return { version: p.version, state, next: typeof p.next === "string" ? p.next : null, restartPending: p.restartPending === true };
}
