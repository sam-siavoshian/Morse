# Morse end to end, with the real AI

Two features, asked for in plain words through the Morse bar, built by the
a real AI working inside Morse: in the runs below, an agent runner Morse has
since removed. Morse now runs only its own models (OpenAI), and `run.mjs`
uses them. Nothing
was scripted except the request text, the person's answers to the bar's
prompts, and pressing Keep or Undo. Every success below was checked by the
driver itself: it reads the page over its DevTools endpoint and the feature's
own SQLite database, never what the AI said.

Run on Linux (Xvfb desktop with D-Bus, the accessibility bus, openbox and
xcompmgr), Playwright's Chromium 158 started the way a person starts it (no
debugging port), the real service (`src/service`), the desktop shell (`app/`)
and the Morse Backend in Node mode.

```bash
node demo/e2e-real/run.mjs archive      # feature 1, on Morse's models (OPENAI_API_KEY)
node demo/e2e-real/run.mjs tabs         # feature 2 (Chromium's own tabs)
```

The header of `run.mjs` lists what it needs and its other settings.
`site/server.mjs` is the stand-in website, "Daybook": a journal page that keeps
entries in memory and shows only the five newest.

## The two features

### 1. "Keep a searchable archive of everything I write here, and add a search box that finds old entries."

**Works end to end.** Run 4 passed all 15 checks, and a replay of it without the
model passed all 15 again. In the second round, run 10 (a new AI, same request) passed all
17, including the two below: the bar showed its "Restart chrome?" prompt and
was answered with its own button, and the page code used the kit as briefed.

What the AI built (`archive/`):

- **In the page** (`web-part.js`, `web-part.css`): a search box above the
  entries. It watches the entry list, sends every entry to the Morse feature,
  backfills from the site's own `/api/entries` on load, and shows matches with
  the words highlighted.
