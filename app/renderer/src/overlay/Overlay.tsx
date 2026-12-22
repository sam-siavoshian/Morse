// The overlay: one panel at the foot of the app Morse was opened over. It is a
// quick tool over someone else's app, so it holds only what the moment needs:
// what you want (the composer), the feature being built, the one thing Morse
// needs from you, the new feature to try (keep, change, undo), or what went
// wrong. Few words, an icon on everything. Everything is drawn from the kit;
// this file only composes it.
//
// Closing it (Esc, Close, the shortcut) puts it away and leaves Morse working:
// opened again over the app, it is where it was. Minimize shrinks it to a small
// bar in the corner of the screen that says how the work is going.

import {
  Alert, AlertAction, AlertDescription, AlertDialog, AlertDialogClose, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogPopup, AlertDialogTitle,
  Badge, Button, ComposerPrompt, ComposerSurface, Card, Chip, EmptyState, Field, FloatingBar, IconButton, Input,
  ListGroup, ListRow, Menu, StatusNote, MenuItem, MenuItemLabel, MenuPopup, MenuSearchInput, MenuTrigger, NoticeBar, ProblemCard, Radar, SectionHeader,
  MenuGroup, MenuGroupLabel, MenuRadioGroup, MenuRadioItem, MenuRadioItemIndicator,
  Shimmer, Stagger, StatusLabel, StepTrail, Switch, type StepTrailStep,
} from "@sam/design-system";
import {
  ArrowLeftIcon, ArrowUpIcon, BlocksIcon, CheckIcon, CircleDashedIcon, DatabaseIcon, EllipsisIcon, GlobeIcon, KeyRoundIcon,
  CopyIcon, MessageCircleQuestionIcon, PencilIcon, PlusIcon, RotateCcwIcon, ServerIcon, SettingsIcon,
  ShieldCheckIcon, SquareIcon, Volume2Icon, Trash2Icon, Undo2Icon, XIcon, BrainIcon, ChevronDownIcon, LogInIcon, SquareTerminalIcon, FileIcon, FolderIcon, PackageIcon,
  ClipboardIcon, AppWindowIcon, SparklesIcon, LocateFixedIcon, MinusIcon, Maximize2Icon,
} from "lucide-react";
import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";

import { morse } from "../lib/bridge";
import { fit, useGrowToFit } from "../lib/grow";
import { AppIcon, Brand, brandFor } from "../lib/marks";
import { selfCss, useSelf, useSelfStyle, type SelfCommand } from "../lib/self";
import { SignInForm, type SignInAct } from "../lib/SignInForm";
import { creditCount } from "../settings/model";
import { continueWith, nextChangeIn, placeholderAt, roundEnd } from "./ideas";
import { chosenModel, initial, lowOnCredits, pointable, reduce, sessionStatus, type AgentEvent, type Credits, type Mod, type ModelInfo, type ModPart, type Permission, type Screen, type SessionInfo, type State, type Target } from "./model";

const appName = (s: State) => s.target.name || "this app";

// True inside the hidden warm-up bar (Warmup, below): it must not ask the shell for anything.
const Warming = createContext(false);

export function Overlay() {
  const [s, dispatch] = useReducer(reduce, initial);
  const [opened, setOpened] = useState(0);
  // What changes to Morse itself add to the bar: its CSS (off on the OK and sign-in screens) and buttons.
  const self = useSelf();
  useSelfStyle(selfCss(self, s.screen, "overlay"));
  // A request from Morse's menu (a change to Morse added it): sent as if typed, once the bar is ready for it.
  const now = useRef(s);
  now.current = s;
  const run = useCallback((text: string) => {
    const t = text.trim().slice(0, 2000);
    const cur = now.current;
    if (!t || cur.screen !== "bar" || cur.offline) return;
    dispatch({ type: "submit", text: t });
    morse.send("morse:submit", { text: t });
  }, []);

  useEffect(() => {
    // A run's events come one message at a time, sometimes dozens a second
    // (each tool Morse calls). They're kept until the next frame and drawn
    // once, together. Anything else from the shell draws what came before it
    // first, so the order is the shell's.
    let queued: { event: AgentEvent; now: number }[] = [];
    let frame = 0;
    const flush = () => {
      cancelAnimationFrame(frame);
      frame = 0;
      if (!queued.length) return;
      const events = queued;
      queued = [];
      dispatch({ type: "events", events });
    };
    const then = (fn: (p: any) => void) => (p: any) => { flush(); fn(p); };
    const offs = [
      morse.on("morse:open", then((p) => { dispatch({ type: "open", ...(p || {}) }); setOpened((n) => n + 1); })),
      // The session for a bar drawn at the shortcut: filled in where it is, not drawn anew.
      morse.on("morse:session", then((p) => dispatch({ type: "session", ...(p || {}) }))),
      morse.on("session.event", (p) => {
        if (!p?.event) return;
        queued.push({ event: p.event, now: Date.now() });
        // A hidden page gets no frames: draw at once.
        if (document.hidden) flush();
        else if (!frame) frame = requestAnimationFrame(flush);
      }),
      morse.on("morse:mods", then((p) => dispatch({ type: "mods", mods: p?.mods || [] }))),
      morse.on("morse:credits", then((p) => p?.credits && dispatch({ type: "settings", patch: { credits: p.credits } }))),
      morse.on("morse:show-mods", then((p) => dispatch({ type: "show-mods", mods: p?.mods }))),
      morse.on("morse:shown", then((p) => dispatch({ type: "shown", found: p?.found === true, modId: p?.modId ?? null, say: p?.say ?? null }))),
      morse.on("morse:hide", then(() => dispatch({ type: "hide" }))),
      morse.on("morse:mini", then((p) => dispatch({ type: "mini", on: p?.on === true }))),
      morse.on("morse:render", then((p) => p?.state && dispatch({ type: "render", state: p.state, data: p.data }))),
      morse.on("morse:run", then((p) => typeof p?.text === "string" && run(p.text))),
    ];
    morse.send("morse:ready");
    return () => { cancelAnimationFrame(frame); offs.forEach((off) => off()); };
  }, []);


  // A request sent before the session was there goes once it is (or is dropped
  // when it couldn't open: the shell then says why).
  useEffect(() => {
    if (s.pending || s.held === null) return;
    if (!s.offline) morse.send("morse:submit", { text: s.held });
    dispatch({ type: "sent" });
  }, [s.pending, s.held, s.offline]);

  // Esc puts the overlay away (Morse keeps working; the shortcut brings it back),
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
  useClickThrough(box, s.screen !== "closed");

  if (s.screen === "closed") return null;
  return (
    <div data-passthrough className="flex h-dvh w-full flex-col justify-end">
      <div ref={box} data-passthrough className="px-2 pt-3 pb-2">
      {s.mini ? <MiniBar s={s} /> : null}
      {/* Minimized, the card stays, hidden: what was typed in it is still there when it comes back. */}
      <Card
        hidden={s.mini}
        variant="solid"
        radius="panel"
        key={opened}
        role="dialog"
        aria-label={s.screen === "pick" ? "Morse: choose an app" : s.screen === "signin" ? "Morse: sign in" : `Morse in ${appName(s)}`}
        data-screen={s.screen}
        data-morse="bar"
        padding="none"
        className="motion-enter w-full"
      >
        <Header screen={s.screen} checking={s.checking} unseen={!!s.unseen} target={s.target} hasMods={s.mods !== null} canMinimize={!s.offline && !s.pending && s.screen !== "pick" && s.screen !== "signin"} dispatch={dispatch} />
        <Body key={s.screen} s={s} dispatch={dispatch} commands={self.on ? self.commands : NO_COMMANDS} run={run} />
        <Announce s={s} />
      </Card>
      </div>
    </div>
  );
}

type Dispatch = React.Dispatch<Parameters<typeof reduce>[1]>;

