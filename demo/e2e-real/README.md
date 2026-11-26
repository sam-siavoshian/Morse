# Morse end to end, with the real AI

Two features, asked for in plain words through the Morse bar, built by the
person's real Claude Code (2.1.332, signed in) working inside Morse. Nothing
was scripted except the request text, the person's answers to the bar's
prompts, and pressing Keep or Undo. Every success below was checked by the
driver itself: it reads the page over its DevTools endpoint and the feature's
own SQLite database, never what the AI said.

Run on Linux (Xvfb desktop with D-Bus, the accessibility bus, openbox and
xcompmgr), Playwright's Chromium 158 started the way a person starts it (no
debugging port), the real service (`src/service`), the desktop shell (`app/`)
and the Morse Backend in Node mode.

```bash
node demo/e2e-real/run.mjs archive      # feature 1, with your signed-in Claude Code
node demo/e2e-real/run.mjs tabs         # feature 2
MORSE_E2E_REPLAY=<claude transcript .jsonl> node demo/e2e-real/run.mjs archive
                                        # no model: replays a recorded run's file
                                        # writes and morse tool calls through the
                                        # same real service, and checks the result
```

The header of `run.mjs` lists what it needs and its other settings.
`site/server.mjs` is the stand-in website, "Daybook": a journal page that keeps
entries in memory and shows only the five newest.

## The two features

### 1. "Keep a searchable archive of everything I write here, and add a search box that finds old entries."

**Works end to end.** Run 4 passed all 15 checks, and a replay of it without the
model passed all 15 again.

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

The "Asked to restart" shot is from the replay of run 4. In the real runs the
bar hid that prompt (bug 6 below), so the real shot shows the working screen.

### 2. "Add a button that saves all my open tabs to a list I can reopen later."

**Partly works.** The button, the saved lists and Undo work. Reopening brought
back only one tab of three.

What the AI built in run 6 (`tabs/`). Run 5 built nearly the same design:

- **In every page of the site** (`web-part.js`, scoped to the site's origin):
  each tab sends a heartbeat (`/beat`, `/gone`) to the feature. A floating
  "Tab lists" button opens a panel with "Save all open tabs" and, for each
  saved list, "Reopen all" and "Delete". Reopening uses `window.open`.
- **On the Morse server** (`backend-feature/`, id `tab-sessions`): `/beat`,
  `/gone`, `POST /save` (snapshots the live tabs), `GET /sessions`,
  `DELETE /sessions/:id`.
- **Its data**: `live_tabs`, `sessions` and `session_tabs` tables in SQLite.

| Check (run 6, then a model-free replay of run 6 with a fixed checker) | Result |
|---|---|
| A control appears | pass |
| Pressing it stores every open tab in a saved list | pass (replay; the real run's checker pressed a hidden button) |
| A "Reopen all" control appears | **fail**: the AI's client code `JSON.parse`s an already-parsed body, so the list never draws (bug 9, a briefing gap, now fixed) |
| With that one line corrected (diagnostic only), reopening brings the tabs back | **fail: 1 of 3**. Chromium's popup blocker lets a page open one tab per click |
| Undo: nothing left in any page, nothing drawn, the feature **and its data** gone from the Morse server | pass (bug 3's fix, seen working) |

| The control | Its panel (replay) | After Undo |
|---|---|---|
| ![](../../docs/screenshots/v2/e2e-tabs-control-preview.png) | ![](../../docs/screenshots/v2/e2e-tabs-panel.png) | ![](../../docs/screenshots/v2/e2e-tabs-after-undo.png) |

**Why it can't fully work yet:** while the AI works, it has tools that list
and open the browser's tabs (`web_pages`, `web_open`). The feature it leaves
behind has nothing like them. A mod part can run JS in pages it is installed on
(no tab list, and popups are limited) or draw overlay buttons that press the
app's own controls (no backend calls). So both AIs, independently, rebuilt
"open tabs" from heartbeats of the pages they could reach. That only sees the
site's own pages, and it can't reopen several tabs at once. The fix is a
runtime capability for mod parts: list the program's pages, open a page, through
the web adapter's existing program actions. Morse would run it on the service
side, never as a function any script in the page could call. It needs a
security design first (a page's scripts must not read other tabs), so it was
not rushed in here.

## Runs

| Run | Feature | AI's time | Checks | Cost (Claude Code's estimate) | What broke |
|---|---|---|---|---|---|
| 1 | archive | 0.9 min | 0/1 | $0.84 (20 turns, 3k out, 1.58M cache read, 162k cache write) | Chromium never came back after Morse reopened it (bug 1); then every tool said "process 1940 is not running" (bug 2); every `backend_call` failed (bug 4). The AI stopped and said so honestly |
| 2 | archive | 1.0 min | 11/13 | $0.30 (21 turns, 5.7k out, 1.74M cache read) | Restart: the feature never came back (bug 5). The AI posted six made-up journal entries into the person's page to test (bug 7). One failure was my checker's |
| 3 | archive | 0.7 min | 8/13 | $0.27 (14 turns, 4.2k out, 1.41M cache read) | Posts in the live page weren't archived until a reload (not reproduced, see below); the kept mod pointed at a deleted folder (bug 8) |
| 4 | archive | 1.0 min | **15/15** | $0.38 (25 turns, 6.2k out, 2.27M cache read) | nothing |
| 5 | tabs | 0.9 min | 4/4, then the checker crashed | $0.29 (16 turns, 6.5k out, 1.43M cache read) | My checker closed every tab, which quits Chromium |
| 6 | tabs | 1.1 min | 7/10 | $0.31 (18 turns, 6.6k out, 1.74M cache read) | Checker pressed a hidden button; the AI's list never drew (bug 9); reopening is limited (see above) |

Six real runs in all, about $2.39 of tokens (Claude Code's `total_cost_usd`;
on a subscription this is not billed per run). Each whole run, including the
checks and the restart, took 1–3 minutes. Input tokens are tiny because almost
everything is a cache read of the briefing, the tool list and the conversation.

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
   (`src/agent/bridge.js`; `tests/agent/mcp-server.test.js`).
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

Also: the runner now passes Claude Code's token and cost report through to the
`done` event (`src/agent/runners/claude-code.js`, `cli.js`; the figures above
come from it), and the fake `claude` used in tests can replay file writes,
which the replay mode uses.

## What still doesn't work, or isn't known

- **Mod parts can't act on the program at runtime** (list or open tabs and
  windows). That is why feature 2 is limited (see above).
- **Run 3's lost posts are unexplained.** In run 3, entries posted in the live
  page during the preview never reached the feature; after a reload they did.
  The same mod, replayed four ways (with the relaunch, real input events, the
  bar open, a delay), archived every post. Run 4's code, written differently,
  worked. It may have been a bug in that AI's code that the replays hide, or a
  timing problem in Morse's page bridge. The driver now logs the page's console,
  its errors, and a round trip through the bridge, so a repeat shows which.
- **The fixes for bugs 6 and 9 were checked by tests and replays, not by a new
  real run.** Six real runs was the budget.
- The app shows as "chrome" (the executable's name) in the bar.
- The `screenshot` tool timed out on a background tab once ("Page.captureScreenshot
  timed out"). The AI carried on without it.
- Only Linux, X11, and a Chromium the person runs as root with `--no-sandbox`
  were tried.
