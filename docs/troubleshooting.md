# Troubleshooting

Start with these two commands. They answer most questions:

```bash
morse doctor     # what works on this machine, and why not
morse apps       # the apps Morse can change right now, and how
```

## Morse won't start

| What you see | What it means | What to do |
|---|---|---|
| `The Morse service didn't come up. Run morse doctor.` | The background service didn't answer on its socket. | Run `morse doctor`. On Linux, the overlay needs a display — check the **display** row. |
| `morse` prints nothing but `Morse is not running` | The service isn't up. | `morse start`, then press the shortcut. |

## No agent

`morse doctor`'s **agent** row fails when no coding agent is set up.

- Install [Claude Code](https://claude.com/claude-code) (`claude`) or Codex
  (`codex`) and sign in, or set `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`.
- Run `morse doctor` again to confirm which one Morse will use.

See [Models and agents](models.md).

## The shortcut does nothing

- The overlay needs the service running (`morse start`) and the desktop shell
  for the global hotkey (`npm run desktop`), or the service's own hotkey
  registration.
- On Linux, check the **display** row in `morse doctor`: the overlay can't draw
  without X11 or Wayland.
- Another app may use the same keys. Change the hotkey in settings.

## `morse do` can't find an app

| What you see | What to do |
|---|---|
| `No open app named "…". Try: morse apps` | Run `morse apps` to see what's open, and use the exact name, or `--pid`. |

`morse apps` lists each open app with the adapters that can attach (`web`,
`native`, `ui`, or `ui only`). If an app shows `ui only`, Morse can still drive
its UI and draw an overlay, but can't reach its web or native internals.

## A change failed, or asked permission

While the agent works, the overlay (and `morse do`) may:

- **ask a question** — answer it to steer the change.
- **ask permission** — before a sensitive step: reopening an app once,
  Accessibility/Automation on macOS, looking inside a native app for the first
  time, or a backend feature reaching a host or needing a secret. Allow or deny.
- **report an error** — with a short reason and a hint.

If a change can't be made because a protection blocks an adapter, Morse reports
the protection and stops. It does not disable OS protections, and does not help
with DRM, licensing or anti-cheat checks.

## Native apps

Changing a native app needs the `frida` Node module. `morse doctor`'s **frida**
row says whether it's installed. Web and UI changes don't need it.

The platforms restrict attaching to a process, and rightly. When attach is
blocked (macOS hardened runtime or SIP, Windows integrity level, Linux
`ptrace_scope`), Morse reports the restriction and the honest remedy — for an
app and machine that are yours — rather than trying to defeat it.

## The Morse Backend

- `morse backend` shows whether it's running and how (Docker or a plain Node
  process). `morse doctor`'s **docker** row says which it will use.
- A backend feature can reach only the hosts it declares; if a feature needs a
  host or a secret, Morse asks first.

## If it still doesn't work

[Open an issue](https://github.com/sam-siavoshian/RRAA/issues/new) with what
you did, what Morse said, and `morse doctor`'s output. Leave out your API keys.
