# Working on Morse

Rules for anyone changing this repository, people and coding agents alike.
`CLAUDE.md` points here.

## Before pushing

1. **Push straight to `main`.** No pull request and no Greptile review: a change
   goes to `main` once its checks pass locally. A short-lived local branch is
   fine for work in progress; bring it into `main` with a fast-forward or a
   merge (no rebase of pushed commits, no force-push: `main`'s rules refuse
   both). Commit in small steps with messages that say what changed and why.
2. **Prove it works.**
   - Write a test that fails without the change and passes with it.
   - Anything a person goes through gets an end-to-end test: `tests/integration/`,
     or the real-agent runs in `demo/e2e-real/` and `demo/e2e-native/`.
   - Anything on screen gets screenshots of the built app, in light and dark:
     - the overlay and the Morse window: `app/shots.js`, saved in `docs/screenshots/v2/`
     - the website: desktop (1440 px) and phone (390 px)
   - A big feature or a bug fix also gets a recording.
3. **Follow the design kit exactly.** UI is built only from `@sam/design-system`
   components and tokens. `bun run check` (it runs sam-design-check on
   `app/renderer`) must pass.
4. **Note what people will notice.** Add a line under "Unreleased" in
   `CHANGELOG.md` in the same commit, and move the version up: `package.json`
   for the service and CLI, `app/package.json` and `app/renderer/package.json`
   for the desktop app.
5. **Plain words.** Follow `docs/WRITING.md` and the kit's voice guide.
   `bun run test` scans docs and app text for jargon and hype words.

## Pushing

6. **Run the checks on the current head.** `bun run check` and `bun run test`
   (at the repo root) must pass. There is no CI: these local runs are the
   check. Bun only runs the scripts: the tests run on Node (`node --test`), as
   Morse does.
   - Never push with a failing test, and never skip, disable or loosen one to
     get green. Find the cause.
7. **Bring your work up to date with `main` first.** Other people and agents
   push to `main` too: fetch, merge `origin/main` in, run the checks again,
   then push. If two changes touch the same thing, the second one is tested
   again on top of the first.

## After pushing

8. **Watch the release.**
   - The website deploys from `main` through Vercel (`vercel.json`). Check the
     new build is live and the site works, phone width included.
   - Desktop releases reach users through auto-update, so a bad release
     spreads by itself. Check it installs and updates on each OS before you
     publish the feed.
9. **If anything goes red after the push,** fix it at once or roll it back,
   and say what happened.
