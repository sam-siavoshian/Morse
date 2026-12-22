# Ways into an app (the surface map)

Every app has more than one place a change can land. The dossier includes a
`surfaces` list (`dossier({ section: "surfaces" })`), split into **inside**
(after attach succeeds) and **outside** (doors the app already accepts without
entering its process).

Never stop before trying a write. If an inside attach fails (for example, macOS
rejects Frida on a hardened binary), move straight to the outside surfaces.

A surface is a place your code or your feature's actions go in. The app's own
settings, preferences, themes, extensions, flags and settings files are not
surfaces: a request is never delivered through them (the engineering skill,
§5). The outside surfaces below carry what your feature does; they are not a
way to switch what the app already offers.

## 1. System web views (`via: "webview"`)

For Tauri, WebView2, WKWebView, and WebKitGTK, write a normal `web` part with
`via: "webview"`:

```json
{ "kind": "web", "via": "webview", "css": "...", "js": "..." }
```

Morse runs the same kit (`morse.el`, `morse.css`, `morse.watch`, `morse.backend`,
`morse.cleanup`) through the view's own script API after native attach succeeds.

## 2. Runtime method hooks (`target.kind = "method"`)

Instead of raw addresses on managed or toolkit apps, target the runtime's own
method on a `native` part:

```json
{
  "kind": "native",
  "target": {
    "kind": "method",
    "runtime": "objc",
    "class": "NSApplication",
    "method": "- sendEvent:"
  },
  "action": { "kind": "observe", "onEnter": "emit({ seen: true });" }
}
```

Supported `runtime` values:
- `objc` / `swift`: ObjC class + selector (`- foo:` or `+ bar`).
- `jvm`: Java class (`com.example.App`) + method name (+ optional overload signature).
- `qt`: Qt class + slot/method name (resolved via QMetaObject / C++ symbol).
- `dart`: Flutter/Dart module (`libapp.so` / `App`) + `offset` (or symbol).
- `clr`: .NET 6-9 CoreCLR (`DOTNET_STARTUP_HOOKS` managed agent) and Mono/Unity class + method.

For stripped binaries, use `native_scan_value` to locate live memory values differentially and `native_synthesize_sig` to build update-resilient wildcard AOB signatures (Morse also synthesizes fallback AOB signatures automatically on `mod_save`).

## 3. Sound on the way out and virtual mic (`kind: "audio"`)

To change what an app plays to the speakers (gain, EQ, mute ranges, pitch) or
feed processed audio into a virtual microphone for a call app, use an `audio`
part:

```json
{
  "kind": "audio",
  "where": "auto",
  "device": "playback",
  "filter": { "gain": 0.5 }
}
```

- `where: "inside"` hooks the app's audio render callback when attach works.
- `where: "outside"` mutes the app's system audio tap (macOS 14.2+ CoreAudio
  process tap, Linux PipeWire/PulseAudio, Windows WASAPI) and plays back the
  filtered audio.
- `where: "auto"` tries inside when attached and uses the outside playback
  filter otherwise.
- `device: "mic"` publishes a virtual microphone input with locally processed
  audio that the person selects in their call app.

## 4. Outside surfaces (`kind: "os"` and `os_act`)

When the process lock holds, write through the surfaces the app already accepts:

- **Scripting (`surface: "scripting"`)**: run Apple Events (`osascript`, AppleScript
  or JXA) on macOS or COM automation on Windows for operations in the app's
  dictionary. Use `verb: "dictionary"` to read a macOS app's `.sdef`, or
  `verb: "run"` to send an event.
- **Document (`surface: "document"`)**: write or patch a file the app imports
  (such as `.fcpxml`, `.mid`, `.json`) with automatic backup for revert, and open
  or import it into the app (`verb: "import"` or `"write"`). Always attempt the
  import even if a library is already open.
