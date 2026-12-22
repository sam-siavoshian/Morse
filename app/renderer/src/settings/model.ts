// What the Morse window draws, from what the shell sends it.
//
// settings:state   the service's settings (settings.get), and hotkeyTaken.
// morse:state      { backend: { running, mode }, features: Feature[], mods }:
//                  the Morse Backend, the server features it hosts, and your
//                  features in each app (mods.list). Sent in answer to
//                  features:action { action: "status" | "backend.start" |
//                  "backend.stop" | "feature.remove" | "mod.toggle" |
//                  "mod.remove" | "self.run", id? }, and when they change.

export interface Settings {
  effectiveHotkey?: string;
  hotkey?: string;
  model?: string;
  backendMode?: string;
  transcription?: string;
  startAtLogin?: boolean;
  loginSet?: boolean;
  /** Another app holds the shortcut, so it doesn't open Morse (the shell says). */
  hotkeyTaken?: boolean;
  /** "Share usage and crash reports": on unless set to false. */
  telemetry?: boolean;
  /** From when Morse records its own windows, for someone who still has to be told (the shell says; ISO). */
  recordingsFrom?: string;
  /** "Changes to Morse": the changes the person made to Morse itself, on unless set to false. */
  selfChanges?: boolean;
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

// ---------------------------------------------------------------- the Accessibility permission
// perms:state  { accessibility }: macOS's Accessibility permission, sent on
//              settings:ready, when the window gets focus, and as it changes.
//              perms:allow asks for it (app/accessibility.js).

/** "on", "off", "waiting" (the person is turning it on), or null: not this computer's to give (or not known). */
export type Access = "on" | "off" | "waiting" | null;

export const readAccess = (v: unknown): Access => (v === "on" || v === "off" || v === "waiting" ? v : null);

/** A feature in an app (a mod): what the person kept. */
export interface Mod {
  id: string;
  title: string;
  /** The app it is in, as a person reads it ("Spotify", "youtube.com"); "Morse" for a change to Morse itself. */
  app: string;
  /** Groups features by app (the shell's appKey; app/feature-apps.js). */
  appKey: string;
  on: boolean;
  /** Where it is in the app, in words ("Show me"). */
  say?: string;
  /** The server features it uses (its backend parts). */
  server: string[];
}

export interface BackendView { backend: Backend; features: Feature[]; mods: Mod[]; icons: Record<string, string> }

const clip = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");

/** One mod from mods.list, made safe to draw, or null. */
export function readMod(m: any): Mod | null {
  if (!m || typeof m !== "object" || typeof m.id !== "string" || !m.id) return null;
  const parts = Array.isArray(m.parts) ? m.parts : [];
  const say = clip(m.find?.say, 200);
  return {
    id: m.id.slice(0, 200),
    title: clip(m.title, 120) || "Untitled",
    app: clip(m.appName, 80) || (m.match?.id === "morse" ? "Morse" : clip(m.match?.name, 80)) || "Other apps",
    appKey: clip(m.appKey, 260) || (clip(m.appName, 80) || (m.match?.id === "morse" ? "Morse" : clip(m.match?.name, 80)) || "Other apps").toLowerCase(),
    on: m.active !== false,
    ...(say ? { say } : {}),
    server: parts.filter((x: any) => x?.kind === "backend" && typeof x.feature === "string").map((x: any) => x.feature.slice(0, 64)),
  };
}

/** Your features, by app, in the order each app first shows up: [key, name, features]. */
export function byApp(mods: Mod[]): [string, string, Mod[]][] {
  const groups = new Map<string, [string, string, Mod[]]>();
  for (const m of mods) (groups.get(m.appKey) ?? groups.set(m.appKey, [m.appKey, m.app, []]).get(m.appKey)!)[2].push(m);
  return [...groups.values()];
}

/** The icons the shell sent, by app key: images as data: URLs only, none too big. */
export function readIcons(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!v || typeof v !== "object" || Array.isArray(v)) return out;
  for (const [k, url] of Object.entries(v as Record<string, unknown>).slice(0, 200)) {
    if (typeof url === "string" && url.length <= 200_000 && /^data:image\/(png|x-icon|gif|jpeg|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/.test(url)) out[k.slice(0, 260)] = url;
  }
  return out;
}

/** Server features no feature in an app uses (left from one that was removed, or added by hand). */
export function serverOnly(view: BackendView): Feature[] {
  const used = new Set(view.mods.flatMap((m) => m.server));
  return view.features.filter((f) => !used.has(f.id));
}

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
  const mods = Array.isArray(p.mods) ? p.mods : [];
  return {
    mods: mods.slice(0, 500).map(readMod).filter((m: Mod | null): m is Mod => !!m),
    icons: readIcons(p.icons),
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
  /** Signed out: the other ways to sign in Morse's server has on ("google", "github"). */
  providers?: string[];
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
      providers: Array.isArray(a.providers) ? a.providers.filter((x: unknown): x is string => typeof x === "string").slice(0, 5) : [],
    },
    offers: {
      plans: Array.isArray(p?.offers?.plans) ? p.offers.plans.filter(isOffer) : [],
      packs: Array.isArray(p?.offers?.packs) ? p.offers.packs.filter(isOffer) : [],
    },
  };
}