// No buttons from changes to Morse: one list, the same every time.
const NO_COMMANDS: SelfCommand[] = [];

function Body({ s, dispatch, commands, run }: { s: State; dispatch: Dispatch; commands: SelfCommand[]; run: (text: string) => void }) {
  switch (s.screen) {
    case "pick": return <Settle>{[<p key="hint" className="px-1 text-sm text-muted-foreground">Choose the app Morse should change.</p>]}</Settle>;
    case "signin": return <SignInHere s={s} dispatch={dispatch} />;
    case "bar": return <Bar s={s} dispatch={dispatch} commands={commands} run={run} />;
    case "working": return <Working s={s} dispatch={dispatch} />;
    case "question": return <Question s={s} dispatch={dispatch} />;
    // Keyed by the request: each one starts fresh, nothing (like "read to the end") carries over.
    case "permission": return s.permission?.kind === "accessibility"
      ? <AccessibilityAsk key={s.permission.id ?? "accessibility"} s={s} dispatch={dispatch} />
      : <PermissionAsk key={s.permission?.id ?? "permission"} s={s} dispatch={dispatch} />;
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

/**
 * The overlay's head: the app, what Morse is doing, and its buttons. It gets
 * only what it draws, so a run's progress (a new line every few moments)
 * doesn't draw it again.
 */
const Header = memo(function Header({ screen, checking, unseen, target, hasMods, canMinimize, dispatch }: { screen: Screen; checking: boolean; unseen: boolean; target: Target; hasMods: boolean; canMinimize: boolean; dispatch: Dispatch }) {
  const status: Record<string, ReactNode> = {
    working: <StatusLabel tone="live" variant="caption">Building</StatusLabel>,
    question: <StatusLabel tone="attention" variant="caption">Needs you</StatusLabel>,
    permission: <StatusLabel tone="attention" variant="caption">Needs you</StatusLabel>,
    // "Try it" once Morse is done with it and it is there to try.
    preview: checking ? <StatusLabel tone="live" variant="caption">Checking</StatusLabel>
      : unseen ? <StatusLabel tone="attention" variant="caption">Not on screen</StatusLabel>
      : <StatusLabel tone="success" variant="caption">Try it</StatusLabel>,
  };
  const canShowMods = hasMods && (screen === "bar" || screen === "mods");
  const drag = useDragWindow();
  return (
    <header data-morse="bar-header" className="flex h-12 cursor-grab touch-none items-center gap-2 pr-2 pl-4 select-none active:cursor-grabbing" {...drag}>
      <AppName screen={screen} target={target} />
      {status[screen] ?? null}
      <div className="ml-auto flex items-center gap-1">
        {canShowMods && screen !== "mods" ? (
          <IconButton label={`Features in ${target.name || "this app"}`} onClick={() => dispatch({ type: "show-mods" })}>
            <BlocksIcon />
          </IconButton>
        ) : null}
        <IconButton label="Settings" onClick={() => morse.send("morse:settings")}>
          <SettingsIcon />
        </IconButton>
        {canMinimize ? (
          <IconButton label="Minimize" onClick={() => morse.send("morse:minimize", { on: true })}>
            <MinusIcon />
          </IconButton>
        ) : null}
        <IconButton label="Close" shortcut="escape" onClick={() => morse.send("morse:close")}>
          <XIcon />
        </IconButton>
      </div>
    </header>
  );
});

/**
 * Which app Morse works on, at the head of the overlay. Press it for the list
 * of apps (AppSwitcher); this one goes on meanwhile.
 */
function AppName({ screen, target }: { screen: Screen; target: Target }) {
  const heading = "min-w-0 truncate text-body font-header tracking-header text-foreground";
  if (screen === "signin") return <h1 className={heading}>Sign in to Morse</h1>;
  const icon = <span className="flex shrink-0 items-center text-muted-foreground"><AppIcon icon={target.icon} /></span>;
  if (screen === "closed") return <>{icon}<h1 className={heading}>{target.name || "This app"}</h1></>;
  // Opened with no app behind it: the list opens by itself.
  if (screen === "pick" && !target.name) return <h1 className="-ml-2 min-w-0"><AppSwitcher label="Choose an app" opened><span className={heading}>Choose an app</span></AppSwitcher></h1>;
  const name = target.name || "This app";
  return (
    <h1 className="-ml-2 min-w-0">
      <AppSwitcher label={`${name}. Choose another app`}>{icon}<span className={heading}>{name}</span></AppSwitcher>
    </h1>
  );
}

/** An app the overlay offers: the shell lists those with a window on screen, and Morse itself first (`self`). */
interface AppChoice { pid: number; name: string; icon?: string; self?: boolean }
/** A row of the app list: an open app, or one Morse has a session in. */
interface Choice { key: string; name: string; icon?: string; pid?: number; self?: boolean; session?: SessionInfo }

/**
 * The app list: a small dropdown from the app's name in the header, over the
 * overlay. Type to narrow it, arrows and Enter, or a press. Morse itself is
 * first, then the apps Morse has a session in (how each is going, a check on
 * the one on screen, and an X to end it), then the other open apps. As it
 * opens it shows the list the shell keeps ready (read moments ago), then the one
 * the shell reads again, so it is there at once and never stays stale.
 */
function AppSwitcher({ label, opened = false, children }: { label: string; opened?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(opened);
  const [choices, setChoices] = useState<Choice[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState("");
  const [listed, setListed] = useState(0);
  const [ending, setEnding] = useState<SessionInfo | null>(null);
  const find = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    // Closed, the list is dropped: opened again, it never shows an app or session that's gone.
    if (!open) { setChoices(null); setFailed(false); return; }
    let live = true;
    const show = (r: any) => {
      const sessions: SessionInfo[] = Array.isArray(r?.sessions) ? r.sessions : [];
      const busy = new Set(sessions.map((x) => x.pid));
      // An app with a session is listed once, as its session.
      const apps: AppChoice[] = Array.isArray(r?.apps) ? r.apps.filter((a: AppChoice) => !busy.has(a.pid)) : [];
      const app = (a: AppChoice): Choice => ({ key: a.self ? "morse" : `app:${a.pid}`, name: a.name, icon: a.icon, pid: a.pid, ...(a.self && { self: true }) });
      setFailed(false);
      setChoices([
        ...apps.filter((a) => a.self).map(app),
        ...sessions.map((x): Choice => ({ key: `session:${x.id}`, name: x.name || "An app", icon: x.icon, session: x })),
        ...apps.filter((a) => !a.self).map(app),
      ]);
    };
    morse.invoke("morse:apps", { cached: true }).then(
      (r) => {
        if (!live) return;
        show(r);
        // The kept list: the new one follows. Not read: the one shown stays.
        if (r?.fresh === false) morse.invoke("morse:apps").then((f) => { if (live) show(f); }, () => {});
      },
      () => { if (live) { setFailed(true); setChoices([]); } },
    );
    return () => { live = false; };
  }, [open, listed]);
  // The search has the keyboard as the list opens.
  useEffect(() => {
    if (!open) { setQuery(""); return; }
    const t = requestAnimationFrame(() => find.current?.focus());
    return () => cancelAnimationFrame(t);
  }, [open]);
  const q = query.trim().toLowerCase();
  const shown = (choices ?? []).filter((c) => !q || c.name.toLowerCase().includes(q));
  const choose = (c: Choice) => {
    setOpen(false);
    if (c.session) { if (!c.session.current) morse.send("morse:switch", { sessionId: c.session.id }); return; }
    morse.send("morse:switch", { pid: c.pid });
  };
  const end = async (x: SessionInfo) => {
    setEnding(null);
    try { await morse.invoke("morse:end", { sessionId: x.id }); } catch { /* the list says what is still open */ }
    setListed((n) => n + 1);
  };
  return (
    <>
      <Menu open={open} onOpenChange={setOpen}>
        <MenuTrigger render={<Button variant="ghost" size="sm" className="max-w-full" aria-label={label} />}>
          {children}
          <ChevronDownIcon className="size-3.5 opacity-70" />
        </MenuTrigger>
        <MenuPopup side="bottom" align="start" className="w-72" data-morse="apps">
          <MenuSearchInput
            ref={find}
            placeholder="Find an app"
            aria-label="Find an app"
            value={query}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) => setQuery(e.target.value)}
            onKeyDown={(e: React.KeyboardEvent<HTMLInputElement>) => { if (e.key === "Enter" && shown[0]) { e.preventDefault(); choose(shown[0]); } }}
          />
          <div className="max-h-64 overflow-y-auto overscroll-contain">
            {choices === null ? <StatusNote tone="working" className="px-2 py-1.5">Finding your open apps…</StatusNote>
              : failed ? <p className="px-2 py-1.5 text-sm text-muted-foreground">Morse couldn't list your open apps. Open the app you want, then press the shortcut in it.</p>
              : shown.length === 0 ? <p className="px-2 py-1.5 text-sm text-muted-foreground">No open app by that name.</p>
              : shown.map((c) => {
                const status = c.session ? sessionStatus(c.session.state) : null;
                return (
                  <MenuItem key={c.key} onClick={() => choose(c)} closeOnClick={false}>
                    <AppIcon icon={c.icon} />
                    <MenuItemLabel>{c.name}</MenuItemLabel>
                    <span className="ml-auto flex shrink-0 items-center gap-2 ps-2">
                      {c.self ? <span className="text-caption text-muted-foreground">Change Morse itself</span> : null}
                      {status ? <StatusLabel tone={status.tone} variant="caption">{status.word}</StatusLabel> : null}
                      {c.session?.current ? <CheckIcon className="size-3.5 text-muted-foreground" aria-label="On screen now" /> : null}
                      {c.session ? (
                        <IconButton
                          size="xs"
                          label={`End the session in ${c.name}`}
                          onPointerDown={(e) => e.stopPropagation()}
                          onPointerUp={(e) => e.stopPropagation()}
                          onClick={(e) => {
                            e.stopPropagation();
                            const x = c.session!;
                            // Losing work asks first, out of the list; an idle one ends at once, in it.
                            if (ENDS_WORK.has(x.state)) { setOpen(false); setEnding(x); } else end(x);
                          }}
                        >
                          <XIcon />
                        </IconButton>
                      ) : null}
                    </span>
                  </MenuItem>
                );
              })}
          </div>
        </MenuPopup>
      </Menu>
      <AlertDialog open={!!ending} onOpenChange={(o) => { if (!o) setEnding(null); }}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>End the session in {ending?.name || "this app"}?</AlertDialogTitle>
            <AlertDialogDescription>Morse stops, and takes back a change you didn’t keep.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
            <AlertDialogClose render={<Button variant="destructive" />} onClick={() => ending && end(ending)}>
              <XIcon /> End session
            </AlertDialogClose>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

/** States where ending a session loses something: it asks first. */
const ENDS_WORK = new Set(["working", "question", "permission", "preview"]);


// ---------------------------------------------------------------- minimized

/**
 * The overlay, minimized: a small bar in the corner of the screen while Morse
 * works. It says how the work is going (what Morse is doing and for how long,
 * or that it needs you, or that the feature is ready to try). Drag it by its
 * words; Open brings the whole overlay back where it was.
 */
const MINI_STATUS: Partial<Record<string, { word: string; tone: "attention" | "success" | "danger" }>> = {
  question: { word: "Needs you", tone: "attention" },
  permission: { word: "Needs you", tone: "attention" },
  preview: { word: "Ready to try", tone: "success" },
  error: { word: "Didn’t work", tone: "danger" },
};

function MiniBar({ s }: { s: State }) {
  const drag = useDragWindow();
  const screen = s.returnTo ?? s.screen;
  const doing = screen === "working" || (screen === "preview" && s.checking);
  const status = screen === "preview" && s.unseen ? { word: "Not on screen", tone: "attention" as const } : MINI_STATUS[screen];
  return (
    <FloatingBar dock="sticky" size="sm" className="w-full" aria-label={`Morse in ${appName(s)}, minimized`}>
      <div className="flex min-w-0 flex-1 cursor-grab touch-none items-center gap-2 select-none active:cursor-grabbing" {...drag}>
        <span className="flex shrink-0 items-center text-muted-foreground"><AppIcon icon={s.target.icon} /></span>
        {doing ? (
          <>
            <Radar size="sm" tone="live" label="Building" />
            <p className="min-w-0 flex-1 truncate text-sm text-foreground"><Shimmer text={s.line || "Building"} /></p>
            <Elapsed since={s.startedAt} />
          </>
        ) : status ? (
          <StatusLabel tone={status.tone} variant="caption" className="min-w-0 flex-1">{status.word}</StatusLabel>
        ) : (
          <p className="min-w-0 flex-1 truncate text-sm text-muted-foreground">{s.notice?.text || appName(s)}</p>
        )}
      </div>
      <IconButton size="sm" label="Open" onClick={() => morse.send("morse:minimize", { on: false })}>
        <Maximize2Icon />
      </IconButton>
      <IconButton size="sm" label="Close" shortcut="escape" onClick={() => morse.send("morse:close")}>
        <XIcon />
      </IconButton>
      <p className="sr-only" aria-live="polite">{doing ? "Building." : status ? `${status.word}.` : ""}</p>
    </FloatingBar>
  );
}

/**
 * Sign in without leaving the app: the email, then the code. Opened from the
 * credits line ("Sign in for free credits") and from a run that needed an
 * account. Once in, back to the bar; the balance follows (morse:credits).
 */
function SignInHere({ s, dispatch }: { s: State; dispatch: Dispatch }) {
  const act: SignInAct = async (payload) => {
    try { return (await morse.invoke("account:action", payload)) || {}; }
    catch { return { error: "Can’t reach Morse right now. Try again in a moment." }; }
  };
  // The other ways to sign in the server has on (Google, ...), from the account's status.
  const [providers, setProviders] = useState<string[]>([]);
  useEffect(() => {
    let live = true;
    morse.invoke("account:action", { action: "status" }).then(
      (r) => { if (live && Array.isArray(r?.providers)) setProviders(r.providers.filter((x: unknown) => typeof x === "string")); },
      () => {},
    );
    return () => { live = false; };
  }, []);
  return <Settle>{[
    <SignInForm key="form" act={act} size="default" providers={providers} hint="New accounts start with free credits." onSignedIn={() => dispatch({ type: "back" })} />,
    <Button key="back" variant="ghost" size="sm" className="self-start" onClick={() => dispatch({ type: "back" })}>
      <ArrowLeftIcon /> Back to {appName(s)}
    </Button>,
  ]}</Settle>;
}

/**
 * Press on the header (not on a button) and drag to move the overlay. The page
 * only says start, move and end; the shell moves the window from the OS
 * cursor. A move is sent once a frame at most.
 */
function useDragWindow() {
  const frame = useRef(0);
  const dragging = useRef(false);
  const stop = () => {
    if (!dragging.current) return;
    dragging.current = false;
    cancelAnimationFrame(frame.current);
    morse.send("morse:drag", { phase: "end" });
  };
  useEffect(() => () => stop(), []);
  return {
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
      if (e.button !== 0 || (e.target as Element).closest("button, a, input, textarea, [role=menuitem]")) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      dragging.current = true;
      morse.send("morse:drag", { phase: "start" });
    },
    onPointerMove: () => {
      if (!dragging.current) return;
      cancelAnimationFrame(frame.current);
      frame.current = requestAnimationFrame(() => morse.send("morse:drag", { phase: "move" }));
    },
    onPointerUp: stop,
    onPointerCancel: stop,
    onLostPointerCapture: stop,
  };
}

/** What a screen reader hears as the overlay changes. */
function Announce({ s }: { s: State }) {
  const words: Record<string, string> = {
    pick: "Choose the app to change.",
    signin: "Sign in with your email.",
    bar: s.offline ? "Morse is starting." : `Add a feature to ${appName(s)}.`,
    working: "Building.",
    question: "Morse has a question.",
    permission: "Morse needs your OK.",
    preview: s.checking ? `Added to ${appName(s)}. Morse is still checking it.` : s.unseen ? unseenWords(s.unseen, appName(s)) : "Ready. Try it, then keep it or undo it.",
    error: "That didn’t work.",
    mods: `Features in ${appName(s)}.`,
  };
  return <p className="sr-only" aria-live="polite">{words[s.screen] ?? ""}</p>;
}

// ---------------------------------------------------------------- the bar

function Bar({ s, dispatch, commands, run }: { s: State; dispatch: Dispatch; commands: SelfCommand[]; run: (text: string) => void }) {
  return <Settle>{[
    <Composer key="composer" s={s} dispatch={dispatch} />,
    commands.length && !s.changing ? <Commands key="commands" commands={commands} disabled={s.offline} run={run} /> : null,
  ]}</Settle>;
}

/** Buttons a change to Morse added to the bar: each sends its request, as if typed. */
function Commands({ commands, disabled, run }: { commands: SelfCommand[]; disabled: boolean; run: (text: string) => void }) {
  return (
    <div data-morse="commands" role="group" aria-label="Your requests" className="flex flex-wrap gap-1.5 px-1">
      {commands.map((c) => (
        <Button key={c.id} variant="outline" size="xs" shape="capsule" disabled={disabled} title={c.request} onClick={() => run(c.request)}>
          <SparklesIcon /> {c.label}
        </Button>
      ))}
    </div>
  );
}

function Composer({ s, dispatch }: { s: State; dispatch: Dispatch }) {
  const [text, setText] = useState(s.changing ? "" : s.draft);
  const prompt = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { prompt.current?.focus(); }, []);
  const usual = s.changing ? "What should change?" : `Add a feature to ${appName(s)}`;
  // While the box is empty, the placeholder types ideas for this app; Tab takes the one shown.
  // They're asked for once the session is there (the shell asks for its app), never while changing a feature.
  const warming = useContext(Warming);
  const idea = useIdeaPlaceholder(prompt, usual, s.ideas, !warming && !s.changing && !s.offline, !s.pending, !s.changing && !s.offline && !text);
  useGrowToFit(prompt, text, usual);
  const send = () => {
    const t = text.trim();
    if (!t || s.offline) return;
    dispatch({ type: "submit", text: t });
    // Before the session is there, the overlay holds it (above) and sends it then.
    if (!s.pending) morse.send("morse:submit", { text: t });
  };
  return (
    <div data-morse="composer" className="flex flex-col gap-2">
      {s.offline ? <NoticeBar title="Morse is starting" ask="Try again in a moment." /> : null}
      {s.notice?.tone === "reply" ? (
        // Morse's reply when nothing was added: an answer, or why it couldn't. A
        // sentence or two, so it wraps; no tick and no warning, as it may be either.
        <Alert variant="note" role="status" aria-live="polite" controlAlignment="first-line" data-testid="reply">
          <AlertDescription>{s.notice.text}</AlertDescription>
          <AlertAction>
            <IconButton size="xs" label="Close note" onClick={() => dispatch({ type: "dismiss-notice" })}><XIcon /></IconButton>
          </AlertAction>
        </Alert>
      ) : s.notice ? (
        <StatusNote tone={s.notice.tone} className="px-1">{s.notice.text}</StatusNote>
      ) : null}
      <ComposerSurface.Shell>
        <ComposerSurface.Host>
          <ComposerSurface.Main>
            <div className="flex items-end gap-2 py-1.5 pr-2 pl-3.5">
              <ComposerPrompt
                ref={prompt}
                value={text}
                disabled={s.offline}
                aria-label={s.changing ? `What should change in ${s.changing.title}?` : `What do you want in ${appName(s)}?`}
                placeholder={usual}
                className="py-3"
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); }
                  else if (e.key === "Tab" && !e.shiftKey && !text && idea.current) { e.preventDefault(); setText(idea.current); }
                }}
              />
              <Button variant="send" shape="circle" size="icon-sm" className="mb-2.5" aria-label="Send" disabled={!text.trim() || s.offline} onClick={send}>
                <ArrowUpIcon />
              </Button>
            </div>
          </ComposerSurface.Main>
          {s.changing || s.settings.catalog ? (
            <ComposerSurface.ContextStrip className="flex items-center gap-2 pr-3 pb-2 pl-2.5">
              <ModelMenu s={s} dispatch={dispatch} />
              {s.changing ? <Chip variant="soft" tone="sky" icon={<PencilIcon className="size-3" />}>{s.changing.title}</Chip> : null}
              {s.settings.credits?.needsSignIn ? <SignInForCredits dispatch={dispatch} /> : s.settings.credits ? <CreditsLeft credits={s.settings.credits} /> : null}
            </ComposerSurface.ContextStrip>
          ) : null}
        </ComposerSurface.Host>
      </ComposerSurface.Shell>
    </div>
  );
}


