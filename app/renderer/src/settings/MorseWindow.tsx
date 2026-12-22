// The Morse window (the bar's Settings button, the menu bar icon's
// "Settings…"; the Dock icon until the welcome is done): your features in each
// app and the server on this computer that runs them, your keys, your Morse
// account and its credits, and the few settings Morse has. On the first open
// it is the welcome instead: the shortcut, letting Morse use your apps
// (macOS), and starting at sign in.
// Few words, an icon on every row.

import {
  Alert, AlertAction, AlertDescription, AlertTitle,
  AlertDialog, AlertDialogClose, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogPopup, AlertDialogTitle,
  Badge, Button, Card, EmptyState, IconButton, ListGroup, ListRow, ListSection, LoadingState, Menu, MenuItem, MenuPopup, MenuTrigger,
  Input, ScrollArea, SectionHeader, Segmented, ShortcutHint, StatusLabel, StatusLine, StatusNote, StepTrail, Switch, type StatusLineTone,
} from "@sam/design-system";
import { ScreenHeader, WorkspacePageContainer } from "@sam/design-system/patterns";
import {
  ActivityIcon, AppWindowIcon, ArrowLeftIcon, PanelsTopLeftIcon, WandSparklesIcon, BlocksIcon, CalendarSyncIcon, CheckIcon, CloudOffIcon, CoinsIcon, DatabaseIcon,
  DownloadIcon, EllipsisIcon, GlobeIcon, KeyboardIcon, KeyRoundIcon, LaptopIcon, LogOutIcon, MailIcon, MessageSquareTextIcon, MicIcon,
  LockIcon, MicOffIcon, MousePointerClickIcon, PlayIcon, PlusIcon, PowerIcon, RefreshCwIcon, RotateCwIcon, ServerIcon, ShieldAlertIcon, ShieldCheckIcon, SparklesIcon, SquareIcon, Trash2Icon, UserRoundIcon,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";

import { morse } from "../lib/bridge";
import { SandboxFrame, pageKey } from "../lib/frame";
import { selfCss, useSelf, useSelfStyle, type SelfItem, type SelfPanel, type SelfView } from "../lib/self";
import { SignInForm } from "../lib/SignInForm";
import { hotkeyKeys } from "../lib/keys";
import { AppIcon, Brand, IconSelect, brandFor, type IconOption } from "../lib/marks";
import {
  FEATURE_STATUS, KEY_NAME, WATCH_EVERY_MS, byApp, creditCount, dollars, invokeMessage, keepWatching, paidSignature, readAccount, readBackend, readKeys, readUpdate, serverOnly, shortDate, usedByLine,
  readAccess, type Access, type AccountView, type BackendView, type Feature, type KeysView, type Mod, type Offer, type SavedKey, type Settings, type UpdateView,
} from "./model";

type Page = "backend" | "keys" | "account" | "settings";
const pageFrom = (v: unknown): Page => (v === "settings" || v === "account" || v === "keys" ? v : "backend");
/** How long the Features page waits for the shell before it says it couldn't load. */
export const BACKEND_WAIT_MS = 4000;

export function MorseWindow() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [page, setPage] = useState<Page>(() => pageFrom(new URLSearchParams(location.search).get("page")));
  const [saved, setSaved] = useState<{ text: string; tone: StatusLineTone }>({ text: "", tone: "" });
  const [update, setUpdate] = useState<UpdateView | null>(null);
  // A page a change to Morse added, open in place of the Features page.
  const [panelId, setPanelId] = useState<string | null>(null);
  const self = useSelf();
  const welcome = !!settings && !settings.loginSet;
  useSelfStyle(selfCss(self, welcome ? "welcome" : page, "window"));
  const [access, setAccess] = useState<Access>(null);
  // Once shown, the notice stays while this window is open, also after the shell has counted it as seen.
  const [recordingsFrom, setRecordingsFrom] = useState("");

  useEffect(() => {
    const offs = [
      morse.on("perms:state", (p) => setAccess(readAccess(p?.accessibility))),
      morse.on("settings:state", (s) => { setSettings(s || {}); if (typeof s?.recordingsFrom === "string") setRecordingsFrom(shortDate(s.recordingsFrom)); }),
      morse.on("settings:page", (p) => {
        if (p?.page === "panel" && typeof p.id === "string") { setPage("backend"); setPanelId(p.id.slice(0, 200)); return; }
        setPanelId(null);
        setPage(pageFrom(p?.page));
      }),
      morse.on("update:state", (u) => { const v = readUpdate(u); if (v) setUpdate(v); }),
    ];
    morse.send("settings:ready");
    return () => offs.forEach((off) => off());
  }, []);

  // Which page is open, for the usage counts (never what an added page is).
  const shown = !settings ? null : welcome ? "welcome" : panelId ? "panel" : page === "backend" ? "features" : page;
  useEffect(() => { if (shown) morse.send("morse:page", { page: shown }); }, [shown]);

  const save = useCallback(async (patch: Partial<Settings>) => {
    setSettings((s) => ({ ...(s || {}), ...patch }));
    setSaved({ text: "Saving…", tone: "" });
    try {
      const next = await morse.invoke("settings:set", patch);
      if (next && typeof next === "object") setSettings((s) => ({ ...(s || {}), ...next }));
      setSaved({ text: "Saved", tone: "ok" });
    } catch {
      setSaved({ text: "Couldn’t save. Try again.", tone: "error" });
    }
  }, []);

  if (welcome) return <Welcome settings={settings} save={save} access={access} />;
  const panel = panelId && self.on ? self.panels.find((x) => x.id === panelId) ?? null : null;

  return (
    <div data-morse="window" className="flex h-dvh flex-col bg-background">
      <div data-morse="window-header">
      <ScreenHeader
        title="Morse"
        status={<StatusLine text={saved.text} tone={saved.tone} className="ml-2" />}
        actions={
          <Segmented<Page>
            label="Page"
            value={page}
            options={[{ value: "backend", label: "Features" }, { value: "keys", label: "Keys" }, { value: "account", label: "Account" }, { value: "settings", label: "Settings" }]}
            onChange={(p) => { setPanelId(null); setPage(p); }}
          />
        }
      />
      </div>
      <ScrollArea className="min-h-0 flex-1">
        <WorkspacePageContainer>
          {recordingsFrom ? <RecordingsNotice from={recordingsFrom} on={settings?.telemetry !== false} save={save} /> : null}
          {panelId ? <PanelPage panel={panel} onBack={() => setPanelId(null)} />
            : page === "backend" ? <div data-morse="page-features" className="contents"><AddedToMorse self={self} open={setPanelId} /><FeaturesPage /></div>
            : page === "keys" ? <KeysPage />
            : page === "account" ? <AccountPage />
            : <div data-morse="page-settings" className="contents"><SettingsPage settings={settings} save={save} update={update} access={access} /></div>}
        </WorkspacePageContainer>
      </ScrollArea>
    </div>
  );
}

