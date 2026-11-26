# The program capability — a saved feature acting on the browser's tabs

A mod's web part runs JavaScript inside the pages it is installed on. By design
that code can touch only those pages: it cannot see, open or close the
program's other tabs. That is the right default — a page's scripts must never be
able to read or open other tabs, or any website could spy on what else a person
has open.

But some features genuinely need it. "Save all my open tabs to a list I can
reopen later" is the motivating case (see `demo/e2e-real/`): while the agent
*builds* the feature it has `web_pages` / `web_open` to list and open tabs, but
the saved feature it leaves behind had no equivalent, so it could save tabs but
not reopen them, and rebuilding "list tabs" from page heartbeats only ever saw
the site's own pages.

The **program capability** closes that gap: a small, mediated, declared and
revocable way for a saved feature's own code to act on the program's tabs
through Morse — never a function arbitrary page scripts can call.

## The security model

The capability is modelled on `morse.backend` (see
`src/adapters/web/backend-bridge.js`), with one extra guarantee that the threat
here demands.

**Declared by the mod.** A web part asks for the capability by listing the
actions it needs on the part itself:

```jsonc
{ "kind": "web", "js": "…", "program": ["tabs.list", "tabs.open"] }
```

`src/mods/schema.js` validates `program`: it must be a non-empty array drawn
from the allowlist `PROGRAM_ACTIONS` (`tabs.list`, `tabs.open`, `tabs.close`,
`tabs.focus`), and the part must carry `js` to use it. A mod is data the person
keeps, so the declaration is the person's consent, visible in the saved mod.

**Granted to that mod's code only, with a secret token.** The backend bridge
gates on "a mod declared this feature" + "a part is on this page": any script on
such a page may reach a granted feature. That is too loose here — a third-party
script (an ad) on a page where a tab feature is installed could then list the
person's other tabs. So the program capability is tied to a **capability
token**:

- When a web part that declares `program` is applied, `src/mods/apply.js` calls
  `sessions.web.grantProgram(actions)` (mirroring `grantBackend`). The web
  adapter mints a random token and records it in a Node-side map,
  `token → { actions, opened-tab-ids }`. The token **lives only in Node.**
- The token is injected into **that part's kit code only.** `apply.js` passes it
  to the part's `apply()` as `part.programToken`; the adapter threads it into
  the part's generated source (`kit.js` `runNowSource` / `onNewDocumentSource`),
  where `__morseKit.run(id, fn, { program: token })` stores it on the part's
  record. `kit.js` hands the part body `morse.program`, a closure that carries
  the token. The token is **never written to a page global, a DOM attribute or
  anything a co-resident script can read**; it is present only inside the
  `Runtime.evaluate` / `addScriptToEvaluateOnNewDocument` sources, which page
  scripts cannot read back.
- The page-side shim (`program-bridge.js` `PROGRAM_SHIM`) exposes a global
  `__morseProgramCall(token, action, args)` that just forwards to the Node
  binding `__morseProgramBinding`. It holds **no** privilege: without a valid
  token the Node side answers with nothing. So even though the call function is
  a global, it is useless to a script that never received the token — i.e. every
  script but this mod's.

**Mediated by Morse.** The binding call carries `{ token, action, args }`. The
Node side (`program-bridge.js`) checks: the page may call now (`allow()`, the
same gate backend uses — defence in depth), the token is a live grant, the
action is one the grant holds, and the action is on the allowlist. Only then
does it run, through the web adapter's **existing** program actions
(`program.js` `feature.*`), and resolve the answer back into the same execution
context the call came from.

**Revoked with the mod.** Reverting the web part removes it
(`removePart` → `programGrants.delete(token)`), and `apply.js` also stores the
grant's `release` on the mod's transaction, so `revertTransaction` revokes it.
Undo, Stop, closing without Keep, and session teardown all revert the preview's
parts, so the token stops working at once, on every page. Keeping a mod re-applies
it through the watcher with a **fresh** token; a reverted token never comes back.

Because the grant rides on the web part, the existing service/mods apply and
revert paths grant and revoke it — `src/service/attach.js` and
`src/service/sessions.js` need no program-specific code: they already share the
web attachment and revert previews/kept mods, which is exactly when a program
grant should appear and disappear.

## What a feature can do — the API

Inside a declaring web part's `js`, `morse.program.tabs` offers:

```js
// list the program's own open tabs — id/title/url/windowId only
const tabs = await morse.program.tabs.list();
//   -> [ { id, title, url, windowId }, … ]

// open a tab (returns the new tab); close one this feature opened; focus one
const tab = await morse.program.tabs.open("https://example.com/");  // { id, windowId, url }
await morse.program.tabs.focus(tab.id);                             // { focused, id }
await morse.program.tabs.close(tab.id);                             // { closed, id }
```

Reopening several saved tabs works from one user click: Morse opens each through
the program's debugging channel, **not** the page's `window.open`, so the
browser's per-gesture popup limit does not apply — which is precisely why the
demo's "only 1 of 3 tabs reopened" problem goes away. If the program itself
refuses to open a page, the call rejects with the reason.

## The boundaries (kept from Morse's existing limits)

- `tabs.list` returns **only** `id`, `title`, `url`, `windowId` of the program's
  own pages. Never page content, the DOM, cookies, passwords or other sites'
  stored data.
- It **omits** the pages Morse never touches: password/payment pages
  (access `none`), the program's own security settings (access `read`),
  DevTools and extension pages. A feature cannot even learn those are open.
- A feature may `close` **only a tab it opened** (tracked per grant); closing any
  other tab is refused. `focus` may bring forward a tab the feature can see (it
  only ever has ids it got from `list`/`open`) and changes nothing else.
- No window/security/download/permission actions, no navigation of the person's
  tabs — those stay with the agent's `web_program`, scoped to a build session.
- A single grant may hold at most 50 tabs open at once.

## Where it lives

| File | Role |
|---|---|
| `src/mods/schema.js` | `PROGRAM_ACTIONS`; validates `program` on a web part |
| `src/mods/apply.js` | grants per web part (`grantProgram`), injects the token, revokes on revert (mirrors the backend grant) |
| `src/adapters/web/program-bridge.js` | the Node-side bridge: token check, action allowlist, resolve; `PROGRAM_SHIM` |
| `src/adapters/web/program.js` | `feature.{ listTabs, openTab, closeTab, focusTab }` — runtime primitives reusing the adapter's own open/close/list, **not** recorded in the mod's revert set |
| `src/adapters/web/kit.js` | exposes `morse.program` carrying the per-part token; clears the globals on dispose |
| `src/adapters/web/index.js` | `grantProgram(actions)`, mints/injects on apply, installs the program bridge per page, revokes on `removePart`/`detach` |
| `tests/adapters/web-program-capability-live.test.js` | proves it against a real Chromium; skips without one |
| `tests/mods/mods.test.js` | schema + apply/revert grant wiring (no browser needed) |

## The agent side (handled separately)

The coding agent that *builds* features is being rewritten; it must be told this
capability exists and how a feature uses it. The intended wiring is a one-line
mention in the web-part section of the briefing (`src/agent/briefing.js`), the
`program` field on the web-part schema in `src/agent/tools.js`, and a short skill
(`src/agent/skills/`, registered in `src/agent/skills/index.js`) — see the
hand-off notes accompanying this change for the exact text.
