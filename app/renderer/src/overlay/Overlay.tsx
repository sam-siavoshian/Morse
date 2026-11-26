// The overlay: one panel at the foot of the app Morse was opened over. It is a
// quick tool over someone else's app, so it holds only what the moment needs:
// what you want (the composer), the feature being built, the one thing Morse
// needs from you, the change that is live (keep, change it, undo), or what
// went wrong. Everything is drawn from the kit; this file only composes it.

import {
  AlertDialog, AlertDialogClose, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogPopup, AlertDialogTitle,
  Badge, Button, ComposerPrompt, ComposerSurface, Card, Chip, EmptyState, Field, IconButton, Input,
  ListGroup, ListRow, Menu, StatusNote, MenuItem, MenuPopup, MenuTrigger, NoticeBar, ProblemCard, Radar, SectionHeader,
  Shimmer, ShortcutHint, Stagger, StatusLabel, StepTrail, Switch, type StepTrailStep,
} from "@sam/design-system";
import {
  AppWindowIcon, ArrowLeftIcon, ArrowUpIcon, BlocksIcon, DatabaseIcon, EllipsisIcon, GlobeIcon, KeyRoundIcon,
  LinkIcon, MessageCircleQuestionIcon, RefreshCwIcon, ScanSearchIcon, ServerIcon, SettingsIcon, ShieldCheckIcon,
  SquareCheckIcon, Trash2Icon, WorkflowIcon, XIcon,
} from "lucide-react";
import { useCallback, useEffect, useReducer, useRef, useState, type ReactNode } from "react";

import { applyMotion } from "../lib/boot";
import { morse } from "../lib/bridge";
import { initial, reduce, stepStates, type Mod, type ModPart, type Permission, type State, type StepId } from "./model";

const appName = (s: State) => s.target.name || "this app";

export function Overlay() {
  const [s, dispatch] = useReducer(reduce, initial);
  const [opened, setOpened] = useState(0);

  useEffect(() => {
    const offs = [
      morse.on("morse:open", (p) => { dispatch({ type: "open", ...(p || {}) }); setOpened((n) => n + 1); }),
      morse.on("session.event", (p) => p?.event && dispatch({ type: "event", event: p.event })),
      morse.on("morse:mods", (p) => dispatch({ type: "mods", mods: p?.mods || [] })),
      morse.on("morse:show-mods", (p) => dispatch({ type: "show-mods", mods: p?.mods })),
      morse.on("morse:hide", () => dispatch({ type: "hide" })),
      morse.on("morse:render", (p) => p?.state && dispatch({ type: "render", state: p.state, data: p.data })),
    ];
    morse.send("morse:ready");
    return () => offs.forEach((off) => off());
  }, []);

  useEffect(() => { applyMotion(s.settings.reduceMotion === true); }, [s.settings.reduceMotion]);
  useClickThrough();

  // Esc closes the overlay (the shell cancels the session, which undoes an unkept change),
  // unless a menu or dialog took it first.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || s.screen === "closed") return;
      e.preventDefault();
      morse.send("morse:close");
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [s.screen]);

  const box = useReportSize(s.screen !== "closed");

  if (s.screen === "closed") return null;
  return (
    <div data-passthrough className="flex h-dvh w-full flex-col justify-end">
      <div ref={box} data-passthrough className="px-2 pt-3 pb-2">
      <Card
        variant="solid"
        radius="panel"
        key={opened}
        role="dialog"
        aria-label={`Morse in ${appName(s)}`}
        data-screen={s.screen}
        padding="none"
        className="motion-enter w-full"
      >
        <Header s={s} dispatch={dispatch} />
        <Body key={s.screen} s={s} dispatch={dispatch} />
        <Announce s={s} />
      </Card>
      </div>
    </div>
  );
}

type Dispatch = React.Dispatch<Parameters<typeof reduce>[1]>;

