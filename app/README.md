# Morse desktop app

The Electron shell (`main.js`, `shell.js`, `preload.cjs`) and Morse's two
pages: the **overlay** that opens at the foot of whatever app is in front, and
the **Morse window** (the tray's Settings…: the Morse Backend and Morse's few
settings, with the first-run welcome).

```
app/
  main.js, shell.js, preload.cjs   the main process: windows, the shortcut, the tray, the IPC bridge
  renderer/                        the pages' source: React 19 + Tailwind 4 + Vite, built from the kit
  ui/                              the built pages (committed): exactly what shell.js serves
  shots.js                         screenshots of every state into docs/screenshots/v2/
```

## The design system

Every pixel of the pages comes from the owner's design system,
`@sam/design-system` (the Lanes kit: tokens, motion, components; React 19 +
Tailwind 4). Read its skill before changing a page:
`skills/sam-design-system/SKILL.md` in
[sam-siavoshian/sam-designsystem](https://github.com/sam-siavoshian/sam-designsystem).
No raw `<button>`/`<input>`, no hand-set colours, sizes, radii, shadows or
durations: a look the kit lacks is a new kit variant, not a class here.
`npm run check:ui` runs the kit's `sam-design-check` on `renderer/src` with no
baseline, and the type check.

### How Morse gets the kit

The kit is private and not on npm. `renderer/scripts/fetch-kit.mjs` fetches it
from GitHub **at one pinned commit** (`KIT_COMMIT`), sparse-checks out
`packages/design`, and packs it into `renderer/.kit/sam-design-system.tgz`;
`renderer/package.json` depends on that file, and `renderer/package-lock.json`
pins its integrity (the pack is byte-for-byte reproducible, so `npm ci` checks
it). `.kit/` and `node_modules/` are gitignored: nothing of the kit is
committed here.

Why this way: a fresh clone builds with one command and gets exactly the kit
the screenshots were taken with; moving to a newer kit is a one-line change
reviewed like any other; and the kit's source stays in its own repo, under its
own licence and notices, instead of a copy here drifting from it.

- You need read access to the kit's repo (it's private). Without it, point
  `SAM_DESIGN_SYSTEM_DIR` at a checkout you have:
  `SAM_DESIGN_SYSTEM_DIR=~/sam-designsystem npm run build:ui`.
- To move to a newer kit: change `KIT_COMMIT` in `renderer/scripts/fetch-kit.mjs`,
  run `npm --prefix renderer install` (the tarball's integrity changes), then
  `npm run build:ui` and `npm run shots`, and look at every picture.

## Build and run

From `app/`:

```bash
npm install            # Electron
npm run build:ui       # fetch the kit, install the renderer's packages, build into ui/
npm start              # the shell (it starts the Morse service if none is running)
npm run check:ui       # sam-design-check (no baseline) and the type check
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
npm run build:ui
xvfb-run -a -s "-screen 0 3000x2000x24" npx electron shots.js        # add --no-sandbox as root
MORSE_SHOTS=overlay-preview xvfb-run -a npx electron shots.js       # only the names containing it
```

`shots.js` uses the real shell pieces (the scheme, its CSP, the overlay window,
the preload bridge) and drives each state through the same IPC channels
`main.js` uses. The overlay is captured over a real app, Excalidraw
(excalidraw.com) in an Electron window, so it needs the network; the overlay
window is transparent and is layered over the app exactly where `main.js`
puts it. Every state is taken in light and dark (the OS's theme, which Morse
follows) at deviceScaleFactor 2.

## The pages

**Overlay** (one card at the foot of the app, as tall as it needs; it tells the
shell its height with `morse:size`):

| State | What it is |
|---|---|
| Bar | The composer: say the feature you want. Enter sends, Shift+Enter is a new line, Esc closes. |
| Working | The step Morse is on across the feature's parts: reading how the app works, the server part, storage, wiring it into the app, checking it. Stop. |
| Question | Choices as buttons, or a field. |
| Permission | A Morse Backend feature asking for what it needs (storage, hosts, keys, with a field for each key), or the app asking to reopen once. Allow / Not now. |
| Live, not kept yet | `preview`, or `done` with a mod: what was added where, Keep (Enter), Change it, Undo. |
| Change it | The bar again, refining the live change. |
| Didn't work | The kit's ProblemCard: what went wrong, what to do, Try again, Details. |
| After a run | `done` without a mod, a stop, or an undo: a quiet line in the bar. |
| Can't reach Morse | The bar, disabled, with a notice. |
| Your mods in this app | Each mod on or off, Copy share link, Remove (asks first). Empty state. |

**Morse window**: the first-run welcome (how Morse works, start at login,
Done); **Backend** (running or off, start or stop, where it runs, every
feature it hosts with its state, what it keeps, reaches and the keys it uses,
and Remove, which asks first; loading, empty and couldn't-load states);
**Settings** (the shortcut, the agent, the model, speech to text, start at
login, reduce motion; each change says "Saved").

## Known issues

- **Electron 33 crashes on part of the kit.** Its Chromium (130) kills the
  renderer on a `@keyframes` whose `scale` is a `calc()` (the kit's
  `ui-menu-in`/`ui-menu-out`: a menu's, a dialog's and a problem card's
  arrival). The build rewrites those keyframes to `transform: scale(…)`, which
  draws the same. Drop that step once the shell moves to a newer Electron.
- On Linux without a compositor the overlay window's transparent edge paints
  black; the card fills the window to keep that edge a few pixels wide.
