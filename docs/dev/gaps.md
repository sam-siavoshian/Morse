# What full-stack features still need

A survey of the infrastructure behind complex features: what Morse has, what
was added in this change, and what a feature still can't get. Written
2026-12-20, from the code as it stands. Each gap names a real feature it
blocks, so it can be weighed against the rest.

## What a feature can use today

| Part | What it gives a feature | Where |
|---|---|---|
| Client part in a web app | JS and CSS in the app's page, the kit, `morse.backend(id)` | `src/adapters/web` |
| Client part in a native app | hooks, calls into the app's functions, `morse.backend(id)` | `src/adapters/native` |
| UI inside a native app's window | GTK 3, AppKit or Win32 controls, built with the app's own toolkit | `src/adapters/native/view*.js` |
| UI over any app | the bar's overlay parts: buttons, text, timers, a web view | `src/adapters/ui` |
| A server | routes, one worker per feature, limits, logs | `backend/` |
| A database | its own SQLite file, migrations, `ctx.db`, full-text search | `backend/src/worker.js` |
| Search by meaning | `ctx.vectors`: put vectors or text, find the nearest | `backend/src/vectors.js` |
| Backups | code and data before each version and daily; restore | `backend/src/backups.js` |
| Notifications | `ctx.notify`: a system notification, app open or not | `backend/src/registry.js`, `src/service/feature-notes.js` |
| Storage | `ctx.kv`, `ctx.blob` (64 MiB a blob) | `backend/src/store.js` |
| Work later | `ctx.jobs` with retries, `schedules` every N minutes | `backend/src/scheduler.js` |
| Live updates to the app | `ctx.push`, the event feed, a WebSocket | `backend/src/server.js` |
| Outside services | `ctx.fetch` to declared hosts, the person's saved keys | `backend/src/sandbox.js` |
| Sound | the app's own sound (`app_audio`), `transcribe` | `backend/src/transcribe.js` |
| Local AI | Ollama, llama.cpp, whisper.cpp kept warm (`daemon`, `local_ai`) | `backend/src/daemons.js` |
| This computer | commands and folders the person allowed | `backend/src/hostops.js` |
| npm packages | from the registry, by version | `backend/src/registry.js` |

## Added in this change

- **The app's endpoints, as it calls them** (`web_endpoints`). Every request
  the app's code makes, grouped by URL pattern, with the shape of what goes
  out and comes back, how it signs in, and the function that sent it. A
  Morse Backend feature can now answer in the same shape as the app's own
  endpoint, so the app's own components show its data.
- **The app's look** (`web_theme`). Its colours with the CSS variables
  behind them, fonts, radii and its own control classes, so what Morse draws
  in a web app matches it.
- **UI inside a native app's window** (a `view` action). Real toolkit
  widgets in the app's own layout, which follow its theme and move with the
  window with no delay. Their clicks run the feature's code in the app: the
  app's own functions and the Morse Backend. GTK 3, AppKit (Mac) and Win32
  controls (Windows); see "Built since" below. A test GTK app's toolbar
  before, and after a click, in its light and dark themes:

  ![Before](../screenshots/v2/native-view-before.png)
  ![After a click, light](../screenshots/v2/native-view-after.png)
  ![After a click, dark](../screenshots/v2/native-view-after-dark.png)
- **A look into a feature's database** (`backend_db`). Its schema with row
  counts and migrations, and read-only queries in a process that is stopped
  after 3 seconds.
- **One file per feature.** An exported change now carries its server part:
  code, migrations and settings. Import keeps it aside until the person turns
  the change on.

## Built since