// New ideas after a round has gone by, at most this many times while the box stays open.
const MORE_ROUNDS = 3;

/**
 * The placeholder while the composer is empty: ideas for this app, typed and
 * deleted one after another (ideas.ts), from the moment the bar shows. The
 * usual words show only until the first ideas come. The bar asks the shell
 * once it can (`ready`, morse:ideas), unless the bar came with them (`given`,
 * from morse:open: then its first frame already types one), even while its session is still opening
 * (`session` false): the shell then answers at once from what the service has
 * for this app. If that was the list, it asks again once the session is open,
 * and ideas from Morse's server take over after the idea on screen. After a
 * round, new ones are asked for. Typing runs only while `on`; with reduced
 * motion the ideas swap whole instead.
 * The words go straight onto the box, each at the moment they change, so
 * typing an idea redraws the box's placeholder and nothing else: no render of
 * the composer, and no timer while an idea is held. React's own placeholder
 * (the usual words) is put back when it stops. Returns the idea on screen, for Tab.
 * The composer is drawn anew each time the bar opens, so this starts afresh too.
 */
function useIdeaPlaceholder(ref: React.RefObject<HTMLTextAreaElement | null>, usual: string, given: State["ideas"], ready: boolean, session: boolean, on: boolean) {
  const [ideas, setIdeas] = useState<string[]>(() => given?.list ?? []);
  const reduced = useMemo(() => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches, []);
  const start = useRef(Date.now());
  const idea = useRef<string | null>(null);
  // The usual words as React last drew them: what the box shows again when the ideas stop.
  const drawn = useRef(usual);
  useLayoutEffect(() => { drawn.current = usual; }, [usual]);

  // The ideas showing (for an answer that comes mid-round) and where they came from.
  const shown = useRef<string[]>(given?.list ?? []);
  const source = useRef<"model" | "list" | null>(given?.source ?? null);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const show = useCallback((list: string[], src: "model" | "list", at = 0) => {
    shown.current = list;
    source.current = src;
    start.current = Date.now() - at;
    setIdeas(list);
  }, []);
  const ask = useCallback(() => morse.invoke("morse:ideas").then(
    (r) => ({
      list: Array.isArray(r?.ideas) ? r.ideas.filter((x: unknown): x is string => typeof x === "string" && x.length > 0) : [],
      source: (r?.source === "model" ? "model" : "list") as "model" | "list",
    }),
    () => ({ list: [] as string[], source: "list" as const }), // no ideas: the usual words stay
  ), []);

  // The first ideas, as soon as the bar can ask: they start typing the moment they come.
  const first = useRef<Promise<void> | null>(given ? Promise.resolve() : null);
  const early = useRef(!!given); // the first ideas came before the session was open
  useEffect(() => {
    if (!ready || first.current) return;
    early.current = !session;
    first.current = ask().then(({ list, source: src }) => {
      if (live.current && list.length && !shown.current.length) show(list, src);
    });
  }, [ready, session, ask, show]);

  // The first ask went before the session was open, and brought the list (or
  // nothing): now it's open, ask again, for ideas from Morse's server. They
  // follow the idea on screen.
  const upgraded = useRef(false);
  useEffect(() => {
    if (!ready || !session || upgraded.current || !first.current || !early.current) return;
    upgraded.current = true;
    Promise.resolve(first.current).then(() => {
      if (!live.current || source.current === "model") return;
      return ask().then(({ list, source: src }) => {
        if (!live.current || !list.length) return;
        if (!shown.current.length) return show(list, src);
        if (src !== "model" || source.current === "model") return;
        const next = continueWith(shown.current, Date.now() - start.current, list, { reduced });
        show(next.ideas, "model", next.at);
      });
    });
  }, [ready, session, ask, show, reduced]);

  const more = useRef(0);
  const renewed = useRef<string[] | null>(null);
  // Before the frame is painted, so the bar's first frame already shows the idea's first letter.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!on || !el) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const end = roundEnd(ideas, { reduced });
    const step = () => {
      const ms = Date.now() - start.current;
      // Every idea has had its turn: ask for new ones, and start them as they come.
      if (ms >= end && renewed.current !== ideas && more.current < MORE_ROUNDS) {
        renewed.current = ideas;
        more.current++;
        ask().then(({ list, source: src }) => { if (live.current && list.length && shown.current === ideas) show(list, src); });
      }
      const now = placeholderAt(usual, ideas, ms, { reduced });
      idea.current = now.idea;
      if (el.placeholder !== now.text) { el.placeholder = now.text; fit(el); }
      // No ideas yet: nothing moves, so no timer (setTimeout would take Infinity as 0 and spin).
      const wait = nextChangeIn(usual, ideas, ms, { reduced });
      if (Number.isFinite(wait)) timer = setTimeout(step, wait);
    };
    step();
    return () => {
      clearTimeout(timer);
      idea.current = null;
      if (el.placeholder !== drawn.current) el.placeholder = drawn.current;
      if (el.isConnected) fit(el);
    };
  }, [ref, on, usual, ideas, reduced, ask, show]);
  return idea;
}