function Body({ s, dispatch }: { s: State; dispatch: Dispatch }) {
  switch (s.screen) {
    case "bar": return <Bar s={s} dispatch={dispatch} />;
    case "working": return <Working s={s} />;
    case "question": return <Question s={s} dispatch={dispatch} />;
    case "permission": return <PermissionAsk s={s} dispatch={dispatch} />;
    case "preview": return <PreviewReady s={s} dispatch={dispatch} />;
    case "error": return <Failed s={s} dispatch={dispatch} />;
    case "mods": return <Mods s={s} dispatch={dispatch} />;
    default: return null;
  }
}

/** A screen's parts settle in one after another as it arrives (motion rule 6). */
function Settle({ children }: { children: ReactNode[] }) {
  return <Stagger step="settle" className="flex flex-col gap-3 px-4 pt-1 pb-4">{children.filter(Boolean)}</Stagger>;
}

// ---------------------------------------------------------------- header

function Header({ s, dispatch }: { s: State; dispatch: Dispatch }) {
  const status: Record<string, ReactNode> = {
    working: <StatusLabel tone="live" variant="caption">Working</StatusLabel>,
    question: <StatusLabel tone="attention" variant="caption">Needs you</StatusLabel>,
    permission: <StatusLabel tone="attention" variant="caption">Needs you</StatusLabel>,
    preview: <StatusLabel tone="success" variant="caption">Live, not kept yet</StatusLabel>,
  };
  const canShowMods = s.mods !== null && (s.screen === "bar" || s.screen === "mods");
  return (
    <header className="flex h-12 items-center gap-2 pr-2 pl-4">
      <h1 className="min-w-0 truncate text-body font-header tracking-header text-foreground">{s.target.name || "This app"}</h1>
      {status[s.screen] ?? null}
      <div className="ml-auto flex items-center gap-1">
        {canShowMods && s.screen !== "mods" ? (
          <IconButton label={`Your mods in ${appName(s)}`} onClick={() => dispatch({ type: "show-mods" })}>
            <BlocksIcon />
          </IconButton>
        ) : null}
        <IconButton label="Morse settings" onClick={() => morse.send("morse:settings")}>
          <SettingsIcon />
        </IconButton>
        <IconButton label="Close" shortcut="escape" onClick={() => morse.send("morse:close")}>
          <XIcon />
        </IconButton>
      </div>
    </header>
  );
}

/** What a screen reader hears as the overlay changes. */
function Announce({ s }: { s: State }) {
  const words: Record<string, string> = {
    bar: s.offline ? "Can’t reach Morse right now." : `Say what you want in ${appName(s)}.`,
    working: "Morse is working.",
    question: "Morse has a question.",
    permission: "Morse needs your OK.",
    preview: "Your change is live. Keep it, change it or undo it.",
    error: "That didn’t work.",
    mods: `Your mods in ${appName(s)}.`,
  };
  return <p className="sr-only" aria-live="polite">{words[s.screen] ?? ""}</p>;
}

// ---------------------------------------------------------------- the bar

function Bar({ s, dispatch }: { s: State; dispatch: Dispatch }) {
  return <Settle>{[<Composer key="composer" s={s} dispatch={dispatch} />]}</Settle>;
}

function Composer({ s, dispatch }: { s: State; dispatch: Dispatch }) {
  const [text, setText] = useState(s.changing ? "" : s.draft);
  const prompt = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { prompt.current?.focus(); }, []);
  const send = () => {
    const t = text.trim();
    if (!t || s.offline) return;
    dispatch({ type: "submit", text: t });
    morse.send("morse:submit", { text: t });
  };
  const placeholder = s.changing
    ? "What should be different?"
    : "Describe a feature, like “keep every board and let me search them”";
  return (
    <div className="flex flex-col gap-2">
      {s.offline ? (
        <NoticeBar title="Can’t reach Morse right now" doing="It’s starting in the background." ask="Try again in a moment." />
      ) : null}
      {s.notice ? <StatusNote tone={s.notice.tone} className="px-1">{s.notice.text}</StatusNote> : null}
      <ComposerSurface.Shell>
        <ComposerSurface.Host>
          <ComposerSurface.Main>
            <div className="flex items-end gap-2 py-1.5 pr-2 pl-3.5">
              <ComposerPrompt
                ref={prompt}
                value={text}
                disabled={s.offline}
                aria-label={s.changing ? `What should be different about ${s.changing.title}?` : `What do you want in ${appName(s)}?`}
                placeholder={placeholder}
                className="py-3"
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); }
                }}
              />
              <Button variant="send" shape="circle" size="icon-sm" className="mb-2.5" aria-label="Send" disabled={!text.trim() || s.offline} onClick={send}>
                <ArrowUpIcon />
              </Button>
            </div>
          </ComposerSurface.Main>
          <ComposerSurface.ContextStrip className="pr-3 pb-2.5 pl-3.5">
            {s.changing ? (
              <Chip variant="soft" tone="sky" icon={<RefreshCwIcon />}>Changing {s.changing.title}</Chip>
            ) : (
              <span className="min-w-0 truncate text-xs text-faint">Morse builds it into {appName(s)}, with a server and storage when it needs them.</span>
            )}
            <span className="ml-auto flex shrink-0 items-center gap-3 text-xs">
              <span className="inline-flex items-center gap-1.5"><ShortcutHint keys="enter" /> Send</span>
              <span className="inline-flex items-center gap-1.5"><ShortcutHint keys="escape" /> Close</span>
            </span>
          </ComposerSurface.ContextStrip>
        </ComposerSurface.Host>
      </ComposerSurface.Shell>
    </div>
  );
}


