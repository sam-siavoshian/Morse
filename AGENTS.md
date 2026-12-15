# Working on Morse

Rules for anyone changing this repository, people and coding agents alike.
`CLAUDE.md` points here.

## Before the PR

1. **Branch from `main`.** Group related work into one medium-size PR. Small
   changes (docs, copy, a comment) can skip the PR and go straight to `main`,
   but only once their checks pass locally. Note that `main`'s branch rules
   only accept changes that come in through a PR.
2. **Prove it works.**
   - Write a test that fails without the change and passes with it.
   - Anything a person goes through gets an end-to-end test: `tests/integration/`,
     or the real-agent runs in `demo/e2e-real/` and `demo/e2e-native/`.
   - Anything on screen gets screenshots of the built app, in light and dark:
     - the overlay and the Morse window: `app/shots.js`, saved in `docs/screenshots/v2/`
     - the website: desktop (1440 px) and phone (390 px)
   - A big feature or a bug fix also gets a recording.
3. **Follow the design kit exactly.** UI is built only from `@sam/design-system`
   components and tokens. `npm run check` in `app/renderer` (sam-design-check)
   must pass.
4. **Note what people will notice.** Add a line under "Unreleased" in
   `CHANGELOG.md` in the same commit, and move the version up: `package.json`
   for the service and CLI, `app/package.json` and `app/renderer/package.json`
   for the desktop app.
5. **Plain words.** Follow `docs/WRITING.md` and the kit's voice guide.
   `npm test` scans docs and app text for jargon and hype words.

Morse's own limits hold for every change. It works only on the user's own
processes on their own computer. It never helps get around DRM, licence checks,
paywalls, anti-cheat or OS protections. It reports a protection and stops. It
never touches a vendor's servers. Don't add features, tools, prompts or
marketing that go past these limits.

## The PR

6. **Open it against `main`.** The PR body says how each of these was met:
   - **It works:** the tests and screenshots that prove it.
   - **Design system:** kit only, and `npm run check` is clean.
   - **Easy to use:** what the person sees, in steps.
   - **Plain words:** checked against `docs/WRITING.md`.
7. **Watch it until it's done.**
   - Read every review comment.
   - Fix what's real, or answer why not.
   - Resolve each thread.
   - Repeat until every thread is resolved and `npm run check` and `npm test`
     (at the repo root) pass on your machine. There is no CI: these local runs
     are the check.
   - Greptile must score the PR 5/5 before merging.
   - Never skip, disable or loosen a test to get green. Find the cause.

## Merging

8. **Bring the branch up to date with `main`.** Merge `main` in (no rebase, no
   force-push), push, and run `npm run check` and `npm test` again.
9. **Merge into `main`** once both pass on the current head, every comment is
   handled and Greptile gives 5/5.
   - Never merge with a failing test, and never skip one.
   - If two PRs touch the same thing, merge one. Then bring the other up to date
     and run the tests again first.

## After merging

10. **Watch the release.**
    - The website deploys from `main` through Vercel (`vercel.json`). Check the
      new build is live and the site works, phone width included.
    - Desktop releases reach users through auto-update, so a bad release
      spreads by itself. Check it installs and updates on each OS before you
      publish the feed.
11. **If anything goes red after the merge,** fix it at once or roll it back,
    and say what happened.
