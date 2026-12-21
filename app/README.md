# Morse desktop app

The shell (`main.js`, `shell.js`, `parts.js`, run by the native host in
`host/`, see [docs/dev/native-host.md](../docs/dev/native-host.md)) and
Morse's three pages: the **overlay** that opens at the foot of whatever app is
in front, the **Morse window** (the tray's Settings…: your features and the
server that runs them, Morse's few settings, and the first-run welcome), and
the **parts** a feature adds to an app: buttons and panels drawn over that
app's window.

```
app/
  main.js, shell.js                the shell: windows, the shortcut, the tray, the IPC checks
  host/                            the native host (Tauri, Rust) and its bridge: electron.js, inject.js
  parts.js                         the parts windows: a feature's buttons and panels over another app
  aside.js                         the bar gives up the keyboard, or lets clicks through, while Morse types or clicks in the app under it
  renderer/                        the pages' source: React 19 + Tailwind 4 + Vite, built from the kit
  ui/                              the built pages (committed): exactly what shell.js serves
  updater.js, daemon.js            updates: the host's signed updates, and replacing the service with the app's own version
  scripts/                         stage, release, sign, publish (docs/dev/releasing.md)
  ondemand/frida/                  the pinned Frida, installed the first time it's needed
  shots.js                         screenshots of every state into docs/screenshots/v2/
  parts-demo.mjs                   the parts over Chromium, for real, with screenshots (Linux)
```

## Parts over an app

A mod's ui part (`{ kind:"ui", overlay:{ anchor, elements } }`,
`src/adapters/ui/overlay.js`) is drawn by the shell, not by the app:

1. The ui adapter emits the part with the app window's bounds and the part's
   rectangle (`region`), and again whenever the window moves, is minimised, or
   comes to the front or goes behind (X11 tells which window is in front).
2. The service broadcasts it as `ui.overlay`, whoever applied it (a preview, or
   a saved mod the watcher applied); `ui.overlays` lists what is on screen for a
   shell that starts later.
3. `parts.js` opens one **parts window** per app window: frameless, transparent,
   always on top, `focusable: false` (the app keeps the keyboard and stays the
   active window). It covers only the rectangle around that app's parts, and is
   shaped (`setShape`: X11's shape extension, a window region on Windows) to
   what the page actually drew (`parts:shape`), so every click anywhere else
   goes to the app underneath. It hides while the app's window is gone or
   behind another app.
4. The page (`renderer/src/parts/`) draws each part from the kit: a
   `FloatingBar` of buttons, toggles and labels, or a `GlassPanel`.
5. A click sends `parts:click { id, key }`; the shell calls the service's
   `ui.click`, which hands it to the ui adapter session that owns the part.
   That runs the element's `onClick` steps (press, setValue, focus, type, key
   on the app's own controls) and emits a `click` event (`ui.click` to
   subscribers), so other parts of the mod can act on it too. The result comes
   back as `parts:result`, and the button shows it.

`node app/parts-demo.mjs` runs all of it on a Linux desktop with the real
daemon, shell and Chromium (docs/dev/testing.md), clicks the drawn button with
a real mouse click, checks a new tab opened, checks a click between the parts
reached the page, and writes `docs/screenshots/v2/parts-chromium-*.png`.

macOS has no window shape: there the parts window takes the clicks inside the
rectangle around the parts (with one part, that is just the part). This, and
the parts windows on macOS and Windows in general, haven't been run yet.

## The design system

Every pixel of the pages comes from the owner's design system,
`@sam/design-system` (the Lanes kit: tokens, motion, components; React 19 +
Tailwind 4). Read its skill before changing a page:
`skills/sam-design-system/SKILL.md` in
[sam-siavoshian/sam-designsystem](https://github.com/sam-siavoshian/sam-designsystem).
No raw `<button>`/`<input>`, no hand-set colours, sizes, radii, shadows or
durations: a look the kit lacks is a new kit variant, not a class here.
`bun run check:ui` runs the kit's `sam-design-check` on `renderer/src` with no
baseline, and the type check.

### How Morse gets the kit

The kit is private and not on npm. `renderer/scripts/fetch-kit.mjs` fetches it
from GitHub **at one pinned commit** (`KIT_COMMIT`), sparse-checks out
`packages/design`, and packs it into `renderer/.kit/sam-design-system.tgz`
(`bun pm pack`); `renderer/package.json` depends on that file, and
`renderer/bun.lock` pins its sha512 (the pack is byte-for-byte reproducible, so
`fetch-kit.mjs` checks it before anything is installed, and `bun install`
checks it again when it unpacks it). `.kit/` and `node_modules/` are gitignored: nothing of the
kit is committed here.

Why this way: a fresh clone builds with one command and gets exactly the kit
the screenshots were taken with; moving to a newer kit is a one-line change
reviewed like any other; and the kit's source stays in its own repo, under its
own licence and notices, instead of a copy here drifting from it.

- You need read access to the kit's repo (it's private). Without it, point
  `SAM_DESIGN_SYSTEM_DIR` at a checkout you have:
  `SAM_DESIGN_SYSTEM_DIR=~/sam-designsystem bun run build:ui`.
