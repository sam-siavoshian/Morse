// The Morse window (the tray's "Settings…"): your features and the server on
// this computer that runs them, and the few settings Morse has. On the first
// open it is the welcome instead: the shortcut, and starting at sign in.
// Few words, an icon on every row.

import {
  AlertDialog, AlertDialogClose, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogPopup, AlertDialogTitle,
  Badge, Button, ChoiceSelect, EmptyState, IconButton, ListGroup, ListRow, LoadingState, Menu, MenuItem, MenuPopup, MenuTrigger,
  ScrollArea, SectionHeader, Segmented, ShortcutHint, StatusLabel, StatusLine, StatusNote, StepTrail, Switch, type StatusLineTone,
} from "@sam/design-system";
import { ScreenHeader, WorkspacePageContainer } from "@sam/design-system/patterns";
import {
  AccessibilityIcon, AppWindowIcon, BlocksIcon, BrainIcon, CheckIcon, CloudOffIcon, CpuIcon, DatabaseIcon, EllipsisIcon, GlobeIcon,
  HammerIcon, KeyboardIcon, KeyRoundIcon, LaptopIcon, MessageSquareTextIcon, MicIcon, MicOffIcon, PlayIcon, PowerIcon, RefreshCwIcon,
  ServerIcon, SparklesIcon, SquareIcon, Trash2Icon, CoinsIcon, ZapIcon, CrownIcon,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";

import { applyMotion } from "../lib/boot";
import { morse } from "../lib/bridge";
import { hotkeyKeys } from "../lib/keys";
import { Brand, IconSelect, type IconOption } from "../lib/marks";
import { FEATURE_STATUS, costWord, readBackend, type BackendView, type Feature, type ModelInfo, type Settings } from "./model";

type Page = "backend" | "settings";
/** How long the Features page waits for the shell before it says it couldn't load. */
export const BACKEND_WAIT_MS = 4000;

export function MorseWindow() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [page, setPage] = useState<Page>(() => (new URLSearchParams(location.search).get("page") === "settings" ? "settings" : "backend"));
  const [saved, setSaved] = useState<{ text: string; tone: StatusLineTone }>({ text: "", tone: "" });

  useEffect(() => {
    const off = morse.on("settings:state", (s) => setSettings(s || {}));
    morse.send("settings:ready");
    return off;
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
            options={[{ value: "backend", label: "Features" }, { value: "settings", label: "Settings" }]}
            onChange={setPage}
          />
        }
      />
      <ScrollArea className="min-h-0 flex-1">
        <WorkspacePageContainer>
          {page === "backend" ? <FeaturesPage /> : <SettingsPage settings={settings} save={save} />}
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

// ---------------------------------------------------------------- settings

const BUILDERS: readonly IconOption<string>[] = [
  { value: "auto", label: "Automatic", icon: <SparklesIcon /> },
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

function SettingsPage({ settings, save }: { settings: Settings | null; save: Save }) {
  if (!settings) return <LoadingState variant="rows" count={4} label="Loading" />;
  const own = settings.agent === "openai";
  return (
    <>
      <ListGroup>
        <ListRow media={<Icon><KeyboardIcon /></Icon>} title="Open Morse" control={<ShortcutHint keys={hotkeyKeys(settings.effectiveHotkey)} />} />
        <ListRow
          media={<Icon><SparklesIcon /></Icon>}
          title="Use Morse’s models"
          description={own ? "Pay with credits. Nothing else to set up." : "Off: Morse uses your own coding agent."}
          control={
            <Switch
              checked={own}
              aria-label="Use Morse’s models"
              onCheckedChange={(on) => save(on ? { agent: "openai", model: settings.catalog?.defaultModel || "gpt-6.2-sol" } : { agent: "auto", model: "auto" })}
            />
          }
        />
        {own ? (
          <ListRow
            media={<Icon><CoinsIcon /></Icon>}
            title="Credits"
            description="Buying more comes with Morse accounts."
            control={<Badge variant="secondary" size="lg">{settings.credits ? `${formatCredits(settings.credits.balance)} left` : "…"}</Badge>}
          />
        ) : (
          <>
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
          </>
        )}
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
      {own && settings.catalog ? <ModelPicker models={settings.catalog.models} value={settings.model} fallback={settings.catalog.defaultModel} onPick={(id) => save({ model: id })} /> : null}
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
      </ListGroup>
    </>
  );
}

const formatCredits = (n: number) => `${new Intl.NumberFormat("en", { maximumFractionDigits: n < 10 ? 2 : 0 }).format(n)} credits`;

/** The mark of the company that makes a model. */
function ProviderMark({ provider }: { provider: string }) {
  return provider === "openai" ? <Brand name="openai" /> : <Icon><BrainIcon /></Icon>;
}

/** Morse's models, the top ones and the fast ones, each with its maker's mark. One is in use. */
function ModelPicker({ models, value, fallback, onPick }: { models: readonly ModelInfo[]; value?: string; fallback: string; onPick: (id: string) => void }) {
  const current = models.some((m) => m.id === value && m.available) ? value : fallback;
  const section = (tier: ModelInfo["tier"], title: string, icon: ReactNode) => (
    <>
      <SectionHeader title={title} icon={icon} />
      <ListGroup>
        {models.filter((m) => m.tier === tier).map((m) => (
          <ListRow
            key={m.id}
            variant="item"
            media={<ProviderMark provider={m.provider} />}
            title={m.available ? m.label : <span className="line-through">{m.label}</span>}
            description={m.available ? `${m.providerName} · ${m.note} · ${costWord(m, models)}` : `${m.providerName} · Not available yet`}
            control={
              !m.available ? <Badge variant="outline">Soon</Badge>
                : m.id === current ? <StatusLabel tone="live">In use</StatusLabel>
                : <Button variant="outline" size="sm" onClick={() => onPick(m.id)}>Use</Button>
            }
          />
        ))}
      </ListGroup>
    </>
  );
  return (
    <>
      {section("top", "Top models", <CrownIcon />)}
      {section("fast", "Fast models", <ZapIcon />)}
    </>
  );
}
