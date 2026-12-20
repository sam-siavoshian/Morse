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
| UI inside a native app's window | GTK 3 widgets built with the app's own toolkit (new, see below) | `src/adapters/native/view.js` |
| UI over any app | the bar's overlay parts: buttons, text, timers, a web view | `src/adapters/ui` |
| A server | routes, one worker per feature, limits, logs | `backend/` |
| A database | its own SQLite file, migrations, `ctx.db` | `backend/src/worker.js` |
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
  app's own functions and the Morse Backend. GTK 3 only so far. A test
  app's toolbar before, and after a click, in its light and dark themes:

  ![Before](../screenshots/v2/native-view-before.png)
  ![After a click, light](../screenshots/v2/native-view-after.png)
  ![After a click, dark](../screenshots/v2/native-view-after-dark.png)
- **A look into a feature's database** (`backend_db`). Its schema with row
  counts and migrations, and read-only queries in a process that is stopped
  after 3 seconds.
- **One file per feature.** An exported change now carries its server part:
  code, migrations and settings. Import keeps it aside until the person turns
  the change on.

## Still missing

Ordered by how many features each one blocks.

### 1. In-window UI on macOS and Windows

The view action builds in GTK 3 apps only. Most of the apps people use are
AppKit (macOS) or Win32 and WinUI (Windows) apps, and there Morse still
draws over the window.

- **Blocks:** anything that should look like part of a native app: a button
  in Finder's toolbar, a field in a Windows app's dialog.
- **Needs:**
  - **macOS:** an AppKit builder in the agent (`NSStackView`, `NSButton`,
    `NSTextField` through `objc_msgSend`) on the main queue. Most Mac apps
    are signed with the hardened runtime, which refuses an attach, so this
    goes with the shadow copy (`src/targets/shadow.js`).
  - **Windows:** a Win32 builder (child `BUTTON`, `STATIC` and `EDIT`
    windows, the app's font from `WM_GETFONT`, its clicks from a subclassed
    parent). Where nothing can attach, a window Morse owns can be made a
    child of the app's window with `SetParent`, so it still moves with it.
- **Testing:** each one needs its OS to test on. This container is Linux.

### 2. A way in from the internet

The Morse Backend listens on `127.0.0.1` only. Nothing outside the
computer can reach a feature.

- **Blocks:** webhooks (GitHub, Stripe or a calendar telling a feature that
  something changed), a link to share, "email me when…" replies, a phone
  opening a feature's page.
- **Needs:** a relay on Morse's server: a URL per feature that forwards to
  the person's computer over a connection the computer opens. Each one is
  signed and limited, and can be turned off.

### 3. Sync between computers, and sharing with other people

Each feature's data lives on one computer.

- **Blocks:** notes that follow the person to their laptop, a shared list
  with a team, comments others can see, anything multiplayer.
- **Needs:** data stored on Morse's server per account (Supabase is already
  there), a feature setting saying which tables sync, and rules for who can
  read them. Conflicts need a rule too: the last write wins per row, or
  append-only tables.

### 4. Signing in to outside services for the person

A feature can use a key the person pastes in. It can't do the "Sign in with
Google" step that most services need (OAuth).

- **Blocks:** reading the person's calendar, mail, Drive, Slack or GitHub
  with their own account.
- **Needs:** an OAuth flow run by the service: a browser opens, the
  redirect comes back to Morse, and the token goes to the keys vault
  (`src/keys`) and from there to the feature as a secret, refreshed when it
  runs out. Each provider needs an app registration of its own.

### 5. Model calls paid with Morse credits

A feature can call OpenAI or Anthropic only with the person's own key, or
use a local model. It can't spend the credits the person already has.

- **Blocks:** summaries, smart replies, "explain this", tagging: features
  for people who never made an API key.
- **Needs:** a `ctx.ai(...)` call (a new `ai` capability) that goes through
  Morse's server (`cloud/`), charged and limited like the agent's own steps.

### 6. Notifications from a feature

A job can run while the app is closed, but it can only tell the person
when the app's client part is open to receive the push.

- **Blocks:** reminders, "the price dropped", "your build failed".
- **Needs:** `ctx.notify({ title, body })`, which the service shows as a
  system notification. Clicking it opens the app.

### 7. Search over what a feature stored

SQLite's full-text search (FTS5) already works in `ctx.db`, and the
backend skill now says so. There is nothing for search by meaning.

- **Blocks:** "find the message about money owed" when no message says
  "invoice": search by meaning, across notes or messages.
- **Needs:** an embedding call (with `ctx.ai`, or a local model) and a small
  vector index in SQLite.

### 8. Backups and moving a feature's data

The one-file export carries a feature's code, not its data, and nothing
backs the data up.

- **Blocks:** moving to a new computer, undoing a bad migration.
- **Needs:** an export of `<feature>.sqlite` and its blobs, made on a
  schedule and before each migration, kept for a few days.

## Decisions for you

- **Docker or plain Node by default.** With `backendMode: auto`, the Morse
  Backend runs in Docker whenever Docker is installed. On a Mac or Windows
  that means Docker Desktop's Linux VM, which uses memory while it runs. Plain Node mode
  runs the same code in one small process. Docker isolates features from the
  computer more. Choosing plain Node by default would make Morse lighter.
- **Faster writes.** SQLite's `synchronous=NORMAL` in WAL mode would make
  every write cheaper on real disks, but the last writes can be lost if the
  power goes out. Left as it is until you decide.