// After Stripe's page opens in the browser, the Account page asks again every
// WATCH_EVERY_MS until what the person paid for shows (the plan or the balance
// changed), for WATCH_FOR_MS at most. Stripe tells Morse's account service a
// moment after paying; the person shouldn't have to click back in to see it.
export const WATCH_EVERY_MS = 4000;
export const WATCH_FOR_MS = 3 * 60_000;

/** What paying changes: the plan, its renewal, the balance. */
export function paidSignature(a: Account | null | undefined): string {
  if (!a) return "";
  return [a.plan ?? "", a.renews ?? "", a.cancelAtPeriodEnd ? "1" : "0", a.balance ?? ""].join("|");
}

/** Keep asking? Not once it changed, nor after WATCH_FOR_MS. */
export function keepWatching(watch: { since: number; before: string } | null, now: number, current: Account | null | undefined): boolean {
  if (!watch) return false;
  if (now - watch.since >= WATCH_FOR_MS) return false;
  return paidSignature(current) === watch.before;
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

// ---------------------------------------------------------------- keys
// keys:list (invoke) → { protection, keys, providers }: the keys saved for
// features to use. Values never come here: a key shows as its name, its
// provider and its last four characters (`hint`).

export type KeyProtection = "keychain" | "file";

export interface SavedKey {
  name: string;
  provider: string | null;
  label: string;
  /** The last characters, "…a1b2". */
  hint: string;
  addedAt: number;
  updatedAt: number;
  /** Features allowed to use it. */
  usedBy: { id: string; title: string }[];
}

export interface KeyProvider { id: string; label: string; name: string; hint?: string }

export interface KeysView { protection: KeyProtection; keys: SavedKey[]; providers: KeyProvider[] }

/** A key's name, as the service takes it: lowercase letters, digits, . _ and -, up to 128. */
export const KEY_NAME = /^[a-z0-9_.-]{1,128}$/;

const text = (v: unknown, max = 200) => (typeof v === "string" ? v.slice(0, max) : "");

/** The keys:list answer, made safe to draw (and nothing in it that looks like a whole key). */
export function readKeys(p: any): KeysView | null {
  if (!p || typeof p !== "object" || !Array.isArray(p.keys)) return null;
  const keys: SavedKey[] = p.keys
    .filter((k: any) => k && typeof k.name === "string" && KEY_NAME.test(k.name))
    .map((k: any) => ({
      name: k.name,
      provider: typeof k.provider === "string" ? k.provider : null,
      label: text(k.label, 80) || k.name,
      hint: text(k.hint, 8),
      addedAt: Number(k.addedAt) || 0,
      updatedAt: Number(k.updatedAt) || 0,
      usedBy: Array.isArray(k.usedBy) ? k.usedBy.filter((f: any) => f && typeof f.id === "string").map((f: any) => ({ id: f.id, title: text(f.title, 80) || f.id })) : [],
    }));
  const providers: KeyProvider[] = (Array.isArray(p.providers) ? p.providers : [])
    .filter((v: any) => v && typeof v.id === "string" && typeof v.name === "string" && KEY_NAME.test(v.name))
    .map((v: any) => ({ id: v.id, label: text(v.label, 40) || v.id, name: v.name, ...(typeof v.hint === "string" ? { hint: text(v.hint, 80) } : {}) }));
  return { protection: p.protection === "keychain" ? "keychain" : "file", keys, providers };
}

/** "Used by Translate and Summaries", or "Not used yet". */
export function usedByLine(k: SavedKey): string {
  const t = k.usedBy.map((f) => f.title);
  if (!t.length) return "Not used yet";
  if (t.length === 1) return `Used by ${t[0]}`;
  return `Used by ${t.slice(0, -1).join(", ")} and ${t[t.length - 1]}`;
}

/**
 * The plain words of a rejected invoke. Electron puts its own words first
 * ("Error invoking remote method 'keys:set': Error: That name can only use …"):
 * everything up to and including the last "Error: " goes.
 */
export function invokeMessage(e: unknown, fallback: string): string {
  const m = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  const at = m.lastIndexOf("Error: ");
  const words = (at >= 0 ? m.slice(at + "Error: ".length) : m).trim();
  return words || fallback;
}
