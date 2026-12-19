// The parts window: the buttons and panels a mod added to someone else's app,
// drawn over that app's window. It has no ground of its own; each part sits at
// the rectangle the shell gives it, and everything outside the parts passes
// clicks through to the app (the shell shapes the window). A click goes back
// to the Morse service, which does what the part says on the app itself.
// The person can drag a part by its surface (not its buttons): the page only
// says when the press starts and ends; the shell moves it from the OS pointer.
// Everything is drawn from the kit; this file only composes it.

import { Button, CardTitle, FloatingBar, GlassPanel, IconButton, StatusLabel, Switch } from "@sam/design-system";
import {
  BookmarkIcon, CopyIcon, DownloadIcon, MinusIcon, PauseIcon, PlayIcon, PlusIcon, RefreshCwIcon, RotateCcwIcon, SaveIcon, SearchIcon, SendIcon,
  SparklesIcon, SquareArrowOutUpRightIcon, StarIcon, type LucideIcon,
} from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from "react";

import { morse } from "../lib/bridge";
import {
  buildWebOverlayDoc, countdownMs, isPanel, isWebOverlay, nextTickIn, outcomeKey, settleRun, startRun, stepCountdown, timerMode, timerText, toggleRun, validParts,
  type Outcome, type Part, type PartElement, type TimerRun,
} from "./model";

const ICONS: Record<string, LucideIcon> = {
  plus: PlusIcon, search: SearchIcon, sparkles: SparklesIcon, save: SaveIcon, send: SendIcon, star: StarIcon,
  bookmark: BookmarkIcon, copy: CopyIcon, download: DownloadIcon, play: PlayIcon, refresh: RefreshCwIcon, open: SquareArrowOutUpRightIcon,
};

// The shell sends the parts as soon as the page has loaded (app/parts.js, on
// did-finish-load), which can be before React has drawn and subscribed (sent
// from the load event itself, Chromium and WebKit both lose it). The last
// parts sent before then are kept from the page's start and drawn on mount.
let early: Part[] | null = null;
const offEarly = morse.on("morse:parts", (p) => { early = validParts(p?.parts); });

export function Parts() {
  const [parts, setParts] = useState<Part[]>(() => early ?? []);
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({});
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  useEffect(() => {
    offEarly();
    if (early) { setParts(early); early = null; }
    const offs = [
      morse.on("morse:parts", (p) => setParts(validParts(p?.parts))),
      morse.on("parts:result", (r) => {
        if (!r || typeof r.id !== "string" || typeof r.key !== "string") return;
        const k = outcomeKey(r.id, r.key);
        setOutcomes((o) => ({ ...o, [k]: r.ok ? { state: "done" } : { state: "failed", error: String(r.error || "That didn't work") } }));
        // A result says what happened for a moment, then the part is ready again.
        clearTimeout(timers.current.get(k));
        timers.current.set(k, setTimeout(() => setOutcomes((o) => { const n = { ...o }; delete n[k]; return n; }), r.ok ? 1400 : 4000));
      }),
    ];
    morse.send("parts:ready");
    return () => offs.forEach((f) => f());
  }, []);

  // The window takes clicks only where something is drawn: the shell shapes it
  // to these rectangles, and the app underneath gets every other click.
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const report = () => {
      const rects = [...el.querySelectorAll<HTMLElement>("[data-part-body]")].map((n) => n.getBoundingClientRect())
        .filter((r) => r.width > 0 && r.height > 0)
        .map((r) => ({ x: Math.floor(r.left), y: Math.floor(r.top), width: Math.ceil(r.width), height: Math.ceil(r.height) }));
      morse.send("parts:shape", { rects });
    };
    const ro = new ResizeObserver(report);
    el.querySelectorAll("[data-part-body]").forEach((n) => ro.observe(n));
    report();
    return () => ro.disconnect();
  }, [parts]);

  const click = (id: string, key: string) => {
    setOutcomes((o) => ({ ...o, [outcomeKey(id, key)]: { state: "running" } }));
    morse.send("parts:click", { id, key });
  };

  return (
    <div ref={root}>
      {parts.map((p) => (
        <div key={p.id} className="absolute flex items-end justify-center" style={{ left: p.rect.x, top: p.rect.y, width: p.rect.width, height: p.rect.height }}>
          <PartView part={p} outcomes={outcomes} onClick={click} />
        </div>
      ))}
    </div>
  );
}