// ---------------------------------------------------------------- the model menu

/** Signed out of an account Morse can use: no balance to show, the way to sign in (and get the free credits). */
function SignInForCredits({ dispatch }: { dispatch: Dispatch }) {
  return (
    <Button variant="ghost" size="xs" className="ml-auto" onClick={() => dispatch({ type: "signin" })}>
      Sign in for free credits
    </Button>
  );
}

const openAccount = () => morse.send("morse:settings", { page: "account" });

/**
 * The account's credits, at the composer's foot: what's left, and a press
 * opens Settings, Account, to buy more. There is no day limit, so nothing
 * resets: the balance is all there is. Nearly out, it becomes "Buy credits".
 */
function CreditsLeft({ credits }: { credits: Credits }) {
  if (!Number.isFinite(credits.balance)) return null;
  if (lowOnCredits(credits)) {
    return (
      <Button variant="ghost" size="xs" className="ml-auto" onClick={openAccount}>
        <PlusIcon /> Buy credits
      </Button>
    );
  }
  const left = creditCount(credits.balance);
  return (
    <Button variant="ghost" size="xs" className="ml-auto text-muted-foreground tabular-nums" aria-label={`${left} left. Buy more`} onClick={openAccount}>
      {left}
    </Button>
  );
}

/** The mark of whoever makes a model (a model's mark comes from the service's list). */
function maker(provider: string, mark?: string | null) {
  if (mark === "zai" || provider === "abliteration") return <Brand name="zai" />;
  if (provider === "openai") return <Brand name="openai" />;
  return <BrainIcon />;
}