- To move to a newer kit: change `KIT_COMMIT` in `renderer/scripts/fetch-kit.mjs`
  and run `bun run build:ui`. It stops, because the new pack isn't the one the
  lock pins: run `bun update @sam/design-system` in `renderer/` (the tarball's
  sha512 changes in `bun.lock`), then `bun run build:ui` and `bun run shots`
  again, and look at every picture.

## Build and run

From `app/`:

```bash
bun install            # the Tauri CLI (the host is built with it; Rust from rustup)
bun run build:ui       # fetch the kit, install the renderer's packages, build into ui/
bun run start          # the shell (it starts the Morse service if none is running)
bun run check:ui       # sam-design-check (no baseline) and the type check
```

`ui/` is committed, so the shell (and `node --test tests/app/*.test.js`) works
from a clone without building; rebuild and commit `ui/` with any change to
`renderer/`.

The build (`renderer/scripts/build.mjs`) runs Vite once per page so each is
one HTML file, one script and one stylesheet: `shell.js` serves exactly
`overlay.{html,js,css}` and `settings.{html,js,css}` under `morse-app://ui/`,
with a CSP of `script-src 'self'` and `font-src 'self'`. So the pages use the
platform's own faces (the kit puts them first anyway; Inter is not bundled),
and the sky's pictures the kit's stylesheet names are dropped (Morse shows no
sky).

## Screenshots

```bash
bun run build:ui
MORSE_SHOTS=1 MORSE_SHELL=app/shots.js <the host's development build>
MORSE_SHOTS_ONLY=overlay-preview ...                        # only the names containing it
```

`shots.js` uses the real shell pieces (the scheme, its CSP, the overlay window,
the `window.morse` bridge in `host/inject.js`) and drives each state through the same IPC channels
`main.js` uses. The overlay is captured over a real app, Excalidraw
(excalidraw.com) in an Electron window, so it needs the network; the overlay
window is transparent and is layered over the app exactly where `main.js`
puts it. Every state is taken in light and dark (the OS's theme, which Morse
follows) at deviceScaleFactor 2.

## The pages

**Overlay** (one card at the foot of the app, as tall as it needs; it tells the
shell its height with `morse:size`):

