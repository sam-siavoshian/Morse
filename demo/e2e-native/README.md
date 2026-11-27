# Morse end to end on a NATIVE desktop app, with the real AI

This is the path the earlier [website demo](../e2e-real/README.md) did not cover: a
feature built, in plain words through the Morse bar, by a real AI working
inside Morse (Morse's own models; the first runs used an agent runner Morse has
since removed), on a **native** (non‑Electron, non‑web) GTK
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

The header of `run.mjs` lists what it needs. It costs a real agent run. With
Morse's own models and no desktop shell (how the November 27 numbers below
were measured):

```bash
OPENAI_API_KEY=… MORSE_E2E_RUNNER=openai MORSE_E2E_MODEL=gpt-6.2-sol MORSE_E2E_SHELL=0 \
  node demo/e2e-native/run.mjs calclog
node demo/e2e-native/run-mousepad.mjs              # a second native app (below)
MORSE_E2E_REVERIFY=<an earlier run's out dir> node demo/e2e-native/run.mjs calclog
                                                   # re-run only the checks after Keep
```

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

## Reliability: why native runs failed, and what changed (November 27)

A native run counts as a **success** only when all of these hold, checked by the
driver and never taken from what the agent says: the agent finished with a live
preview that has a backend part and a native part; Keep saved it; and after
galculator is **restarted** (the watcher re-applies the kept mod), clicking
`12 + 30 =` and then `5 + 5 =` with the mouse stores both results in the
feature's own SQLite.

| Code | Agent | Runs | Successes |
|---|---|---|---|
| before (`ec77dd8`) | Morse's own runner, GPT-6.2 Sol | 10 | **4** (40 %) |
| after (`d62e928`) | Morse's own runner, GPT-6.2 Sol | 9 clean (+2 spoiled, see below) | **8** (89 %) |
| after, final (`068ae97`) | Morse's own runner, GPT-6.2 Sol | 6 | **5** (83 %) |
| **after, both together** | GPT-6.2 Sol | **15** | **13** (87 %) |
| after, final | the earlier agent runner | 3 | **3** |
| after | GPT-6.2 Sol, **Mousepad** (second app) | 3 | **3** |

Sol cost about $0.85 per run before and $1.10 after (a little more steps:
the agents now press the app's buttons to check their hooks); a run takes 3–5
minutes. Runs on the earlier agent runner took 1.3–2.3 minutes. Every run's transcript was kept
and read.

The same driver judged before and after. The driver itself had three faults
that read working features as broken (fixed first, see "Harness" below), so
earlier numbers in this file — including the "1 in 5" of the earlier runner's runs
of November 26 — understate what worked. Two of the "after" runs were spoiled by
running several measurements side by side on one machine: another run's kept
mod was injected into their calculator (one agent found someone else's feature
already there and stopped). That was a Morse bug too (the watcher and session
following ignored which desktop an app is on), fixed in `068ae97`; those two
runs are not counted.

### What failed before (10 runs, GPT-6.2 Sol)

| Cause | Runs |
|---|---|
| The agent's injected code crashed galculator (it built GTK widgets from Frida's thread in an `advanced` script); the session then stayed tied to the dead process even after galculator was reopened | 4 |
| A big injected script never seen running: the agent never pressed a calculator button, and its hooks didn't record anything after a restart | 1 (2 more of this shape happened to work) |
| The model service answered "503 overloaded" mid-run and the run ended with an error, though its feature worked | 1 |

None of the ten agents confirmed their hook with a real calculation before
finishing; most pressed no button at all.

### What changed (most frequent cause first)

- **A native recipe the agent follows** — `src/agent/skills/morse-native.md`,
  pointed to by the briefing: find by string or name → read → target → observe
  with a one-line hook → **trigger it yourself with `ui_act`** and confirm with
  `hits` → read values through the app's own functions → wire the backend →
  preview → read the row back. Rules that keep the app alive (threads, no stack
  slots, no raw-toolkit widgets unless asked). The app-data rule now says plainly
  that pressing controls that change none of the person's data is fine.
- **A front end for native features that can't crash the app**: native code calls
  `morse.overlay.set(id, text)` and the mod's own `ui` overlay part shows it, live.
  After the change every Sol run drew its log/total this way; none built widgets
  inside galculator, and none crashed it.
- **A kit for injected bodies** (`morse.fn/call/cstr/str/main/state/shared`) so
  agents stop hand-rolling `new NativeFunction(Module.getGlobalExportByName…)`
  against versioned library names; `morse.main(fn)` runs UI code on the main thread.
- **Seeing whether a hook took effect**: each hook counts hits and errors;
  `native_events`, `native_inspect what=hooks` and `mod_preview` report them.