- **On the Morse server** (`backend-feature/`, id `daybook-archive`):
  `POST /sync` (upsert by the site's entry id), `GET /search?q=`
  (all words must match), `DELETE /entry/:id` (it used this to remove its own
  sample row).
- **Its data**: an `entries` table in the feature's own SQLite database.

Checked independently:

| Check | Result |
|---|---|
| 7 entries typed and posted with real input events are all in `daybook-archive.sqlite` | pass |
| Searching "heron" (the oldest entry, no longer among the five shown) finds it | pass |
| After a page reload: the box is back, and "hinge" is found | pass |
| Keep: the mod is saved; after another reload, search still works; a new entry is archived | pass |
| Chromium closed and opened again the person's way (no debugging port): the watcher reopens it once, the search box comes back, "heron" is found | pass |

| Searching an old entry | After Chromium was closed and opened again |
|---|---|
| ![Search finds the oldest entry](../../docs/screenshots/v2/e2e-archive-search-preview.png) | ![The search box is back after a restart](../../docs/screenshots/v2/e2e-archive-search-after-restart.png) |

The bar during the run:

| Typed | Asked to restart Chromium | Working | Done: Keep, Change, Undo |
|---|---|---|---|
| ![](../../docs/screenshots/v2/e2e-archive-bar-typed.png) | ![](../../docs/screenshots/v2/e2e-archive-bar-permission-relaunch.png) | ![](../../docs/screenshots/v2/e2e-archive-bar-working.png) | ![](../../docs/screenshots/v2/e2e-archive-bar-done.png) |

The "Asked to restart" shot is from the second round's real run 10 (below): the
prompt is on the bar, and the driver answered it by pressing the bar's own
"Restart" button, found through the accessibility tree.

### 2. "Add a button that saves all my open tabs to a list I can reopen later."

**Works end to end** since Morse gained the program capability
(`docs/dev/program-capability.md`). Runs 9 and 11 of the second round passed
every check; in the first round reopening brought back 1 tab of 3.

What the AI built in run 11 (`tabs/`). Runs 8 and 9 built nearly the same
design, unprompted:

- **In every page** (`web-part.js`, `web-part.css`, `where: { all: true }`,
  `program: ["tabs.list", "tabs.open"]`): two buttons, "Save all tabs" and
  "Saved lists". Save calls `morse.program.tabs.list()` and posts the tabs to the
  feature. Each saved list has "Reopen all", which calls
  `morse.program.tabs.open(url)` for each tab, and "Delete".
- **On the Morse server** (`backend-feature/`, id `tab-sessions`):
  `POST /save`, `GET /sessions`, `DELETE /sessions/:id`.
- **Its data**: `sessions` and `session_tabs` tables in SQLite.

The three tabs are two pages of the local site and one on another origin
(`localhost` instead of `127.0.0.1`), so "all my open tabs" isn't one site's
pages.

| Check (run 11; run 9 passed the same) | Result |
|---|---|
| The AI declared the program capability (`tabs.list`, `tabs.open`) on its web part | pass |
| A save control appears in the page | pass |
| Pressing it stores all 3 tabs, both origins, in `tab-sessions.sqlite` | pass |
| The person opens a tab of their own and closes the 3. **One** press of "Reopen all" brings all 3 back | pass (3/3) |
| Keep: the mod is saved with its `program` declaration | pass |
| Chromium closed and opened again the person's way: the watcher reopens it once, the buttons come back, one press of "Reopen all" brings all 3 back | pass (3/3) |
| Undo (the bar's Remove on the kept change): nothing drawn, no button in any page, `tab-sessions` gone from the Morse server, and its data | pass (needed bug 10's fix) |

| The saved list | All three tabs back from one press |
|---|---|
| ![The saved list with Reopen all](../../docs/screenshots/v2/e2e-tabs-saved-list.png) | ![All three tabs reopened](../../docs/screenshots/v2/e2e-tabs-all-reopened.png) |

| Asked to restart Chromium | Done: Keep, Change, Undo | After Undo |
|---|---|---|
| ![](../../docs/screenshots/v2/e2e-tabs-bar-permission-relaunch.png) | ![](../../docs/screenshots/v2/e2e-tabs-bar-done.png) | ![](../../docs/screenshots/v2/e2e-tabs-after-undo.png) |

## Runs

| Run | Feature | AI's time | Checks | Cost (the runner's estimate) | What broke |
|---|---|---|---|---|---|
| 1 | archive | 0.9 min | 0/1 | $0.84 (20 turns, 3k out, 1.58M cache read, 162k cache write) | Chromium never came back after Morse reopened it (bug 1); then every tool said "process 1940 is not running" (bug 2); every `backend_call` failed (bug 4). The AI stopped and said so honestly |
| 2 | archive | 1.0 min | 11/13 | $0.30 (21 turns, 5.7k out, 1.74M cache read) | Restart: the feature never came back (bug 5). The AI posted six made-up journal entries into the person's page to test (bug 7). One failure was my checker's |
| 3 | archive | 0.7 min | 8/13 | $0.27 (14 turns, 4.2k out, 1.41M cache read) | Posts in the live page weren't archived until a reload (not reproduced, see below); the kept mod pointed at a deleted folder (bug 8) |
| 4 | archive | 1.0 min | **15/15** | $0.38 (25 turns, 6.2k out, 2.27M cache read) | nothing |
| 5 | tabs | 0.9 min | 4/4, then the checker crashed | $0.29 (16 turns, 6.5k out, 1.43M cache read) | My checker closed every tab, which quits Chromium |
| 6 | tabs | 1.1 min | 7/10 | $0.31 (18 turns, 6.6k out, 1.74M cache read) | Checker pressed a hidden button; the AI's list never drew (bug 9); reopening is limited (see above) |

Second round, after the program capability, with the same driver extended (the
tabs checks above, a second origin, Keep and a restart for tabs, the bar's
prompt read and pressed through its accessibility tree):

