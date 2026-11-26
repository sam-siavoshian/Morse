// The Morse window (the tray's "Settings…"): the Morse Backend, which hosts the
// server part of every feature you keep, and the few settings Morse has. On the
// first open it is the welcome instead: the shortcut, and starting at login.

import {
  AlertDialog, AlertDialogClose, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogPopup, AlertDialogTitle,
  Badge, Button, ChoiceSelect, EmptyState, IconButton, ListRow, ListSection, LoadingState, Menu, MenuItem, MenuPopup, MenuTrigger,
  ScrollArea, SectionHeader, Segmented, ShortcutHint, StatusLabel, StatusLine, StatusNote, StepTrail, Switch, type StatusLineTone,
} from "@sam/design-system";
import { ScreenHeader, WorkspacePageContainer } from "@sam/design-system/patterns";
import { CloudOffIcon, EllipsisIcon, KeyboardIcon, MessageSquareTextIcon, ServerIcon, Trash2Icon, UndoIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { applyMotion } from "../lib/boot";
import { morse } from "../lib/bridge";
import { hotkeyKeys } from "../lib/keys";
import { FEATURE_STATUS, readBackend, type BackendView, type Feature, type Settings } from "./model";

type Page = "backend" | "settings";
/** How long the Backend page waits for the shell before it says it couldn't load. */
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
            options={[{ value: "backend", label: "Backend" }, { value: "settings", label: "Settings" }]}
            onChange={setPage}
          />
        }
      />
      <ScrollArea className="min-h-0 flex-1">
        <WorkspacePageContainer>
          {page === "backend" ? <BackendPage settings={settings} save={save} /> : <SettingsPage settings={settings} save={save} />}
        </WorkspacePageContainer>
      </ScrollArea>
    </div>
  );
}

type Save = (patch: Partial<Settings>) => void;

// ---------------------------------------------------------------- first run

function Welcome({ settings, save }: { settings: Settings; save: Save }) {
  const keys = hotkeyKeys(settings.effectiveHotkey);
  const done = useRef<HTMLButtonElement>(null);
  useEffect(() => { done.current?.focus({ preventScroll: true }); }, []);
  return (
    <ScrollArea className="h-dvh bg-background">
      <WorkspacePageContainer className="animate-settle">
        <SectionHeader
          level="page"
          inset={false}
          title="Morse is ready"
          description="It runs in the background. Press the shortcut over any app and ask for the feature it’s missing."
        />
        <StepTrail
          size="compact"
          aria-label="How Morse works"
          steps={[
            { id: "press", icon: <KeyboardIcon />, title: <span className="inline-flex items-center gap-2">Press <ShortcutHint keys={keys} /> over any app</span>, detail: "Morse opens at the foot of the app you’re in." },
            { id: "ask", icon: <MessageSquareTextIcon />, title: "Ask for a feature", detail: "Like “let me schedule messages to send later” in Slack." },
            { id: "server", icon: <ServerIcon />, title: "Morse builds every part of it", detail: "In the app, and on the Morse Backend: a server and storage on this computer." },
            { id: "keep", icon: <UndoIcon />, title: "Keep it, change it or undo it", detail: "What you keep comes back each time the app opens." },
          ]}
        />
        <ListSection title="On this computer">
          <ListRow
            title="Start Morse when you sign in"
            description="So the shortcut works from the start."
            control={<Switch checked={!!settings.startAtLogin} aria-label="Start Morse when you sign in" onCheckedChange={(on) => save({ startAtLogin: on })} />}
          />
        </ListSection>
        <Button ref={done} variant="primary" size="lg" kbd="enter" className="self-start" onClick={() => save({ loginSet: true })}>
          Done
        </Button>
      </WorkspacePageContainer>
    </ScrollArea>
  );
}

// ---------------------------------------------------------------- the Morse Backend

