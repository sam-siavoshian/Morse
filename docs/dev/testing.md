# Testing

```bash
npm test
```

That runs the whole suite with `node --test`, one folder per `src/` area:

```
tests/targets/    discovery, classification, header/plist/asar parsing (fixtures)
tests/rea/        ReaClient over a fake MCP server, dossier build/load, provisioning
tests/adapters/   the adapter registry, boundaries, web discovery, live web/native/ui
tests/mods/       mod v2 schema, store, apply/revert, safe start, migrate
tests/agent/      briefing, the `morse` MCP server, the runners
tests/backend/    the Morse Backend server, manager, transcribe, Docker, lyrics example
tests/service/    the JSON-RPC service, the CLI, unit tests
tests/app/        the desktop shell plumbing
tests/integration/ end-to-end over the real service
```

`npm test` first checks free disk space (`tests/helpers/disk.js`). Browser
profiles and app copies are big, and a full disk makes Chromium crash in ways
that look like real failures. So the run stops if the temp folder has less
than 2 GB free (change it with `MORSE_TEST_MIN_FREE_GB`). Each test has a
5-minute limit, so a stuck test fails instead of blocking the run.

CI runs `npm test` on Linux (`.github/workflows/ci.yml`, with Xvfb and
Chromium) and on real macOS and Windows runners (`.github/workflows/platforms.yml`,
one run per commit, never cancelled by the next push). See "macOS and Windows" below.

## What runs for real, and what skips

Most tests use fixtures and fakes, so they run anywhere, including Linux CI
with no display and no optional dependencies. Tests that need something real
**skip with a reason** when it isn't there:

| Test | Needs | Skip reason when absent |
|---|---|---|
| `adapters/native-live.test.js` | the `frida` module and a C compiler | "frida not installed" / "no C compiler" |
| `adapters/web-live.test.js` | Playwright/Chromium | "playwright/Chromium not available" |
| `adapters/ui-live.test.js` | an X11 desktop with an accessibility bus, xdotool, pyatspi; Chromium, galculator, mousepad | "no X display" / "xdotool not installed" / "no python3 with pyatspi" / "accessibility bus not ready" / "galculator not installed" … |
| `rea/real.test.js` | REA resolvable, and `demo/electron-app` | "REA not available" / "demo/electron-app missing" |
| `backend/docker.test.js` | a Docker daemon | "docker daemon not available" |
| `integration/e2e.test.js` (real agent) | Claude Code signed in | skipped unless `claudeSignedIn()` |
| `targets/real.test.js` | a platform/`/proc` | skips on the wrong platform, or cleanly when `/proc`/`ps` are absent |
| `platform/macos.test.js`, `platform/windows.test.js` | that OS | "macOS only" / "Windows only"; on the OS, only what it withholds (see "macOS and Windows") |

On a machine with none of these, `npm test` checks the logic of every area
and skips the live tests. With Frida, Chromium, REA, Docker or a signed-in
agent, those run for real too.

## Test helpers

New tests use `tests/helpers/`:

- `home.js` — import it first: each test file gets its own `MORSE_HOME` (never
  your `~/.morse`), set before any service module reads it, plus a `tempDir()`
  for scratch folders removed when the process ends, however it ends.
- `disk.js` — the free-disk guard described above.

Tests are safe to run in parallel, several checkouts at once included: each
file has its own home, servers and ports are picked by the OS, and tests wait
on real conditions rather than sleeping.

## End to end with the real AI

`demo/e2e-real/run.mjs` runs one feature start to finish with your signed-in
Claude Code: a desktop session, Chromium started as a person starts it, the
service, the desktop shell and the bar, the Morse Backend. It checks the result
itself and writes screenshots. It costs a real Claude Code run, so it isn't
part of `npm test`. `MORSE_E2E_REPLAY` replays a recorded run with no model.
What it found: [demo/e2e-real/README.md](../../demo/e2e-real/README.md).

## The ui path on Linux