// ---------------------------------------------------------------- working

const STEPS: Record<StepId, { title: string; icon: ReactNode; detail: (app: string) => string }> = {
  read: { title: "Reading how it works", icon: <ScanSearchIcon />, detail: (app) => `How ${app} stores and shows what you asked about.` },
  backend: { title: "Writing the server part", icon: <ServerIcon />, detail: () => "Runs on the Morse Backend, on this computer." },
  storage: { title: "Setting up storage", icon: <DatabaseIcon />, detail: () => "Where the feature keeps its data." },
  wire: { title: "Wiring it into the app", icon: <WorkflowIcon />, detail: (app) => `What you’ll see and press in ${app}.` },
  check: { title: "Checking it works", icon: <SquareCheckIcon />, detail: () => "Tries the feature end to end before showing you." },
};

function Working({ s }: { s: State }) {
  const states = stepStates(s.reached);
  const steps: StepTrailStep[] = (Object.keys(STEPS) as StepId[]).map((id) => ({
    id,
    icon: STEPS[id].icon,
    title: STEPS[id].title,
    state: states[id],
    ...(states[id] === "now" ? { detail: s.line || STEPS[id].detail(appName(s)) } : {}),
  }));
  return <Settle>{[
    <div key="now" className="flex items-center gap-2.5">
      <Radar size="lg" tone="live" label="Working" />
      <p className="min-w-0 flex-1 truncate text-sm text-foreground">
        <Shimmer text={s.line || "Thinking"} />
      </p>
      <Elapsed since={s.startedAt} />
      <Button variant="outline" size="sm" onClick={() => morse.send("morse:cancel")}>Stop</Button>
    </div>,
    s.request ? (
      <p key="asked" className="line-clamp-2 text-xs text-muted-foreground">You asked: “{s.request}”</p>
    ) : null,
    <StepTrail key="steps" steps={steps} size="compact" arrive={false} aria-label="What Morse is building" />,
  ]}</Settle>;
}

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  const secs = Math.max(0, Math.round((now - (since || now)) / 1000));
  const text = secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
  return <span className="tabular text-xs text-muted-foreground" aria-label={`${secs} seconds so far`}>{text}</span>;
}

// ---------------------------------------------------------------- needs you

