// The parts window: the buttons and panels a mod added to someone else's app,
// drawn over that app's window. It has no ground of its own; each part sits at
// the rectangle the shell gives it, and everything outside the parts passes
// clicks through to the app (the shell shapes the window). A click goes back
// to the Morse service, which does what the part says on the app itself.
// Everything is drawn from the kit; this file only composes it.

import { Button, CardTitle, FloatingBar, GlassPanel, StatusLabel, Switch } from "@sam/design-system";
import {
  BookmarkIcon, CopyIcon, DownloadIcon, PlayIcon, PlusIcon, RefreshCwIcon, SaveIcon, SearchIcon, SendIcon, SparklesIcon,
  SquareArrowOutUpRightIcon, StarIcon, type LucideIcon,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { morse } from "../lib/bridge";
import { isPanel, outcomeKey, validParts, type Outcome, type Part, type PartElement } from "./model";

const ICONS: Record<string, LucideIcon> = {
  plus: PlusIcon, search: SearchIcon, sparkles: SparklesIcon, save: SaveIcon, send: SendIcon, star: StarIcon,
  bookmark: BookmarkIcon, copy: CopyIcon, download: DownloadIcon, play: PlayIcon, refresh: RefreshCwIcon, open: SquareArrowOutUpRightIcon,
};

export function Parts() {
  const [parts, setParts] = useState<Part[]>([]);
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({});
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  useEffect(() => {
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
  if (isPanel(part.overlay)) {
    return <div data-part-body className="flex w-full flex-col gap-2">{draw(part.overlay.elements)}{note}</div>;
  }
  return (
    <FloatingBar data-part-body dock="sticky" size="md" aria-label={part.overlay.title || "Added by Morse"}>
      {part.overlay.title ? <span className="text-sm text-muted-foreground">{part.overlay.title}</span> : null}
      {note}
      {draw(part.overlay.elements)}
    </FloatingBar>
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
