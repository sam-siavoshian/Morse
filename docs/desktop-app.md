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

## The Morse window

Click the menu bar or tray icon to open it. It has three pages:

| Welcome | The Morse Backend | Settings |
|---|---|---|
| ![The first-run page](screenshots/v2/window-welcome-light.png) | ![The Morse Backend page](screenshots/v2/window-backend-light.png) | ![Settings](screenshots/v2/window-settings-light.png) |

- **Welcome:** shown the first time.
- **The Morse Backend:** every feature it runs, and the data each one keeps.
  See [The Morse Backend](morse-backend.md).
- **Settings:** which AI tool and model to use, where the Morse Backend runs,
  speech to text, starting Morse when you sign in, and less motion.

Settings are kept in `~/.morse/settings.json`. The `morse` command uses the
same ones.

## Safety

- The Morse window only shows Morse's own pages. It loads nothing from the
  internet.
- Morse never edits an app's files.
- What Morse sends, and when: see [Privacy](privacy.md).