function PartView({ part, outcomes, onClick }: { part: Part; outcomes: Record<string, Outcome>; onClick: (id: string, key: string) => void }) {
  const failed = Object.entries(outcomes).find(([k, o]) => k.startsWith(`${part.id} `) && o.state === "failed")?.[1];
  const draw = (els: PartElement[]) => els.map((el) => <ElementView key={el.key} el={el} part={part} outcomes={outcomes} onClick={onClick} draw={draw} />);
  const note = failed?.state === "failed" ? <StatusLabel tone="danger" variant="caption">{failed.error}</StatusLabel> : null;
  const drag = useDrag(part.id);
  if (isWebOverlay(part.overlay)) {
    return <WebOverlayView part={part} drag={drag} />;
  }
  if (isPanel(part.overlay)) {
    return <div data-part-body className="flex w-full cursor-grab flex-col gap-2" {...drag}>{draw(part.overlay.elements)}{note}</div>;
  }
  return (
    <FloatingBar data-part-body dock="sticky" size="md" className="cursor-grab" aria-label={part.overlay.title || "Added by Morse"} {...drag}>
      {part.overlay.title ? <span className="text-sm text-muted-foreground">{part.overlay.title}</span> : null}
      {note}
      {draw(part.overlay.elements)}
    </FloatingBar>
  );
}

function readDesignTokens(): string {
  try {
    const cs = getComputedStyle(document.documentElement);
    const names = ["--background", "--foreground", "--card", "--card-foreground", "--muted", "--muted-foreground", "--border", "--primary", "--primary-foreground", "--accent", "--accent-foreground", "--radius", "--font-sans"];
    const tokens = names.map((k) => { const v = cs.getPropertyValue(k).trim(); return v ? `${k}: ${v};` : ""; }).filter(Boolean);
    // The part's page takes this page's light or dark. Chromium (WebView2's
    // engine) paints an opaque white ground under a frame whose color scheme
    // differs from the page's, under the dark theme's light text.
    if (cs.colorScheme && /^[a-z ]+$/.test(cs.colorScheme)) tokens.push(`color-scheme: ${cs.colorScheme};`);
    return tokens.join(" ");
  } catch {
    return "";
  }
}

