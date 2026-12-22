# The Morse app

The Morse app gives you the shortcut, the bar that opens over your apps, and
a window for settings. It puts an icon in your menu bar or tray: click it to
open the bar over the app you're in, like the shortcut. Right-click it for
Settings and Quit (on Linux, any click shows these, with Open Morse).

To open it, from the `morse` folder:

```bash
cd app
bun install                   # first time only
bun run start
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

Open it with the gear in the bar, or **Settings…** in the menu bar icon's
menu. It has these pages:

| Welcome | Features | Settings |
|---|---|---|
| ![The first-run page](screenshots/v2/window-welcome-light.png) | ![The Features page](screenshots/v2/window-backend-light.png) | ![Settings](screenshots/v2/window-settings-light.png) |

- **Welcome:** shown the first time.
- **Features:** the server, then your features in each app. Turn one off or
  on, or remove it. Each shows the data it keeps and the sites it reaches.
  See [The Morse server](morse-backend.md).
- **Keys:** your own keys for services like OpenAI, for features to use.
- **Account:** your Morse account and its credits.
- **Settings:** the shortcut (and whether another app took it), letting Morse
  use your apps, voice to text, starting Morse when you sign in, usage and
  crash reports (with recordings of Morse's own windows, the words hidden), and
  your changes to Morse. At the bottom: the version of
  Morse, and its update. Morse follows your computer's reduce motion setting.

## Changing Morse itself

Morse is always first in the list of apps the bar offers. Pick it, or press
the shortcut while the Morse window is in front, and ask for a change to Morse
the way you would for any app:

- **A new look** for the bar or the Morse window: colors, sizes, corners.
- **A button in the bar** that asks for something you ask for often, in
  whatever app the bar is over.
- **An item in the Morse window**, under "Added to Morse", that asks for
  something, or opens a page.
- **A page of your own** in the Morse window, listed under "Added to Morse",
  with its own data on your computer.

Morse never restyles the screens where you give an OK or sign in, or the Keys,
Account and Settings pages, and it never presses its own buttons. A page you add runs
closed off from the rest of Morse: it can't see your keys or your account,
and it reaches only its own feature on your computer.

To see Morse as it shipped, turn off **Changes to Morse** in Settings (the menu
bar icon's **Settings…** always gets you there). Turn it back on to get your
changes back.

## Updates

Morse checks for a new version now and then, and downloads it in the
background. When it's ready, Morse tells you once. It installs when you quit
Morse, or choose **Restart to update** in Settings. If Morse
is working on a feature, it waits until it's done.

![Settings with an update ready](screenshots/v2/window-settings-update-ready-light.png)

Settings are kept in `~/.morse/settings.json`. The `morse` command uses the
same ones.

What Morse sends, and when: see the [privacy policy](legal/privacy.md).
