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