The ui adapter (`src/adapters/ui/`) reads any app's controls through AT-SPI2,
presses and types through it and X11, and the desktop shell draws a mod's
parts over the app (`app/parts.js`). To run it for real on a Linux machine with
no desktop (CI, a container), give it one: an X server, a session D-Bus, the
accessibility bus with accessibility on, a window manager, and a compositor
(so the parts' transparent edges look as they do on a real desktop).

Install (Ubuntu 24.04; as root or with sudo):

```bash
apt-get install -y xvfb xdotool x11-utils imagemagick dbus-x11 openbox xcompmgr \
  at-spi2-core python3-pyatspi gir1.2-atspi-2.0 \
  galculator mousepad          # two GTK apps the live tests drive
```

`python3-pyatspi` goes into the system Python (`/usr/bin/python3.N`). When the
first `python3` on `PATH` is another one, Morse finds the system one by itself
(`atspiPython` in `src/adapters/ui/ax.js`); `MORSE_PYTHON` points it at a
specific one.

Start the desktop session (keep this shell, or write the variables to a file
and `source` it in others):

```bash
export DISPLAY=:99
Xvfb :99 -screen 0 1600x1000x24 -nolisten tcp &
until xdpyinfo >/dev/null 2>&1; do sleep 0.1; done
eval "$(dbus-launch --sh-syntax)"                      # the session bus
/usr/libexec/at-spi-bus-launcher --launch-immediately &  # the accessibility bus
sleep 0.5
# Accessibility on, as turning on a screen reader does; apps then publish their controls.
dbus-send --session --dest=org.a11y.Bus --print-reply /org/a11y/bus \
  org.freedesktop.DBus.Properties.Set string:org.a11y.Status string:IsEnabled variant:boolean:true
openbox &                                              # a window manager: focus, the active window
xcompmgr &                                             # a compositor: real transparency
```

Check it with `morse doctor` (or `npm run doctor`): on Linux it lists the
screen, xdotool, app controls (pyatspi), the accessibility bus and whether
accessibility is on, and screenshots, each with what to install when it is
missing. It only reads; it never turns accessibility on for you.

Chromium-based apps (Chromium, Chrome, Electron apps) publish their whole UI
when accessibility is on; started by hand, give them
`--force-renderer-accessibility` too. As root, Chromium also needs
`--no-sandbox`. Playwright's Chromium is at
`$PLAYWRIGHT_BROWSERS_PATH/chromium-*/chrome-linux64/chrome`.

Then, in that shell:

```bash
node --test tests/adapters/ui-live.test.js   # Chromium, galculator, mousepad, for real
(cd app && npm run build:ui)                 # once, if app/ui is out of date
node app/parts-demo.mjs                      # daemon + shell + Chromium: a drawn button opens a tab
npm test                                     # everything, the live ui tests included
```

`ui-live.test.js` reads Chromium's toolbar and tab strip, presses New Tab and a
page button, types into a field, sends ctrl+w, checks a password field's value
never appears in the tree and that setValue and type refuse it, clicks an
overlay part whose button opens a tab, and captures the window; it presses a
GTK calculator's buttons and reads its display; and it fills, types into,
reverts and opens a menu in a GTK text editor. `parts-demo.mjs` is described
in `app/README.md` ("Parts over an app").

What isn't covered here: Wayland-only sessions (other apps' windows are
hidden there; Morse says so). The macOS and Windows paths run for real on
their own CI runners (next section).

## macOS and Windows

`tests/platform/macos.test.js` and `tests/platform/windows.test.js` run only
on their own OS (they skip elsewhere, so `npm test` stays the same command
everywhere). The Platforms workflow runs `npm test` on `macos-latest` and
`windows-latest`. What they drive, with apps that ship with the OS:

| | macOS (GitHub's macOS 26 arm64 runner) | Windows (Windows Server 2025 runner) |
|---|---|---|
| targets | classify TextEdit, Calculator, Safari (bundle, codesign facts, SIP status); a running Calculator through fromPid / list / find; a program compiled here, plain and with the hardened runtime | classify Notepad (signed PE), MSBuild (.NET), csc (native); Notepad and a WinForms program compiled with csc through fromPid / list; frontmost |
| ui | TextEdit through System Events (JXA): tree, setValue, type, key (cmd+a), bounds | Notepad: tree, setValue, type, key (ctrl+a, Escape), a menu opened (checked with FindWindow), bounds, capture; WinForms: fill a box, press a button, read the label |
| service | the unix socket (0600 in a 0700 folder), one daemon per home; the LaunchAgent plist (plutil) | the named pipe (one per Morse home), one daemon per home |
| web | Playwright's Chromium (Chrome for Testing.app) from its pid alone | Microsoft Edge from its pid alone |
| native | Frida attach to a running program compiled here | not run (the test programs are built with cc, as on Unix) |

What the runners don't allow, so those tests skip with the reason:

- macOS: Frida can't instrument any process as the runner user (spawn and
  attach both time out). Morse doesn't escalate. On a Mac where Frida works,
  the same test proves attach, replace and revert.
- GitHub's macOS runners run with SIP off. Morse reads that (`signing.sipEnabled`)
  and still leaves system apps alone.
- System Events works on the runners (the image allows Accessibility for the
  runner's tools). On a person's Mac, Morse needs the Accessibility permission
  for System Events / osascript; nothing here grants it.

Windows notes that shaped the code:

- On Windows Server 2025 / Windows 11 24H2 the managed UI Automation client
  can fail to load its Win32 proxies (classic controls read as bare panes).
  `src/adapters/ui/win-uia.js` falls back to MSAA (IAccessible) for those, and
  presses a Win32 control through MSAA when its UIA pattern refuses.
- The runner's Docker daemon runs Windows containers, so the Morse Backend runs
  as a process there (the backend image is a Linux image).
- Chromium's network-service sandbox fails on the runner; the tests that start
  their own Chromium pass `--disable-features=NetworkServiceSandbox` there.
