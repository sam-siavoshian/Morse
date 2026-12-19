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
  AutocompleteEmpty, Command, CommandInput, CommandItem, CommandList, ShortcutHint,
  Alert, AlertAction, AlertDescription, AlertDialog, AlertDialogClose, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogPopup, AlertDialogTitle,
  Badge, Button, ComposerPrompt, ComposerSurface, Card, Chip, EmptyState, Field, FloatingBar, IconButton, Input,
  ListGroup, ListRow, ListSection, Menu, StatusNote, MenuItem, MenuPopup, MenuTrigger, NoticeBar, ProblemCard, Radar, SectionHeader,
  MenuGroup, MenuGroupLabel, MenuRadioGroup, MenuRadioItem, MenuRadioItemIndicator,
  Shimmer, Stagger, StatusLabel, StepTrail, Switch, type StepTrailStep,
} from "@sam/design-system";
import {
  ArrowLeftIcon, ArrowUpIcon, BlocksIcon, CheckIcon, CircleDashedIcon, DatabaseIcon, EllipsisIcon, GlobeIcon, KeyRoundIcon,
  CopyIcon, MessageCircleQuestionIcon, PencilIcon, PlusIcon, RotateCcwIcon, ServerIcon, SettingsIcon,
  ShieldCheckIcon, SquareIcon, Volume2Icon, Trash2Icon, Undo2Icon, XIcon, BrainIcon, ChevronDownIcon, LogInIcon, SquareTerminalIcon, FileIcon, FolderIcon, PackageIcon,
  ClipboardIcon, AppWindowIcon, MinusIcon, Maximize2Icon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";

import { applyMotion } from "../lib/boot";
import { morse } from "../lib/bridge";
import { useGrowToFit } from "../lib/grow";
import { AppIcon, Brand, brandFor } from "../lib/marks";
import { SignInForm, type SignInAct } from "../lib/SignInForm";
import { ideasFor, placeholderAt } from "./ideas";
import { chosenModel, initial, lowOnCredits, reduce, sessionStatus, type Mod, type ModelInfo, type ModPart, type Permission, type SessionInfo, type State } from "./model";

const appName = (s: State) => s.target.name || "this app";

export function Overlay() {
  const [s, dispatch] = useReducer(reduce, initial);
  const [opened, setOpened] = useState(0);

  useEffect(() => {
    const offs = [
      morse.on("morse:open", (p) => { dispatch({ type: "open", ...(p || {}) }); setOpened((n) => n + 1); }),
      morse.on("session.event", (p) => p?.event && dispatch({ type: "event", event: p.event })),
      morse.on("morse:mods", (p) => dispatch({ type: "mods", mods: p?.mods || [] })),
      morse.on("morse:credits", (p) => p?.credits && dispatch({ type: "settings", patch: { credits: p.credits } })),
      morse.on("morse:show-mods", (p) => dispatch({ type: "show-mods", mods: p?.mods })),
      morse.on("morse:hide", () => dispatch({ type: "hide" })),
      morse.on("morse:mini", (p) => dispatch({ type: "mini", on: p?.on === true })),
      morse.on("morse:render", (p) => p?.state && dispatch({ type: "render", state: p.state, data: p.data })),
    ];
    morse.send("morse:ready");
    return () => offs.forEach((off) => off());
  }, []);

  useEffect(() => { applyMotion(s.settings.reduceMotion === true); }, [s.settings.reduceMotion]);
  useClickThrough();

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
    case "pick": return <Pick s={s} dispatch={dispatch} />;
    case "signin": return <SignInHere s={s} dispatch={dispatch} />;
    case "bar": return <Bar s={s} dispatch={dispatch} />;
    case "working": return <Working s={s} />;
    case "question": return <Question s={s} dispatch={dispatch} />;
    // Keyed by the request: each one starts fresh, nothing (like "read to the end") carries over.
    case "permission": return <PermissionAsk key={s.permission?.id ?? "permission"} s={s} dispatch={dispatch} />;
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
    working: <StatusLabel tone="live" variant="caption">Building</StatusLabel>,
    question: <StatusLabel tone="attention" variant="caption">Needs you</StatusLabel>,
    permission: <StatusLabel tone="attention" variant="caption">Needs you</StatusLabel>,
    preview: <StatusLabel tone="success" variant="caption">Try it</StatusLabel>,
  };
  const canShowMods = s.mods !== null && (s.screen === "bar" || s.screen === "mods");
  const drag = useDragWindow();
  return (
    <header className="flex h-12 cursor-grab touch-none items-center gap-2 pr-2 pl-4 select-none active:cursor-grabbing" {...drag}>
      <AppName s={s} dispatch={dispatch} />
      {status[s.screen] ?? null}
      <div className="ml-auto flex items-center gap-1">
        {canShowMods && s.screen !== "mods" ? (
          <IconButton label={`Features in ${appName(s)}`} onClick={() => dispatch({ type: "show-mods" })}>
            <BlocksIcon />
          </IconButton>
        ) : null}
        <IconButton label="Settings" onClick={() => morse.send("morse:settings")}>
          <SettingsIcon />
        </IconButton>
        {!s.offline && s.screen !== "pick" && s.screen !== "signin" ? (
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
}

/**
 * Which app Morse works on, at the head of the overlay. It is a button: press
 * it to pick another app or session (this one goes on meanwhile).
 */
function AppName({ s, dispatch }: { s: State; dispatch: Dispatch }) {
  const heading = "min-w-0 truncate text-body font-header tracking-header text-foreground";
  if (s.screen === "pick") return <h1 className={heading}>Choose an app</h1>;
  if (s.screen === "signin") return <h1 className={heading}>Sign in to Morse</h1>;
  const name = s.target.name || "This app";
  const icon = <span className="flex shrink-0 items-center text-muted-foreground"><AppIcon icon={s.target.icon} /></span>;
  if (s.screen === "closed") return <>{icon}<h1 className={heading}>{name}</h1></>;
  return (
    <h1 className="-ml-2 min-w-0">
      <Button variant="ghost" size="sm" className="max-w-full" aria-label={`${name}. Choose another app`} onClick={() => dispatch({ type: "pick" })}>
        {icon}
        <span className={heading}>{name}</span>
        <ChevronDownIcon className="size-3.5 opacity-70" />
      </Button>
    </h1>
  );
}

/** An app the overlay offers: the shell lists those with a window on screen. */
interface AppChoice { pid: number; name: string; icon?: string }

/**
 * Pick the app to work on: type to narrow the list, arrows and Enter, or a
 * press. Opened when Morse itself is opened (there is no app in front then),
 * and from the app's name in the header. Above it, the sessions Morse has
 * open, each with how it is going: open one, or end it.
 */
function Pick({ s, dispatch }: { s: State; dispatch: Dispatch }) {
  const [apps, setApps] = useState<AppChoice[] | null>(null);
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [failed, setFailed] = useState(false);
  const [listed, setListed] = useState(0);
  useEffect(() => {
    let live = true;
    morse.invoke("morse:apps").then(
      (r) => {
        if (!live) return;
        const open: SessionInfo[] = Array.isArray(r?.sessions) ? r.sessions : [];
        const busy = new Set(open.map((x) => x.pid));
        setSessions(open);
        // An app with a session is listed once, as its session.
        setApps(Array.isArray(r?.apps) ? r.apps.filter((a: AppChoice) => !busy.has(a.pid)) : []);
      },
      () => { if (live) { setFailed(true); setApps([]); } },
    );
    return () => { live = false; };
  }, [listed]);
  const hotkey = s.settings.effectiveHotkey ? String(s.settings.effectiveHotkey).toLowerCase() : "";
  return <Settle>{[
    sessions.length ? <Sessions key="sessions" sessions={sessions} dispatch={dispatch} onEnded={() => setListed((n) => n + 1)} /> : null,
    apps === null
      ? <StatusNote key="wait" tone="working" className="px-1">Finding your open apps…</StatusNote>
      : failed
        ? <StatusNote key="failed" className="px-1">Morse couldn't list your open apps. Open the app you want, then press the shortcut in it.</StatusNote>
        : (
          <Command
            key="list"
            items={apps}
            itemToStringValue={(a: unknown) => (a as AppChoice).name}
          >
            <CommandInput placeholder="Find an app" aria-label="Find an app" />
            <CommandList className="max-h-64 overflow-y-auto">
              {(item: unknown) => {
                const a = item as AppChoice;
                return (
                  <CommandItem key={a.pid} value={a} onClick={() => morse.send("morse:switch", { pid: a.pid })}>
                    <span className="flex items-center gap-2"><AppIcon icon={a.icon} />{a.name}</span>
                  </CommandItem>
                );
              }}
            </CommandList>
            <AutocompleteEmpty>No open app by that name.</AutocompleteEmpty>
          </Command>
        ),
    hotkey ? (
      <p key="hint" className="flex items-center gap-1.5 px-1 text-caption text-muted-foreground">
        Or press <ShortcutHint keys={hotkey} /> in any app.
      </p>
    ) : null,
    s.target.name ? (
      <Button key="back" variant="ghost" size="sm" className="self-start" onClick={() => dispatch({ type: "back" })}>
        <ArrowLeftIcon /> Back to {s.target.name}
      </Button>
    ) : null,
  ]}</Settle>;
}

/** States where ending a session loses something: it asks first. */
const ENDS_WORK = new Set(["working", "question", "permission", "preview"]);

/**
 * The sessions Morse has open, newest first: the app, its last request and how
 * it is going. Open goes to it (the one shown now: back to it); End stops it
 * and takes back a change not kept, asking first when that loses work.
 */
function Sessions({ sessions, dispatch, onEnded }: { sessions: SessionInfo[]; dispatch: Dispatch; onEnded: () => void }) {
  const [ending, setEnding] = useState<SessionInfo | null>(null);
  const end = async (x: SessionInfo) => {
    setEnding(null);
    try { await morse.invoke("morse:end", { sessionId: x.id }); } catch { /* the list says what is still open */ }
    onEnded();
  };
  return (
    <div className="flex flex-col gap-2">
      <ListSection title="Sessions" className="max-h-56 overflow-y-auto overscroll-contain">
        {sessions.map((x) => {
          const status = sessionStatus(x.state);
          return (
            <ListRow
              key={x.id}
              variant="item"
              media={<span className="flex text-muted-foreground"><AppIcon icon={x.icon} /></span>}
              title={x.name || "An app"}
              description={x.request ? `“${x.request}”` : undefined}
              status={status ? <StatusLabel tone={status.tone}>{status.word}</StatusLabel> : undefined}
              control={
                <>
                  <Button variant="outline" size="sm" aria-label={`Open the session in ${x.name || "this app"}`}
                    onClick={() => (x.current ? dispatch({ type: "back" }) : morse.send("morse:switch", { sessionId: x.id }))}>
                    Open
                  </Button>
                  <IconButton size="sm" label={`End the session in ${x.name || "this app"}`} onClick={() => (ENDS_WORK.has(x.state) ? setEnding(x) : end(x))}>
                    <XIcon />
                  </IconButton>
                </>
              }
            />
          );
        })}
      </ListSection>
      <AlertDialog open={!!ending} onOpenChange={(open) => { if (!open) setEnding(null); }}>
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
    </div>
  );
}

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
  const status = MINI_STATUS[screen];
  const doing = screen === "working";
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
    preview: "Ready. Try it, then keep it or undo it.",
    error: "That didn’t work.",
    mods: `Features in ${appName(s)}.`,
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
  const usual = s.changing ? "What should change?" : `Add a feature to ${appName(s)}`;
  // While the box is empty, the placeholder types ideas for this app; Tab takes the one shown.
  const shown = useIdeaPlaceholder(usual, s.target.name, !s.changing && !s.offline && !text);
  useGrowToFit(prompt, text, shown.text);
  const send = () => {
    const t = text.trim();
    if (!t || s.offline) return;
    dispatch({ type: "submit", text: t });
    morse.send("morse:submit", { text: t });
  };
  return (
    <div className="flex flex-col gap-2">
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
                placeholder={shown.text}
                className="py-3"
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); }
                  else if (e.key === "Tab" && !e.shiftKey && !text && shown.idea) { e.preventDefault(); setText(shown.idea); }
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
              {s.settings.credits?.needsSignIn ? <SignInForCredits dispatch={dispatch} /> : s.settings.credits ? <CreditsLeft balance={s.settings.credits.balance} /> : null}
            </ComposerSurface.ContextStrip>
          ) : null}
        </ComposerSurface.Host>
      </ComposerSurface.Shell>
    </div>
  );
}