type Save = (patch: Partial<Settings>) => void;

/** A row's icon, in the muted ink every row's icon wears. */
const Icon = ({ children }: { children: ReactNode }) => <span className="flex text-muted-foreground [&_svg]:size-4">{children}</span>;
/** An app's own icon (or a site's favicon), else the features mark. */
const AppMark = ({ icon }: { icon?: string }) => (icon ? <span className="flex"><AppIcon icon={icon} /></span> : <Icon><BlocksIcon /></Icon>);

// ---------------------------------------------------------------- recordings of Morse's own windows

/** How long the notice is on screen, whole and in the window the person is in, before it counts as seen. */
const SEEN_MS = 3000;

/**
 * For someone who had Morse before it recorded its own windows: what the
 * privacy policy promises to say 30 days ahead, with the switch beside it. The
 * days count from when it was seen, so the page tells the shell (recordings:seen).
 */
function RecordingsNotice({ from, on, save }: { from: string; on: boolean; save: Save }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!box.current) return;
    let whole = false, timer = 0;
    const look = () => {
      const seen = whole && document.visibilityState === "visible" && document.hasFocus();
      if (!seen) { clearTimeout(timer); timer = 0; }
      else if (!timer) timer = window.setTimeout(() => morse.send("recordings:seen"), SEEN_MS);
    };
    const inView = new IntersectionObserver((all) => { whole = (all.at(-1)?.intersectionRatio ?? 0) > 0.99; look(); }, { threshold: [0, 0.995] });
    inView.observe(box.current);
    window.addEventListener("focus", look);
    window.addEventListener("blur", look);
    document.addEventListener("visibilitychange", look);
    return () => {
      inView.disconnect();
      clearTimeout(timer);
      window.removeEventListener("focus", look);
      window.removeEventListener("blur", look);
      document.removeEventListener("visibilitychange", look);
    };
  }, []);
  return (
    <Alert ref={box} variant="info" role="note" data-morse="recordings-notice">
      <AlertTitle>{on ? `From ${from}, Morse records its own windows` : "Morse won’t record its own windows"}</AlertTitle>
      <AlertDescription>Recordings show where people get stuck. The words are hidden, and your apps are never in them. The switch is for usage and crash reports too. It’s also in Settings.</AlertDescription>
      <AlertAction>
        <Switch checked={on} aria-label="Share usage and crash reports" onCheckedChange={(next) => save({ telemetry: next })} />
      </AlertAction>
    </Alert>
  );
}

// ---------------------------------------------------------------- added to Morse

/**
 * What changes to Morse itself added to this window, above your features: its
 * pages, and items that ask Morse for something over the app you were in.
 * Nothing shows until there is one.
 */
function AddedToMorse({ self, open }: { self: SelfView; open: (id: string) => void }) {
  if (!self.on || (self.panels.length === 0 && self.items.length === 0)) return null;
  const hasPage = (id: string) => self.panels.some((p) => p.id === id && !p.tooBig);
  const run = (item: SelfItem) => (item.panel ? open(item.panel) : morse.send("features:action", { action: "self.run", id: item.id }));
  return (
    <ListGroup data-morse="added" aria-label="Added to Morse">
      {self.items.map((item) => (
        <ListRow
          key={`item:${item.id}`}
          media={<Icon>{item.panel ? <PanelsTopLeftIcon /> : <PlayIcon />}</Icon>}
          title={item.label}
          description="Added to Morse"
          control={<Button variant="outline" size="sm" disabled={!!item.panel && !hasPage(item.panel)} onClick={() => run(item)}>{item.panel ? "Open" : "Run"}</Button>}
        />
      ))}
      {self.panels.map((p) => (
        <ListRow
          key={p.id}
          media={<Icon><PanelsTopLeftIcon /></Icon>}
          title={p.title}
          description={p.tooBig ? "Too big to show with the others. Turn some changes to Morse off." : "Added to Morse"}
          control={<Button variant="outline" size="sm" disabled={p.tooBig} onClick={() => open(p.id)}>Open</Button>}
        />
      ))}
    </ListGroup>
  );
}