/**
 * Which model builds the next feature, at the foot of the composer: Morse's
 * models, top and fast, each with its maker's mark; one not out yet is
 * crossed out. A choice is saved at once. This menu is the only place to
 * choose the model.
 */
function ModelMenu({ s, dispatch }: { s: State; dispatch: Dispatch }) {
  const st = s.settings;
  const models = st.catalog?.models || [];
  if (!models.length) return null;
  const value = `model:${chosenModel(st)}`;
  const pick = (next: string) => {
    if (!next.startsWith("model:")) return;
    const patch = { model: next.slice(6) };
    dispatch({ type: "settings", patch });
    morse.send("settings:set", patch);
  };
  const line = (icon: ReactNode, label: ReactNode) => <span className="inline-flex items-center gap-2 [&_svg]:size-4">{icon}{label}</span>;
  const current = models.find((m) => `model:${m.id}` === value);
  const shown = line(maker(current?.provider || "openai", current?.mark), current?.label || "Model");
  const item = (m: ModelInfo) => (
    <MenuRadioItem key={m.id} value={`model:${m.id}`} disabled={!m.available}>
      <span className="flex w-full items-center gap-2 [&_svg]:size-4">
        {maker(m.provider, m.mark)}
        <span className={m.available ? "text-foreground" : "text-muted-foreground line-through"}>{m.label}</span>
        <span className="ml-auto pl-4 text-xs text-muted-foreground">{m.available ? m.note : "Soon"}</span>
        <MenuRadioItemIndicator />
      </span>
    </MenuRadioItem>
  );
  return (
    <Menu>
      <MenuTrigger render={<Button variant="ghost" size="xs" aria-label="Model" />}>
        {shown}
        <ChevronDownIcon className="size-3.5 opacity-70" />
      </MenuTrigger>
      <MenuPopup side="top" align="start" width="content">
        <MenuRadioGroup value={value} onValueChange={(next: unknown) => { if (typeof next === "string") pick(next); }}>
          <MenuGroup>
            <MenuGroupLabel>Top models</MenuGroupLabel>
            {models.filter((m) => m.tier === "top").map(item)}
          </MenuGroup>
          <MenuGroup>
            <MenuGroupLabel>Fast models</MenuGroupLabel>
            {models.filter((m) => m.tier === "fast").map(item)}
          </MenuGroup>
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}

// ---------------------------------------------------------------- working

/**
 * Building it: what Morse is doing this moment, and the steps it made for this
 * request (its plan), each ticked only when Morse says it is done. Until Morse
 * has said its steps, there is no list: no made-up steps.
 */
function Working({ s, dispatch }: { s: State; dispatch: Dispatch }) {
  // The steps are built again only when the plan changes, and the radar
  // (dozens of moving parts) is the same element each time, so a new line
  // doesn't draw it again.
  const steps = useMemo(() => {
    const seen = new Map<string, number>();
    return s.plan.map((st): StepTrailStep => {
      const n = (seen.get(st.title) ?? 0) + 1;
      seen.set(st.title, n);
      return { id: n > 1 ? `${st.title} ${n}` : st.title, icon: <CircleDashedIcon />, title: st.title, state: st.state };
    });
  }, [s.plan]);
  const radar = useMemo(() => <Radar size="lg" tone="live" label="Building" />, []);
  return <Settle>{[
    <div key="now" className="flex items-center gap-2.5">
      {radar}
      <p className="min-w-0 flex-1 truncate text-sm text-foreground">
        <Shimmer text={s.line || "Starting"} />
      </p>
      <Elapsed since={s.startedAt} />
      <Button variant="outline" size="sm" onClick={() => {
        // Not sent yet (the session is still opening): nothing to stop but the wait.
        if (s.held !== null) { dispatch({ type: "sent" }); dispatch({ type: "event", event: { type: "cancelled" } }); }
        else morse.send("morse:cancel");
      }}><SquareIcon /> Stop</Button>
    </div>,
    s.request ? (
      <p key="asked" className="line-clamp-1 text-xs text-muted-foreground">“{s.request}”</p>
    ) : null,
    steps.length ? <StepTrail key="steps" steps={steps} size="compact" arrive={false} aria-label="Steps" /> : null,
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
          <Input id="morse-answer" ref={field} value={text} onChange={(e) => setText(e.target.value)} placeholder="Type here" />
        </Field>
        <Button type="submit" variant="primary" kbd="enter" disabled={!text.trim()}><ArrowUpIcon /> Send</Button>
      </form>
    ),
  ]}</Settle>;
}