| State | What it shows |
|---|---|
| Bar | The app's icon and name, and the composer ("Add a feature to …"). Enter sends, Shift+Enter is a new line, Esc puts Morse away (the session goes on; the shortcut over the same app brings it back as it was, from the service's `view`). |
| Building | The step it's on: Looking at the app, Building the server part, Setting up saved data, Adding it to the app, Testing it. Stop. |
| Question | Choices as buttons, or a field and Send. |
| Needs you | "Allow <feature>?" with what it needs (Save data, Connect to <site>, Use your <key>, with a field for each key), or "Restart <app>?". Allow or Restart / Not now. |
| Try it | `preview`, or `done` with a saved feature: its parts (In <app>, Server, Saved data), where it is, Keep (Enter), Change, Undo, Show me. |
| Change | The bar again, with the feature named in a chip. |
| Didn't work | The kit's ProblemCard: what went wrong, what to do, Try again, Details. |
| After a run | `done` with nothing to keep, a stop, or an undo: a quiet line in the bar. |
| Morse is starting | The bar, disabled, with a notice. |
| Features | This app's saved features: each on or off, Show me, Copy to share (copies the feature), Remove (asks first). Empty state. Show me puts the overlay in the corner, brings the app to the front and points at the feature (its tab, the page or menu it is in, then a ring; Morse's own parts pulse); with nothing on screen to point at, or not found, the overlay says where it is. |
| Choose an app | A small dropdown (the kit's Menu with its search field) from the app's name in the header, over the bar: find an app, then Morse itself, the sessions Morse has open (Building / Needs you / Try it / Didn't work, a check on the one on screen, an X to end one, which asks first while it is working or has a change to keep), then the open apps. The bar under it stays as it was. Opened with no app behind it, the header says Choose an app and the dropdown opens by itself. The shell keeps the list ready (read at connect and after each open): the dropdown shows it at once, then the one it reads again. |
| Minimized | `morse:minimize` → the shell answers `morse:mini`: a small bar (the kit's FloatingBar) in the bottom right-hand corner of the screen: the app's icon, what Morse is doing and for how long, or Needs you / Ready to try / Didn't work; Open, Close. Dragged by its words. |

**Morse window** (a real window, 960 by 700 to start; it can be resized and moved, and opens where it was left):
the first-run welcome (4 steps, start at sign in, Done); **Features** (the
server, running or off, Start or Stop; every feature it runs with its state,
app, saved data size, sites and keys, and Remove, which asks first; loading,
empty and couldn't-load states); **Settings** (Open Morse shortcut, Voice to text,
Start Morse when you sign in, Share usage and crash reports; each change says
"Saved"; and Morse's version with its update: Checking…, Downloading…, Up to
date with Check now, Update ready with Restart to update, Waiting for Morse to
finish… with Restart now).

## Packages and updates

```bash
bun install                                 # the Tauri CLI
bun run release                             # this OS's packages into dist/release/
bun run release --publish                   # the same, then publish the GitHub release
```

The app updates itself from the newest GitHub release (`latest.json`, each
package signed with Morse's update key; `MORSE_UPDATE_URL` points a copy at
another feed, still checked against that key). It checks a
minute after start and every 4 hours, downloads in the background, says once
that an update is ready, and installs it on quit or on Restart to update,
never while Morse is working. An update also replaces the always-on service:
the app stops it before installing, and on start replaces any service whose
version isn't its own. How to cut a release, sign it, and set up the feed:
[docs/dev/releasing.md](../docs/dev/releasing.md).

| Update ready | Up to date |
|---|---|
| ![Settings with an update ready](../docs/screenshots/v2/window-settings-update-ready-light.png) | ![Settings, up to date](../docs/screenshots/v2/window-settings-update-current-light.png) |

## Icons and product marks

Every icon is from `lucide-react`, the icon set the kit itself uses. The real
marks of the products Morse names are stored in `renderer/src/assets/brands/`
and inlined into the pages at build time (never fetched at runtime):

| File | Mark | Source | Licence |
|---|---|---|---|
| `docker.svg` | Docker | simple-icons 16.38.1, `docker` (from docker.com's media resources) | CC0 1.0 (the mark is Docker's trademark) |
| `openai.svg` | OpenAI | [lobe-icons](https://github.com/lobehub/lobe-icons) `@lobehub/icons-static-svg` 1.106.0, `openai` | MIT (the mark is OpenAI's trademark) |
| `zai.svg` | Z.ai, the maker of GLM (shown for Abliteration's models: GLM 5.3 (abliterated) is GLM-5.3) | lobe-icons `@lobehub/icons-static-svg` 1.106.0, `zai`, drawn white on Z.ai's black rounded tile | MIT (the mark is Z.ai's trademark) |
| `google.svg` | Google, on "Continue with Google" | Google's standard "G" mark, from Google's Sign in with Google branding guidelines | Used as those guidelines allow for sign-in buttons (the mark is Google's trademark) |
| `github.svg` | GitHub, on "Continue with GitHub" | simple-icons, `github` (GitHub's Invertocat mark) | CC0 1.0 (the mark is GitHub's trademark) |

The two black marks turn white in dark mode (the kit's `LogoTile invertInDark`).
The app Morse is over shows its own icon: `main.js` reads it from the app's
bundle (macOS) or executable (Windows) with `app.getFileIcon` and sends it as
`target.icon`; on Linux, and when there is none, a plain window icon is shown.

## Known issues

- **The build still rewrites some of the kit's keyframes.** Electron 33's
  Chromium (130) stopped a page on a `@keyframes` whose `scale` is a `calc()`
  (the kit's `ui-menu-in`/`ui-menu-out`: a menu's, a dialog's and a problem
  card's arrival), so the build rewrites those to `transform: scale(…)`, which
  draws the same. Electron 45 (Chromium 156) shows the original without
  trouble; the step and its check in `tests/app/renderer.test.js` can go in a
  change of their own.
- On Linux without a compositor the overlay window's transparent edge paints
  black; the card fills the window to keep that edge a few pixels wide.