/**
 * A page a change to Morse added, open. Its code runs in a sandboxed frame
 * (lib/frame.tsx): it can't reach this window, your keys or your account,
 * and it reaches the network only through its own change's features.
 */
function PanelPage({ panel, onBack }: { panel: SelfPanel | null; onBack: () => void }) {
  const [failed, setFailed] = useState("");
  const back = <Button variant="ghost" size="sm" className="self-start" onClick={onBack}><ArrowLeftIcon /> Features</Button>;
  if (!panel) {
    return (
      <>
        {back}
        <EmptyState size="compact" icon={<PanelsTopLeftIcon />} title="This page is gone" description="The change that added it was undone or turned off." />
      </>
    );
  }
  return (
    <div data-morse="panel" className="flex min-h-0 flex-col gap-3">
      {back}
      <SectionHeader level="section" inset={false} title={panel.title} />
      {failed ? <StatusNote>{`This page hit a problem: ${failed}`}</StatusNote> : null}
      <Card variant="outline" radius="card" padding="none" className="overflow-hidden">
        <SandboxFrame
          key={`${panel.id}:${pageKey(panel)}`}
          page={panel}
          title={panel.title}
          className="block h-96 w-full border-0 bg-transparent"
          onRequest={(req) => morse.invoke("self:bridge", { panel: panel.id, req })}
          onError={setFailed}
        />
      </Card>
    </div>
  );
}

// ---------------------------------------------------------------- the Accessibility permission

/**
 * macOS's Accessibility permission: Morse needs it to click buttons and read
 * menus in other apps. Allow asks macOS (Morse shows up in the Accessibility
 * list, and the list opens); the row turns On by itself once the person turns
 * Morse on there (the shell waits, app/accessibility.js). Not on this computer
 * (null): no row.
 */
function AccessibilityRow({ access }: { access: Access }) {
  if (!access) return null;
  const allow = () => morse.send("perms:allow");
  return (
    <ListRow
      media={<Icon><MousePointerClickIcon /></Icon>}
      title="Let Morse use your apps"
      description={access === "on" ? undefined : access === "waiting" ? "Turn on Morse in System Settings." : "So Morse can click buttons and read menus. macOS asks you once."}
      status={access === "on" ? <StatusLabel tone="success" animate={false}>On</StatusLabel> : access === "waiting" ? <StatusNote tone="working">Waiting…</StatusNote> : undefined}
      control={access === "off" ? <Button variant="primary" size="sm" onClick={allow}><ShieldCheckIcon /> Allow</Button>
        : access === "waiting" ? <Button variant="outline" size="sm" onClick={allow}>Open Settings</Button> : undefined}
    />
  );
}

// ---------------------------------------------------------------- first run

/**
 * First run, in two steps: sign in (when this copy of Morse has accounts and
 * no one is signed in yet; skippable), then how Morse works. If the account
 * can't be read in a few seconds, the sign-in step is left out: it is on the
 * Account page too.
 */
function Welcome({ settings, save, access }: { settings: Settings; save: Save; access: Access }) {
  const [step, setStep] = useState<"wait" | "account" | "ready">("wait");
  const [providers, setProviders] = useState<string[]>([]);
  useEffect(() => {
    const off = morse.on("account:state", (p) => {
      const v = readAccount(p);
      if (!v) return;
      setProviders(v.account.providers || []);
      setStep((s) => (s === "wait" ? (v.account.configured && !v.account.signedIn ? "account" : "ready") : s));
    });
    act({ action: "status" });
    const t = setTimeout(() => setStep((s) => (s === "wait" ? "ready" : s)), BACKEND_WAIT_MS);
    return () => { off(); clearTimeout(t); };
  }, []);
  if (step === "wait") return <div className="h-dvh bg-background"><LoadingState variant="rows" count={3} label="Loading" /></div>;
  if (step === "account") return <WelcomeSignIn providers={providers} onDone={() => setStep("ready")} />;
  return <WelcomeReady settings={settings} save={save} access={access} />;
}

function WelcomeSignIn({ providers, onDone }: { providers: string[]; onDone: () => void }) {
  return (
    <ScrollArea className="h-dvh bg-background">
      <WorkspacePageContainer className="animate-settle">
        <SectionHeader level="page" inset={false} title="Sign in to Morse" description="New accounts start with free credits for Morse’s models." />
        <SignInForm act={act} providers={providers} onSignedIn={onDone} />
        <Button variant="ghost" className="self-start" onClick={onDone}>Not now</Button>
      </WorkspacePageContainer>
    </ScrollArea>
  );
}

