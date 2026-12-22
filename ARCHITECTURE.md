# Morse v2 architecture

Morse lets people add real features to closed-source apps and self-host them.
Press the Morse hotkey over **any** app — any binary, on any OS — describe a
feature, and an agent reverse engineers the app and builds the feature in three
parts: a client part inside the running app, a backend part hosted on the
person's own **Morse Backend**, and the data that feature keeps. Cosmetic
changes are possible but are the small case; the architecture exists for
features that need a server and storage. This document is the contract every
part of the codebase is built against.

## What changed from v1

| v1 | v2 |
|---|---|
| The app had to be opened *through* Morse (relaunch with a debugging pipe) | Morse is an always-on service. Any running app is a target; the hotkey opens the overlay over the frontmost one |
| One mechanism: CDP into Chromium renderers | REA investigates everything; changes go in through whichever **adapter** fits the target |
| UI injected into the app's page | The overlay is Morse's own window, drawn over any app |
| Model called with tools off, one prompt in, CSS/JS out | Morse's own models (OpenAI's) work as an agent *inside Morse*, in Morse's own tool loop, with REA's findings and Morse's tools |
| Client-side changes only | Mods can carry a **backend part**, hosted on the local Morse Backend |

## The picture

```
   hotkey ─► overlay (Morse's own window, over any app)
                │ request
                ▼
        ┌─ Morse service (always on, src/service) ───────────────────────────┐
        │  targets/   frontmost window → pid → executable → TargetContext    │
        │  rea/       REA → dossier: how this app works, with evidence        │
        │  agent/     Morse's tool loop on Morse's models, with the briefing  │
        │             and the `morse` tools (steps via Morse's server)        │
        │  adapters/  the write paths into a running target                   │
        │  backend/   manager for the Morse Backend                           │
        │  mods/      mod format v2, store, apply/revert                      │
        └───────┬───────────────────────┬────────────────────┬───────────────┘
                ▼                       ▼                    ▼
        the app (client)        the app's own backend   Morse Backend (local)
        changed live by an      untouched; still serves  hosts the features the
        adapter                 everything it did        user asked for
```

**REA is read-only by design**: it tells the agent *how the app works* (modules,
IPC, symbols, pseudocode, function boundaries, runtime observations). It never
modifies a target. Writing is Morse's job, through adapters.

## Directory layout

```
src/targets/    discovery + classification            → TargetContext
src/rea/        REA client, provisioning, dossier
src/adapters/   web-runtime · native (Frida) · ui (accessibility + overlay parts)
src/mods/       mod format v2, store, apply / revert / safe start
src/agent/      briefing, skills, the `morse` tools, the tool loop and its two runners
src/backend/    Morse Backend manager + client (start, stop, deploy feature)
src/service/    the daemon: sessions, JSON-RPC API, CLI (`morse`)
src/shared/     paths (~/.morse), logging, errors, small utilities
src/account/    the Morse account (Supabase) and which credits a run spends
src/billing/    the local credit ledger, and the plans and packs for sale
src/telemetry/  usage, cost and crash reports and recordings of Morse's windows, to PostHog, behind one switch
supabase/       accounts, credit ledger, abuse controls and Stripe functions
cloud/          Morse's server for Morse's models (AWS Lambda)
backend/        the Morse Backend server itself + Dockerfile
app/            desktop shell (Electron): tray, global hotkey, overlay window, updater
site/           the public website (`bun run pages`, deployed by Vercel)
tests/          node --test, one folder per src area
```

Plain ES modules, Node ≥ 22, no TypeScript, no build step for `src/`. Keep
dependencies minimal; heavy ones (`frida`, `rea-agents`, Docker) are optional
and probed at runtime with a clear diagnostic when absent.

## Contracts

### TargetContext (`src/targets`)

```js
{
  id,            // stable per app: bundle id / exe path hash
  name,          // "Spotify"
  pid, pids,     // main pid, and every process of the app (renderers, helpers)
  exe,           // absolute path of the main executable
  bundle,        // .app / install dir, or null
  version,       // app version or null
  platform,      // darwin | win32 | linux
  arch,          // arm64 | x64
  format,        // macho | pe | elf
  kind,          // electron | cef | browser | tauri | dotnet | java | qt | native …
  runtimes,      // e.g. [{ type:"electron", version }, { type:"node" }]
  signing,       // { signed, hardened, sip, entitlements? } (darwin) / authenticode (win32) / null
  owner,         // { uid, isCurrentUser }
  window,        // { title, bounds:{x,y,width,height}, display } or null
  capabilities,  // which adapters can attach and why not: { web:{ok,reason}, native:{ok,reason}, ui:{ok,reason} }
}
```