- **In-window UI on macOS and Windows.** The `view` action builds with
  AppKit through the Objective-C runtime (`view-appkit.js`): in a stack
  view beside the anchor, held beside it by Auto Layout, or in the title bar
  with no anchor. On Windows (`view-win32.js`) it makes BUTTON, STATIC and
  EDIT child controls in the app's font, beside the anchor, and lays them out
  again after each resize. Both are tested against a simulated runtime
  (`tests/adapters/helpers/frida-fake.js`). **They still need one run on a
  real Mac and a real Windows PC**: this container is Linux. Mac apps with
  the hardened runtime go through the shadow copy (`src/targets/shadow.js`):
  the native probe asks for it (`macRefusal` in `src/adapters/native`).
  **The copy of a big signed app (Google Chrome) has not been run on a real
  Mac yet**: whether it starts, how long signing it takes, and the keychain
  prompt for its saved passwords. A kept native change to such an app lives
  only in the copy: the next time the person opens the app itself, Morse
  can't get in until it is reopened as a copy again.
  Apps that draw their own controls (Qt, WPF, WinUI, Electron, games) still
  get the overlay.
- **Notifications from a feature** (`ctx.notify`, the `notify` capability).
  Shown by the Morse app as a system notification, or by the service itself
  when no app is open. Five a minute at most. A click opens the Features page.
- **Backups.** A feature's code and data (database, kv, blobs), before each
  new version, once a day when it changed, and on request; kept a week.
  Restore puts code and data back together (`backend_backups`).
- **Search by meaning** (`ctx.vectors`). A vector index in the feature's own
  database, with text in and out through `ctx.ai.embed` or the feature's own
  embedding call.

## Still missing

These need Morse's own server (`cloud/`) and the person's account, so they
change what Morse runs for everyone, not only on the person's computer.

### 1. A way in from the internet

The Morse Backend listens on `127.0.0.1` only. Nothing outside the
computer can reach a feature.

- **Blocks:** webhooks (GitHub, Stripe or a calendar telling a feature that
  something changed), a link to share, "email me when…" replies, a phone
  opening a feature's page.
- **Needs:** a relay on Morse's server: a URL per feature that forwards to
  the person's computer over a connection the computer opens. Each one is
  signed and limited, and can be turned off.

### 2. Sync between computers, and sharing with other people

Each feature's data lives on one computer.

- **Blocks:** notes that follow the person to their laptop, a shared list
  with a team, comments others can see, anything multiplayer.
- **Needs:** data stored on Morse's server per account (Supabase is already
  there), a feature setting saying which tables sync, and rules for who can
  read them. Conflicts need a rule too: the last write wins per row, or
  append-only tables. Backups can also move a feature's data to a new
  computer once this exists.

### 3. Signing in to outside services for the person

A feature can use a key the person pastes in. It can't do the "Sign in with
Google" step that most services need (OAuth).

- **Blocks:** reading the person's calendar, mail, Drive, Slack or GitHub
  with their own account.
- **Needs:** an OAuth flow run by the service: a browser opens, the
  redirect comes back to Morse, and the token goes to the keys vault
  (`src/keys`) and from there to the feature as a secret, refreshed when it
  runs out. Each provider needs an app registration of its own.

### 4. Model calls paid with Morse credits

A feature can call OpenAI or Anthropic only with the person's own key, or
use a local model. It can't spend the credits the person already has.

- **Blocks:** summaries, smart replies, "explain this", tagging: features
  for people who never made an API key. Search by meaning without a local
  model.
- **Needs:** a model call through Morse's server (`cloud/`), charged and
  limited like the agent's own steps.

## Decisions for you

- **Docker or plain Node by default.** With `backendMode: auto`, the Morse
  Backend runs in Docker whenever Docker is installed. On a Mac or Windows
  that means Docker Desktop's Linux VM, which uses memory while it runs. Plain Node mode
  runs the same code in one small process. Docker isolates features from the
  computer more. Choosing plain Node by default would make Morse lighter.
- **Faster writes.** SQLite's `synchronous=NORMAL` in WAL mode would make
  every write cheaper on real disks, but the last writes can be lost if the
  power goes out. Left as it is until you decide.
