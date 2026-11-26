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
the frontmost app, shows the app's name and what Morse can do with it, and is
where you type or say a request and watch the change preview.

![The overlay bar](screenshots/v2/01-bar.png)
![The overlay working on a request](screenshots/v2/02-working.png)

While the agent works, the overlay shows its progress, asks a question when it
needs one, asks permission before a sensitive step, and shows the preview to
keep or undo.

| | |
|---|---|
| ![A question from the agent](screenshots/v2/03-question.png) | ![A permission prompt](screenshots/v2/04-permission.png) |
| ![A live preview](screenshots/v2/05-preview.png) | ![An error](screenshots/v2/06-error.png) |

The overlay follows your system's light and dark setting.

![The overlay in light mode](screenshots/v2/08-bar-light.png)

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