function Question({ s, dispatch }: { s: State; dispatch: Dispatch }) {
  const q = s.question;
  const [text, setText] = useState("");
  const first = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => { (first.current ?? field.current)?.focus(); }, []);
  if (!q) return null;
  const answer = (value: string) => {
    if (!value.trim()) return;
    morse.send("morse:answer", { id: q.id, answer: value.trim() });
    dispatch({ type: "answered" });
  };
  const choices = q.choices?.length ? q.choices : null;
  return <Settle>{[
    <SectionHeader key="q" level="step" inset={false} icon={<MessageCircleQuestionIcon />} title={q.question} />,
    choices ? (
      <div key="choices" role="group" aria-label="Answers" className="flex flex-wrap gap-2">
        {choices.map((c, i) => (
          <Button key={c} ref={i === 0 ? first : undefined} variant="outline" onClick={() => answer(c)}>{c}</Button>
        ))}
      </div>
    ) : (
      <form key="answer" className="flex items-end gap-2" onSubmit={(e) => { e.preventDefault(); answer(text); }}>
        <Field label="Your answer" htmlFor="morse-answer" className="flex-1">
          <Input id="morse-answer" ref={field} value={text} onChange={(e) => setText(e.target.value)} placeholder="Type your answer" />
        </Field>
        <Button type="submit" variant="primary" kbd="enter" disabled={!text.trim()}>Answer</Button>
      </form>
    ),
  ]}</Settle>;
}

const ASK: Record<string, { title: (p: Permission, app: string) => string; why: (p: Permission, app: string) => string; allow: string }> = {
  feature: {
    title: (p) => `${p.feature || "This feature"} needs your OK`,
    why: () => "It runs on the Morse Backend, on this computer. It can only do what’s listed here.",
    allow: "Allow",
  },
  relaunch: {
    title: (_p, app) => `Reopen ${app} once`,
    why: (_p, app) => `To change ${app}, Morse closes it and opens it again. Save your work first. Nothing else changes.`,
    allow: "Reopen it",
  },
  accessibility: {
    title: (_p, app) => `Let Morse use ${app}’s buttons and menus`,
    why: () => "Your computer asks first. Morse reads and presses them only while it builds what you asked for.",
    allow: "Open Settings",
  },
  native: {
    title: (_p, app) => `Look inside ${app}`,
    why: (_p, app) => `The first time, Morse reads how ${app} works. It changes nothing until you keep a change.`,
    allow: "Allow",
  },
};

function PermissionAsk({ s, dispatch }: { s: State; dispatch: Dispatch }) {
  const p = s.permission;
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const allowRef = useRef<HTMLButtonElement>(null);
  const firstSecret = useRef<HTMLInputElement>(null);
  useEffect(() => { (firstSecret.current ?? allowRef.current)?.focus(); }, []);
  if (!p) return null;
  const app = appName(s);
  const ask = ASK[p.kind] ?? { title: () => "Morse needs your OK", why: () => p.message || "Allow this to carry on.", allow: "Allow" };
  const needs: { icon: ReactNode; title: string; detail?: string; secret?: string }[] = [];
  if (p.storage) needs.push({ icon: <DatabaseIcon />, title: "Keep its data on this computer", detail: typeof p.storage === "string" ? p.storage : "In its own storage, which you can remove with it." });
  for (const host of p.hosts || []) needs.push({ icon: <GlobeIcon />, title: `Reach ${host}`, detail: "Nothing else on the internet." });
  for (const name of p.secrets || []) needs.push({ icon: <KeyRoundIcon />, title: `Use your ${name}`, detail: "Kept on this computer. Only this feature can read it.", secret: name });
  const missing = (p.secrets || []).some((n) => !secrets[n]?.trim());
  const reply = (grant: boolean) => {
    morse.send("morse:answer", { id: p.id, grant, ...(grant && p.secrets?.length ? { secrets } : {}) });
    dispatch({ type: "answered" });
  };
  return <Settle>{[
    <SectionHeader key="h" level="step" inset={false} icon={<ShieldCheckIcon />} title={ask.title(p, app)} description={ask.why(p, app)} />,
    needs.length ? (
      <ListGroup key="needs" aria-label="What it needs">
        {needs.map((n, i) => (
          <ListRow key={n.title} media={<span className="text-muted-foreground">{n.icon}</span>} title={n.title} description={n.detail}>
            {n.secret ? (
              <Field label={n.secret} htmlFor={`secret-${i}`} className="mt-2">
                <Input
                  id={`secret-${i}`}
                  ref={firstSecret.current ? undefined : firstSecret}
                  type="password"
                  font="mono"
                  size="sm"
                  autoComplete="off"
                  value={secrets[n.secret] ?? ""}
                  placeholder="Paste it here"
                  onChange={(e) => setSecrets((all) => ({ ...all, [n.secret as string]: e.target.value }))}
                />
              </Field>
            ) : null}
          </ListRow>
        ))}
      </ListGroup>
    ) : null,
    <div key="actions" className="flex flex-wrap items-center gap-2">
      <Button ref={allowRef} variant="primary" kbd="enter" disabled={missing} onClick={() => reply(true)}>{ask.allow}</Button>
      <Button variant="outline" onClick={() => reply(false)}>Not now</Button>
    </div>,
  ]}</Settle>;
}