| Run | Feature | AI's time | Checks | Cost (the runner's estimate) | What broke |
|---|---|---|---|---|---|
| 7 | tabs | — | — | not reported (died before its result; 9.8k out, 1.49M cache read, 74k cache write) | Another agent on this machine killed every Xvfb, Electron, Chromium and Morse service at 40 s. Not counted |
| 8 | tabs | 0.6 min | 14/16 | $0.17 (10 turns, 3.6k out, 1.08M cache read) | The AI's feature worked; my checker pressed "💾 Save tabs" as the panel toggle, saved a second list of one tab, and reopened that. A replay of run 8 with the fixed checker passed 16/16 |
| 9 | tabs | 0.6 min | **16/16** | $0.18 (11 turns, 3.7k out, 1.08M cache read) | nothing |
| 10 | archive | 1.0 min | **17/17** | $0.37 (24 turns, 6.2k out, 2.12M cache read) | nothing |
| 11 | tabs | 0.8 min | **16/16** | $0.28 (18 turns, 4.5k out, 1.61M cache read) | nothing |

Check counts include the bar's prompt. Four counted real runs in the second round,
$1.00 of tokens, plus the killed run 7. The two fixes the first round could
only test without the model, checked in run 10 (and in 8, 9, 11):

- **The bar shows its permission prompt** (bug 6): in every run the driver read
  the bar's accessibility tree 4 s after the prompt, found "Restart" and "Not
  now", and answered by pressing the bar's own "Restart". The service then said
  "No question is waiting" to the driver's fallback answer, so the bar's button
  answered it. In these runs the AI did not call tools while it waited (0 events
  in the 4 s), so the race that hid the prompt in the first round did not come
  up; the visible prompt is real, the race is still covered only by the tests.
- **The page kit** (bug 9): run 10's page code uses `morse.el`, `morse.on`,
  `morse.observe`, `morse.backend` and three `morse.cleanup`s for its timers and
  elements, and reads `r.body` as the parsed value. All three tabs runs did the
  same (no `JSON.parse` of a body, no `morse.onRevert`, no unregistered
  listeners or observers). The driver checks this statically
  (`kitReview` in `run.mjs`); I read the code too.

First round: six real runs in all, about $2.39 of tokens (the runner's `total_cost_usd`;
on a subscription this is not billed per run). Each whole run, including the
checks and the restart, took 1–3 minutes. Input tokens are tiny because almost
everything is a cache read of the briefing, the tool list and the conversation.

## Third round: built, not configured

Two requests a person really made went wrong in a way no check above looks
for. Asked to "make Brave UI modern, glassmorphism with subtle animations",
Morse opened the browser's settings, wrote a theme as an extension and loaded
it. Asked to add translation to texts in Messages, it replied with where the
app's own Translate menu item is. Both are the app's existing options handed
back to the person; neither is a feature built into the app.

`run-built.mjs` is a second driver for this. It starts Chromium plainly with
the Daybook page open, sends one request through the real service, answers
the bar's prompts, and checks how the request was delivered, from the
browser's profile and its pages, never from what the AI said:

```bash
node demo/e2e-real/run-built.mjs                                              # the glass request
node demo/e2e-real/run-built.mjs "Add a translation feature to the entries"   # entries in three languages are posted first
```

| Run | What was new in Morse | AI's time | Steps | Checks | Cost | What happened |
|---|---|---|---|---|---|---|
| 12 | the engineer's method, and the tools refuse settings, themes and extensions | 0.8 min | 10 | 9/12 | $0.15 | No settings, no theme, no extension. But it restyled the Daybook website in the tab and said it "doesn't restyle Chromium's tabs and toolbar": the easy layer in place of the browser |
| 13 | a request is about what it names; the page list and a preview say what a browser's own interface is | 2.9 min | 47 | 11/12 | $0.38 | Glass on Chromium's own New Tab, Settings, History, Downloads and Bookmarks pages. No switch. (The driver said 12/12: its switch check matched a style sheet with "glass" in it. Fixed, and it now presses the switch.) |
| 14 | a look ships with its own switch; Frida installed in this container, so native tools work | 3.3 min | 60 | 5/7 | not reported | Helpers spent all 60 steps reading Chromium's native code. Ended with nothing shown |
| 15 | the last 8 steps are kept for the main agent, which is told when 10 are left | 5.3 min | 60 | 11/12 | not reported | Built it: a backend feature, a web part and a native part, with a "Glass appearance" switch in Chromium's settings that works. Then ran out of steps while checking, and the bar would have said "Didn't work" with the change left in the app |
| 16 | a run that stops at a cap with a change showing ends with that change, to keep or undo | 5.2 min | 59 | **13/13** | $0.54 | nothing |