- **Crashes are said plainly** ("the app stopped right after this change…, ask
  the person to reopen it"), and the session **follows the reopened app**.
- **Busy model service**: Morse's own runner retries 429/5xx and dropped
  connections; near the end of the step budget both API runners tell the agent
  to settle on a working preview (one after-run spent its last steps on extras
  and ran out).
- **Finding the code**: REA name searches list the app's own functions first
  (import stubs last), string searches keep going past unreferenced strings, and
  the dossier ranks UI-handler exports first. `ui_tree` find accepts the regexes
  its description promised.

### What still fails (after)

- **Works in the live preview, not after a restart** (1 final run): the agent's
  logic read internal globals in a way that held in the instance it had been
  probing but not in a fresh one. The agent has no way to test the restart path
  itself. The watcher now logs a kept mod's native errors, but this one threw none.
- **Out of steps** (1 run, before the budget note existed).
- The agents still lean on `advanced` scripts that hook internal offsets and
  decode raw memory (galculator keeps its numbers as 128-bit floats); the
  recipe's "call the app's own accessor" is followed only partly. It works, but
  it is fragile across versions.
- One Mousepad agent pressed Ctrl+S itself to trigger its save hook (an unchanged
  file, so nothing of the person's changed); the skill asks it to leave such
  actions to the person.

### The second app: Mousepad

`run-mousepad.mjs`: *"Keep a log of every file I save here, with the time, so I
can see how often I save each one."* Mousepad's code is in `libmousepad.so`, not
its 14 KB executable — a different shape from galculator. 3 of 3 Sol runs
succeeded (hook on `mousepad_file_save`, log and per-file counts in the
backend, a live overlay), checked after a restart by saving with Ctrl+S twice.

![galculator after a restart: the kept mod's overlay (top) shows the logged calculation](../../docs/screenshots/v2/e2e-native-calclog-overlay-after-restart.png)

*After a restart, the kept mod re-applied: the overlay Morse draws over the
window (the frosted panel at the top, here partly clipped because galculator's
window is small) shows the logged `+ 30 = 42` that the native hook just sent to
the backend.*

## Did it work end to end? Yes — proven on run 1

**Run 1 built a working feature, verified independently.** The agent (the earlier
agent runner) reverse‑engineered galculator, placed three native **observe** hooks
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

## The first runs (the earlier agent runner, November 26)

(Judged by the driver as it was then, which under-counted; see above.)

Six real runs. The architecture worked on run 1; the other runs show
how much the **agent's hook quality varies** on this genuinely hard task
(detecting "a completed calculation result" in a stripped GTK binary), plus the
harness fixes those runs drove out.

| Run | AI time | Turns | Cost (runner's est.) | What the agent built | Outcome |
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

## Harness: what the driver had wrong

- It counted rows mentioning the result across all the feature's tables, so a
  running-total row that went from 42 to 84 as the next 42 arrived kept the sum
  equal and a stored calculation read as "not logged". It now checks that some
  table gains a row holding the result.
- It restarted galculator within seconds of the watcher applying the kept mod.
  The watcher (rightly) treats an app closed within 20 s of an apply as a crash
  the mod caused and switches the mod off after two, so the driver disabled the
  feature it was checking. It now waits for the watcher's `mod.applied` and
  never closes the app sooner than 25 s after it.
- It allowed 1.4 s for the row; now up to 8 s.
- It found galculator by command line across the whole machine, so parallel runs
  picked (and killed) each other's apps; now only on its own display.

## What still doesn't work well on a native app, and why

- **The agent can't test the restart path.** A kept mod is applied to a fresh
  process; the agent only ever saw its code in the instance it had been probing.
- **In-app UI is still the hard half.** The live overlay text covers showing
  values; anything richer (a scrollable log inside the app) needs toolkit calls
  on the main thread, which remains risky.
- **Frida attach‑to‑running needs the retry** (above), and its first attempt
  freezes the target ~5 s.
- Only Linux/X11, as root, with a Morse‑provisioned Xvfb desktop was tried.

## Files

- `run.mjs` — the driver (desktop, service, shell+bar, Morse Backend in Node mode,
  the real agent, the checks). Not CI: needs an agent and a display.
- `run-mousepad.mjs` — the same for Mousepad and a save log.
- `calclog/backend-feature/` — the backend feature the AI wrote (feature.json,
  handler.js, migrations). `calclog/mod.json` — the kept mod (its native parts).
- `galculator-buttons.json` — galculator button centres, for mouse‑click driving.
- Screenshots in `../../docs/screenshots/v2/e2e-native-calclog-*.png`.