// ---------------------------------------------------------------- the change is live

function partStep(part: ModPart, app: string, i: number): StepTrailStep {
  if (part.storage) return { id: `p${i}`, icon: <DatabaseIcon />, title: part.title || "Storage", detail: part.summary || "Its data stays on this computer." };
  if (part.kind === "backend") return { id: `p${i}`, icon: <ServerIcon />, title: part.title || "On the Morse Backend", detail: part.summary || `${part.feature || "A feature"} runs on this computer.` };
  return { id: `p${i}`, icon: <AppWindowIcon />, title: part.title || `In ${app}`, detail: part.summary || `What you see and press in ${app}.` };
}

function PreviewReady({ s, dispatch }: { s: State; dispatch: Dispatch }) {
  const keep = useRef<HTMLButtonElement>(null);
  useEffect(() => { keep.current?.focus(); }, []);
  const p = s.preview;
  if (!p) return null;
  const app = appName(s);
  return <Settle>{[
    <SectionHeader key="h" level="step" inset={false} title={p.title} description={p.summary || `It’s working in ${app} now. Try it, then keep it.`} />,
    p.parts.length ? <StepTrail key="parts" steps={p.parts.map((part, i) => partStep(part, app, i))} size="compact" aria-label="What Morse added" /> : null,
    <div key="actions" className="flex flex-wrap items-center gap-2">
      <Button
        ref={keep}
        variant="primary"
        kbd="enter"
        loading={s.busy === "keep"}
        onClick={() => { dispatch({ type: "busy", busy: "keep" }); morse.send("morse:keep"); }}
      >
        Keep
      </Button>
      <Button variant="outline" disabled={!!s.busy} onClick={() => dispatch({ type: "change" })}>Change it</Button>
      <Button variant="ghost" loading={s.busy === "undo"} onClick={() => { dispatch({ type: "busy", busy: "undo" }); morse.send("morse:undo"); }}>Undo</Button>
      <span className="ml-auto text-xs text-muted-foreground">Closing without keeping undoes it.</span>
    </div>,
  ]}</Settle>;
}

function Failed({ s, dispatch }: { s: State; dispatch: Dispatch }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { ref.current?.querySelector<HTMLButtonElement>("[data-slot=problem-action]")?.focus(); }, []);
  const e = s.error;
  if (!e) return null;
  return <Settle>{[
    <div key="card" ref={ref}>
      <ProblemCard
        eyebrow="Didn’t work"
        title={e.message || "Morse couldn’t finish that."}
        ask={e.hint || "Say it another way, or point at the part you mean. Then try again."}
        actionLabel="Try again"
        onAction={() => dispatch({ type: "retry" })}
        {...(e.details ? { details: e.details } : {})}
      />
    </div>,
  ]}</Settle>;
}

// ---------------------------------------------------------------- this app's mods