const ASK: Record<string, { title: (p: Permission, app: string) => string; why: (p: Permission, app: string) => string; allow: string; icon: ReactNode }> = {
  feature: {
    title: (p) => `Allow ${p.feature || "this feature"}?`,
    why: () => "It runs on this computer and can only do this.",
    allow: "Allow",
    icon: <CheckIcon />,
  },
  relaunch: {
    title: (_p, app) => `Restart ${app}?`,
    why: (p) => (p.again ? "Save your work first. If you keep the change, Morse restarts it this way each time you open it." : "Save your work first."),
    allow: "Restart",
    icon: <RotateCcwIcon />,
  },
  host: {
    title: (p) => ({ run: "Let Morse run this command?", write: "Let Morse change this file?", clipboard: "Let Morse read what you copied?", window: "Let Morse read this window?" } as Record<string, string>)[p.action || ""] || "Let Morse read this file?",
    why: (p) => ({
      run: "It runs on this computer as you. Only allow it if it looks right.",
      write: "It’s outside Morse’s own folder. Undo won’t put it back.",
      clipboard: "It may hold a password or something private.",
      window: "Morse reads the words on screen in it, whatever app it is.",
    } as Record<string, string>)[p.action || ""] || "It’s outside Morse’s own folder.",
    allow: "Allow",
    icon: <CheckIcon />,
  },
  also: {
    title: (p) => (p.system ? "Let this feature run outside the app?" : `Let Morse change ${p.app || "another app"} too?`),
    why: (p) => (p.system ? `It runs whenever Morse runs, not only in ${p.app || "this app"}. Nothing changes until you keep it.` : "This feature works in more than one app. Nothing changes until you keep it."),
    allow: "Allow",
    icon: <CheckIcon />,
  },
  native: {
    title: (_p, app) => `Let Morse look inside ${app}?`,
    why: () => "Nothing changes until you keep it.",
    allow: "Allow",
    icon: <CheckIcon />,
  },
};

/**
 * A box on an approval card that may scroll: read is true once nothing in it is
 * hidden (it fits, or the person scrolled to its end). Allow waits for it, so
 * nothing the person allows is out of sight.
 */
function useReadToEnd() {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const [read, setRead] = useState(false); // not until measured
  const check = useCallback(() => {
    if (!el) return;
    const ended = el.scrollHeight - el.clientHeight - el.scrollTop <= 2;
    setRead((was) => was || ended); // once read, scrolling back up doesn't take it away
  }, [el]);
  useEffect(() => {
    if (!el) { setRead(true); return; } // no box on this card: nothing hidden
    setRead(el.scrollHeight - el.clientHeight <= 2);
    const ro = new ResizeObserver(check);
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => ro.disconnect();
  }, [el, check]);
  return { el, ref: setEl, onScroll: check, read };
}

/**
 * macOS's Accessibility permission, which Morse needs to use the app's buttons
 * and menus. Open Settings: macOS adds Morse to its Accessibility list and the
 * list opens; the person turns Morse on there and the request carries on by
 * itself (the shell waits, app/accessibility.js). Open Settings again while
 * waiting opens the list again.
 */
function AccessibilityAsk({ s, dispatch }: { s: State; dispatch: Dispatch }) {
  const p = s.permission;
  const [waiting, setWaiting] = useState(false);
  const openRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { openRef.current?.focus(); }, []);
  useEffect(() => morse.on("morse:accessibility", (m) => setWaiting(m?.state === "waiting")), []);
  if (!p) return null;
  const open = () => { setWaiting(true); morse.send("morse:accessibility"); };
  const notNow = () => { morse.send("morse:answer", { id: p.id, grant: false }); dispatch({ type: "answered" }); };
  return <Settle>{[
    <SectionHeader
      key="h"
      level="step"
      inset={false}
      icon={<ShieldCheckIcon />}
      title={`Let Morse click in ${appName(s)}?`}
      description={waiting ? "Turn on Morse in System Settings. Morse goes on by itself." : "macOS asks you once. Turn on Morse in the list that opens."}
    />,
    waiting ? <StatusNote key="wait" tone="working" className="px-1">Waiting for you to turn on Morse…</StatusNote> : null,
    <div key="actions" className="flex flex-wrap items-center gap-2">
      <Button ref={openRef} variant={waiting ? "outline" : "primary"} kbd={waiting ? undefined : "enter"} onClick={open}><SettingsIcon /> Open Settings</Button>
      <Button variant="outline" onClick={notNow}><XIcon /> Not now</Button>
    </div>,
  ]}</Settle>;
}

/** A brand's mark when the name is one, else the plain icon. */
const markOr = (name: string, icon: ReactNode) => { const b = brandFor(name); return b ? <Brand name={b} /> : icon; };

