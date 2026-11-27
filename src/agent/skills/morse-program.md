# Skill: the program capability (acting on the browser's tabs)

Read this when the feature must act on the program's OTHER tabs at runtime — list
every open tab, reopen tabs the person saved, close or focus a tab. A plain web
part can only touch the pages it is installed on; this capability lets your SAVED
feature reach the program's tabs through Morse, safely and revocably.

## When you need it
"Save all my open tabs and reopen them later", "a button that closes duplicate
tabs", "jump to the tab playing audio". While you build, web_pages / web_open /
web_program list and open tabs for you — but the feature you leave behind has
none of that unless you declare this capability on its web part.

## Declaring it
Add `program` to the web part, listing ONLY the actions the feature uses:

    { kind: "web", js: "…", program: ["tabs.list", "tabs.open", "tabs.close", "tabs.focus"] }

Allowed actions: tabs.list, tabs.open, tabs.close, tabs.focus. The person sees
what you declared in the saved mod — declare the minimum.

## Using it — morse.program.tabs

    const tabs = await morse.program.tabs.list();      // [{ id, title, url, windowId }]
    const tab  = await morse.program.tabs.open(url);   // { id, windowId, url }
    await morse.program.tabs.focus(tab.id);            // { focused, id }
    await morse.program.tabs.close(tab.id);            // { closed, id }

`morse.program` exists ONLY inside a part that declared `program`; there is no
global for it, and no page script can reach it. Register teardown with
morse.cleanup(fn) for anything you start (a tab watcher, a loop).

## What you get and don't
- list gives ONLY id/title/url/windowId of the program's own tabs — never page
  content, cookies, passwords or other sites' data; the program's password,
  payment and security pages are not listed at all.
- close works ONLY on a tab this feature opened (track the ids open returns).
  focus can bring any tab you can see forward; it changes nothing else.
- open goes through the program, not window.open, so you can reopen several
  saved tabs from ONE user click without the popup blocker dropping all but one.
  If the program refuses to open a page, the call rejects with the reason.
- No window sizing, downloads, site permissions, security settings, or
  navigating the person's existing tabs — those stay with the build-time tools.

## Save-my-tabs, end to end
1. Backend feature (see the Morse Backend skill): routes POST /save (store a
   snapshot the client sends), GET /sessions, DELETE /sessions/:id; tables for
   sessions and their tabs.
2. Web part, scoped to wherever your UI lives, program:["tabs.list","tabs.open"].
   "Save": const tabs = await morse.program.tabs.list(); then
   morse.backend("<id>").post("/save", { tabs }). "Reopen all": fetch the saved
   list, then for (const t of list) await morse.program.tabs.open(t.url) — all
   from the one click, so every tab comes back.
3. Preview the web part(s) plus { kind:"backend", feature:"<id>" } together;
   verify by reading your feature back and by watching the tabs open for real.
