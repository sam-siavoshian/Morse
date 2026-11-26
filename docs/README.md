# Morse docs

Morse is a universal shortcut for your apps. It runs quietly in the
background. Press the Morse shortcut over any app, say what you want, and an
agent studies how that app works and changes it to match. Save your change as
a **mod**, and Morse brings it back every time that app runs.

If you're new, start with [Getting started](getting-started.md).

For the full design, see [ARCHITECTURE.md](../ARCHITECTURE.md). For working on
Morse itself, see the [developer guide](dev/README.md).

## Using Morse

| Page | What's in it |
|---|---|
| [Getting started](getting-started.md) | Install the service, connect an agent, press the shortcut, make your first change |
| [Mods](mods.md) | What a mod is, the mods panel in the overlay, `morse mods`, turning mods on and off, sharing one |
| [Models and agents](models.md) | Claude Code, Codex, or an API key: how Morse picks one, and `morse doctor` |
| [The Morse Backend](morse-backend.md) | The small local server a mod can use when a change needs server-side work |
| [The desktop app](desktop-app.md) | Morse's tray app: the global hotkey, the overlay window, settings |
| [Privacy](privacy.md) | What leaves your computer, when, and what mods can do |
| [Troubleshooting](troubleshooting.md) | Common messages, what they mean, and what to do |

## How it works, in one picture

```
   shortcut ─► overlay (Morse's own window, over any app)
                 │  what you asked
                 ▼
         Morse service (runs in the background)
                 │
     ┌───────────┼─────────────────────────────┐
     ▼           ▼                              ▼
  understand   change it                   host new features
  the app      through an adapter          on the Morse Backend
  with REA     (web · native · ui)         (a local supplementary server)
```

- **Understand, then change.** [REA](https://github.com/morluto/rea) reads how
  the app works — its modules, messages, functions, symbols — and returns
  evidence, never changing anything. Morse then makes the change through
  whichever **adapter** fits: the app's web layer, the native process, or the
  accessibility layer with an overlay drawn on top.
- **An agent does the work, inside Morse.** Your coding agent runs with exactly
  two sets of tools — REA, and Morse's own — and a briefing about the app and
  the goal. It investigates, previews the change live, and you keep it, tweak
  it, or undo it.
- **Live and reversible.** Every change is applied to the running app and can be
  turned off completely. Close the app and nothing is left behind. Morse never
  patches app files or signatures.

## Boundaries

Morse customizes software **you run on your own machine** — the same space as a
browser extension or a userscript, for accessibility, interoperability and
personalization.

- It operates only on your own processes.
- It changes the app you run, not a vendor's servers, and not paid access into
  free access.
- It does **not** help with DRM, license, entitlement or subscription checks,
  or anti-cheat / anti-tamper, and it never disables operating-system
  protections. When a protection blocks something, Morse reports it and stops.

These pages are plain Markdown files in the repo. Keep every word a person
reads plain and concrete (see [How Morse talks](WRITING.md)).