function PermissionAsk({ s, dispatch }: { s: State; dispatch: Dispatch }) {
  const p = s.permission;
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const allowRef = useRef<HTMLButtonElement>(null);
  const firstSecret = useRef<HTMLInputElement>(null);
  const exactBox = useReadToEnd();
  const needsBox = useReadToEnd();
  const unread = !exactBox.read || !needsBox.read;
  useEffect(() => { (firstSecret.current ?? allowRef.current)?.focus(); }, []);
  // Something to read first: the keyboard starts in it (arrows scroll), and moves to Allow once it's read.
  useEffect(() => {
    if (firstSecret.current) return;
    if (unread) (exactBox.read ? needsBox.el : exactBox.el)?.focus();
    else if (exactBox.el?.contains(document.activeElement) || needsBox.el?.contains(document.activeElement)) allowRef.current?.focus();
  }, [unread, exactBox.read, exactBox.el, needsBox.el]);
  if (!p) return null;
  const app = appName(s);
  const ask = ASK[p.kind] ?? { title: () => "Allow this?", why: () => p.message || "", allow: "Allow", icon: <CheckIcon /> };
  const needs: { icon: ReactNode; title: string; detail?: string; secret?: string }[] = [];
  if (p.storage) needs.push({ icon: <DatabaseIcon />, title: "Save data", ...(typeof p.storage === "string" ? { detail: p.storage } : {}) });
  for (const host of p.hosts || []) needs.push({ icon: markOr(host, <GlobeIcon />), title: `Connect to ${host}` });
  for (const c of p.commands || []) needs.push({ icon: <SquareTerminalIcon />, title: `Run ${c}`, detail: "A program on this computer, as you." });
  for (const f of p.paths || []) needs.push({ icon: <FolderIcon />, title: `Read and change files in ${f}` });
  if (p.packages) needs.push({ icon: <PackageIcon />, title: "Download its code packages from npm", detail: "Their install scripts don't run." });
  // Hearing the app is asked in so many words: the person allows it knowingly, or not at all.
  if (p.hear) needs.push({ icon: <Volume2Icon />, title: p.hear.words || `Hear ${p.hear.app || app}'s sound while this feature is on`, detail: "Only this app, only while the feature is on. The sound itself isn't kept." });
  // A key saved in the Morse window's Keys is used as it is: no field, nothing typed.
  const saved = new Set(p.saved || []);
  const typed = (p.secrets || []).filter((n) => !saved.has(n));
  for (const name of p.secrets || []) {
    const label = p.labels?.[name] || name;
    needs.push(saved.has(name)
      ? { icon: markOr(name, <KeyRoundIcon />), title: `Use your saved ${label}`, detail: "Stays on this computer." }
      : { icon: markOr(name, <KeyRoundIcon />), title: `Use your ${label}`, detail: "Stays on this computer.", secret: name });
  }
  const missing = typed.some((n) => !secrets[n]?.trim());
  // A command or a file: shown whole, as it will run or be touched.
  const exact = p.kind === "host" ? (p.action === "run" ? p.command : p.path) : undefined;
  const reply = (grant: boolean) => {
    // Only what was typed here goes back: a saved key never passes through the page.
    const sent = Object.fromEntries(typed.map((n) => [n, secrets[n] ?? ""]));
    morse.send("morse:answer", { id: p.id, grant, ...(grant && typed.length ? { secrets: sent } : {}) });
    dispatch({ type: "answered" });
  };
  const why = ask.why(p, app);
  return <Settle>{[
    <SectionHeader key="h" level="step" inset={false} icon={<ShieldCheckIcon />} title={ask.title(p, app)} {...(why ? { description: why } : {})} />,
    exact ? (
      // Scrolls inside the card, so a long command can't push its start off the top.
      <div key="exact" ref={exactBox.ref} onScroll={exactBox.onScroll} tabIndex={0} aria-label="All of it: scroll to read" className="max-h-48 overflow-y-auto overscroll-contain">
      <ListGroup aria-label={({ run: "The command", clipboard: "What you copied", window: "The window" } as Record<string, string>)[p.action || ""] || "The file"}>
        <ListRow
          media={<span className="flex text-muted-foreground [&_svg]:size-4">{p.action === "run" ? <SquareTerminalIcon /> : p.action === "clipboard" ? <ClipboardIcon /> : p.action === "window" ? <AppWindowIcon /> : <FileIcon />}</span>}
          title={<code className="font-mono text-xs break-all whitespace-pre-wrap">{exact}</code>}
          description={p.action === "run" && p.cwd ? `In ${p.cwd}` : undefined}
        />
        {p.action === "run" ? (p.env || []).map((v) => (
          <ListRow key={v} title={<code className="font-mono text-xs break-all whitespace-pre-wrap">{v}</code>} description="Set for this command" />
        )) : null}
      </ListGroup>
      </div>
    ) : null,
    needs.length ? (
      <div key="needs" ref={needsBox.ref} onScroll={needsBox.onScroll} tabIndex={-1} className="max-h-64 overflow-y-auto overscroll-contain">
      <ListGroup aria-label="What it needs">
        {needs.map((n) => (
          <ListRow key={n.title} media={<span className="flex text-muted-foreground [&_svg]:size-4">{n.icon}</span>} title={n.title} description={n.detail}>
            {n.secret ? (
              <Input
                aria-label={p.labels?.[n.secret] || n.secret}
                ref={firstSecret.current ? undefined : firstSecret}
                type="password"
                font="mono"
                size="sm"
                autoComplete="off"
                spellCheck={false}
                className="mt-2"
                value={secrets[n.secret] ?? ""}
                placeholder="Paste it here"
                onChange={(e) => setSecrets((all) => ({ ...all, [n.secret as string]: e.target.value }))}
              />
            ) : null}
          </ListRow>
        ))}
      </ListGroup>
      </div>
    ) : null,
    <div key="actions" className="flex flex-wrap items-center gap-2">
      <Button ref={allowRef} variant="primary" kbd="enter" disabled={missing || unread} onClick={() => reply(true)}>{ask.icon} {ask.allow}</Button>
      <Button variant="outline" onClick={() => reply(false)}><XIcon /> Not now</Button>
      {unread ? <span className="text-xs text-muted-foreground">Scroll to the end to read all of it.</span> : null}
    </div>,
  ]}</Settle>;
}

// ---------------------------------------------------------------- the new feature, to try

function partStep(part: ModPart, app: string, icon: string | undefined, i: number): StepTrailStep {
  const detail = part.summary ? { detail: part.summary } : {};
  if (part.storage) return { id: `p${i}`, icon: <DatabaseIcon />, title: "Saved data", ...detail };
  if (part.kind === "backend") return { id: `p${i}`, icon: <ServerIcon />, title: "Server", ...detail };
  return { id: `p${i}`, icon: <AppIcon icon={icon} />, title: `In ${app}`, ...detail };
}

function unseenWords(why: NonNullable<State["unseen"]>, app: string) {
  return why === "closed"
    ? `${app} is closed, so this isn’t showing.`
    : `Morse can’t see ${app}’s window, so this isn’t on screen yet. Bring the window up to try it.`;
}

function PreviewReady({ s, dispatch }: { s: State; dispatch: Dispatch }) {
  const keep = useRef<HTMLButtonElement>(null);
  useEffect(() => { keep.current?.focus(); }, []);
  const p = s.preview;
  if (!p) return null;
  const app = appName(s);
  return <Settle>{[
    <SectionHeader key="h" level="step" inset={false} title={p.title} description={p.summary || (s.checking ? `Added to ${app}.` : s.unseen ? undefined : `Try it in ${app}.`)} />,
    // Morse is still at it (it looks at its work, and may fix it): said here, with what it is doing.
    s.checking ? (
      <div key="checking" className="flex items-center gap-2.5">
        <Radar size="sm" tone="live" label="Checking" />
        <p className="min-w-0 flex-1 truncate text-sm text-foreground"><Shimmer text={s.line || "Checking that it works"} /></p>
        <Elapsed since={s.startedAt} />
      </div>
    ) : null,
    s.unseen ? <StatusNote key="unseen">{unseenWords(s.unseen, app)}</StatusNote> : null,
    p.parts.length ? <StepTrail key="parts" steps={p.parts.map((part, i) => partStep(part, app, s.target.icon, i))} size="compact" aria-label="What Morse added" /> : null,
    s.lost && !s.lost.modId
      ? <StatusNote key="where" icon={<LocateFixedIcon />}>{lostText(s.lost.say || p.where || "")}</StatusNote>
      : p.where && !s.unseen ? <StatusNote key="where" icon={<LocateFixedIcon />}>{p.where}</StatusNote> : null,
    <div key="actions" className="flex flex-wrap items-center gap-2">
      <Button
        ref={keep}
        variant="primary"
        kbd="enter"
        loading={s.busy === "keep"}
        onClick={() => { dispatch({ type: "busy", busy: "keep" }); morse.send("morse:keep"); }}
      >
        <CheckIcon /> Keep
      </Button>
      <Button variant="outline" disabled={!!s.busy || !!s.unseen} onClick={() => (p.pointable ? morse.send("morse:show") : dispatch({ type: "shown", found: false, modId: null, say: p.where || null }))}><LocateFixedIcon /> Show me</Button>
      <Button variant="outline" disabled={!!s.busy || s.checking} onClick={() => dispatch({ type: "change" })}><PencilIcon /> Change</Button>
      <Button variant="ghost" loading={s.busy === "undo"} onClick={() => { dispatch({ type: "busy", busy: "undo" }); morse.send("morse:undo"); }}><Undo2Icon /> Undo</Button>
    </div>,
  ]}</Settle>;
}

function Failed({ s, dispatch }: { s: State; dispatch: Dispatch }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { ref.current?.querySelector<HTMLButtonElement>("[data-slot=problem-action]")?.focus(); }, []);
  const e = s.error;
  if (!e) return null;
  // Out of credits: trying again won’t help, buying more will (the Account page).
  // Signed out: signing in will, right here.
  const noCredits = e.code === "out_of_credits";
  const signedOut = e.code === "signed_out";
  return <Settle>{[
    <div key="card" ref={ref}>
      <ProblemCard
        eyebrow={noCredits ? "Out of credits" : signedOut ? "Sign in" : "Didn’t work"}
        title={noCredits ? "You’re out of credits." : signedOut ? "Sign in to use Morse’s models." : e.message || "Morse couldn’t finish."}
        ask={noCredits ? "Buy credits or choose a plan, then send it again." : signedOut ? "It’s free, and new accounts start with credits. Then send it again." : e.hint || "Try saying it another way."}
        actionLabel={noCredits ? "Buy credits" : signedOut ? "Sign in" : "Try again"}
        actionIcon={noCredits ? <PlusIcon /> : signedOut ? <LogInIcon /> : undefined}
        onAction={() => (noCredits ? openAccount() : signedOut ? dispatch({ type: "signin" }) : dispatch({ type: "retry" }))}
        {...(e.details ? { details: e.details } : {})}
      />
    </div>,
  ]}</Settle>;
}

