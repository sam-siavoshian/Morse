# The native host

Morse's desktop app used to be an Electron app (~240 MB a download). It is now
a small native host (Tauri v2, Rust, the system's own web view) plus Node,
which the host downloads once, on first launch, and checks against a SHA-256
it carries. The download a person gets is under 10 MB on macOS and Windows.

## Processes

```
Morse (Rust, app/host/)                 the binary the person runs
  ├─ web views: overlay, Morse window (settings), parts windows
  ├─ tray, global shortcut, notifications, clipboard, login item, updates
  └─ spawns ──> node app/main.js        "the shell": the same main.js as before,
                  (stdin/stdout: JSON lines,     importing app/host/electron.js
                   the host protocol below)      instead of "electron"
                    └─ spawns ──> node src/service/index.js   the service (unchanged)
```

- The host owns only what needs the OS. Every decision (what to show, what the
  service is asked, which page may send what) stays in the shell's JS, where
  tests/app/* already test it.
- `process.execPath` in the shell and the service is now a real Node, so
  `ELECTRON_RUN_AS_NODE` is gone. Every place that starts Node goes through
  `src/shared/spawn-node.js`, which on a Mac inside the app starts it through
  the host's launcher (below, "Starting Node on a Mac") and everywhere else
  runs `process.execPath` as before.
- The shell's environment is a short list, not the host's (`shell_env` in
  `app/host/src/shell.rs`). Node and OpenSSL read variables that change what
  they load and whom they trust (`NODE_OPTIONS`, `NODE_EXTRA_CA_CERTS`,
  `NODE_TLS_REJECT_UNAUTHORIZED`, `NODE_PATH`, `NODE_COMPILE_CACHE`,
  `SSL_CERT_*`, `OPENSSL_*`...), and any program can set those for every app
  with `launchctl setenv`. What gets through:
  - everywhere: `HOME`, `USER`, `LOGNAME`, `PATH`, `TMPDIR`, `LANG`, `LC_*`,
    `SHELL`, `TERM`, `TZ`; the proxy (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`,
    lower case too, and `NODE_USE_ENV_PROXY`, which the host sets to 1 when a
    proxy is set, so Node's `fetch` uses it); where REA's engines are
    (`GHIDRA_INSTALL_DIR`, `GHIDRA_MAXMEM`, `HOPPER_LAUNCHER_PATH`,
    `JAVA_HOME`, `REA_*`: REA runs without Morse's permissions);
  - Linux: `XDG_*`, `DISPLAY`, `WAYLAND_DISPLAY`, `XAUTHORITY`,
    `DBUS_SESSION_BUS_ADDRESS`, `APPIMAGE`, `APPDIR` (updates need the last two);
  - Windows (names in any case): `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`,
    `SystemRoot`, `SystemDrive`, `ComSpec`, `PATHEXT`, `TEMP`, `TMP`,
    `ProgramData`, `ProgramFiles*`, `CommonProgramFiles*`, `windir`, and the
    plain facts about the computer and person (`USERNAME`, `USERDOMAIN`,
    `COMPUTERNAME`, `HOMEDRIVE`, `HOMEPATH`, `PROCESSOR_ARCHITECTURE`,
    `NUMBER_OF_PROCESSORS`, `OS`, `PUBLIC`, `ALLUSERSPROFILE`, `PSModulePath`);
  - Morse's own settings: `MORSE_HOME`, `MORSE_DEBUG`, `MORSE_TELEMETRY`,
    `DO_NOT_TRACK`, `MORSE_DECOMPILE_MAX_MB`, `MORSE_TRANSCRIBE_PROVIDER`,
    `MORSE_OPENAI_API_KEY`, `MORSE_OPENAI_BASE_URL`,
    `MORSE_OPENAI_TRANSCRIBE_MODEL`, `MORSE_WHISPER_MODEL`. A development
    build passes every other `MORSE_*` too (`MORSE_BACKEND_IMAGE`, `MORSE_UPDATE_URL`, `MORSE_FAKE`, `MORSE_CLOUD_URL`, `MORSE_PYTHON`,
    `MORSE_WHISPER_BIN`, `MORSE_NODE`, `MORSE_DATA_DIR`...) and
    `SUPABASE_URL` / `SUPABASE_ANON_KEY`; a release build none of them: they
    point Morse at other servers or programs, or exist for tests.
  - The host adds `MORSE_HOST_PID` and, on a Mac, `MORSE_NODE_LAUNCHER`.
    Neither is ever taken from the host's own environment.
- The shell's stdin/stdout belong to the protocol. Its logs go to stderr, which
  the host passes to its own log.
- In a development build, `MORSE_SHELL` names the script the host runs in
  place of app/main.js (`app/shots.js`, the screenshot harness, with
  `MORSE_SHOTS=1`; `app/host/dev/stub-shell.mjs`, a stand-in for trying the
  host by hand). `MORSE_NODE` names a Node to use instead of downloading one,
  and `MORSE_DATA_DIR` moves `<data>` (below; userData is `<data>/userData`)
  so a test run leaves the real one alone. A release build reads none of them.
- One Morse at a time. On Windows, Tauri's single-instance plugin. On macOS and
  Linux, a lock on `<data>/instance.lock` and a socket only the user can open
  (`<data>/instance.sock`, 0600, in the 0700 `<data>`): a second Morse sends
  its argv there (at most 64 KB) and exits, and the first gets
  `app.second-instance`. On Linux, the Electron AppImage updater's
  `APPIMAGE_EXIT_AFTER_INSTALL=true` makes the host exit at once, and with
  `APPIMAGE_SILENT_INSTALL=true` it waits up to a minute for the old Morse to
  let go of the lock instead of handing over (main.js did both).
- SIGTERM, SIGINT and SIGHUP (macOS, Linux) quit as the dock's Quit does:
  `app.before-quit` first.
- If the shell exits without being asked to, the host starts it again (backoff
  200 ms doubling to 5 s; after 5 crashes in 60 s it shows a native error and
  quits). When the host quits it sends `app.before-quit`, gives the shell up to
  10 s to finish `quit()`, then ends it.

## Node on first launch (app/host/runtime.json)

```json
{ "version": "24.24.0",
  "files": { "darwin-arm64": { "url": "https://nodejs.org/dist/v24.24.0/node-v24.24.0-darwin-arm64.tar.xz", "sha256": "…" }, … } }
```

- Generated by `app/scripts/node-pins.mjs` from nodejs.org's `SHASUMS256.txt`
  (checked against its signature where tooling allows), compiled into the host
  (`include_str!`). Keys: darwin-arm64, darwin-x64, win32-x64, linux-x64.
- Installed to `<data>/runtime/node-v<version>/` where `<data>` is
  `~/Library/Application Support/Morse` (macOS),
  `%LOCALAPPDATA%\app.morse.desktop` (Windows; `%LOCALAPPDATA%\Morse` is
  where the installer puts Morse itself), `$XDG_DATA_HOME/morse` or `~/.local/share/morse` (Linux).
- Steps: download to a temp file in `<data>/runtime/` (resumable, HTTPS only,
  redirects only to https), SHA-256 the whole archive, refuse on mismatch,
  extract to a temp dir, keep `bin/node` (`node.exe`) and npm (`lib/node_modules/npm`
  and the `npm`/`npx` launchers: the on-demand installs and REA's npx fallback
  use them), rename into place atomically, write `<dir>/.ok` with the hash last.
  A dir without a matching `.ok` is not trusted and is redone.
- While it downloads, the host shows a small window of its own (bundled page,
  no network, the kit's tokens) with progress and, on failure, the reason and a
  Try again button. Offline: says so, retries when asked. The page asks the
  host for the state (`setup_state`) every 250 ms and `setup_retry` tries
  again; those two commands are all that window can reach. Closing it before
  Node is in place quits Morse.
- Old runtime dirs (another version) are removed after the new one is in place.
- On a Mac, runtime.json also has `team` (the Node.js Foundation's Developer
  ID team, `HX7739G8FX`) and, for each darwin archive, the `cdhash` of its
  `bin/node`. `node-pins.mjs` downloads each Mac archive, checks it against
  its SHA-256, reads the cdhash from the binary, and checks both against what
  `codesign` reports where it can. The host refuses a runtime.json whose Mac
  entries lack them.

## Starting Node on a Mac

`<data>/runtime` is this user's to change, and on a Mac whatever Node runs is
counted as Morse's for macOS's permissions (Accessibility, Screen Recording,
Apple Events, the microphone): Node's children are Morse's in macOS's eyes. A
program that swapped `bin/node` (or added code to the folder) would get those
permissions without asking. The Electron build ran Node from inside the app,
which macOS protects; the host keeps that protection by checking Node every
time it starts it, not once at install (`app/host/src/launch.rs`):

- The host starts the shell itself. Every other Node (the service, the
  backend, npm, REA) starts through the host binary as a launcher:
  `<host> --morse-node-launch [--disclaim] -- <node's arguments>`. The host
  binary sits inside Morse.app, which macOS protects. The host hands its path
  to the shell as `MORSE_NODE_LAUNCHER`; the service and the backend inherit
  it, and `src/shared/spawn-node.js` uses it. The launcher takes no path from
  its caller: it runs the pinned install (or, in a development build,
  `MORSE_NODE`), and only when its `.ok` is there.
- It starts Node with `posix_spawn` and `POSIX_SPAWN_START_SUSPENDED`, so none
  of its code runs yet, checks the running process with
  `SecCodeCopyGuestWithAttributes` (by pid: our own child, not yet waited
  for, so the pid can't be another's) and `SecCodeCheckValidity` against
  `anchor apple generic and certificate leaf[subject.OU] = "<team>" and cdhash H"<cdhash>"`,
  and then resumes it (`SIGCONT`). Anything else is killed (`SIGKILL`) before
  it ran a single instruction, and the launcher exits 126 with a plain
  message. The check reads what the kernel loaded, so swapping the file back
  after the start doesn't help.
- The launcher passes on `SIGTERM`, `SIGINT`, `SIGHUP`, `SIGQUIT`, `SIGUSR1`,
  `SIGUSR2`, `SIGWINCH` and `SIGALRM`, and exits with the child's code (or by
  its signal). The child starts with no signal blocked and every one at its
  default, as libuv starts a child.
- `--disclaim` (`responsibility_spawnattrs_setdisclaim`, looked up at run
  time): the child is responsible for itself, so it doesn't get Morse's
  permissions. npm, npx and REA run this way. If this macOS lacks the
  function, a disclaimed start fails rather than run with Morse's permissions.
- If the shell's own Node fails the check, the host deletes the install's
  `.ok`, says "Morse's copy of Node.js was changed after it was installed, so
  Morse didn't run it. Open Morse again to download a fresh copy." and quits;
  the next start downloads it again.
- A launcher killed with `SIGKILL` can't pass that on: its Node carries on.
  The backend manager kills the server's own pid (the one it announced) too
  when it has to.
- Windows and Linux have no such line between one user's programs, so there
  the SHA-256 at install is the check and the launcher isn't used
  (`MORSE_NODE_LAUNCHER` is never set there, and `spawn-node.js` ignores it off
  a Mac).

## Pages and the `window.morse` bridge

- Pages are served from the app's resources by the host through a custom
  scheme with the same allowlist and CSP as `app/shell.js` `fileFor`/`CSP`
  (overlay, settings, parts: html/css/js, and /tokens.css). Nothing else.
- The shell names a page, not a URL: `win.create { page: "overlay"|"settings"|"parts", query? }`.
  The host loads `morse-app://localhost/<page>.html` (WebView2:
  `http://morse-app.localhost/<page>.html`). WebKit treats it as a secure
  context (`isSecureContext` is true, so `navigator.clipboard` works).
- `app/host/inject.js` (run in every Morse page before its scripts, main frame
  only) defines `window.morse` with exactly preload.cjs's API: `platform`,
  `on(channel, fn)`, `send(channel, payload)`, `invoke(channel, payload)`, and
  the same three allowlists (FROM_MAIN, TO_MAIN, INVOKE). It talks to the host
  through one Tauri command, `morse_ipc { channel, payload, invoke }`, and
  hears the shell on a Tauri channel it hands the host (below). preload.cjs is
  removed.
- The host forwards a page's message to the shell as `ipc` with the window's
  id; the window id comes from the host (the web view that called), never from
  the page. The shell's `fromOverlay`/`fromSettings`/`isPartsWindow` checks
  keep working unchanged on it.
- `morse_ipc` with `invoke: false` resolves `null` once forwarded; with
  `invoke: true` it resolves with `value` when the shell's `ipc.reply` says
  `ok`, and rejects with the `error` string otherwise. A `payload` over 1 MiB
  (serialized) is refused there and then ("too large"); the shell refuses it
  again. A window may have 64 invokes waiting at once; the 65th is refused
  ("Morse is busy. Try again.").
- The host's queue to the shell's stdin holds at most 4096 lines and, for
  what pages send, 64 MiB: past that, a page's message is dropped (the host
  logs it), so a page that floods can't grow the host's memory.
- `win.send` reaches only that window's page: inject.js makes a Tauri channel
  (`__TAURI_INTERNALS__.transformCallback`) and hands it to the host with its
  first `morse_ipc` (`channel: "bridge:ready"`, `events: "__CHANNEL__:<id>"`).
  The host keeps it per window and sends `{ channel, payload }` on it. A
  channel answers only the web view that made it (Tauri runs its callback in
  that web view, and a big message's fetch is keyed to it too), so no page
  hears another window's messages. Tauri's events weren't safe for this: an
  event sent to one window reaches every listener for "any" window, in any
  page. Pages can't listen for events at all now. Tauri numbers channel
  messages; inject.js hands them on in that order. A page that reloads loses
  its channel and gives a new one.
- The host keeps `bridge:ready` to itself, and sends a window's
  `did-finish-load` (and `ready-to-show`) only when the page has loaded and
  its bridge is ready, so nothing the shell sends on load is lost.
- `platform`: inject.js holds the token `"__MORSE_PLATFORM__"` (with its
  quotes); the host replaces it with the JSON string `"darwin"`, `"win32"` or
  `"linux"` before injecting. If the token is left, inject.js reads the web
  view's user agent.
- If a page never says `bridge:ready` (its script failed), the host sends its
  `did-finish-load` and `ready-to-show` 5 s after it loaded anyway, so the
  shell isn't left waiting.
- On a Mac the host holds each window's NSWindow from when it's made until
  Tauri has handled its `Destroyed` event (`platform::keep_window`). tao names
  a window by its NSWindow's address. A window freed before its `Destroyed`
  was handled could pass that address to the next window made, and the old
  `Destroyed` then closed the new window before its page loaded.
  `tests/integration/window-reuse.test.js` closes a window and makes the next
  one at once, 20 times.
- Tauri capabilities (`app/host/capabilities/`): Morse's pages (`m-*`
  windows, local URLs only) get `allow-morse-ipc` and nothing else; the
  first-run window gets `allow-setup-state` and `allow-setup-retry`. No core
  command or plugin is reachable from a page. Navigation, new windows,
  downloads and permission prompts are all refused (as main.js does today).
- A sandboxed iframe in a page can't reach the host: it has no
  `__TAURI_INTERNALS__` (Tauri's scripts and inject.js run in the main frame
  only), and a hand-made IPC message from it lacks the per-launch invoke key,
  so Tauri drops it. An `about:srcdoc` frame is dropped a second time: its URL
  isn't a local one the capability allows. Checked on macOS with a forged
  message that carried the real key: nothing reached the shell, while the same
  message from the main frame did.
- Code a change added runs in `frame.html` (the Morse window's added pages,
  interactive overlay parts), framed with `sandbox="allow-scripts"` and served
  with its own CSP (`FRAME_CSP`: `sandbox allow-scripts`, `connect-src 'none'`,
  `'unsafe-eval'` for the code, which arrives as a message). Its URL is under
  `morse-app://localhost`, which Tauri counts as local, so for it the invoke
  key is the one barrier at the host: the key lives only in the main frame's
  scripts, and the frame is an opaque origin of its own that can't read them.
  Its only way out is `postMessage` to the page that framed it, which sends
  each call on through its own bridge (`parts:bridge`, `self:bridge`), where
  the shell and the service decide what is allowed. Only the Morse window and
  the parts page may frame it (`CSP_FRAMING`: `frame-src 'self'`; the bar's CSP
  frames nothing), and only they may navigate a frame to it
  (`scheme::navigation_allowed`).

## The host protocol (shell <-> host, one JSON object per line)

Shell -> host request: `{ "id": 7, "m": "win.setBounds", "p": { … } }`
Host -> shell reply: `{ "id": 7, "r": <result> }` or `{ "id": 7, "e": "message" }`
Host -> shell event: `{ "ev": "win.event", "p": { … } }`

Coordinates are in DIPs (logical points), as Electron's were.

The host handles requests in the order it reads them (a window's `win.create`
before anything else on it); only `update.*` and `win.capture` may answer
later. The shell (`app/host/electron.js`) keeps its logs off stdout: anything
written there that isn't a request goes to stderr instead.

| Method | Params | Result |
|---|---|---|
| `host.hello` | `{}` | `{ version, platform, arch, isPackaged, resourcesPath, userData, pid, argv, openedAtLogin, restartMark? }` (`argv`: the host's own; `restartMark`: ms since the epoch, set only when the host itself started again after installing an update) |
| `win.create` | `{ id, page, query?, width, height, x?, y?, show, frame, transparent, backgroundColor, resizable, focusable, skipTaskbar, alwaysOnTop: "screen-saver"\|"floating"\|false, allWorkspaces, acceptFirstMouse, title?, theme?: "light"\|"dark", minWidth?, minHeight?, reportBounds? }` (minWidth with minHeight: the smallest the person can resize it to; reportBounds: send a `bounds` win.event when the person moves or resizes it) (`url` instead of `page`: an https page with no bridge, screenshot harness only, same guard as `win.eval`) | `null` |
| `win.setBounds` / `win.getBounds` | `{ id, x, y, width, height }` / `{ id }` | `null` / `{ x, y, width, height }` |
| `win.show` `win.showInactive` `win.hide` `win.focus` `win.blur` `win.destroy` | `{ id }` | `null` |
| `win.state` | `{ id }` | `{ visible, focused, destroyed }` |
| `win.setIgnoreMouseEvents` | `{ id, ignore, forward }` | `null` |
| `win.setFocusable` | `{ id, focusable }` | `null` |
| `win.setShape` | `{ id, rects: [{x,y,width,height}] }` | `null` (no-op on macOS) |
| `win.send` | `{ id, channel, payload }` | `null` (to the page's `window.morse.on`) |
| `win.eval` | `{ id, js }` | result (screenshot harness only; refused unless the host runs with `MORSE_SHOTS=1` in a dev build) |
| `win.capture` | `{ id }` | PNG as base64 (screenshot harness only, same guard) |
| `win.input` | `{ id, type: "key", key }` | `null` (screenshot harness only, same guard) |
| `ipc.reply` | `{ reqId, ok, value?, error? }` | `null` |
| `screen.cursor` | `{}` | `{ x, y }` |
| `screen.displays` | `{}` | `[{ id, bounds, workArea, scaleFactor, primary, pixelBounds? }]` (`pixelBounds`, Windows only: the display in physical pixels, the OS's own units; the shell converts Windows window bounds to DIPs from it, as Electron's `screenToDipRect` did. macOS and Linux give window bounds in DIPs already, so it's left out there) |
| `tray.create` | `{ rgba: base64, width, height, template, tooltip }` | `null` |
| `tray.setMenu` | `{ items }`: `{ id?, label, enabled?, type?: "normal"\|"checkbox"\|"separator", checked?, accelerator?, submenu? }` | `null` |
| `tray.popUp` | `{}` | `null` (opens the tray menu under the icon; Linux can't, and the menu opens from the icon there) |
| `shortcut.register` / `shortcut.unregister` / `shortcut.unregisterAll` | `{ accelerator }` | `true\|false` / `null` / `null` |
| `clipboard.writeText` | `{ text }` | `null` |
| `notify.show` | `{ id, title, body, silent }` | `null` |
| `app.fileIcon` | `{ path, size }` (`size` in px, 32) | `"data:image/png;base64,…"` or `null` (Windows: a path on a local drive only, `C:\…`; never a network, `\\?\` or `\\.\` path, an alternate data stream or a DOS device name) |
| `app.setLoginItem` / `app.getLoginItem` | `{ openAtLogin, args }` / `{}` | `null` / `{ openAtLogin, wasOpenedAtLogin }` |
| `app.openExternal` | `{ url }` | `null` (https only, checked again here) |
| `app.pids` | `{}` | `[pid…]` (the host, its web view processes it can name) |
| `perm.accessibility` | `{ ask? }` | `{ trusted }`: may Morse use other apps' controls (macOS's Accessibility; `true` elsewhere). With `ask`, when not: Morse is added to that list in System Settings and the list opens |
| `app.frontmost` | `{ besideMorse?, activate? }` | `{ pid, name?, path? }` of the app in front, or `null` (Linux, or none). `besideMorse` (macOS): when Morse itself is in front (a click on its Dock icon), the app whose window is in front of all but Morse's (from the window list), made the active app again with `activate`. macOS: `NSWorkspace.frontmostApplication`; Windows: the foreground window's process. Microseconds, where the service's own lookup runs `osascript` or PowerShell, so the shell draws the bar at the shortcut and opens the session behind it |
| `app.activate` | `{ pid }` | `{ activated }`: that app made the active one, its windows in front ("Show me" takes the person to it). macOS: `NSRunningApplication.activate`; `false` elsewhere, and for a pid with no app. Never Morse's own pid |
| `app.quit` | `{}` | the host exits after replying |
| `update.check` | `{ url? }` | `{ available, version? }` (`url`: a development build only; a release build checks the feed it was built with) |
| `update.download` | `{}` | `null` (progress as events) |
| `update.install` | `{ restart, background? }` | `null`, sent before the host quits to install (and, if asked, start the new Morse; `background`: on macOS opened with `open -g`, behind the app in front); an error if it can't |

Events (host -> shell):

| Event | Payload |
|---|---|
| `ipc` | `{ win, channel, payload, reqId? }` (`reqId` set: an invoke; answer with `ipc.reply`) |
| `win.event` | `{ win, type: "did-finish-load"\|"ready-to-show"\|"focus"\|"blur"\|"closed"\|"bounds" }` (`bounds`: moved or resized, only for a window made with reportBounds; many during a drag, so the shell's electron.js waits for them to stop, asks `win.getBounds` once and emits `moved`) |
| `tray.click` | `{}` (the tray icon itself) |
| `tray.item` | `{ id }` (a menu item) |
| `shortcut` | `{ accelerator }` |
| `notify.click` | `{ id }` (where the OS reports it) |
| `app.second-instance` | `{ argv }` |
| `app.activate` | `{}` |
| `app.before-quit` | `{}` (the OS is logging out, or the dock's Quit) |
| `update.progress` | `{ percent }` |
| `update.error` | `{ message }` |

## Click-through that still sees the pointer

Electron's `setIgnoreMouseEvents(true, { forward: true })` passed clicks to the
app below while still sending the page mouse moves, which the overlay's
`useClickThrough` uses to turn input on as the pointer enters the card. The host
does the same: while a window ignores the mouse with `forward` and is shown (or
the pointer was last inside it), it reads the OS pointer every 16 ms. When the
pointer moves inside the window it dispatches a `mousemove` (and
`mouseover`/`mouseout` on change) at that spot into the page, and a `mouseout`
with no `relatedTarget` once when the pointer leaves the window. A pointer that
rests is told nothing more: the page checks its last spot again itself when
its own layout changes under it. A hidden window isn't read at all.
Mouse events only, no pointer events, as Electron's. These are untrusted
events, so the page finds its target with `elementFromPoint`. A window that
stops ignoring the mouse gets no `mouseout`: the pointer is still over it, and
real events take over.

On macOS, WKWebView follows the pointer only while its window is the key
window; Chromium does always. The overlay is shown without becoming key, so
the host adds a second, always-active tracking area to every web view that
passes moves on while its window isn't key. Without it, the overlay would see
the pointer enter its panel and never leave, and go on taking every click.

## Overlay window behaviour (must match Electron's)

- macOS: Morse is a regular app, in the Dock and Cmd-Tab. macOS puts a
  regular app's windows over another app's fullscreen Space only when they
  are non-activating panels, so each `allWorkspaces` window (the overlay, the
  parts windows) is one from its start: its class becomes an NSPanel subclass
  (`MorsePanel`) before the window is initialised (a hook on NSWindow's init),
  and never changes again. AppKit and WebKit watch a window from its init on,
  and a class changed under them throws when they stop: up to 2.1.17 that
  could end Morse as it closed its windows, on the way into an update. Then
  the non-activating style is added and the WindowServer told
  (`_setPreventsActivation:`), and it doesn't hide when Morse isn't the active
  app. Window level NSScreenSaverWindowLevel for "screen-saver",
  NSFloatingWindowLevel for "floating"; collection behaviour canJoinAllSpaces |
  fullScreenAuxiliary | ignoresCycle for `allWorkspaces`; `showInactive`
  orders front without activating Morse; `focus` makes a panel key without
  activating Morse (the app in front stays in front, on its fullscreen Space
  too), and any other window key with Morse activated. Every web view has
  `drawsBackground` off (the page or the window's `backgroundColor` paints)
  and `tabFocusesLinks` on (Tab reaches buttons and links).
- Windows: topmost; `setShape` is `SetWindowRgn`; DIP conversions are
  per-monitor DPI aware.
- Linux (X11): `setShape` is the GTK input shape; click-through is not used
  (as today).

## Updates

- Morse checks `latest.json` (Tauri's updater format, signed with minisign) on
  its GitHub release feed. The public key is in the host; the private key is a
  release secret (`TAURI_SIGNING_PRIVATE_KEY`), never in the repository.
  `requireSignedVersion` is on: a signature counts only for the version it
  names, so an old, genuine build can't be served as a new one.
- macOS installs as app/mac-updater.js did: the new Morse.app is unpacked,
  copied next to the running one, cleared of quarantine and checked with
  `codesign --verify --deep --strict` against the running copy's designated
  requirement (skipped while Morse is ad-hoc signed), then swapped in, with the
  old one put back if the swap fails. A copy that is translocated, on a
  mounted disk image or in a folder Morse can't write installs to
  `~/Applications/Morse.app` instead. The signature is checked once more right
  after the download.
- Windows runs the NSIS installer (`/UPDATE`); Linux replaces the AppImage.
- The shell's `app/updater.js` state machine drives it; `app/host/electron.js`
  gives it an `autoUpdater` with electron-updater's events over `update.*`.
- Once an update is downloaded, Morse restarts into it by itself as soon as
  it's free (no overlay open; no session running, waiting on a question or
  permission, or holding a change to keep; the Morse window not in front), with `update.install { restart: true, background: true }`. It leaves
  itself `update-restart.json` in its profile first (`app/shell.js`
  restartNote): the new Morse puts the Morse window back if it was open, shows
  a quiet "Morse updated" notice, and, if the version didn't change (the
  install failed and the host started the shell again), leaves that update for
  quit or Restart to update instead of trying again by itself.
- Moving existing Electron installs over: release 2.0.9 also publishes
  `latest-mac.yml`, `latest.yml` and `latest-linux.yml` that point the Electron
  builds' updaters at the new packages (see docs/dev/releasing.md).

## Not shipped any more, fetched when needed

- frida (the native adapter): installed into `<MORSE_HOME>/modules/` with the
  runtime's npm from a pinned lockfile (`app/ondemand/`) the first time a
  native adapter needs it.
- rea-agents: `src/rea/provision.js` runs it through the runtime's `npx`, pinned.