function WelcomeReady({ settings, save, access }: { settings: Settings; save: Save; access: Access }) {
  const keys = hotkeyKeys(settings.effectiveHotkey);
  const done = useRef<HTMLButtonElement>(null);
  useEffect(() => { done.current?.focus({ preventScroll: true }); }, []);
  return (
    <ScrollArea className="h-dvh bg-background">
      <WorkspacePageContainer className="animate-settle">
        <SectionHeader level="page" inset={false} title="Morse is ready" description="Add features to any app." />
        <StepTrail
          size="compact"
          aria-label="How it works"
          steps={[
            { id: "press", icon: <KeyboardIcon />, title: <span className="inline-flex items-center gap-2">Press <ShortcutHint keys={keys} /> in any app</span> },
            { id: "ask", icon: <MessageSquareTextIcon />, title: "Say the feature you want", detail: "Like “schedule messages” in Slack." },
            { id: "build", icon: <BlocksIcon />, title: "Morse builds it", detail: "In the app, with a server and saved data on your computer." },
            { id: "keep", icon: <CheckIcon />, title: "Keep it or undo it" },
          ]}
        />
        <ListGroup>
          <AccessibilityRow access={access} />
          <ListRow
            media={<Icon><PowerIcon /></Icon>}
            title="Start Morse when you sign in"
            control={<Switch checked={!!settings.startAtLogin} aria-label="Start Morse when you sign in" onCheckedChange={(on) => save({ startAtLogin: on })} />}
          />
        </ListGroup>
        <Button ref={done} variant="primary" size="lg" kbd="enter" className="self-start" onClick={() => save({ loginSet: true })}>
          Done
        </Button>
      </WorkspacePageContainer>
    </ScrollArea>
  );
}

// ---------------------------------------------------------------- your features, and the server that runs them