function BackendPage({ settings, save }: { settings: Settings | null; save: Save }) {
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

  const mode = (
    <ChoiceSelect
      label="Where it runs"
      value={settings?.backendMode || "auto"}
      options={[
        { value: "auto", label: "Automatic" },
        { value: "docker", label: "In Docker" },
        { value: "node", label: "As a process" },
        { value: "off", label: "Off" },
      ]}
      onChange={(v) => save({ backendMode: v })}
    />
  );

  if (!view && !failed) return <LoadingState variant="rows" count={3} label="Loading the Morse Backend" />;
  if (!view) {
    return (
      <EmptyState
        icon={<CloudOffIcon />}
        title="Couldn’t load the Morse Backend"
        description="Morse didn’t say what the Morse Backend is running. Try again in a moment."
        action={<Button variant="outline" onClick={() => { setAttempt((n) => n + 1); }}>Try again</Button>}
      />
    );
  }

  const { backend, features } = view;
  return (
    <>
      <ListSection
        title="Morse Backend"
        description="Runs the server part of the features you keep, and their storage, on this computer only."
        headerAction={<StatusLabel tone={backend.running ? "live" : "idle"}>{backend.running ? "Running" : "Off"}</StatusLabel>}
      >
        <ListRow
          title={backend.running ? "Running on this computer" : "Not running"}
          description={backend.running ? "Only apps on this computer can reach it." : "Features that need it wait until it starts."}
          control={
            backend.running
              ? <Button variant="outline" size="sm" onClick={() => act("backend.stop")}>Stop</Button>
              : <Button variant="primary" size="sm" onClick={() => act("backend.start")}>Start</Button>
          }
        />
        <ListRow title="Where it runs" description="Docker when it’s installed, otherwise a process on this computer." control={mode} />
      </ListSection>

      <ListSection title="Features" description="The server part of each feature you kept.">
        {features.length === 0 && !backend.running ? (
          <StatusNote tone="neutral">Start the Morse Backend to see the features it hosts.</StatusNote>
        ) : features.length === 0 ? (
          <EmptyState
            size="compact"
            icon={<ServerIcon />}
            title="No features here yet"
            description="When you ask for something that needs a server, like synced lyrics in Spotify, Morse runs that part here."
          />
        ) : (
          features.map((f) => <FeatureRow key={f.id} feature={f} backendOn={backend.running} onRemove={() => setRemoving(f)} />)
        )}
      </ListSection>
      {!backend.running && features.length ? (
        <StatusNote tone="neutral">The Morse Backend is off. These features wait until it starts.</StatusNote>
      ) : null}

      <AlertDialog open={!!removing} onOpenChange={(open) => { if (!open) setRemoving(null); }}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {removing?.title}?</AlertDialogTitle>
            <AlertDialogDescription>
              Its server part and the data it keeps are deleted.{removing?.app ? ` The ${removing.app} mod that uses it stops working.` : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
            <AlertDialogClose render={<Button variant="destructive" />} onClick={() => removing && act("feature.remove", { id: removing.id })}>
              Remove
            </AlertDialogClose>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

function FeatureRow({ feature: f, backendOn, onRemove }: { feature: Feature; backendOn: boolean; onRemove: () => void }) {
  const status = FEATURE_STATUS[f.state];
  const hosts = f.permissions?.hosts || [];
  const secrets = f.permissions?.secrets || [];
  return (
    <ListRow
      variant="item"
      title={f.title}
      description={[f.app ? `For ${f.app}` : "", f.description || ""].filter(Boolean).join(". ")}
      status={
        <>
          <StatusLabel tone={backendOn ? status.tone : "idle"} animate={false}>{backendOn ? status.word : "Waiting"}</StatusLabel>
          {f.stored ? <Badge variant="outline" size="sm">Keeps {f.stored}</Badge> : null}
          {hosts.map((h) => <Badge key={h} variant="outline" size="sm">Reaches {h}</Badge>)}
          {secrets.length ? <Badge variant="outline" size="sm">{secrets.length === 1 ? "1 key" : `${secrets.length} keys`}</Badge> : null}
        </>
      }
      control={
        <>
          <Menu>
            <MenuTrigger render={<IconButton label={`More for ${f.title}`} size="sm"><EllipsisIcon /></IconButton>} />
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

// ---------------------------------------------------------------- settings

const AGENTS = [
  { value: "auto", label: "Automatic" },
  { value: "claude-code", label: "Claude Code" },
  { value: "codex", label: "Codex" },
  { value: "api", label: "An API key" },
] as const;
const MODELS = [
  { value: "auto", label: "Automatic" },
  { value: "opus", label: "Opus" },
  { value: "sonnet", label: "Sonnet" },
] as const;
const VOICE = [
  { value: "auto", label: "Automatic" },
  { value: "local", label: "On this computer" },
  { value: "openai", label: "OpenAI" },
  { value: "off", label: "Off" },
] as const;

function SettingsPage({ settings, save }: { settings: Settings | null; save: Save }) {
  if (!settings) return <LoadingState variant="rows" count={4} label="Loading your settings" />;
  return (
    <>
      <ListSection title="Shortcut">
        <ListRow
          title="Open Morse"
          description="Press it over any app. Morse opens at the foot of that app."
          control={<ShortcutHint keys={hotkeyKeys(settings.effectiveHotkey)} />}
        />
      </ListSection>
      <ListSection title="Who builds it" description="Morse runs the coding agent you already have.">
        <ListRow title="Agent" control={<ChoiceSelect label="Agent" value={settings.agent || "auto"} options={AGENTS} onChange={(v) => save({ agent: v })} />} />
        <ListRow title="Model" description="Automatic lets the agent choose." control={<ChoiceSelect label="Model" value={settings.model || "auto"} options={MODELS} onChange={(v) => save({ model: v })} />} />
        <ListRow
          title="Speech to text"
          description="For features that turn audio into text, like lyrics."
          control={<ChoiceSelect label="Speech to text" value={settings.transcription || "auto"} options={VOICE} onChange={(v) => save({ transcription: v })} />}
        />
      </ListSection>
      <ListSection title="On this computer">
        <ListRow
          title="Start Morse when you sign in"
          control={<Switch checked={!!settings.startAtLogin} aria-label="Start Morse when you sign in" onCheckedChange={(on) => save({ startAtLogin: on })} />}
        />
        <ListRow
          title="Reduce motion"
          description="Things fade instead of moving. Morse also follows your computer’s setting."
          control={<Switch checked={!!settings.reduceMotion} aria-label="Reduce motion" onCheckedChange={(on) => save({ reduceMotion: on })} />}
        />
      </ListSection>
    </>
  );
}