Exports: `frontmost()`, `fromPid(pid)`, `find(nameOrPath)`, `list()`, `classify(exe)`.
Pure header/plist/asar parsing goes through an injectable host context so every
platform's logic runs against fixture trees on Linux.

### Dossier (`src/rea`)

What REA learned about one app version, cached at
`~/.morse/dossiers/<target.id>/<version>.json`:

```js
{ target, createdAt, reaVersion,
  summary,                 // short text for the briefing
  components: [...],       // runtimes, frameworks, bundles, native add-ons
  js:     { modules, ipc, bridges, routes, commands } | null,
  native: { exports, imports, classes, candidates } | null,   // candidates: hookable functions with evidence
  evidence: [...],         // REA artifact/evidence references behind each claim
  limits: [...] }          // what REA could not determine
```

`ReaClient` speaks MCP over stdio to `rea-agents mcp` (pinned version, resolved
from a local install or `npx`). Exports: `ensureRea()`, `ReaClient`,
`buildDossier(target, {depth})` and `loadDossier(target)`. The quick pass must
be fast and bounded; the agent digs deeper through the native code tools
(`native_find_function`, `native_function_code`), which read the binary with REA.

### Adapter (`src/adapters`)

One interface, three implementations. An adapter is a *write path*.

```js
{ name,                          // "web" | "native" | "ui"
  probe(target) -> { ok, reason },
  attach(target) -> session,
  // session:
  inspect(query) -> data,        // read state through this path
  apply(part) -> { handle },     // install one mod part; must be revertible
  revert(handle),
  detach(),                      // leaves the target exactly as found
  on(event, fn) }                // "detached", "error", "navigated"…
```

- **web** — JS/CSS inside Chromium-family renderers (Electron, CEF, browsers,
  Tauri/WebView where reachable). Attaches to an app that is *already running*;
  a debugging channel is an implementation detail of this adapter, not the
  architecture, and nothing requires launching the app through Morse. When a
  running app cannot be reached without a restart, the adapter says so and
  offers a one-time relaunch.
