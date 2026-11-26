# The desktop app

Morse's desktop shell is a small tray app (Electron, in `app/`). It gives you
the global hotkey and the overlay with no terminal. It is a thin client of the
Morse service — the same service the `morse` command talks to, with the same
folder (`~/.morse`), the same agent and the same mods.

The shell owns only three things: the tray icon, the global hotkey, and the
overlay window.

## Run it

From a checkout:

```bash
npm run desktop               # node app/main.js
```

The shell starts (or connects to) the background service, registers the global
hotkey, and pre-creates the overlay window hidden so it paints in well under
100 ms when you press the shortcut.

## The overlay

Press the shortcut — **⌥Space** on macOS, **Ctrl+Shift+Space** elsewhere — over
any app. The overlay is Morse's own window: frameless, transparent,
always-on-top, and click-through except over the bar itself. It appears over
the frontmost app, shows the app's name, and is where you describe a feature
and watch it being built.

![The overlay bar](screenshots/v2/overlay-bar-light.png)
![The overlay working on a request](screenshots/v2/overlay-working-light.png)

While the agent works, the overlay shows its progress, asks a question when it
needs one, asks permission before a sensitive step, and shows the preview to
keep or undo.

| | |
|---|---|
| ![A question from the agent](screenshots/v2/overlay-question-light.png) | ![A permission prompt](screenshots/v2/overlay-permission-feature-light.png) |
| ![A live preview](screenshots/v2/overlay-preview-light.png) | ![An error](screenshots/v2/overlay-error-light.png) |

The overlay follows your system's light and dark setting.

The Morse window has three pages: a first-run page, your Morse Backend (every
feature it hosts, its state, the data it keeps, the hosts and keys it uses),
and Settings.

| | | |
|---|---|---|
| ![First run](screenshots/v2/window-welcome-light.png) | ![The Morse Backend](screenshots/v2/window-backend-light.png) | ![Settings](screenshots/v2/window-settings-light.png) |

![The overlay in dark mode](screenshots/v2/overlay-bar-dark.png)

## Settings

The shell has a small settings window for the hotkey, the agent and model,
backend mode, transcription, start-at-login and reduced motion. These are the
service's settings (`~/.morse/settings.json`); the `morse` command and the
shell share them.

## Safety

- The window only ever loads Morse's own pages, served from a private
  `morse-app://` scheme with a strict content-security-policy. It loads nothing
  from the internet and can't be navigated.
- Morse never changes an app's files or signatures.
- To see what Morse sends to your agent, and when, read [Privacy](privacy.md).