- **Device (`surface: "device"`)**:
  - `verb: "midi-send"`: publish a virtual MIDI source (e.g. for Logic or
    Ableton) and send Note On/Off, CC, or timed note sequences. Set
    `persistent: true` on macOS to keep the virtual port open across sends.
  - `verb: "virtual-mic"`: publish a virtual microphone input device.
- **Unnamed controls (`ui_act` / `surface: "ui-action"`)**: target controls by
  `path`, by `identifier` (`AXIdentifier` / `AutomationId` from nibs), or by
  window-relative `position: { x, y }`. For an action your feature performs
  (press Export when its button is pressed), for making the app run code you
  are studying, and for testing; never to set the app's own settings.

## 5. Interactive web overlays (`kind: "ui"`, `overlay.mode = "web"`)

When an app is locked, native, or canvas-based and needs real controls (text
inputs, search bars, command palettes, tables, forms, charts), declare a web
overlay part:

```json
{
  "kind": "ui",
  "overlay": {
    "mode": "web",
    "title": "Quick Search",
    "anchor": "top-right",
    "width": 360,
    "height": 260,
    "interactive": true,
    "html": "...",
    "css": "...",
    "js": "..."
  }
}
```

Inside the overlay, `window.morse` exposes `morse.backend(feature)`,
`morse.ui.act(step)`, `morse.ui.tree()`, `morse.os.act(part)`,
`morse.audio(part)`, and `morse.emit(name, data)`. Each returns a promise that
rejects when the call fails: show the person that message, not a guess at the
cause. A script's text comes back as `output`:
`const { output } = await morse.os.act({ surface: "scripting", verb: "run", args: { script } })`.

## 6. Multi-app mods, OS substrates, vision, and backend capabilities

- **Multi-app & system mods**: set `targets: [{ key, id, name }, ...]` on a mod
  (with `part.targetKey` referencing each key), or `scope: "system"` for OS-wide
  mods, and wire events across apps with `routes: [{ from: "<targetKey>:<adapter>:<event>", to: "<targetKey>:<adapter>:<action>", key }]`.
- **60fps GPU pixel perception & OCR (`vision_inspect`)**:
  - For SIP-locked Apple apps, Canvas/WebGL/WASM apps (Figma, Photoshop, Blender,
    DAWs), cross-origin iframes, and 3D games, call `vision_inspect` to read raw
    GPU pixels via fast native OCR + AX fusion into clickable window coordinates,
    and pair it with an interactive `kind: "ui"` (`mode: "web"`) overlay or
    `kind: "video"` pixel/region watchers.
- **Network rules & real TLS MITM (`network_inspect`)**:
  - `kind: "web"` parts accept `network: [{ urlPattern, status?, headers?, body?, block? }]`
    on Chromium (CDP Fetch) and Firefox (WebDriver BiDi).
  - `kind: "network"` runs Morse's local HTTP/HTTPS TLS MITM proxy with cached
    per-host leaf certs, WebSocket frame interception, reversible OS proxy toggle,
    HTML CSS/JS injection (for Safari and native apps with no browser extensions),
    and strict raw pass-through for banking, payment, password manager, and auth hosts.
- **System & terminal substrates (`system_inspect`, `pty_inspect`)**:
  - `kind: "system"`: OS-wide hotkeys with native keycode mapping (`action: "hotkey"`),
    clipboard watch (`action: "clipboard"`), window move/resize/tile (`action: "window"`),
    and input synthesis (`action: "input"`).
  - `kind: "pty"`: real pseudoterminal stream rewrite and regex triggers on any
    shell or TUI, plus `pty_inspect` / open-terminal hooks for active `tmux`,
    `kitty`, and `iTerm2` sessions.
  - Reading the clipboard (`system_inspect` with `what: "clipboard"`) or another
    app's window (`vision_inspect` with `windowId`) shows the person a card first.