// ---------------------------------------------------------------- this app's features

/** Show me found nothing on screen: say so, and where it is in words. */
function lostText(say: string, title?: string): string {
  const what = title ? `“${title}”` : "it";
  return say ? `Morse couldn’t find ${what} on screen. ${say}` : `Morse couldn’t find ${what} on screen. It may be on a page or in a menu that isn’t open.`;
}

function Mods({ s, dispatch }: { s: State; dispatch: Dispatch }) {
  const app = appName(s);
  const mods = s.mods || [];
  const [removing, setRemoving] = useState<Mod | null>(null);
  const lost = s.lost?.modId ? mods.find((m) => m.id === s.lost?.modId) : undefined;
  if (!mods.length) {
    return <Settle>{[
      <EmptyState
        key="empty"
        size="compact"
        icon={<BlocksIcon />}
        title={`No features in ${app} yet`}
        description="Ask for one, then keep it."
        action={<Button variant="outline" size="sm" onClick={() => dispatch({ type: "back" })}><PlusIcon /> Add a feature</Button>}
      />,
    ]}</Settle>;
  }
  return <Settle>{[
    <SectionHeader key="h" level="step" inset={false} icon={<BlocksIcon />} title="Features" />,
    lost ? <StatusNote key="lost" icon={<LocateFixedIcon />}>{lostText(s.lost?.say || lost.find?.say || "", lost.title)}</StatusNote> : null,
    <ListGroup key="list">
      {mods.map((m) => {
        const on = m.active !== false;
        const server = (m.parts || []).some((p) => p.kind === "backend");
        const data = (m.parts || []).some((p) => p.storage);
        return (
          <ListRow
            key={m.id}
            variant="item"
            title={m.title}
            {...(m.find?.say ? { description: m.find.say } : {})}
            status={server || data ? (
              <>
                {server ? <Badge variant="outline" size="sm"><ServerIcon /> Server</Badge> : null}
                {data ? <Badge variant="outline" size="sm"><DatabaseIcon /> Data</Badge> : null}
              </>
            ) : undefined}
            control={
              <>
                {on ? <IconButton label={`Show me ${m.title}`} size="sm" onClick={() => (pointable(m.parts, m.find) ? morse.send("morse:show", { modId: m.id }) : dispatch({ type: "shown", found: false, modId: m.id, say: m.find?.say || null }))}><LocateFixedIcon /></IconButton> : null}
                <Switch size="sm" checked={on} aria-label={`${m.title}: ${on ? "on" : "off"}`} onCheckedChange={() => morse.send("morse:mod", { action: "toggle", id: m.id })} />
                <Menu>
                  <MenuTrigger render={<IconButton label={`More for ${m.title}`} size="sm"><EllipsisIcon /></IconButton>} />
                  <MenuPopup align="end">
                    <MenuItem onClick={() => morse.send("morse:mod", { action: "share", id: m.id })}>
                      <CopyIcon /> Copy to share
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
    <Button key="back" variant="ghost" size="sm" className="self-start" onClick={() => dispatch({ type: "back" })}>
      <ArrowLeftIcon /> Back
    </Button>,
    <AlertDialog key="confirm" open={!!removing} onOpenChange={(open) => { if (!open) setRemoving(null); }}>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>Remove {removing?.title}?</AlertDialogTitle>
          <AlertDialogDescription>It leaves {app} for good.{removing?.parts?.some((p) => p.kind === "backend") ? " What it saved on your Morse Backend is deleted too." : ""}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
          <AlertDialogClose render={<Button variant="destructive" />} onClick={() => removing && morse.send("morse:mod", { action: "remove", id: removing.id })}>
            <Trash2Icon /> Remove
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
      // A dialog, or a menu or list opened from the card, needs the window's full height to fit.
      const dialog = document.querySelector("[data-slot=alert-dialog-popup],[role=alertdialog],[data-slot=select-popup],[data-slot=menu-popup]");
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
 * dialog it opened) the window takes the pointer. While the window lets clicks
 * through, the host still tells the page where the pointer is: it dispatches
 * mousemove (and mouseout as the pointer leaves) into the page itself
 * (docs/dev/native-host.md), only when the pointer moves. Those events aren't
 * trusted, come with no pointer events, and may not be aimed at the element
 * under the pointer, so this listens to mouse events and, for an untrusted
 * one, looks up what is under the pointer itself. The panel can also grow,
 * shrink or open a menu under a pointer that stays still: then it looks again
 * where the pointer last was, once a frame at most.
 */
function useClickThrough(box: React.RefObject<HTMLElement | null>, open: boolean) {
  const on = useRef(false);
  const set = useCallback((next: boolean) => {
    if (on.current === next) return;
    on.current = next;
    morse.send("morse:interactive", { on: next });
  }, []);
  useEffect(() => {
    let at: { x: number; y: number } | null = null;
    const over = (el: Element | null) => {
      const through = !el || el === document.documentElement || el === document.body || el.id === "root" || el.hasAttribute("data-passthrough");
      set(!through);
    };
    const move = (e: MouseEvent) => {
      at = { x: e.clientX, y: e.clientY };
      const target = e.isTrusted ? e.target : document.elementFromPoint(e.clientX, e.clientY);
      over(target instanceof Element ? target : null);
    };
    // Out of the window altogether: nothing is under the pointer.
    const out = (e: MouseEvent) => { if (!e.relatedTarget) { at = null; set(false); } };
    let frame = 0;
    const again = () => {
      if (!at || frame) return;
      frame = requestAnimationFrame(() => { frame = 0; if (at) over(document.elementFromPoint(at.x, at.y)); });
    };
    const ro = new ResizeObserver(again);
    if (open && box.current) ro.observe(box.current);
    // A menu, select or dialog opens beside the panel, in the page's own top layer.
    const mo = new MutationObserver(again);
    mo.observe(document.body, { childList: true });
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseout", out);
    return () => {
      cancelAnimationFrame(frame);
      ro.disconnect();
      mo.disconnect();
      document.removeEventListener("mousemove", move);
      document.removeEventListener("mouseout", out);
    };
  }, [set, box, open]);
}

// ---------------------------------------------------------------- warm-up

const WARM_STATE = reduce(initial, { type: "open", target: { name: "Morse" }, sessionId: "warm", settings: { catalog: { models: [{ id: "warm", provider: "openai", providerName: "OpenAI", label: "Model", tier: "top", available: true, credits: null }], defaultModel: "warm" }, credits: { balance: 100 } } });
const noop: Dispatch = () => {};
const noRun = (_text: string) => {};

/**
 * The bar, drawn once into a hidden element in the page while the overlay waits,
 * so the first shortcut press doesn't pay for compiling and first-running it.
 */
export function Warmup({ onDrawn }: { onDrawn: () => void }) {
  useEffect(() => { onDrawn(); }, [onDrawn]);
  return (
    <Warming.Provider value>
      <Card variant="solid" radius="panel" padding="none" className="motion-enter w-full">
        <Header screen={WARM_STATE.screen} checking={false} unseen={false} target={WARM_STATE.target} hasMods={WARM_STATE.mods !== null} canMinimize dispatch={noop} />
        <Body s={WARM_STATE} dispatch={noop} commands={NO_COMMANDS} run={noRun} />
        <Working s={{ ...WARM_STATE, screen: "working" }} dispatch={noop} />
      </Card>
    </Warming.Provider>
  );
}