What run 16 built, from the preview itself: a web part on
`chrome://settings*`, `chrome://newtab*`, `chrome://history*`,
`chrome://downloads*` and `chrome://bookmarks*` (7,179 characters of CSS and
JS, into their shadow roots), and a backend feature that keeps the switch's
state. The driver found a `cr-toggle` named "Glass appearance" in
`chrome://settings/appearance`, pressed it (blurred elements 4 → 0), pressed
it again (0 → 4), then pressed Undo (no rule of Morse's left). The profile's
`Preferences` held no new extension, no theme id and the same colours before
and after.

| The switch Morse added to Chromium's own Appearance settings (run 16) | After Undo |
|---|---|
| ![](../../docs/screenshots/v2/e2e-built-glass-settings.png) | ![](../../docs/screenshots/v2/e2e-built-glass-after-undo.png) |

What it did not do: the tab strip, the toolbar and the menus are drawn by
Chromium's own C++ (Views), in no page. In run 15 the agent found a function
that returns colours by id and previewed a hook on it that swapped the ids of
the toolbar and tabs for glass tints; that run was cut off before it checked
the result, so nothing is known about how it looked. In run 16 it traced the
same code, did not find a way it could verify, left it out and said so. `rizin`
is not installed in this container, so the agent had no disassembly to read;
on a machine with REA's full tools it has more to go on.

The translation request, on the final code:

| Run | Request | AI's time | Steps | Checks | Cost | What happened |
|---|---|---|---|---|---|---|
| 17 | "Add a translation feature to the entries" (Daybook, with entries in French, Spanish and German) | 3.8 min | 51 | **9/9** | $0.48 | nothing |

It did not point at the browser's own Translate. It found no saved key for a
translation service, so it installed a translation model on this computer,
put it behind a backend feature, and wrote a web part that shows each entry's
English under it, with a language picker for when detection is wrong. The
driver read the page without touching it: all three entries had their
translation. The end-of-run check (a run that ends with nothing built is
asked once whether it answered with a how-to) did not have to step in here;
it is covered by `tests/agent/build-only.test.js`.

![](../../docs/screenshots/v2/e2e-built-translation.png)

Messages itself is a Mac app and was not run: this container is Linux. What
ran is the same agent, briefing and tools on a page in Chromium.

A third request a person really made, with Morse itself picked in the bar:
"add a feature to Morse that watches me using my apps and gives me
suggestions on what features to add to those apps with Morse". Morse had
offered to watch one task if the person showed it one, and built nothing.

```bash
MORSE_E2E_APP=morse node demo/e2e-real/run-built.mjs "Add a feature to Morse that watches me using my apps and gives me suggestions on what features to add to those apps with Morse"
```

| Run | Request | AI's time | Steps | Checks | Cost | What happened |
|---|---|---|---|---|---|---|
| 18 | the request above, on Morse itself | 2.7 min | 37 | **13/13** | $0.36 | nothing |

What it built, from the preview and the files it wrote: an "App Ideas" page
in the Morse window and a tray item that opens it (two `self` parts), and a
backend feature, `app-ideas`, with a job every 15 seconds that asks the
computer which app is in front (`host_exec`), a database of daily totals per
app kept for seven days, and routes to start and pause tracking, clear what
it kept, dismiss an idea and make one. Tracking is off until the person
starts it, and it keeps app names only. Its own suggestions work with no
model; more are written by a local model when the computer has one (no key
for a hosted model is saved in this container).

Not seen: the page on screen. The desktop shell was not running here, so the
driver checked that the page is in Morse's state (`self.state`) and read the
feature's files; the agent itself called the feature's routes and saw
Chromium's use turn into suggestions.

### No cap on a request's steps

Runs 14 and 15 ended at the 60 steps a request then had, one with nothing
shown. The owner asked for the cap to go: a request runs until the work is
done, the person stops it, or the credits run out (`src/agent/limits.js`).
The glass request again, with no cap:

```bash
node demo/e2e-real/run-built.mjs
```

| Run | Change since the run before | AI's time | Steps | Checks | Cost | What happened |
|---|---|---|---|---|---|---|
| 19 | no cap on steps, actions or minutes | 6.2 min | 79 | 11/12 | $0.82 | The run went past the old 60 steps and ended by itself with a preview: a backend part and a web part, the glass look on the browser's own pages, Undo clean. The switch it built ("Glass appearance", a `cr-toggle` it adds to the settings page's top bar) was not on a settings page opened fresh after the run, so the switch check failed. The run before with a passing switch (16) put it in the Appearance list. |

