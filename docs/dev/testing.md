# Testing

```bash
npm test
```

That runs the whole suite with `node --test`, one folder per `src/` area:

```
tests/targets/    discovery, classification, header/plist/asar parsing (fixtures)
tests/rea/        ReaClient over a fake MCP server, dossier build/load, provisioning
tests/adapters/   the adapter registry, boundaries, web discovery, live web/native
tests/mods/       mod v2 schema, store, apply/revert, safe start, migrate
tests/agent/      briefing, the `morse` MCP server, the runners
tests/backend/    the Morse Backend server, manager, transcribe, Docker, lyrics example
tests/service/    the JSON-RPC service, the CLI, unit tests
tests/app/        the desktop shell plumbing
tests/integration/ end-to-end over the real service
```

`npm test` first checks free disk space (`tests/helpers/disk.js`). Browser
profiles and app copies are big, and a full disk makes Chromium crash in ways
that look like real failures. So the run stops if the temp folder has less
than 2 GB free (change it with `MORSE_TEST_MIN_FREE_GB`). Each test has a
5-minute limit, so a stuck test fails instead of blocking the run.

CI (`.github/workflows/ci.yml`) runs `npm test`.

## What runs for real, and what skips

Most tests use fixtures and fakes, so they run anywhere, including Linux CI
with no display and no optional dependencies. Tests that need something real
**skip with a reason** when it isn't there:

| Test | Needs | Skip reason when absent |
|---|---|---|
| `adapters/native-live.test.js` | the `frida` module and a C compiler | "frida not installed" / "no C compiler" |
| `adapters/web-live.test.js` | Playwright/Chromium | "playwright/Chromium not available" |
| `rea/real.test.js` | REA resolvable, and `demo/electron-app` | "REA not available" / "demo/electron-app missing" |
| `backend/docker.test.js` | a Docker daemon | "docker daemon not available" |
| `integration/e2e.test.js` (real agent) | Claude Code signed in | skipped unless `claudeSignedIn()` |
| `targets/real.test.js` | a platform/`/proc` | skips on the wrong platform, or cleanly when `/proc`/`ps` are absent |

On a machine with none of these, `npm test` checks the logic of every area
and skips the live tests. With Frida, Chromium, REA, Docker or a signed-in
agent, those run for real too.

## Test helpers

New tests use `tests/helpers/`:

- `home.js` — import it first: each test file gets its own `MORSE_HOME` (never
  your `~/.morse`), set before any service module reads it, plus a `tempDir()`
  for scratch folders removed when the process ends, however it ends.
- `disk.js` — the free-disk guard described above.

Tests are safe to run in parallel, several checkouts at once included: each
file has its own home, servers and ports are picked by the OS, and tests wait
on real conditions rather than sleeping.