function WebOverlayView({ part, drag }: { part: Part; drag: ReturnType<typeof useDrag> }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const srcDoc = useMemo(() => buildWebOverlayDoc(part.id, part.overlay, readDesignTokens()), [part.id, part.overlay]);

  useEffect(() => {
    const onMessage = async (ev: MessageEvent) => {
      if (ev.source !== frame.current?.contentWindow) return;
      const d = ev.data;
      if (!d || d.partId !== part.id) return;
      if (d.type === "morse:focus") {
        morse.send("parts:focus", { id: part.id, on: !!d.on });
        return;
      }
      if (d.type === "morse:bridge-req" && typeof d.rid === "string") {
        try {
          const result = await morse.invoke("parts:bridge", { id: part.id, req: d.req });
          frame.current?.contentWindow?.postMessage({ type: "morse:bridge-res", partId: part.id, rid: d.rid, result }, "*");
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          frame.current?.contentWindow?.postMessage({ type: "morse:bridge-res", partId: part.id, rid: d.rid, error: message }, "*");
        }
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [part.id]);

  return (
    <GlassPanel data-part-body padding="sm" className="flex h-full w-full flex-col gap-1.5 overflow-hidden">
      {part.overlay.title ? (
        <div className="cursor-grab select-none" {...drag}>
          <CardTitle>{part.overlay.title}</CardTitle>
        </div>
      ) : null}
      <iframe
        ref={frame}
        title={part.overlay.title || "Morse interactive overlay"}
        sandbox="allow-scripts"
        srcDoc={srcDoc}
        className="h-full w-full flex-1 border-0 bg-transparent"
      />
    </GlassPanel>
  );
}

function ElementView({ el, part, outcomes, onClick, draw }: {
  el: PartElement; part: Part; outcomes: Record<string, Outcome>;
  onClick: (id: string, key: string) => void; draw: (els: PartElement[]) => ReactNode;
}) {
  const outcome = outcomes[outcomeKey(part.id, el.key)];
  const Icon = el.icon ? ICONS[el.icon] : undefined;
  switch (el.type) {
    case "button":
      return (
        <Button
          size="sm"
          variant={el.tone === "secondary" ? "secondary" : el.tone === "quiet" ? "ghost" : "default"}
          loading={outcome?.state === "running"}
          onClick={() => onClick(part.id, el.key)}
        >
          {Icon ? <Icon aria-hidden /> : null}
          {el.label || "Do it"}
        </Button>
      );
    case "toggle":
      return (
        <label className="flex items-center gap-2 text-sm text-foreground">
          <Switch size="sm" defaultChecked={!!el.checked} onCheckedChange={() => onClick(part.id, el.key)} />
          {el.label}
        </label>
      );
    case "text":
      return <p className="text-sm text-foreground">{el.text ?? el.label}</p>;
    case "label":
      return <span className="text-xs text-muted-foreground">{el.text ?? el.label}</span>;
    case "group":
      return <div className="flex items-center gap-2">{draw(el.elements || [])}</div>;
    case "timer":
      return <TimerView el={el} partId={part.id} />;
    case "panel":
      return (
        <GlassPanel className="flex w-full flex-col gap-3">
          {el.title || el.label ? <CardTitle>{el.title || el.label}</CardTitle> : null}
          {draw(el.elements || [])}
        </GlassPanel>
      );
    default:
      return null;
  }
}

/**
 * A stopwatch, countdown or clock that keeps itself up to date: the page reads
 * the clock while it runs, so no code in the app is needed. Its start, pause
 * and reset stay in this page; they don't act on the app.
 */
function TimerView({ el: given, partId }: { el: PartElement; partId: string }) {
  const mode = timerMode(given);
  // A countdown's length: Morse's, until the person sets their own with − and +.
  const [secs, setSecs] = useState(() => countdownMs(given) / 1000);
  const [floor] = useState(() => countdownMs(given) / 1000);
  useEffect(() => { const s = countdownMs(given) / 1000; if (s) setSecs(s); }, [given.seconds]);
  const el = useMemo(() => (mode === "countdown" ? { ...given, seconds: secs } : given), [given, mode, secs]);
  const [run, setRun] = useState<TimerRun>(() => startRun(el, Date.now()));
  const [now, setNow] = useState(() => Date.now());
  const ticking = mode === "clock" || run.since !== null;
  useEffect(() => {
    if (!ticking) return;
    // Once a second, just after the seconds turn over (a timer stays on screen
    // all day: waking more often only draws the same time again).
    const wait = nextTickIn(el, run, now);
    if (!Number.isFinite(wait)) return;
    const t = setTimeout(() => setNow(Date.now()), wait + 1);
    return () => clearTimeout(t);
  }, [ticking, el, run, now]);
  useEffect(() => { setRun((r) => settleRun(r, el, now)); }, [now, el]);

  // A new length starts the countdown over, and is kept (the shell saves it
  // with the part) once the clicks settle.
  const save = useRef<{ t?: ReturnType<typeof setTimeout>; send?: () => void }>({});
  useEffect(() => () => { clearTimeout(save.current.t); save.current.send?.(); }, []);
  const length = (dir: -1 | 1) => {
    const next = stepCountdown(secs, dir, floor);
    if (next === secs) return;
    setSecs(next);
    setRun({ since: null, banked: 0 });
    clearTimeout(save.current.t);
    save.current.send = () => { save.current.send = undefined; morse.send("parts:set", { id: partId, key: given.key, seconds: next }); };
    save.current.t = setTimeout(() => save.current.send?.(), 600);
  };

  const text = timerText(el, run, now);
  const running = run.since !== null;
  const name = el.label || (mode === "clock" ? "Clock" : mode === "countdown" ? "Countdown" : "Stopwatch");
  return (
    <span className="flex items-center gap-1.5">
      {el.label ? <span className="text-xs text-muted-foreground">{el.label}</span> : null}
      <span role="timer" aria-label={`${name}: ${text}`} className="tabular min-w-12 text-sm text-foreground">{text}</span>
      {mode === "countdown" && !running ? (
        <>
          <IconButton size="xs" label={`Less time on ${name.toLowerCase()}`} disabled={stepCountdown(secs, -1, floor) === secs} onClick={() => length(-1)}>
            <MinusIcon />
          </IconButton>
          <IconButton size="xs" label={`More time on ${name.toLowerCase()}`} disabled={stepCountdown(secs, 1, floor) === secs} onClick={() => length(1)}>
            <PlusIcon />
          </IconButton>
        </>
      ) : null}
      {mode === "clock" ? null : (
        <>
          <IconButton size="xs" label={running ? `Pause ${name.toLowerCase()}` : `Start ${name.toLowerCase()}`}
            onClick={() => { const t = Date.now(); setNow(t); setRun((r) => toggleRun(r, el, t)); }}>
            {running ? <PauseIcon /> : <PlayIcon />}
          </IconButton>
          <IconButton size="xs" label={`Reset ${name.toLowerCase()}`} disabled={!running && run.banked === 0}
            onClick={() => { setNow(Date.now()); setRun({ since: null, banked: 0 }); }}>
            <RotateCcwIcon />
          </IconButton>
        </>
      )}
    </span>
  );
}

/**
 * Dragging a part by its own surface: a press that starts on a button, a
 * switch or a link stays theirs. The page says only when the press starts and
 * ends; the shell reads the pointer and moves the part.
 */
function useDrag(id: string) {
  const on = useRef(false);
  const end = () => { if (!on.current) return; on.current = false; morse.send("parts:drag", { id, phase: "end" }); };
  return {
    onPointerDown: (e: PointerEvent<HTMLElement>) => {
      if (e.button !== 0 || (e.target as HTMLElement).closest("button, a, input, label, [role=switch], [role=button]")) return;
      e.currentTarget.setPointerCapture?.(e.pointerId);
      on.current = true;
      morse.send("parts:drag", { id, phase: "start" });
    },
    onPointerUp: end,
    onPointerCancel: end,
    onLostPointerCapture: end,
  };
}
