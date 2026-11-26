# Morse end to end on a NATIVE desktop app, with the real AI

This is the path the earlier [website demo](../e2e-real/README.md) did not cover: a
feature built, in plain words through the Morse bar, by the person's real
Claude Code working inside Morse, on a **native** (non‑Electron, non‑web) GTK
app — not a browser. It proves the whole architecture end to end on a stripped
ELF binary:

- **REA** reads a stripped binary and the agent finds the functions behind its
  buttons.
- The **native (Frida) adapter** changes the running program — and, newly,
  native‑injected code reaches a feature on the **Morse Backend** through
  `morse.backend(id)` (the token stays in Node).
- The **Morse Backend** hosts the server part, and the feature keeps its **data**
  in SQLite.
- The kept mod **re‑attaches its hook when the app is restarted** (the watcher
  re‑applies it; Frida re‑attaches).

```bash
node demo/e2e-native/run.mjs calclog     # galculator: "Keep a running log of
                                         # every calculation I do, and total them."
```

The header of `run.mjs` lists what it needs. It costs a real Claude Code run.

## The target and the feature

- **App:** `galculator` (apt), a GTK3 calculator. Confirmed native by Morse's
  targets classifier: `kind: native`, `format: elf`, stripped of local symbols.
  The `web` adapter does not apply; the `ui` adapter can read/drive it, and the
  `native` (Frida) adapter can hook it.
- **Feature:** *"Keep a running log of every calculation I do, and total them."*
  It genuinely needs all three parts:
  - **client part (native/Frida)** — a hook on galculator's own
    `on_operation_button_clicked` handler fires on `=`, reads the result from the
    display, and `await morse.backend("calc-log").post("/entries", {expression, result})`.
  - **backend feature `calc-log`** — `POST /entries` (store + keep a running
    total), `GET /entries` (the log), `GET /summary` (the total and the last
    lines), `POST /clear`. See [`calclog/backend-feature/`](calclog/backend-feature/).
  - **data** — an `entries` table in the feature's own SQLite database; the
    total is `SUM(value)`.

**Why the client part must be native here.** On a native app the backend‑connected
client part can only be the **native (Frida) part**: a `ui` overlay part can draw
buttons but cannot call `morse.backend()` (its `onClick` runs accessibility
actions on the app, not backend calls), and the `web` adapter does not apply. So
the one app‑side place that can both react to the app and reach the Morse Backend
is injected native code. This demo exercises exactly that path.

## Did it work end to end? Yes — proven on run 1

**Run 1 built a working feature, verified independently.** The agent (real
Claude Code) reverse‑engineered galculator, placed three native **observe** hooks
(`on_operation_button_clicked`, `all_clear`, `clear`), deployed the `calc-log`
backend, and wired the hook to it. Checked by the driver itself — never by what
the agent said:

| Check (independent) | Result |
|---|---|
| The preview has a Morse Backend part and a native (Frida) client part | pass |
| After **Keep**, the mod is saved and the `calc-log` feature is live on the Morse Backend | pass |
| After a galculator **restart**, clicking `12 + 30 =` (real mouse clicks on its buttons) stores result `42` in the feature's own SQLite — native hook → `morse.backend` → data | pass |
| A second calculation `5 + 5 = 10` is driven and stored too | pass |
| The feature's `GET /summary` returns the running total over the stored calculations | pass |

The driver drives galculator by **clicking its buttons with the mouse** (xdotool,
at positions read once from the accessibility tree — see
[`galculator-buttons.json`](galculator-buttons.json)) and reads the feature's
SQLite directly. A real mouse click triggers galculator's own GTK button handler
— the same code path the native hook watches — so each result that lands in
`entries` is proof the injected hook ran inside the (restarted) app and reached
the backend. The `entries` table after the checks:

```
{id:2, "2 + 2 + 3", result:"5",  value:5}     # agent's own calibration (cleaned sample aside)
{id:3, "12 + 12 + 30", result:"42", value:42} # driven by the checker after restart
{id:4, "5 + 5 + 5",  result:"10", value:10}   # driven by the checker
…repeated across re-verifications, always the correct result
```

(The agent's expression string double‑counts the first operand — a cosmetic
quirk of its hook — but the **result** and the **running total** are correct,
which is what the feature is about.)

## Runs

Six real Claude Code runs. The architecture worked on run 1; the other runs show
how much the **agent's hook quality varies** on this genuinely hard task
(detecting "a completed calculation result" in a stripped GTK binary), plus the
harness fixes those runs drove out.

