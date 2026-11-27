// The Morse window (the tray's "Settings…"): your features and the server on
// this computer that runs them, your Morse account and its credits, and the
// few settings Morse has. On the first
// open it is the welcome instead: the shortcut, and starting at sign in.
// Few words, an icon on every row.

import {
  AlertDialog, AlertDialogClose, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogPopup, AlertDialogTitle,
  Badge, Button, ChoiceSelect, EmptyState, IconButton, ListGroup, ListRow, LoadingState, Menu, MenuItem, MenuPopup, MenuTrigger,
  Input, ScrollArea, SectionHeader, Segmented, ShortcutHint, StatusLabel, StatusLine, StatusNote, StepTrail, Switch, type StatusLineTone,
} from "@sam/design-system";
import { ScreenHeader, WorkspacePageContainer } from "@sam/design-system/patterns";
import {
  AccessibilityIcon, ActivityIcon, AppWindowIcon, BlocksIcon, BrainIcon, CalendarSyncIcon, CheckIcon, CloudOffIcon, CoinsIcon, CpuIcon, DatabaseIcon,
  DownloadIcon, EllipsisIcon, GlobeIcon, HammerIcon, KeyboardIcon, KeyRoundIcon, LaptopIcon, LogOutIcon, MailIcon, MessageSquareTextIcon, MicIcon,
  MicOffIcon, PlayIcon, PlusIcon, PowerIcon, RefreshCwIcon, RotateCwIcon, ServerIcon, SparklesIcon, SquareIcon, Trash2Icon, UserRoundIcon,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";

import { applyMotion } from "../lib/boot";
import { morse } from "../lib/bridge";
import { hotkeyKeys } from "../lib/keys";
import { Brand, IconSelect, type IconOption } from "../lib/marks";
import {
  FEATURE_STATUS, creditCount, dollars, readAccount, readBackend, readUpdate, shortDate,
  type AccountView, type BackendView, type Feature, type Offer, type Settings, type UpdateView,
} from "./model";

type Page = "backend" | "account" | "settings";
const pageFrom = (v: unknown): Page => (v === "settings" || v === "account" ? v : "backend");
/** How long the Features page waits for the shell before it says it couldn't load. */
export const BACKEND_WAIT_MS = 4000;

export function MorseWindow() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [page, setPage] = useState<Page>(() => pageFrom(new URLSearchParams(location.search).get("page")));
  const [saved, setSaved] = useState<{ text: string; tone: StatusLineTone }>({ text: "", tone: "" });
  const [update, setUpdate] = useState<UpdateView | null>(null);

  useEffect(() => {
    const offs = [
      morse.on("settings:state", (s) => setSettings(s || {})),
      morse.on("settings:page", (p) => setPage(pageFrom(p?.page))),
      morse.on("update:state", (u) => { const v = readUpdate(u); if (v) setUpdate(v); }),
    ];
    morse.send("settings:ready");
    return () => offs.forEach((off) => off());
  }, []);
  useEffect(() => { applyMotion(settings?.reduceMotion === true); }, [settings?.reduceMotion]);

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

  if (settings && !settings.loginSet) return <Welcome settings={settings} save={save} />;

  return (
    <div className="flex h-dvh flex-col bg-background">
      <ScreenHeader
        title="Morse"
        status={<StatusLine text={saved.text} tone={saved.tone} className="ml-2" />}
        actions={
          <Segmented<Page>
            label="Page"
            value={page}
            options={[{ value: "backend", label: "Features" }, { value: "account", label: "Account" }, { value: "settings", label: "Settings" }]}
            onChange={setPage}
          />
        }
      />
      <ScrollArea className="min-h-0 flex-1">
        <WorkspacePageContainer>
          {page === "backend" ? <FeaturesPage /> : page === "account" ? <AccountPage /> : <SettingsPage settings={settings} save={save} update={update} />}
        </WorkspacePageContainer>
      </ScrollArea>
    </div>
  );
}

type Save = (patch: Partial<Settings>) => void;

/** A row's icon, in the muted ink every row's icon wears. */
const Icon = ({ children }: { children: ReactNode }) => <span className="flex text-muted-foreground [&_svg]:size-4">{children}</span>;

// ---------------------------------------------------------------- first run