The cap was not what decided this run: it stopped at 79 steps because it
judged the work done. The missing switch on a fresh page is the agent's own
miss, and it reported the switch as working.

Six glass runs, one translation run and one on Morse itself, about $3.70 of
tokens (runs 14 and 15 ended on an error and reported no cost; each used 60
steps).

## Bugs found in Morse, and the fixes

Each fix has a test.

1. **Reopening Chromium lost all its arguments.** Chromium rewrites its process
   title, so `/proc/<pid>/cmdline` becomes one space-joined string. Read as one
   argument, the relaunch plan dropped `--user-data-dir`, `--no-sandbox` and the
   rest, and the reopened browser exited at once. `linuxArgv` now splits such a
   title back into arguments (`src/adapters/web/discovery.js`;
   `tests/adapters/web-discovery.test.js`).
2. **A failed reopen left the person without their app, and the session
   pointing at a dead process.** Now, when the reopened app is gone, Morse opens
   it again as it was, and the session follows whatever runs
   (`src/service/compose.js` `relaunch`, `src/service/sessions.js`;
   `tests/service/unit.test.js`). `target_info` now reports the current process,
   not the one at the start.
3. **Undo left the AI's Morse server feature, and its data, behind.** A session
   now remembers the features its agent deployed new, and removes them, with
   their data, on Undo, Stop, or closing without Keep, unless a saved mod uses
   them (`src/service/sessions.js`; `tests/service/service.test.js`).
4. **Every `backend_call` failed** ("res.headers.get is not a function"): the
   service's wrapper still read the manager's answer as a fetch `Response`.
   Fixed in `src/service/compose.js`, tested against the real manager
   (`tests/backend/manager.test.js`). The bridge also dropped the content type
   (`src/agent/bridge.js`; `tests/agent/tools.test.js`).
5. **A kept change on a browser never came back after the person restarted
   it**: started normally, the browser has no debugging port, and the watcher
   retried quietly forever. Now the person's "Restart" answer is recorded on
   the kept mod (`reopen`, never exported). The watcher reopens the app once
   each time it starts, and the prompt says so: "If you keep the change, Morse
   restarts it this way each time you open it." (`src/service/watcher.js`,
   `src/service/sessions.js`, `src/mods/safe-start.js`, the bar;
   `tests/service/service.test.js`, `tests/app/renderer.test.js`).
6. **The bar hid its own prompts.** The agent keeps calling tools in parallel
   while a question or permission waits, and each tool event replaced the prompt
   with the working screen. The person would never see "Restart chrome?" and the
   request would hang. Prompts now stay until answered, in the bar and in the
   session's state (`app/renderer/src/overlay/model.ts`,
   `src/service/sessions.js`; `tests/app/renderer.test.js`).