/**
 * The placeholder while the composer is empty: the usual words, then ideas
 * for this app typed and deleted one after another (ideas.ts). It ticks only
 * while `on`; with reduced motion the ideas swap whole instead of typing.
 */
function useIdeaPlaceholder(usual: string, app: string | undefined, on: boolean) {
  const ideas = useMemo(() => ideasFor(app), [app]);
  const reduced = useMemo(() => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches, []);
  const start = useRef(Date.now());
  const [now, setNow] = useState(() => start.current);
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => setNow(Date.now()), reduced ? 500 : 40);
    return () => clearInterval(t);
  }, [on, reduced]);
  return on ? placeholderAt(usual, ideas, now - start.current, { reduced }) : { text: usual, idea: null };
}

// ---------------------------------------------------------------- the model menu

const credits = (n: number) => `${new Intl.NumberFormat("en", { maximumFractionDigits: n < 10 ? 2 : 0 }).format(n)} credits`;

/** Signed out of an account Morse can use: no balance to show, the way to sign in (and get the free credits). */
function SignInForCredits({ dispatch }: { dispatch: Dispatch }) {
  return (
    <Button variant="ghost" size="xs" className="ml-auto" onClick={() => dispatch({ type: "signin" })}>
      Sign in for free credits
    </Button>
  );
}