function Mods({ s, dispatch }: { s: State; dispatch: Dispatch }) {
  const app = appName(s);
  const mods = s.mods || [];
  const [removing, setRemoving] = useState<Mod | null>(null);
  const back = (
    <Button key="back" variant="ghost" size="sm" className="self-start" onClick={() => dispatch({ type: "back" })}>
      <ArrowLeftIcon /> Back
    </Button>
  );
  if (!mods.length) {
    return <Settle>{[
      <EmptyState
        key="empty"
        size="compact"
        icon={<BlocksIcon />}
        title={`No mods in ${app} yet`}
        description={`Ask for a feature and keep it. It comes back each time ${app} opens.`}
        action={<Button variant="outline" size="sm" onClick={() => dispatch({ type: "back" })}>Ask for a feature</Button>}
      />,
    ]}</Settle>;
  }
  return <Settle>{[
    <SectionHeader key="h" level="step" inset={false} title={`Your mods in ${app}`} description="They come back each time it opens." />,
    <ListGroup key="list">
      {mods.map((m) => {
        const on = m.active !== false;
        const server = (m.parts || []).some((p) => p.kind === "backend");
        return (
          <ListRow
            key={m.id}
            variant="item"
            title={m.title}
            description={m.request ? `“${m.request}”` : undefined}
            status={
              <>
                <StatusLabel tone={on ? "success" : "idle"} animate={false}>{on ? "On" : "Off"}</StatusLabel>
                {server ? <Badge variant="outline" size="sm">Uses the Morse Backend</Badge> : null}
              </>
            }
            control={
              <>
                <Switch size="sm" checked={on} aria-label={`${m.title}: ${on ? "on" : "off"}`} onCheckedChange={() => morse.send("morse:mod", { action: "toggle", id: m.id })} />
                <Menu>
                  <MenuTrigger render={<IconButton label={`More for ${m.title}`} size="sm"><EllipsisIcon /></IconButton>} />
                  <MenuPopup align="end">
                    <MenuItem onClick={() => morse.send("morse:mod", { action: "share", id: m.id })}>
                      <LinkIcon /> Copy share link
                    </MenuItem>
                    <MenuItem variant="destructive" onClick={() => setRemoving(m)}>
                      <Trash2Icon /> Remove
                    </MenuItem>
                  </MenuPopup>
                </Menu>
              </>
            }
          />
        );
      })}
    </ListGroup>,
    back,
    <AlertDialog key="confirm" open={!!removing} onOpenChange={(open) => { if (!open) setRemoving(null); }}>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>Remove {removing?.title}?</AlertDialogTitle>
          <AlertDialogDescription>
            It’s taken out of {app} now and doesn’t come back. Anything it runs on the Morse Backend stops too.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
          <AlertDialogClose render={<Button variant="destructive" />} onClick={() => removing && morse.send("morse:mod", { action: "remove", id: removing.id })}>
            Remove
          </AlertDialogClose>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>,
  ]}</Settle>;
}

// ---------------------------------------------------------------- the window's size

/**
 * The overlay window is a box at the foot of the app, at most 760 by 640. It
 * follows the card's height (morse:size), so no empty window sits over the
 * app: on Linux an empty transparent area paints black and takes clicks. While
 * a dialog is open the window takes its full height, so the dialog fits.
 */
function useReportSize(open: boolean) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!open || !el) return;
    let last = -1;
    const report = () => {
      const dialog = document.querySelector("[data-slot=alert-dialog-popup],[role=alertdialog]");
      const height = dialog ? 640 : Math.ceil(el.getBoundingClientRect().height);
      if (height !== last) { last = height; morse.send("morse:size", { height }); }
    };
    const ro = new ResizeObserver(report);
    ro.observe(el);
    const mo = new MutationObserver(report);
    mo.observe(document.body, { childList: true, subtree: false });
    report();
    return () => { ro.disconnect(); mo.disconnect(); };
  }, [open]);
  return ref;
}

// ---------------------------------------------------------------- click-through

/**
 * The overlay window covers the whole app it was opened over and lets every
 * click through to it, except where Morse draws: over the panel (or a menu or
 * dialog it opened) the window takes the pointer. The shell forwards pointer
 * moves while it ignores them, so this sees where the pointer is.
 */
function useClickThrough() {
  const on = useRef(false);
  const set = useCallback((next: boolean) => {
    if (on.current === next) return;
    on.current = next;
    morse.send("morse:interactive", { on: next });
  }, []);
  useEffect(() => {
    const move = (e: PointerEvent) => {
      const el = e.target instanceof Element ? e.target : null;
      const through = !el || el === document.documentElement || el === document.body || el.id === "root" || el.hasAttribute("data-passthrough");
      set(!through);
    };
    const leave = () => set(false);
    document.addEventListener("pointermove", move);
    document.documentElement.addEventListener("pointerleave", leave);
    return () => { document.removeEventListener("pointermove", move); document.documentElement.removeEventListener("pointerleave", leave); };
  }, [set]);
}