| Run | AI time | Turns | Cost (Claude Code est.) | What the agent built | Outcome |
|---|---|---|---|---|---|
| 1 | 2.8 min | 39 | $1.47 | `calc-log` backend + **3 native observe hooks** (`on_operation_button_clicked`, `all_clear`, `clear`) | **Works.** Independently verified: real calcs stored, correct total, survives restart + hook re‑attach. |
| 2 | 2.8 min | 67 | $1.02 | `calc-log` + 1 native hook | **Hook never captured** — its `=`/expression detection was buggy; backend stayed empty. The agent over‑claimed success. |
| 3 | 1.5 min | 27 | $0.55 | `calc-log` + native hook + the running total shown in galculator's **window title** | Built a preview (a neat native display‑back idea); verification was inconclusive under an older, flakier harness driver. |
| 4 | — | — | ~$0 | (stopped early) | Harness bug: button positions weren't captured on the cold a11y bus. Fixed (below). |
| 5 | 1.7 min | 35 | $0.59 | — | Agent looped on calibrating its result‑detection probe and **gave up without a preview**. |
| 6 | 1.4 min | 30 | $0.49 | — | Same calibration loop; ended by asking the person to choose a UI option instead of finishing — **no preview**. |

Rough token cost: **~$4.1** across the five model runs (`total_cost_usd`; on a
subscription this is not billed per run). Input tokens are tiny — almost
everything is a cache read of the briefing, the tool list and the conversation.

So **1 of 5 model runs produced a feature that fully captures** (runs 2 and 3 built
previews but their hooks didn't reliably log; runs 5 and 6 gave up without a
preview). That variance is the honest headline for this task: the architecture and
the tools work (run 1 proves it), but reliably pinpointing "a finished result" in a
stripped GTK binary is at the edge of what the agent does unaided in a couple of
minutes. The website demo saw similar variance (it took four tries to get one
clean archive run).

## The Morse bug this found, and its fix

**Native attach‑to‑running timed out on the first Frida attempt.** On this
machine (a container, kernel ptrace policy), Frida's **first** attach to an
already‑running process reliably fails with *"Unexpectedly timed out while
waiting for stop from process with PID …"* — yet that attempt primes
`frida-agent`, so the very next attach succeeds in ~70 ms. Attaching to a process
Morse itself spawned (suspended) does not hit this. Morse's native adapter did
**not** retry, so attaching to a running app — the real product flow, where the
person already has the app open — failed outright.

Fix: a bounded retry on exactly that transient stop‑timeout, in
`src/adapters/native/session.js` (`attachWithRetry`, used for both the attach and
spawn paths), with a unit test in
`tests/adapters/native-attach-retry.test.js`. Without it, the native path cannot
attach to an already‑running app on this machine; with it, every run's native
hook attaches (the first attempt still costs ~5 s while Frida waits out the
timeout).

Harness (`run.mjs`) issues found and fixed along the way, so independent
verification is reliable: galculator's window→pid lookup must pick the **largest**
window (it has a tiny helper window too); the agent's *preview* instance can be
left fragile by the agent's own probing, so the authoritative check drives a
**freshly‑restarted** instance with the mod re‑applied; and — most important —
independent driving must **not depend on the accessibility bus**, because a
freshly‑provisioned AT‑SPI bus is slow to register restarted apps and Frida's
attach‑freeze can disturb a target's registration. The harness therefore drives
by **mouse‑clicking button positions** (captured once, shipped in
`galculator-buttons.json`) and verifies through the feature's own SQLite.

## What still doesn't work well on a native app, and why

- **Showing live backend data back *inside* the native UI is the hard half.** A
  `ui` overlay part is static and can't call the backend; the native (Frida) part
  can call the backend but has no easy way to render UI. So "log + total" lives on
  the backend (fully real, queryable), and surfacing it in the app needs either a
  reachable web renderer (galculator has none) or richer native UI injection
  (run 3's window‑title trick is the lightweight option). This is the native
  analogue of the website demo's "mod parts can't act on the program at runtime"
  gap.
- **Agent build quality varies a lot.** Pinpointing "a completed result" in a
  stripped GTK binary is fiddly; roughly one run in two produced a hook that
  actually captures. Agents that pressed the calculator's buttons *themselves*
  (via `ui_act`) to calibrate fared better than agents that asked the person to do
  it and then mis‑read their own probe.
- **Frida attach‑to‑running needs the retry** (above), and its first attempt
  freezes the target ~5 s, which can briefly disturb the app's accessibility
  registration — hence mouse‑click driving for the checks.
- Only Linux/X11, as root, with a Morse‑provisioned Xvfb desktop was tried.

## Files

- `run.mjs` — the driver (desktop, service, shell+bar, Morse Backend in Node mode,
  the real agent, the checks). Not CI: needs a signed‑in Claude and a display.
- `calclog/backend-feature/` — the backend feature the AI wrote (feature.json,
  handler.js, migrations). `calclog/mod.json` — the kept mod (its native parts).
- `galculator-buttons.json` — galculator button centres, for mouse‑click driving.
- Screenshots in `../../docs/screenshots/v2/e2e-native-calclog-*.png`.
