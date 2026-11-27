# The Morse app

The Morse app gives you the shortcut, the bar that opens over your apps, and
a window for settings. It puts an icon in your menu bar or tray.

To open it, from the `morse` folder:

```bash
cd app
npm install                   # first time only
npm start
```

It starts Morse in the background if it isn't running yet.

## The bar

Press **⌥Space** on macOS, or **Ctrl+Shift+Space** on Windows and Linux. A bar
opens at the bottom of the app in front. Type the feature you want.

![The Morse bar over an app](screenshots/v2/overlay-bar-light.png)

While Morse works, the bar shows each step.

![Morse working on a feature](screenshots/v2/overlay-working-light.png)

It may stop to ask you something. Answer, or allow or deny the step.

| A question | Asking before a step |
|---|---|
| ![Morse asks a question](screenshots/v2/overlay-question-light.png) | ![Morse asks before a step](screenshots/v2/overlay-permission-feature-light.png) |

When it's done, try the feature in the app. Then choose **Keep**,
**Change** or **Undo**. If something goes wrong, the bar says what
happened and what to try.

| Ready to try | Something went wrong |
|---|---|
| ![The feature, ready to keep or undo](screenshots/v2/overlay-preview-light.png) | ![An error message](screenshots/v2/overlay-error-light.png) |

The bar follows your computer's light or dark mode.

## Buttons Morse adds to an app

A feature can add its own buttons and panels to an app. Morse draws them over
the app's window, and they move with it. Clicking one uses the app's own
controls. Here, a **New tab** button and a small panel added to a browser:

| Over the app | After a click: a new tab |
|---|---|
| ![A New tab button and a Tabs panel over a browser window](screenshots/v2/parts-chromium-light.png) | ![The browser with the new tab the button opened](screenshots/v2/parts-chromium-clicked-light.png) |

Everywhere else, your clicks go to the app as usual. On Linux, the buttons
hide while the app is behind another window. So far this has been tried on
Linux only, not yet on macOS or Windows.

## The Morse window

Click the menu bar or tray icon to open it. It has three pages:

| Welcome | Features | Settings |
|---|---|---|
| ![The first-run page](screenshots/v2/window-welcome-light.png) | ![The Features page](screenshots/v2/window-backend-light.png) | ![Settings](screenshots/v2/window-settings-light.png) |

- **Welcome:** shown the first time.
- **Features:** the server, every feature it runs, and the data each one keeps.
  See [The Morse server](morse-backend.md).
- **Settings:** which AI tool and model to use, how the server runs,
  voice to text, starting Morse when you sign in, and less motion. At the
  bottom: the version of Morse, and its update.

## Updates

Morse checks for a new version now and then, and downloads it in the
background. When it's ready, Morse tells you once. It installs when you quit
Morse, or choose **Restart to update** in Settings or the tray menu. If Morse
is working on a feature, it waits until it's done.

![Settings with an update ready](screenshots/v2/window-settings-update-ready-light.png)

Settings are kept in `~/.morse/settings.json`. The `morse` command uses the
same ones.

## Safety

- The Morse window only shows Morse's own pages. It loads nothing from the
  internet.
- Morse never edits an app's files.
- What Morse sends, and when: see the [privacy policy](legal/privacy.md).