function Welcome({ settings, save }: { settings: Settings; save: Save }) {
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
  const [removing, setRemoving] = useState<Feature | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    setFailed(false);
    const off = morse.on("morse:state", (p) => { const v = readBackend(p); if (v) { setView(v); setFailed(false); } });
    morse.send("tray:action", { action: "backend.status" });
    const t = setTimeout(() => setView((v) => { if (!v) setFailed(true); return v; }), BACKEND_WAIT_MS);
    return () => { off(); clearTimeout(t); };
  }, [attempt]);

  const act = (action: string, extra?: object) => morse.send("tray:action", { action, ...extra });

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
  return (
    <>
      <ListGroup>
        <ListRow
          media={<Icon><ServerIcon /></Icon>}
          title="Server"
          description={backend.running ? "Runs your features on this computer." : "Features wait until it starts."}
          status={<StatusLabel tone={backend.running ? "live" : "idle"}>{backend.running ? "Running" : "Off"}</StatusLabel>}
          control={
            backend.running
              ? <Button variant="outline" size="sm" onClick={() => act("backend.stop")}><SquareIcon /> Stop</Button>
              : <Button variant="primary" size="sm" onClick={() => act("backend.start")}><PlayIcon /> Start</Button>
          }
        />
      </ListGroup>

      {features.length === 0 && !backend.running ? (
        <StatusNote tone="neutral">Start the server to see your features.</StatusNote>
      ) : features.length === 0 ? (
        <EmptyState size="compact" icon={<BlocksIcon />} title="No features yet" description="Ask for one in any app, then keep it." />
      ) : (
        <ListGroup aria-label="Features">
          {features.map((f) => <FeatureRow key={f.id} feature={f} serverOn={backend.running} onRemove={() => setRemoving(f)} />)}
        </ListGroup>
      )}

      <AlertDialog open={!!removing} onOpenChange={(open) => { if (!open) setRemoving(null); }}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {removing?.title}?</AlertDialogTitle>
            <AlertDialogDescription>
              Its saved data is deleted.{removing?.app ? ` It stops working in ${removing.app}.` : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
            <AlertDialogClose render={<Button variant="destructive" />} onClick={() => removing && act("feature.remove", { id: removing.id })}>
              <Trash2Icon /> Remove
            </AlertDialogClose>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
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
  // Stripe's page opens in the browser; the balance updates when this window is back in front.
  const open = async (payload: object) => {
    setNote({ text: "Opening…", tone: "" });
    const r = await act(payload);
    setNote(r.error ? { text: r.error, tone: "error" } : { text: "Finish in your browser.", tone: "ok" });
  };

  return (
    <>
      {!account.configured ? (
        <StatusNote tone="neutral">Accounts aren’t set up in this copy of Morse. Your credits stay on this computer.</StatusNote>
      ) : account.signedIn ? (
        <SignedIn view={view} open={open} />
      ) : (
        <SignIn />
      )}
      {!account.signedIn ? (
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

function SignIn() {
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const codeField = useRef<HTMLInputElement>(null);
  useEffect(() => { if (sentTo) codeField.current?.focus(); }, [sentTo]);

  const send = async () => {
    if (!email.trim() || busy) return;
    setBusy(true); setError("");
    const r = await act({ action: "sendCode", email: email.trim() });
    setBusy(false);
    if (r.error) setError(r.error);
    else { setSentTo(r.email || email.trim()); setCode(""); }
  };
  const verify = async () => {
    if (!sentTo || !code.trim() || busy) return;
    setBusy(true); setError("");
    const r = await act({ action: "verify", email: sentTo, code: code.trim() });
    setBusy(false);
    if (r.error) setError(r.error);
  };
  const enter = (fn: () => void) => (e: { key: string; preventDefault(): void }) => { if (e.key === "Enter") { e.preventDefault(); fn(); } };

  return (
    <>
      <ListGroup aria-label="Sign in">
        {sentTo ? (
          <>
            <ListRow
              media={<Icon><MailIcon /></Icon>}
              title={sentTo}
              description="Code sent. Check your email."
              control={<Button variant="ghost" size="sm" onClick={() => { setSentTo(null); setError(""); }}>Change email</Button>}
            />
            <ListRow
              media={<Icon><KeyRoundIcon /></Icon>}
              title="Code"
              control={
                <div className="flex items-center gap-2">
                  <Input ref={codeField} size="sm" font="mono" inputMode="numeric" autoComplete="one-time-code" aria-label="Code" placeholder="123456"
                    value={code} onChange={(e) => setCode(e.target.value)} onKeyDown={enter(verify)} className="w-28" />
                  <Button variant="primary" size="sm" loading={busy} disabled={!code.trim()} onClick={verify}>Sign in</Button>
                </div>
              }
            />
          </>
        ) : (
          <ListRow
            media={<Icon><MailIcon /></Icon>}
            title="Sign in"
            description="Buy credits and keep them on every computer."
            control={
              <div className="flex items-center gap-2">
                <Input size="sm" type="email" autoComplete="email" aria-label="Email" placeholder="you@example.com"
                  value={email} onChange={(e) => setEmail(e.target.value)} onKeyDown={enter(send)} className="w-52" />
                <Button variant="primary" size="sm" loading={busy} disabled={!email.trim()} onClick={send}>Send code</Button>
              </div>
            }
          />
        )}
      </ListGroup>
      {error ? <StatusLine text={error} tone="error" /> : null}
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

const BUILDERS: readonly IconOption<string>[] = [
  { value: "auto", label: "Automatic", icon: <SparklesIcon /> },
  { value: "openai", label: "Morse’s models", icon: <Brand name="openai" /> },
  { value: "claude-code", label: "Claude Code", icon: <Brand name="claude-code" /> },
  { value: "codex", label: "Codex", icon: <Brand name="codex" /> },
  { value: "api", label: "API key", icon: <KeyRoundIcon /> },
];
const MODELS = [
  { value: "auto", label: "Automatic" },
  { value: "opus", label: "Opus" },
  { value: "sonnet", label: "Sonnet" },
] as const;
const VOICE: readonly IconOption<string>[] = [
  { value: "auto", label: "Automatic", icon: <SparklesIcon /> },
  { value: "local", label: "This computer", icon: <LaptopIcon /> },
  { value: "openai", label: "OpenAI", icon: <Brand name="openai" /> },
  { value: "off", label: "Off", icon: <MicOffIcon /> },
];
const RUN: readonly IconOption<string>[] = [
  { value: "auto", label: "Automatic", icon: <SparklesIcon /> },
  { value: "docker", label: "Docker", icon: <Brand name="docker" /> },
  { value: "node", label: "Without Docker", icon: <CpuIcon /> },
  { value: "off", label: "Off", icon: <PowerIcon /> },
];

function SettingsPage({ settings, save, update }: { settings: Settings | null; save: Save; update: UpdateView | null }) {
  if (!settings) return <LoadingState variant="rows" count={4} label="Loading" />;
  return (
    <>
      <ListGroup>
        <ListRow media={<Icon><KeyboardIcon /></Icon>} title="Open Morse" control={<ShortcutHint keys={hotkeyKeys(settings.effectiveHotkey)} />} />
        <ListRow
          media={<Icon><HammerIcon /></Icon>}
          title="Built by"
          control={<IconSelect label="Built by" value={settings.agent || "auto"} options={BUILDERS} onChange={(v) => save({ agent: v })} />}
        />
        <ListRow
          media={<Icon><BrainIcon /></Icon>}
          title="Model"
          control={<ChoiceSelect label="Model" value={settings.model || "auto"} options={MODELS} onChange={(v) => save({ model: v })} />}
        />
        <ListRow
          media={<Icon><MicIcon /></Icon>}
          title="Voice to text"
          control={<IconSelect label="Voice to text" value={settings.transcription || "auto"} options={VOICE} onChange={(v) => save({ transcription: v })} />}
        />
        <ListRow
          media={<Icon><ServerIcon /></Icon>}
          title="Run the server with"
          control={<IconSelect label="Run the server with" value={settings.backendMode || "auto"} options={RUN} onChange={(v) => save({ backendMode: v })} />}
        />
      </ListGroup>
      <ListGroup>
        <ListRow
          media={<Icon><PowerIcon /></Icon>}
          title="Start Morse when you sign in"
          control={<Switch checked={!!settings.startAtLogin} aria-label="Start Morse when you sign in" onCheckedChange={(on) => save({ startAtLogin: on })} />}
        />
        <ListRow
          media={<Icon><AccessibilityIcon /></Icon>}
          title="Reduce motion"
          control={<Switch checked={!!settings.reduceMotion} aria-label="Reduce motion" onCheckedChange={(on) => save({ reduceMotion: on })} />}
        />
        <ListRow
          media={<Icon><ActivityIcon /></Icon>}
          title="Share usage and crash reports"
          description="Counts and crashes only. Never what you ask for or what’s in your apps."
          control={<Switch checked={settings.telemetry !== false} aria-label="Share usage and crash reports" onCheckedChange={(on) => save({ telemetry: on })} />}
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
          description={`Morse ${u.next} installs when Morse finishes the current request.`}
          status={<StatusNote tone="working">Waiting to restart…</StatusNote>}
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
