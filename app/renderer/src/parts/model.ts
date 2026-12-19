// What the parts window draws: the overlay parts a mod put over one app's
// window (src/adapters/ui/overlay.js describes them), each at its rectangle in
// this window, in CSS pixels. The shell (app/parts.js) does the placing; this
// page only draws and reports clicks.

export type ElementType = "button" | "panel" | "text" | "label" | "toggle" | "group" | "timer";
export type TimerMode = "stopwatch" | "countdown" | "clock";

export interface PartElement {
  type: ElementType;
  key: string;
  label?: string;
  text?: string;
  title?: string;
  icon?: string;
  tone?: "primary" | "secondary" | "quiet";
  checked?: boolean;
  elements?: PartElement[];
  onClick?: unknown;
  /** timer: what it shows (stopwatch by default), a countdown's length, and whether it starts by itself. */
  mode?: TimerMode;
  seconds?: number;
  autostart?: boolean;
}

export interface Overlay {
  anchor?: string;
  title?: string;
  mode?: "widgets" | "web";
  html?: string;
  css?: string;
  js?: string;
  interactive?: boolean;
  elements: PartElement[];
}
export interface Rect { x: number; y: number; width: number; height: number }
export interface Part { id: string; overlay: Overlay; rect: Rect }

/** What a click did, by "<part id> <element key>". */
export type Outcome = { state: "running" } | { state: "done" } | { state: "failed"; error: string };

export const outcomeKey = (id: string, key: string) => `${id} ${key}`;

export const isWebOverlay = (o: Overlay) =>
  o.mode === "web" || typeof o.html === "string" || typeof o.js === "string";

/** A bar (buttons in a row) unless the overlay holds a panel. */
export const isPanel = (o: Overlay) => isWebOverlay(o) || o.elements.some((e) => e.type === "panel");

/** A part the page can draw: a rectangle and either web content or at least one element. */
export function validParts(input: unknown): Part[] {
  if (!Array.isArray(input)) return [];
  return input.filter((p): p is Part =>
    !!p && typeof p.id === "string" && !!p.rect && Number.isFinite(p.rect.x) && Number.isFinite(p.rect.width)
    && !!p.overlay
    && (isWebOverlay(p.overlay) || (Array.isArray(p.overlay.elements) && p.overlay.elements.length > 0)));
}

// ---------------------------------------------------------------- timers
// A timer keeps its own time in the page: how much had run before the last
// pause (`banked`) plus, while it runs, the time since it started (`since`).
// Times come from the clock each tick, never from counting ticks, so it doesn't drift.

export interface TimerRun { since: number | null; banked: number }

export const timerMode = (el: PartElement): TimerMode =>
  el.mode === "countdown" || el.mode === "clock" ? el.mode : "stopwatch";

/** A countdown's length in ms: whole seconds from 1 to a day, as the service checks. */
export function countdownMs(el: PartElement): number {
  const secs = el.seconds;
  return typeof secs === "number" && Number.isInteger(secs) && secs >= 1 && secs <= 86400 ? secs * 1000 : 0;
}

export const startRun = (el: PartElement, now: number): TimerRun =>
  ({ since: el.autostart && timerMode(el) !== "clock" ? now : null, banked: 0 });

/** How long it has run, in ms. */
export const ranFor = (run: TimerRun, now: number) => run.banked + (run.since === null ? 0 : Math.max(0, now - run.since));

/** Start it, or pause it. A countdown that ran out starts again from the top. */
export function toggleRun(run: TimerRun, el: PartElement, now: number): TimerRun {
  if (run.since !== null) return { since: null, banked: ranFor(run, now) };
  if (timerMode(el) === "countdown" && ranFor(run, now) >= countdownMs(el)) return { since: now, banked: 0 };
  return { since: now, banked: run.banked };
}

/** A countdown stops at zero. */
export function settleRun(run: TimerRun, el: PartElement, now: number): TimerRun {
  if (timerMode(el) !== "countdown" || run.since === null) return run;
  const total = countdownMs(el);
  return ranFor(run, now) >= total ? { since: null, banked: total } : run;
}

/**
 * A countdown a minute shorter (-1) or longer (1), on whole minutes: from
 * `floor` (a minute, or less when Morse made it shorter than that) up to a day.
 */
export function stepCountdown(secs: number, dir: -1 | 1, floor: number): number {
  const low = Math.max(1, Math.min(60, Math.floor(floor) || 60));
  if (dir > 0) return Math.min(86400, (Math.floor(secs / 60) + 1) * 60);
  return Math.max(low, (Math.ceil(secs / 60) - 1) * 60);
}

/**
 * How many ms from `now` until timerText changes (Infinity when it won't by
 * itself: a stopwatch or countdown that isn't running), so a timer wakes once
 * a second, as its seconds turn over, and not in between.
 */
export function nextTickIn(el: PartElement, run: TimerRun, now: number): number {
  const mode = timerMode(el);
  if (mode === "clock") return 1000 - (((now % 1000) + 1000) % 1000);
  if (run.since === null) return Number.POSITIVE_INFINITY;
  const ran = ranFor(run, now);
  if (mode === "countdown") {
    const left = countdownMs(el) - ran;
    return left <= 0 ? Number.POSITIVE_INFINITY : left % 1000 || 1000;
  }
  return 1000 - (ran % 1000);
}

/** 0:05, 12:34, 1:02:03. */
export function formatDuration(ms: number): string {
  const secs = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(secs / 3600), m = Math.floor((secs % 3600) / 60), s = secs % 60;
  const two = (n: number) => String(n).padStart(2, "0");
  return h ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}

/** What the timer shows now. A countdown rounds up, so it reads 0:00 only when it is over. */
export function timerText(el: PartElement, run: TimerRun, now: number): string {
  const mode = timerMode(el);
  if (mode === "clock") return new Date(now).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
  if (mode === "countdown") return formatDuration(Math.ceil(Math.max(0, countdownMs(el) - ranFor(run, now)) / 1000) * 1000);
  return formatDuration(ranFor(run, now));
}
