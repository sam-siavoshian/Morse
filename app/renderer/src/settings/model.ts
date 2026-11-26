// What the Morse window draws, from what the shell sends it.
//
// settings:state  the service's settings (settings.get), as today.
// morse:state     { backend: { running, mode }, features: Feature[] }: the Morse
//                 Backend and the features it hosts, sent in answer to
//                 tray:action { action: "backend.status" | "backend.start" |
//                 "backend.stop" | "feature.remove", id? }.

/** One of Morse's models, as the service lists it (src/agent/models.js modelList). */
export interface ModelInfo {
  id: string;
  provider: string;
  providerName: string;
  label: string;
  tier: "top" | "fast";
  note?: string;
  available: boolean;
  /** Credits per million tokens, in and out; null while it isn't available. */
  credits: { input: number; output: number } | null;
}

export interface Catalog { models: ModelInfo[]; defaultModel: string; margin: number; creditUsd: number }

export interface Credits { balance: number; spent: number }

/** The model's cost against the others, in a word: what the list shows instead of prices per token. */
export function costWord(m: ModelInfo, all: readonly ModelInfo[]): string {
  if (!m.credits) return "";
  const prices = all.filter((x) => x.credits).map((x) => x.credits!.output).sort((a, b) => a - b);
  const at = prices.indexOf(m.credits.output) / Math.max(1, prices.length - 1);
  return at >= 0.99 ? "Costs the most" : at >= 0.5 ? "Costs more" : at > 0 ? "Costs less" : "Costs the least";
}

export interface Settings {
  /** Morse's models (sent with the settings by the shell). */
  catalog?: Catalog;
  credits?: Credits;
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