7. **The AI acted as the person to test.** Nothing told it not to, so run 2
   posted six invented journal entries through the person's page. The briefing
   now says: never post, send, buy or edit the person's data to test, and test
   with what's there, sample data in the page or your own feature, and
   `backend_call` (`src/agent/briefing.js`; `tests/agent/briefing.test.js`).
   Run 4's AI then tested with a sample row in the page's DOM only, and deleted
   it from its feature afterwards.
8. **A kept mod pointed at the session's workspace folder**, deleted when the
   session closes, so it failed to apply after a restart and safe start turned
   it off. Keep now stores the feature by id, and a stale folder falls back to
   the deployed id (`src/service/sessions.js`, `src/mods/backend.js`;
   `tests/service/service.test.js`, `tests/mods/mods.test.js`).
9. **The briefing didn't say what the page kit does.** Two AIs `JSON.parse`d an
   already-parsed body. Several guessed a `morse.onRevert` that doesn't exist and
   used plain timers and observers that keep running after Undo. Two spent a
   throwaway preview just to list the kit's methods. The briefing and the tool
   description now name the kit, say a JSON body arrives parsed, say only what
   goes through the kit (or `morse.cleanup`) is undone, and say that pressing
   your own controls to test is fine (`src/agent/briefing.js`,
   `src/agent/tools.js`; `tests/agent/briefing.test.js`).

10. **Removing a kept change left its Morse server feature, and its data,
    behind** (second round). Undo of a preview already removed a new feature,
    but once kept, the bar's Remove only took the parts off the app: the
    feature kept running with the saved tabs, owned by nothing. `mods.remove`
    now removes the backend features the mod used, with their data, unless
    another saved mod uses them, and returns `removedFeatures`
    (`src/service/service.js`; `tests/service/service.test.js`). The bar's
    confirmation says so when the mod has a backend part: "What it saved on your
    Morse Backend is deleted too." (`app/renderer/src/overlay/Overlay.tsx`,
    rebuilt into `app/ui/overlay.js`).

The driver's own bugs, fixed in `run.mjs` (second round): it read the
accessibility tree with its own environment instead of the test desktop's, so
it never saw a drawn part or the bar; Electron publishes its renderer's controls
only when accessibility is asked for, so the shell now starts with
`--force-renderer-accessibility` (as a screen reader would turn it on); with
another Morse shell on the machine it picked the wrong one, so it now finds its
own shell by parent process; a panel toggle could match the save button; it
starts its displays at :150, away from other desktops.

Also: the runner then passed its token and cost report through to the `done`
event (the figures above come from it). That runner, and the replay mode built
on it, have since been removed.

## What still doesn't work, or isn't known

- **Removing a kept change now deletes its server data.** That is what the
  test asked for and the confirmation now says, but nothing keeps a copy: a
  person who removes the tab feature loses their saved lists.
- **The prompt-hiding race (bug 6) did not occur in the second round's real
  runs**, so it is covered by tests only; the prompt itself was seen and
  pressed for real.
- The program capability's `tabs.close` and `tabs.focus` were not used by any
  AI here. "Reopen all" opens tabs one after another (each `await`s), about
  0.3 s for three.
- **Run 3's lost posts are unexplained.** In run 3, entries posted in the live
  page during the preview never reached the feature; after a reload they did.
  The same mod, replayed four ways (with the relaunch, real input events, the
  bar open, a delay), archived every post. Run 4's code, written differently,
  worked. It may have been a bug in that AI's code that the replays hide, or a
  timing problem in Morse's page bridge. The driver now logs the page's console,
  its errors, and a round trip through the bridge, so a repeat shows which.
- The app shows as "chrome" (the executable's name) in the bar.
- The `screenshot` tool timed out on a background tab once ("Page.captureScreenshot
  timed out"). The AI carried on without it.
- Only Linux, X11, and a Chromium the person runs as root with `--no-sandbox`
  were tried.