/** The credits left, at the composer's foot; when they're low or gone, the way to add more (Settings, Account). */
function CreditsLeft({ balance }: { balance: number }) {
  if (!lowOnCredits({ balance })) return <span className="ml-auto text-xs text-muted-foreground">{credits(balance)}</span>;
  return (
    <Button variant="ghost" size="xs" className="ml-auto" aria-label={balance > 0 ? `${credits(balance)} left. Add credits` : "Out of credits. Add credits"}
      onClick={() => morse.send("morse:settings", { page: "account" })}>
      <PlusIcon /> Add credits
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
function Working({ s }: { s: State }) {
  const seen = new Map<string, number>();
  const steps: StepTrailStep[] = s.plan.map((st) => {
    const n = (seen.get(st.title) ?? 0) + 1;
    seen.set(st.title, n);
    return { id: n > 1 ? `${st.title} ${n}` : st.title, icon: <CircleDashedIcon />, title: st.title, state: st.state };
  });
  return <Settle>{[
    <div key="now" className="flex items-center gap-2.5">
      <Radar size="lg" tone="live" label="Building" />
      <p className="min-w-0 flex-1 truncate text-sm text-foreground">
        <Shimmer text={s.line || "Starting"} />
      </p>
      <Elapsed since={s.startedAt} />
      <Button variant="outline" size="sm" onClick={() => morse.send("morse:cancel")}><SquareIcon /> Stop</Button>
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
  accessibility: {
    title: (_p, app) => `Let Morse click in ${app}?`,
    why: () => "Your computer will ask you.",
    allow: "Open Settings",
    icon: <SettingsIcon />,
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

function PreviewReady({ s, dispatch }: { s: State; dispatch: Dispatch }) {
  const keep = useRef<HTMLButtonElement>(null);
  useEffect(() => { keep.current?.focus(); }, []);
  const p = s.preview;
  if (!p) return null;
  const app = appName(s);
  return <Settle>{[
    <SectionHeader key="h" level="step" inset={false} title={p.title} description={p.summary || `Try it in ${app}.`} />,
    p.parts.length ? <StepTrail key="parts" steps={p.parts.map((part, i) => partStep(part, app, s.target.icon, i))} size="compact" aria-label="What Morse added" /> : null,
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
      <Button variant="outline" disabled={!!s.busy} onClick={() => dispatch({ type: "change" })}><PencilIcon /> Change</Button>
      <Button variant="ghost" loading={s.busy === "undo"} onClick={() => { dispatch({ type: "busy", busy: "undo" }); morse.send("morse:undo"); }}><Undo2Icon /> Undo</Button>
    </div>,
  ]}</Settle>;
}

function Failed({ s, dispatch }: { s: State; dispatch: Dispatch }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { ref.current?.querySelector<HTMLButtonElement>("[data-slot=problem-action]")?.focus(); }, []);
  const e = s.error;
  if (!e) return null;
  // Out of credits: trying again won't help, adding credits will (the Account page).
  // Signed out: signing in will, right here.
  const noCredits = e.code === "out_of_credits";
  const signedOut = e.code === "signed_out";
  return <Settle>{[
    <div key="card" ref={ref}>
      <ProblemCard
        eyebrow={noCredits ? "Out of credits" : signedOut ? "Sign in" : "Didn’t work"}
        title={noCredits ? "You’re out of credits." : signedOut ? "Sign in to use Morse’s models." : e.message || "Morse couldn’t finish."}
        ask={noCredits ? "Add credits or choose a plan, then send it again." : signedOut ? "It’s free, and new accounts start with credits. Then send it again." : e.hint || "Try saying it another way."}
        actionLabel={noCredits ? "Add credits" : signedOut ? "Sign in" : "Try again"}
        actionIcon={noCredits ? <PlusIcon /> : signedOut ? <LogInIcon /> : undefined}
        onAction={() => (noCredits ? morse.send("morse:settings", { page: "account" }) : signedOut ? dispatch({ type: "signin" }) : dispatch({ type: "retry" }))}
        {...(e.details ? { details: e.details } : {})}
      />
    </div>,
  ]}</Settle>;
}

// ---------------------------------------------------------------- this app's features

function Mods({ s, dispatch }: { s: State; dispatch: Dispatch }) {
  const app = appName(s);
  const mods = s.mods || [];
  const [removing, setRemoving] = useState<Mod | null>(null);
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
            status={server || data ? (
              <>
                {server ? <Badge variant="outline" size="sm"><ServerIcon /> Server</Badge> : null}
                {data ? <Badge variant="outline" size="sm"><DatabaseIcon /> Data</Badge> : null}
              </>
            ) : undefined}
            control={
              <>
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
 * (docs/dev/native-host.md). Those events aren't trusted, come with no pointer
 * events, and may not be aimed at the element under the pointer, so this
 * listens to mouse events and, for an untrusted one, looks up what is under
 * the pointer itself.
 */
function useClickThrough() {
  const on = useRef(false);
  const set = useCallback((next: boolean) => {
    if (on.current === next) return;
    on.current = next;
    morse.send("morse:interactive", { on: next });
  }, []);
  useEffect(() => {
    const move = (e: MouseEvent) => {
      const at = e.isTrusted ? e.target : document.elementFromPoint(e.clientX, e.clientY);
      const el = at instanceof Element ? at : null;
      const through = !el || el === document.documentElement || el === document.body || el.id === "root" || el.hasAttribute("data-passthrough");
      set(!through);
    };
    // Out of the window altogether: nothing is under the pointer.
    const out = (e: MouseEvent) => { if (!e.relatedTarget) set(false); };
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseout", out);
    return () => { document.removeEventListener("mousemove", move); document.removeEventListener("mouseout", out); };
  }, [set]);
}

// ---------------------------------------------------------------- warm-up

const WARM_STATE = reduce(initial, { type: "open", target: { name: "Morse" }, sessionId: "warm", settings: { catalog: { models: [{ id: "warm", provider: "openai", providerName: "OpenAI", label: "Model", tier: "top", available: true, credits: null }], defaultModel: "warm" }, credits: { balance: 100 } } });
const noop: Dispatch = () => {};

/**
 * The bar, drawn once into a hidden element in the page while the overlay waits,
 * so the first shortcut press doesn't pay for compiling and first-running it.
 */
export function Warmup({ onDrawn }: { onDrawn: () => void }) {
  useEffect(() => { onDrawn(); }, [onDrawn]);
  return (
    <Card variant="solid" radius="panel" padding="none" className="motion-enter w-full">
      <Header s={WARM_STATE} dispatch={noop} />
      <Body s={WARM_STATE} dispatch={noop} />
      <Working s={{ ...WARM_STATE, screen: "working" }} />
    </Card>
  );
}