- **Video, virtual camera, and 3D games (`kind: "video"`, `kind: "gpu"`)**:
  - `kind: "video"`: 60fps GPU compositor SHM capture (`mode: "capture"`) or
    virtual camera output (`mode: "vcam"`).
  - `kind: "gpu"`: works out of the box on every 3D app and game — selects
    ban-safe `"compositor-capture"` (60fps GPU capture + topmost interactive
    overlay, zero process injection) on anti-cheat multiplayer titles like
    Fortnite/Valorant, and `"swapchain-layer"` (compiled Vulkan implicit layer,
    Metal `CAMetalLayer`, DXGI `Present`) on offline 3D apps. Hardware DRM/HDCP
    is never bypassed.
- **Streaming backend & local AI**:
  - In a `web` part, `morse.backend(id).ws(path)` opens a live two-way socket
    proxied through Morse without exposing tokens to the page.
  - In `feature.json` `permissions.capabilities`:
    - `"realtime"`: live two-way WebSocket at `/f/<id>/_morse/ws` and outbound `ctx.ws`
    - `"host_exec"`: run declared local commands via `ctx.exec(name, args, { cwd? })`. List each
      by its bare name in `permissions.commands` (`["ffmpeg"]`, never `"*"` or a path); Morse
      finds it on PATH. It runs in the feature's folder, or a `cwd` inside `permissions.paths`.
      It gets a plain environment: no keys, tokens or Morse settings.
    - `"packages"`: ship a `package.json` to install feature-local npm packages on deploy.
      Install scripts don't run, so use packages that work without a build step. List each
      dependency by registry version (`"zod": "^3.23.0"`): no git, URL, file or `npm:` alias
      dependencies, no lockfile, no overrides. Installing needs npm 12.1 or newer on the
      computer (older npm runs git dependencies' scripts); otherwise ship `node_modules`.
    - `"fs_local"`: read and write inside declared folders (`permissions.paths`) via `ctx.localFs`
    - `"daemon"`: keep declared local helpers warm via `ctx.daemon.ensure(name)`. Each entry
      of `daemons` (at most 8) names a bare `command` the person allows like any `host_exec`
      command, its `args`, and an optional loopback `healthUrl`.
    - `"local_ai"`: read `~/.morse/models` (`ctx.ai.models()`) and call the local AI server
      (`ctx.ai.chat`, `ctx.ai.embed`): the one in `MORSE_LOCAL_AI_URL`, Ollama's port by
      default, or `endpoint` set to one of the feature's own running daemons' address.
  - The person sees every site, command (daemons included), folder and package on the
    feature's card before it deploys, and the backend refuses anything they didn't allow.
    Folders are written plainly (`/Users/me/Movies`, no `..` or trailing `/`). A mod's
    preview can't add more: deploy the feature with `backend_deploy_feature` first.
  - A mod that also changes another running app (`targets` on `mod_preview`) asks the
    person about each other app first.

## 7. Host commands and files (`host_run`, `host_read`, `host_write`)

Use `host_run`, `host_read`, and `host_write` to run terminal commands or read
and write files outside your workspace when a task needs them. On autopilot
(Morse's default) they run at once and the person sees each one as a progress
line; with autopilot off the person OKs each command (every time) and each file
outside your workspace (once per session) first, and a "no" is final for that
thing. Either way, run only what the request needs and say why in your
progress line first. Keys and sign-ins (`~/.ssh`, `~/.aws`, keychains, ...)
and Morse's own folder are never read or written, and places that run
programs by themselves (shell startup files, login items and launch agents,
autostart, cron, git hooks and config) are never written; commands don't get
Morse's keys or tokens. A command that loads, installs or packs an extension of
an app, or writes an app's or the system's settings (`defaults write`,
`gsettings set`, `dconf write`, the registry), is refused, and so is a file
written where a program keeps its own settings and data: Morse builds the
request as code. `host_write` copies a file it changes to
`~/.morse/backups/` first (kept 30 days); its result's `backup.restore` is the
command that puts the file back. A command's long output comes back as its start
and its end. Keep feature folders in the session workspace with the
`workspace_*` tools.