- **native** — Frida: hook, observe and replace functions in a process the
  person owns; signature scanning for stripped builds. Every hook is
  try/caught and revertible. Injected bodies get a kit (`morse.fn`/`call` a
  function by export name, `cstr`, `str`, `main` to run on the app's main
  thread, `state`, `backend`, and `overlay.set(id, text)` for live text in the
  same mod's ui overlay part). Each hook counts its hits and errors, which
  `native_events` and `mod_preview` report; when the app dies after a native
  change the tool result says so, and the session follows the app once it is
  reopened (same executable, new process). The agent's recipe for native code
  is the `morse-native` skill (`src/agent/skills/morse-native.md`).
  A `view` action (`src/adapters/native/view.js`) builds UI inside the
  app's own window with its own toolkit: GTK 3 (`view.js`), AppKit through
  the ObjC runtime (`view-appkit.js`, on the main queue) or Win32 child
  controls (`view-win32.js`, on the window's thread, laid out by Morse and
  again on each resize). Buttons, labels, entries, toggles and groups go
  next to a widget from `inspect what=widgets`. AppKit and Win32 are tested
  against simulated runtimes (`tests/adapters/helpers/frida-fake.js`); GTK
  against a real app. Their events run the mod's code in the app
  with the kit plus `view.set/get/show`; revert and detach wait until the
  widgets are gone, so no callback outlives the script.
- **ui** — the OS accessibility tree (read and drive any app's UI) and overlay
  parts Morse draws over the target window. Works on everything; the fallback
  when neither of the others can attach.
- **self** — Morse itself (`src/adapters/self`, `src/targets/self.js`).
  Morse is always first in the app list (`targets.list`, `targets.windowed`)
  as one fixed target, `{ id:"morse", kind:"morse" }`, and the shortcut over
  the Morse window opens a session on it. Its parts add to Morse: `style`
  (CSS on the bar or the Morse window), `panel` (a page of its own in the
  Morse window, run in the sandboxed `frame.html`), `command` (a button in
  the bar that asks for a request) and `tray` (a menu item). Every applied
  part goes into one surface; the service broadcasts it as `self.state` and
  the shell hands each page its share (`morse:self`). A panel's only way out
  is `self.bridge`, to its own mod's Backend features. Web and native never
  reach Morse's processes, and the accessibility layer never reads, presses
  or captures Morse's windows (`ownWindows`): they hold the person's keys and
  ask for every OK. Style comes off on the OK and sign-in screens and the
  Keys and Account pages, and the "Changes to Morse" setting (a menu switch
  no page draws) takes every change to Morse off at once.

### Mod v2 (`src/mods`)

```js
{ morse: 2, id, title, request, createdAt,
  match: { id, name, kind, versions? },
  parts: [
    { kind:"web",     css?, js?, where? },
    { kind:"native",  target:{ kind:"export"|"signature"|"offset", … }, action:{ kind:"observe"|"replace"|"call", … } },
    { kind:"ui",      overlay?, automation? },
    { kind:"backend", feature:"<feature id>" }      // see below
  ],
  active }
```

`reopen: true` (local only, never exported) records that the person let Morse
reopen the app to reach it (the web adapter's one-time relaunch) for this
change; the watcher then reopens the app the same way once each time it starts.

Apply is transactional per mod: all parts apply or everything already applied
is reverted. Saved mods re-apply automatically when the target app starts
(the service watches processes), with safe start: a mod that crashed its target
is disabled.

### Morse Backend (`backend/`, `src/backend`)

A small local server the client-side parts of a mod can call. It is how a mod
gets a feature the app's own backend does not have.

- Listens on `127.0.0.1` only, with a per-install bearer token.
- Runs as a Docker container when Docker is available, otherwise as a plain
  Node child process (same code, same API).
- A **feature** is a folder: `feature.json` (id, title, routes, permissions:
  outbound hosts, secrets it needs, resource limits) plus a handler module.
  Features live in `~/.morse/backend/features/<id>/` and hot-load.
- HTTP API: `GET /health`, `GET /features`, `PUT /features/:id` (deploy),
  `DELETE /features/:id`, and `ALL /f/:id/*` routed to the feature's handler
  (JSON, binary bodies, SSE/streaming). A feature gets a scoped key-value/blob
  store and a `fetch` limited to its declared hosts.
- Built-in capabilities features can use: `transcribe` (Whisper: local model
  when present, else an API the user configured), `kv`, `blob`, `jobs`.
- Manager (`src/backend`): `ensureRunning()`, `status()`, `stop()`,
  `deployFeature(dir)`, `removeFeature(id)`, `url()`, `token()`.
- An exported mod (`.morse.json`, `src/mods/io.js`) carries the files of each
  backend part's feature, so a full-stack feature is one file. Import keeps
  them in `~/.morse/imports/<mod>/<feature>/` and the backend part deploys
  them from there when the mod is turned on.
- A mod's client part reaches its feature through Morse as `morse.backend(id)`,
  never with the URL or token in hand. Both client adapters route it: the web
  page shim (`src/adapters/web/backend-bridge.js`) and native-injected Frida
  code (`src/adapters/native/backend-bridge.js`), which asks the Node host to
  make the call. `src/mods/apply.js` grants a mod's backend part to each client
  adapter session attached (`grantBackend`); a page or injected script reaches
  only declared features, only paths under `/f/<id>/`, and the grant is taken
  back on revert. A page reaches a feature only while a part is on it whose mod
  has that feature, or whose js names it; Morse decides by the document that
  made the call (`src/adapters/web/documents.js`). The token stays in Node in
  both paths.

### Agent (`src/agent`)

Morse runs one tool loop of its own (`runners/loop.js`) on Morse's models,
OpenAI's, picked in the overlay's model menu. There are no other runners: no
agent CLI, no MCP server, no other provider.

- **Instructions** (`instructions.js`): the briefing (`briefing.js`) and then
  every skill (`skills/*.md`), as the first `developer` item of each step, so
  OpenAI's prompt cache keeps them. The briefing says what Morse is, that the
  agent works *inside Morse*, the target (TargetContext + dossier summary,
  fenced as app data), the objective and the tools. Its role is the app's
  engineer: understand the request, turn it into engineering steps, learn the
  architecture those steps touch, implement each step as code (the first
  skill, `skills/morse-engineering.md`).
- **Build, never configure** (`build-only.js`): a request is delivered as code
  Morse puts in the running program, never through the app's own settings,
  themes, extensions, flags or settings files. The tools refuse those doors:
  stores and extension or flag pages (`web_open`, `web_program`), page code
  that installs an extension or writes the program's preferences (`web_eval`,
  parts), commands that load an extension or write a settings store
  (`host_run`), an extension's manifest and files in a program's own data
  folders (`host_write`, `workspace_write`). And the loop checks how a run
  delivered: an agent that acted on the app (`ui_act`, `host_run`, …) and
  ends with no preview on the app is told once to put back what it changed
  and build it, or to say what stopped it. A run that touched nothing and
  ends with nothing showing is asked once too: an answer that tells the
  person how to use what the app already has, or offers to do the feature's
  job once by hand in the chat, is not a delivery. In a browser, the page list and a
  preview also say what the browser's own interface is (its own pages, open or
  not, and the bars its code draws), so a website in a tab is not changed in
  its place. A request has no cap on its steps, its actions or its minutes
  (`limits.js`): it runs until the work is done, the person stops it or the
  credits run out. When the balance would pay for only a few more steps,
  helpers stop and the main agent is told once to preview what works and say
  what is missing; a request that ends early with a change showing ends with
  that change to keep or undo.
- **Tools**: the `morse` tools (`tools.js`, handled by `bridge.js`
  createToolHandlers) plus five file tools confined to a per-session
  workspace under `~/.morse/work/<session>/` (the Backend's contract and a
  full example are copied into its `.reference/`): `workspace_list`,
  `workspace_read` (with numbered line ranges), `workspace_write`,
  `workspace_edit` (exact replacements, all or none) and `workspace_search`
  (a pattern run in a worker with a time limit). Every write is checked
  (`code-check.js`), and `code_check` checks parts, a feature folder or a file
  without running anything; `mod_preview` and `backend_deploy_feature` run the
  same check first and refuse code with errors. After a preview with web
  parts, what their code threw while running comes back with the line
  (`web_inspect what=errors`). `target_info`, `dossier`, `web_inspect`, `web_eval`, `web_endpoints` (the
  app's own requests by URL pattern, with shapes and the code that sent each,
  never values), `web_theme` (its colours with their CSS variables, fonts and
  own classes), `native_inspect`,
  `native_hook`, `native_find_function`, `native_function_code`,
  `native_resolve`, `native_call`, `native_events`, `ui_tree`, `ui_act`,
  `screenshot`, `backend_deploy_feature`, `backend_call`, `backend_logs`, `backend_db`
  (a feature's schema, or one read-only query in a process stopped after 3 s),
  `code_check`, `mod_preview` (apply live, unsaved), `mod_revert`, `mod_save`,
  `report` (progress line shown in the overlay), `ask_user`, and the host
  tools `host_run`, `host_read`, `host_write`. On autopilot (the `autonomy`
  setting, on by default) nothing waits for the person: see
  `docs/dev/security.md`, "Autopilot". What a tool read from the
  app reaches the model fenced as data.
- **The loop**: one model step, then the tool calls, in the person's
  computer, then the next step. It keeps the request's limits
  (`limits.js`: steps, tool calls, time, credits, output), waits out a busy
  model service (429, 5xx), tells the model to wrap up near the step limit,
  adds up each step's cost at the checked prices, and hands back the
  conversation if it stops part way.
- **Two runners** for one model step:
  - `runners/cloud.js`: signed in to a Morse account with `MORSE_CLOUD_URL`
    set, each step goes to Morse's server (`cloud/`, AWS Lambda). The app
    sends the conversation and the target's facts; the server builds the
    instructions itself from the same files, calls OpenAI with its own key,
    charges the account in Supabase once per step id, and keeps its own
    limits (`cloud/src/config.js`).
  - `runners/openai.js`: for development, `OPENAI_API_KEY` on this computer,
    charged to the credits the service picks (`src/account/credits.js`).
- Events: `ready`, `progress`, `tool`, `preview`, `saved`, `done`, `error`,
  `exit`. Cancel stops the loop and reverts any unsaved preview.

### Service API (`src/service`)

One daemon per user, JSON-RPC 2.0 over a local socket
(`~/.morse/service.sock`, a named pipe on Windows), 0600. Each connection
first proves, both ways, that it holds a key only this user can read
(`service.sock.key`, 0600; see `src/service/transport.js`), so another account
can't use a Windows pipe or pose as one. Methods:

`status` · `targets.frontmost` · `targets.list` · `session.open {pid?, reuse?}`
(`reuse`: the overlay's open; a session already open on that app is picked up,
with `resumed` and `view`, what the overlay needs to draw it again) ·
`session.resume {sessionId}` (one the overlay opened, by id) · `session.list` · `session.close` ·
`ideas.get {sessionId}` (ideas for the overlay's empty box, for that session's app: Morse's
server writes them, `src/service/ideas.js`; the list in `src/shared/ideas.json` when it can't) ·
`ideas.peek {name, path}` (the bar's first ideas before its session is open, for the app the
shell read in front, from what the service keeps in `~/.morse/ideas.json`; never waits on the
server, so they go with `morse:open` and the bar's first frame types one) ·
`session.request {sessionId, text, attachments?}` · `session.cancel` ·
`session.answer` · `mods.list` · `mods.save` · `mods.toggle` · `mods.remove` ·
`mods.export` · `mods.import` · `backend.status` · `backend.start` ·
`backend.stop` · `settings.get` · `settings.set` · `doctor` · `ui.overlays` ·
`ui.click {id, key}` (a click on an overlay part the shell drew) ·
`ui.adjust {id, offset?, timer?}` (the person dragged a part, or set a
countdown's length; saved into the preview or the saved mod) ·
`models.list` · `credits.get` · `account.status` · `account.sendCode` ·
`account.verify` · `account.signOut` · `billing.plans` · `billing.checkout` ·
`billing.portal` (see docs/models-and-credits.md) ·
`shutdown {ifIdle?, reason?}` (stop the service; `ifIdle` refuses with
`busy` while a session is working, `reason: "update"` also stops the Morse
Backend). `status` reports `version` and `working` (sessions in the middle of
something).

Notifications to subscribers: `session.event` (the agent events above), `session.closed`,
`target.changed`, `mods.changed`, `account.changed`, `ui.overlay` (an overlay part to draw, move
or remove), `ui.click` (what a click on one did).

The CLI (`morse`) and the desktop shell (`app/`) are both thin clients of this
API. The shell owns only: tray, global hotkey registration, the overlay window,
and the parts windows that draw ui overlay parts over other apps (shaped to the
parts, never taking the keyboard; `app/README.md`), and the app's own updates.
The shell only talks to a service of its own version (`src/service/version.js`):
one of another version is stopped and replaced (`app/daemon.js`,
`docs/dev/releasing.md`).

## Around the app

What runs outside the person's computer, and what watches over it. Each part
has its own page; this is the map.

- **Accounts and credits** (`src/account`, `supabase/`): email-code sign-in
  with Supabase; the session is kept 0600 in `~/.morse/account.json`. Credits
  are an append-only ledger in Postgres; `src/account/credits.js` is the one
  place that picks the account's credits (signed in) or the local ledger
  (signed out). Migrations run in order: accounts and credits, abuse controls
  (free credits once per confirmed inbox, payment page limits), hosted models,
  starter credits. `docs/models-and-credits.md`, `supabase/README.md`.
- **Billing** (`src/billing/plans.js`, `supabase/functions/`): the one list of
  plans and packs (the edge functions keep a tested copy), Stripe Checkout and
  the billing portal, and a signed webhook that grants each payment once by its
  Stripe id and takes refunds and disputes back. `docs/pricing.md`.
- **Morse's server** (`cloud/`): one model step per call, signed in with the
  Supabase session. It builds the instructions itself from `src/agent`, calls
  OpenAI with its own key, charges the step once, and keeps its own limits
  (per minute and per day; no cap on one request's steps or credits). It also writes the ideas the overlay's
  empty box types (`POST /v1/ideas`, `src/agent/ideas.js`): a cheap model,
  free to the person, capped apart. `cloud/README.md`.
- **Usage and crash reports** (`src/telemetry`): an allowlist of events and
  properties (`schema.js`), scrubbed errors (`scrub.js`), an install id until
  sign-in and the account id after (`identify`). One setting, `telemetry`,
  turns all of it off. `docs/dev/analytics.md`.
- **Updates and releases** (`app/updater.js`, `app/daemon.js`,
  `src/service/version.js`): the native host's packages (Tauri), a signed
  update feed on GitHub releases, and an app that never runs against a
  service of another version.
  `docs/dev/releasing.md`.
- **The website** (`site/`): static pages built by `bun run pages`; the legal
  pages render `docs/legal/*.md`.
- **Security**: who could attack each part and what stops them,
  `docs/dev/security.md`.

## Product flow

1. Morse runs in the background from login. No app is "connected" or
   "launched with Morse".
2. Hotkey (⌥Space on macOS, Ctrl+Shift+Space elsewhere) → the overlay appears
   over the frontmost app, anchored to its window, showing the app's name and
   what Morse can do with it (`capabilities`).
3. The person types or says a request. The service opens a session, makes or
   loads the dossier, and runs Morse's tool loop on the chosen model.
4. The overlay shows the agent's progress; a preview applies live; the person
   keeps it (saved as a mod), asks for a change, or undoes it.
5. Saved mods come back whenever that app runs.