function FeaturesPage() {
  const [view, setView] = useState<BackendView | null>(null);
  const [failed, setFailed] = useState(false);
  const [removing, setRemoving] = useState<{ kind: "mod"; mod: Mod } | { kind: "server"; feature: Feature } | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    setFailed(false);
    const off = morse.on("morse:state", (p) => { const v = readBackend(p); if (v) { setView(v); setFailed(false); } });
    morse.send("features:action", { action: "status" });
    const t = setTimeout(() => setView((v) => { if (!v) setFailed(true); return v; }), BACKEND_WAIT_MS);
    return () => { off(); clearTimeout(t); };
  }, [attempt]);

  const act = (action: string, extra?: object) => morse.send("features:action", { action, ...extra });

  if (!view && !failed) return <LoadingState variant="rows" count={3} label="Loading" />;
  if (!view) {
    return (
      <EmptyState
        icon={<CloudOffIcon />}
        title="Couldn’t load your features"
        description="Try again in a moment."
        action={<Button variant="outline" onClick={() => { setAttempt((n) => n + 1); }}><RefreshCwIcon /> Try again</Button>}
      />
    );
  }

  const { backend, features } = view;
  const apps = byApp(view.mods);
  const leftover = serverOnly(view);
  const byId = new Map(features.map((f) => [f.id, f]));
  return (
    <>
      <ListGroup>
        <ListRow
          media={<Icon><ServerIcon /></Icon>}
          title="Server"
          description={backend.running ? "Runs your features on this computer." : "Features that need it wait until it starts."}
          status={<StatusLabel tone={backend.running ? "live" : "idle"}>{backend.running ? "Running" : "Off"}</StatusLabel>}
          control={
            backend.running
              ? <Button variant="outline" size="sm" onClick={() => act("backend.stop")}><SquareIcon /> Stop</Button>
              : <Button variant="primary" size="sm" onClick={() => act("backend.start")}><PlayIcon /> Start</Button>
          }
        />
      </ListGroup>

      {apps.length === 0 && leftover.length === 0 ? (
        <EmptyState size="compact" icon={<BlocksIcon />} title="No features yet" description="Ask for one in any app, then keep it." />
      ) : null}

      {apps.map(([key, app, mods]) => (
        <ListSection key={key} title={app} icon={<AppMark icon={view.icons[key]} />} aria-label={`Features in ${app}`}>
          {mods.map((m) => (
            <ModRow
              key={m.id}
              mod={m}
              icon={view.icons[key]}
              server={m.server.map((id) => byId.get(id)).filter((f): f is Feature => !!f)}
              serverOn={backend.running}
              onToggle={() => act("mod.toggle", { id: m.id })}
              onRemove={() => setRemoving({ kind: "mod", mod: m })}
            />
          ))}
        </ListSection>
      ))}

      {leftover.length ? (
        <ListSection title="Only on the server" description="No feature in your apps uses these." aria-label="Only on the server">
          {leftover.map((f) => <FeatureRow key={f.id} feature={f} serverOn={backend.running} onRemove={() => setRemoving({ kind: "server", feature: f })} />)}
        </ListSection>
      ) : null}

      <AlertDialog open={!!removing} onOpenChange={(open) => { if (!open) setRemoving(null); }}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {removing?.kind === "mod" ? removing.mod.title : removing?.feature.title}?</AlertDialogTitle>
            <AlertDialogDescription>
              {removing?.kind === "mod"
                ? `It leaves ${removing.mod.app} for good.${removing.mod.server.length ? " What it saved on the server is deleted too." : ""}`
                : `Its saved data is deleted.${removing?.feature.app ? ` It stops working in ${removing.feature.app}.` : ""}`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
            <AlertDialogClose
              render={<Button variant="destructive" />}
              onClick={() => {
                if (removing?.kind === "mod") act("mod.remove", { id: removing.mod.id });
                else if (removing) act("feature.remove", { id: removing.feature.id });
              }}
            >
              <Trash2Icon /> Remove
            </AlertDialogClose>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

/** A feature in an app: on or off, and what its server part keeps and reaches. */
function ModRow({ mod: m, icon, server, serverOn, onToggle, onRemove }: {
  mod: Mod; icon?: string; server: Feature[]; serverOn: boolean; onToggle: () => void; onRemove: () => void;
}) {
  const hosts = [...new Set(server.flatMap((f) => f.permissions?.hosts || []))];
  const secrets = new Set(server.flatMap((f) => f.permissions?.secrets || [])).size;
  const stored = server.map((f) => f.stored).filter(Boolean);
  const crashed = m.on && serverOn && server.some((f) => f.state === "disabled");
  return (
    <ListRow
      variant="item"
      media={<AppMark icon={icon} />}
      title={m.title}
      description={m.say}
      status={
        <>
          {crashed ? <StatusLabel tone="attention" animate={false}>Crashed</StatusLabel> : null}
          {server.length && m.on && !serverOn ? <StatusLabel tone="idle" animate={false}>Server off</StatusLabel> : null}
          {stored.map((x) => <Badge key={x} variant="outline" size="sm"><DatabaseIcon /> {x}</Badge>)}
          {hosts.map((h) => <Badge key={h} variant="outline" size="sm"><GlobeIcon /> {h}</Badge>)}
          {secrets ? <Badge variant="outline" size="sm"><KeyRoundIcon /> {secrets === 1 ? "1 key" : `${secrets} keys`}</Badge> : null}
        </>
      }
      control={
        <>
          <Switch size="sm" checked={m.on} aria-label={`${m.title}: ${m.on ? "on" : "off"}`} onCheckedChange={onToggle} />
          <Menu>
            <MenuTrigger render={<IconButton label={`More for ${m.title}`} size="sm"><EllipsisIcon /></IconButton>} />
            <MenuPopup align="end">
              <MenuItem variant="destructive" onClick={onRemove}>
                <Trash2Icon /> Remove
              </MenuItem>
            </MenuPopup>
          </Menu>
        </>
      }
    />
  );
}

function FeatureRow({ feature: f, serverOn, onRemove }: { feature: Feature; serverOn: boolean; onRemove: () => void }) {
  const status = FEATURE_STATUS[f.state];
  const hosts = f.permissions?.hosts || [];
  const secrets = f.permissions?.secrets || [];
  return (
    <ListRow
      variant="item"
      media={<Icon><BlocksIcon /></Icon>}
      title={f.title}
      description={f.description}
      status={
        <>
          <StatusLabel tone={serverOn ? status.tone : "idle"} animate={false}>{serverOn ? status.word : "Off"}</StatusLabel>
          {f.app ? <Badge variant="outline" size="sm"><AppWindowIcon /> {f.app}</Badge> : null}
          {f.stored ? <Badge variant="outline" size="sm"><DatabaseIcon /> {f.stored}</Badge> : null}
          {hosts.map((h) => <Badge key={h} variant="outline" size="sm"><GlobeIcon /> {h}</Badge>)}
          {secrets.length ? <Badge variant="outline" size="sm"><KeyRoundIcon /> {secrets.length === 1 ? "1 key" : `${secrets.length} keys`}</Badge> : null}
        </>
      }
      control={
        <Menu>
          <MenuTrigger render={<IconButton label={`More for ${f.title}`} size="sm"><EllipsisIcon /></IconButton>} />
          <MenuPopup align="end">
            <MenuItem variant="destructive" onClick={onRemove}>
              <Trash2Icon /> Remove
            </MenuItem>
          </MenuPopup>
        </Menu>
      }
    />
  );
}

// ---------------------------------------------------------------- keys for features

/** How long the Keys page waits for the shell before it says it couldn't load. */
export const KEYS_WAIT_MS = 4000;
const OTHER = "other";

/** A key's mark: the provider's own when Morse has it, else a key. */
const keyMark = (k: { provider: string | null; label: string }) => {
  const b = brandFor(k.provider) || brandFor(k.label);
  return b ? <Brand name={b} /> : <KeyRoundIcon />;
};

function KeysPage() {
  const [view, setView] = useState<KeysView | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [removing, setRemoving] = useState<SavedKey | null>(null);
  const [replacing, setReplacing] = useState<SavedKey | null>(null);
  const [note, setNote] = useState("");

  const load = useCallback(async () => {
    try {
      const v = readKeys(await morse.invoke("keys:list"));
      if (!v) throw new Error("bad answer");
      setView(v); setFailed(false);
    } catch { setFailed(true); }
  }, []);
  useEffect(() => {
    setFailed(false);
    load();
    const off = morse.on("keys:changed", () => { load(); });
    const t = setTimeout(() => setView((v) => { if (!v) setFailed(true); return v; }), KEYS_WAIT_MS);
    return () => { off(); clearTimeout(t); };
  }, [attempt, load]);

  if (!view && !failed) return <LoadingState variant="rows" count={3} label="Loading" />;
  if (!view) {
    return (
      <EmptyState
        icon={<CloudOffIcon />}
        title="Couldn’t load your keys"
        description="Try again in a moment."
        action={<Button variant="outline" onClick={() => setAttempt((n) => n + 1)}><RefreshCwIcon /> Try again</Button>}
      />
    );
  }

  const where = morse.platform === "darwin" ? "your Mac’s Keychain" : "your system’s keychain";
  const remove = async (k: SavedKey) => {
    setRemoving(null);
    try {
      const r = await morse.invoke("keys:remove", { name: k.name });
      const lost: string[] = Array.isArray(r?.revoked) ? r.revoked.filter((t: unknown) => typeof t === "string") : [];
      setNote(lost.length ? `Removed. ${lost.join(", ")} can’t use it now.` : "Removed.");
    } catch (e) { setNote(invokeMessage(e, "Couldn’t remove it. Try again.")); }
    load();
  };

  return (
    <>
      {view.protection === "keychain"
        ? <StatusNote icon={<LockIcon />}>{`Locked with ${where}.`}</StatusNote>
        : <StatusNote icon={<ShieldAlertIcon />}>Protected only by your account’s file permissions: this computer has no keychain Morse can use.</StatusNote>}
      {view.keys.length ? (
        <ListGroup role="group" aria-label="Saved keys">
          {view.keys.map((k) => (
            <ListRow
              key={k.name}
              variant="item"
              media={<Icon>{keyMark(k)}</Icon>}
              title={k.label}
              description={usedByLine(k)}
              status={<Badge variant="outline" size="sm" className="font-mono">{k.hint}</Badge>}
              control={
                <Menu>
                  <MenuTrigger render={<IconButton label={`More for ${k.label}`} size="sm"><EllipsisIcon /></IconButton>} />
                  <MenuPopup align="end">
                    <MenuItem onClick={() => setReplacing(k)}><RefreshCwIcon /> Replace</MenuItem>
                    <MenuItem variant="destructive" onClick={() => setRemoving(k)}><Trash2Icon /> Remove</MenuItem>
                  </MenuPopup>
                </Menu>
              }
            />
          ))}
        </ListGroup>
      ) : (
        <EmptyState
          icon={<KeyRoundIcon />}
          title="No keys yet"
          description="Features Morse builds can use your own keys for services like OpenAI. They stay on this computer."
        />
      )}
      <AddKey view={view} replacing={replacing} onDone={(text) => { setReplacing(null); setNote(text); load(); }} onCancel={() => setReplacing(null)} />
      {note ? <StatusLine text={note} tone="ok" /> : null}
      <AlertDialog open={!!removing} onOpenChange={(open) => { if (!open) setRemoving(null); }}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{`Remove ${removing?.label ?? "this key"}?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {removing?.usedBy.length
                ? `${removing.usedBy.map((f) => f.title).join(", ")} will stop working until you add a key again.`
                : "No feature uses it yet."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline">Keep it</Button>} />
            <Button variant="destructive" onClick={() => removing && remove(removing)}><Trash2Icon /> Remove</Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

/** Add a key (pick its service, paste it), or replace one. The field is cleared once it's saved. */
function AddKey({ view, replacing, onDone, onCancel }: {
  view: KeysView; replacing: SavedKey | null; onDone: (note: string) => void; onCancel: () => void;
}) {
  const options: IconOption<string>[] = [
    ...view.providers.map((p) => ({ value: p.id, label: p.label, icon: keyMark({ provider: p.id, label: p.label }) })),
    { value: OTHER, label: "Other", icon: <KeyRoundIcon /> },
  ];
  const [pick, setPick] = useState<string>(options[0]?.value ?? OTHER);
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!replacing) return;
    const p = view.providers.find((v) => v.name === replacing.name);
    setPick(p ? p.id : OTHER);
    setName(p ? "" : replacing.name);
    setValue(""); setError("");
    field.current?.focus();
  }, [replacing, view.providers]);

  const provider = view.providers.find((p) => p.id === pick) ?? null;
  const keyName = provider ? provider.name : name.trim();
  const badName = !provider && name.trim() !== "" && !KEY_NAME.test(name.trim());
  const ready = !!value.trim() && !!keyName && !badName && !busy;

  const save = async () => {
    if (!ready) return;
    setBusy(true); setError("");
    try {
      await morse.invoke("keys:set", { name: keyName, value: value.trim(), provider: provider ? provider.id : null });
      setValue(""); setName("");
      onDone(replacing ? "Replaced." : "Saved.");
    } catch (e) {
      setError(invokeMessage(e, "Couldn’t save it. Try again."));
    } finally { setBusy(false); }
  };
  const enter = (e: { key: string; preventDefault(): void }) => { if (e.key === "Enter") { e.preventDefault(); save(); } };

  return (
    <ListGroup role="group" aria-label={replacing ? `Replace ${replacing.label}` : "Add a key"}>
      <ListRow
        media={<Icon><PlusIcon /></Icon>}
        title={replacing ? `Replace ${replacing.label}` : "Add a key"}
        description={provider?.hint || (provider ? undefined : "Name it the way a feature asks for it, like weather_api_key.")}
        control={replacing ? <Button variant="ghost" size="sm" onClick={() => { setValue(""); onCancel(); }}>Cancel</Button>
          : <IconSelect label="Service" value={pick} options={options} onChange={(v) => { setPick(v); setError(""); }} />}
      >
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {!provider ? (
            <Input size="sm" font="mono" aria-label="Key name" placeholder="weather_api_key" autoComplete="off" spellCheck={false}
              value={name} disabled={!!replacing} onChange={(e) => setName(e.target.value.toLowerCase())} onKeyDown={enter} className="w-52" />
          ) : null}
          <Input ref={field} size="sm" font="mono" type="password" aria-label={provider ? `${provider.label} key` : "Key"} placeholder="Paste it here"
            autoComplete="off" spellCheck={false} value={value} onChange={(e) => setValue(e.target.value)} onKeyDown={enter} className="min-w-0 flex-1" />
          <Button variant="primary" size="sm" loading={busy} disabled={!ready} onClick={save}>{replacing ? "Replace" : "Save"}</Button>
        </div>
      </ListRow>
      {badName ? <StatusLine text="A name can only use lowercase letters, digits, . _ and -." tone="error" /> : null}
      {error ? <StatusLine text={error} tone="error" /> : null}
    </ListGroup>
  );
}

// ---------------------------------------------------------------- your Morse account and its credits

/** What an account action answered: { ok, ... } or { error }. */
type Answer = { ok?: boolean; error?: string; email?: string };
const act = async (payload: object): Promise<Answer> => {
  try { return (await morse.invoke("account:action", payload)) || {}; }
  catch { return { error: "Can’t reach Morse right now. Try again in a moment." }; }
};

function AccountPage() {
  const [view, setView] = useState<AccountView | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [note, setNote] = useState<{ text: string; tone: StatusLineTone }>({ text: "", tone: "" });
  const [watch, setWatch] = useState<{ since: number; before: string } | null>(null);

  // The watch after Stripe's page opened: ask, until it changed or 3 minutes passed.
  useEffect(() => {
    if (!watch) return;
    if (!keepWatching(watch, Date.now(), view?.account)) {
      if (paidSignature(view?.account) !== watch.before) setNote({ text: "Updated.", tone: "ok" });
      setWatch(null);
      return;
    }
    const t = setTimeout(() => { act({ action: "status" }); setWatch((w) => (w ? { ...w } : w)); }, WATCH_EVERY_MS);
    return () => clearTimeout(t);
  }, [watch, view]);

  useEffect(() => {
    setFailed(false);
    const off = morse.on("account:state", (p) => { const v = readAccount(p); if (v) { setView(v); setFailed(false); } });
    act({ action: "status" });
    const t = setTimeout(() => setView((v) => { if (!v) setFailed(true); return v; }), BACKEND_WAIT_MS);
    return () => { off(); clearTimeout(t); };
  }, [attempt]);

  if (!view && !failed) return <LoadingState variant="rows" count={3} label="Loading" />;
  if (!view) {
    return (
      <EmptyState
        icon={<CloudOffIcon />}
        title="Couldn’t load your account"
        description="Try again in a moment."
        action={<Button variant="outline" onClick={() => setAttempt((n) => n + 1)}><RefreshCwIcon /> Try again</Button>}
      />
    );
  }

  const { account } = view;
  // Stripe's page opens in the browser. While the person pays there, this page
  // asks again every few seconds (for 3 minutes at most) until it shows.
  const open = async (payload: object) => {
    setNote({ text: "Opening…", tone: "" });
    const r = await act(payload);
    if (r.error) { setNote({ text: r.error, tone: "error" }); return; }
    setNote({ text: "Finish in your browser.", tone: "ok" });
    setWatch({ since: Date.now(), before: paidSignature(account) });
  };

  return (
    <>
      {!account.configured ? (
        <StatusNote tone="neutral">Accounts aren’t set up in this copy of Morse. Your credits stay on this computer.</StatusNote>
      ) : account.signedIn ? (
        <SignedIn view={view} open={open} />
      ) : (
        <SignIn providers={account.providers || []} />
      )}
      {/* Signed out of accounts that are set up, this computer's credits can't run Morse's models: no balance to show. */}
      {!account.configured ? (
        <ListGroup>
          <ListRow
            media={<Icon><CoinsIcon /></Icon>}
            title="Credits on this computer"
            description="Morse’s models use them. Sign in to buy more."
            control={account.balance != null ? <span className="text-sm text-muted-foreground tabular-nums">{creditCount(account.balance)}</span> : null}
          />
        </ListGroup>
      ) : null}
      <StatusLine text={note.text} tone={note.tone} />
    </>
  );
}

function SignIn({ providers }: { providers: string[] }) {
  return (
    <>
      <SectionHeader inset={false} title="Sign in" description="New accounts start with free credits. Buy more any time, on every computer." />
      <SignInForm act={act} size="default" providers={providers} />
    </>
  );
}

const planLine = (o: Offer) => `${creditCount(o.credits)} a month, ${dollars(o.usd)}`;

function OfferMenu({ label, icon, offers, line, onPick, variant }: {
  label: string; icon: ReactNode; offers: Offer[]; line: (o: Offer) => string; onPick: (o: Offer) => void; variant: "primary" | "outline";
}) {
  return (
    <Menu>
      <MenuTrigger render={<Button variant={variant} size="sm" disabled={!offers.length} />}>{icon} {label}</MenuTrigger>
      <MenuPopup align="end">
        {offers.map((o) => (
          <MenuItem key={o.key} onClick={() => onPick(o)}>
            <span className="flex w-full items-center gap-4">
              <span className="text-foreground">{o.name}</span>
              <span className="ml-auto text-xs text-muted-foreground">{line(o)}</span>
            </span>
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}

function SignedIn({ view, open }: { view: AccountView; open: (payload: object) => void }) {
  const { account, offers } = view;
  const plan = account.plan ? offers.plans.find((p) => p.key === account.plan) : null;
  const renews = account.renews ? shortDate(account.renews) : "";
  const planText = account.plan
    ? [plan ? planLine(plan) : null, renews ? `${account.cancelAtPeriodEnd ? "Ends" : "Renews"} ${renews}.` : null].filter(Boolean).join(". ")
    : "No plan. Credits you buy don’t run out.";
  return (
    <ListGroup>
      <ListRow
        media={<Icon><UserRoundIcon /></Icon>}
        title={account.email || "Signed in"}
        description={account.offline ? "Can’t reach your account right now." : "Signed in"}
        control={<Button variant="outline" size="sm" onClick={() => act({ action: "signOut" })}><LogOutIcon /> Sign out</Button>}
      />
      <ListRow
        media={<Icon><CoinsIcon /></Icon>}
        title="Credits"
        description={account.balance != null ? `${creditCount(account.balance)} left` : "Can’t tell right now."}
        control={<OfferMenu label="Buy credits" icon={<PlusIcon />} variant="primary" offers={offers.packs} line={(o) => dollars(o.usd)} onPick={(o) => open({ action: "checkout", kind: "pack", key: o.key })} />}
      />
      <ListRow
        media={<Icon><CalendarSyncIcon /></Icon>}
        title={account.planName ? `${account.planName} plan` : "Plan"}
        description={planText}
        control={
          account.plan
            ? <Button variant="outline" size="sm" onClick={() => open({ action: "portal" })}>Manage plan</Button>
            : <OfferMenu label="Choose a plan" icon={<CalendarSyncIcon />} variant="outline" offers={offers.plans} line={planLine} onPick={(o) => open({ action: "checkout", kind: "plan", key: o.key })} />
        }
      />
    </ListGroup>
  );
}

// ---------------------------------------------------------------- settings

const VOICE: readonly IconOption<string>[] = [
  { value: "auto", label: "Automatic", icon: <SparklesIcon /> },
  { value: "local", label: "This computer", icon: <LaptopIcon /> },
  { value: "openai", label: "OpenAI", icon: <Brand name="openai" /> },
  { value: "off", label: "Off", icon: <MicOffIcon /> },
];

function SettingsPage({ settings, save, update, access }: { settings: Settings | null; save: Save; update: UpdateView | null; access: Access }) {
  if (!settings) return <LoadingState variant="rows" count={4} label="Loading" />;
  return (
    <>
      {access ? <ListGroup><AccessibilityRow access={access} /></ListGroup> : null}
      <ListGroup>
        <ListRow
          media={<Icon><KeyboardIcon /></Icon>}
          title="Open Morse"
          description={settings.hotkeyTaken ? "Another app uses this shortcut. Quit that app or change its shortcut, then restart Morse." : morse.platform === "darwin" ? "Or click Morse in the menu bar." : morse.platform === "win32" ? "Or click Morse in the taskbar’s tray." : undefined}
          status={settings.hotkeyTaken ? <StatusLabel tone="attention" animate={false}>Taken</StatusLabel> : undefined}
          control={<ShortcutHint keys={hotkeyKeys(settings.effectiveHotkey)} />}
        />
        <ListRow
          media={<Icon><MicIcon /></Icon>}
          title="Voice to text"
          control={<IconSelect label="Voice to text" value={settings.transcription || "auto"} options={VOICE} onChange={(v) => save({ transcription: v })} />}
        />
      </ListGroup>
      <ListGroup>
        <ListRow
          media={<Icon><PowerIcon /></Icon>}
          title="Start Morse when you sign in"
          control={<Switch checked={!!settings.startAtLogin} aria-label="Start Morse when you sign in" onCheckedChange={(on) => save({ startAtLogin: on })} />}
        />
        <ListRow
          media={<Icon><ActivityIcon /></Icon>}
          title="Share usage and crash reports"
          description="Counts, crashes and recordings of Morse’s own windows with the words hidden. Never what you ask for or what’s in your apps."
          control={<Switch checked={settings.telemetry !== false} aria-label="Share usage and crash reports" onCheckedChange={(on) => save({ telemetry: on })} />}
        />
        <ListRow
          media={<Icon><WandSparklesIcon /></Icon>}
          title="Changes to Morse"
          description="What you added to Morse itself. Turn off to see Morse as it shipped."
          control={<Switch checked={settings.selfChanges !== false} aria-label="Changes to Morse" onCheckedChange={(on) => save({ selfChanges: on })} />}
        />
      </ListGroup>
      {update ? <ListGroup><UpdateRow update={update} /></ListGroup> : null}
    </>
  );
}

// Morse's own version, and its update: found, downloading, ready to install.
// Trouble checking (offline, the feed down) is never shown: the row stays as
// it was, and the shell logs it.
function UpdateRow({ update: u }: { update: UpdateView }) {
  const check = <Button variant="outline" size="sm" onClick={() => morse.send("update:check")}><RefreshCwIcon /> Check now</Button>;
  const row = { media: <Icon><DownloadIcon /></Icon>, title: `Morse ${u.version}` };
  switch (u.state) {
    case "off":
      return <ListRow {...row} description="This copy of Morse doesn’t update itself." />;
    case "checking":
      return <ListRow {...row} status={<StatusNote tone="working">Checking…</StatusNote>} />;
    case "downloading":
      return <ListRow {...row} status={<StatusNote tone="working">Downloading {u.next ? `Morse ${u.next}` : "the update"}…</StatusNote>} />;
    case "up-to-date":
      return <ListRow {...row} status={<StatusLabel tone="success" animate={false}>Up to date</StatusLabel>} control={check} />;
    case "ready":
      return u.restartPending ? (
        <ListRow
          {...row}
          description={`Morse ${u.next} is downloaded. Morse restarts into it by itself as soon as it isn’t working on something.`}
          status={<StatusNote tone="working">Waiting for Morse to finish…</StatusNote>}
          control={<Button variant="outline" size="sm" onClick={() => morse.send("update:restart")}><RotateCwIcon /> Restart now</Button>}
        />
      ) : (
        <ListRow
          {...row}
          description={`Morse ${u.next} installs when you restart or quit Morse.`}
          status={<StatusLabel tone="info" animate={false}>Update ready</StatusLabel>}
          control={<Button variant="primary" size="sm" onClick={() => morse.send("update:restart")}><RotateCwIcon /> Restart to update</Button>}
        />
      );
    default:
      return <ListRow {...row} control={check} />;
  }
}
