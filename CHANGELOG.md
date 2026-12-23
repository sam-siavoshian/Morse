# Changelog

Morse's version lives in `package.json`; `morse --version` prints it.

Add what people will notice under "Unreleased", then move it under a new
version number with the date when you cut a release.

## Unreleased

## 2.1.30 (2026-12-23)

- **A feature no longer starts twice on a page that takes a moment to load.**
- **A feature that goes on just as you leave for another site no longer ends
  up on that site.**

## 2.1.29 (2026-12-23)

- **A website no longer reaches the data of features it has nothing to do
  with.** A page with one of your features on it could ask for more than it
  should. Morse now checks which page is asking, each time. A site can still
  ask for the data of a feature that is on it, and for data that feature
  itself uses. You don't have to load any page again, except one its site keeps
  in a sandbox and that was open before Morse started. If a feature used
  another one's data in a way that no longer works, Morse tells you, once
  each time it runs, and you can ask it to fix that feature.
- **A feature for all of a site, like `*.example.com/*`, stays on that site.**
  It could come on at another site that had the name further on in its address.
- **A feature that hears an app stops when you turn it off.** It could go on
  until you closed the app. It also stops when you go to a page the feature
  isn't on. If another feature on the same page uses the same data, it goes on
  until that one is off too.
- **Stop also counts right after you said yes.** If you pressed Stop just
  after Allow, Morse could still write the file or make the copy of the app. A
  command that was already running went on to its end. Now the file stays as it
  was, no copy is made, and the command is ended, with every program it
  started. Stop on a question about reopening the app no longer counts as a no
  for later requests.
- **Nothing more happens after a Stop while Morse waits for something.** With
  autopilot, an app could still close and open again, or a new part could go on
  your server, after you pressed Stop. Now Morse leaves the app as it is, and
  what was half done is taken back.
- **A part Morse put on your server for a change goes when you don't keep the
  change.** After Stop or Undo it could stay there. And a part that was on your
  server before stays, also when the server was off as Morse began.
- **Morse tells you in its own window before it records it.** If you had Morse
  before 2.1.28, the 30 days start once you have seen the notice there. The
  switch to turn it off is beside it.
- **A Mac app no longer crashes when Morse closes with a button of yours in
  it.** If a feature had put a button in the window of a Mac app and Morse
  quit, updated or stopped just then, the app could go down with it. Now the
  button is taken out and the app runs on. Undo and quitting Morse also no
  longer wait for a dialog that such a button opened. If the app hangs just
  then, Morse goes back into it a moment later instead of at once.

## 2.1.28 (2026-12-22)

- **Morse can see where people get stuck.** With "Share usage and crash
  reports" on, Morse records how its own windows are used: the buttons, the
  pointer and the clicks, with the words hidden. It never records the app under
  the bar, what you type or what Morse answers. If you already have Morse, it
  tells you first, and starts 30 days after you have seen that. The same switch
  turns it off.
- **Reports say what kind of thing you asked for**, like "export" or "timer",
  worked out on your computer. Your words still aren't sent. They also say
  which plan you have and what you paid.
- **The website asks before it uses analytics cookies** where the law says it
  must, and "Cookies" at the foot of every page changes your choice.

## 2.1.26 (2026-12-21)

- **Old copies of an app don't pile up.** When Morse reopens an app as a copy
  it can get into, the copy stayed behind after you were done, and opening the
  app by name could start that old copy instead. Morse now clears an app's old
  copies that aren't running before it makes a new one.

## 2.1.25 (2026-12-21)

- **Buttons Morse adds land on the app's own window.** In an app that keeps
  a floating panel open, like ChatGPT's helper, Morse could put a button on
  that panel instead, even above the top of the screen where you couldn't
  press it. It now uses the window you see in front.
- **Panels Morse adds over a Mac app can run scripts.** A panel that
  searched files through Finder said it couldn't search, every time, because
  Morse refused the call over a detail that was never written down.

## 2.1.24 (2026-12-21)

- **Buttons Morse adds over a Mac app show up at once, in the right place.**
  The first time one was shown it was empty and too low on the screen, until
  the app's window moved or you came back to it.
- **Morse no longer presses its own Keep.** While checking its work on a Mac,
  Morse types in the app under its bar. The bar still had the keyboard, so
  those keys went to the bar, and a Return there kept the feature before you
  had tried it. The bar now lets go of the keyboard while Morse types and lets
  clicks through while Morse clicks, and takes them back right after. If it
  can't, Morse types nothing.

## 2.1.21 (2026-12-21)

- **The bar shows when you open Morse.** Opened by hand, Morse could put its
  bar on screen with nothing in it: you saw no bar, and what you typed went
  nowhere. Morse now waits for the bar to be ready and then fills it in.

## 2.1.20 (2026-12-20)

- **Morse no longer quits by itself while updating on a Mac.** Closing its bar
  or a panel could end Morse at once. When that happened on the way into an
  update, the update wasn't installed and Morse stayed closed until you opened
  it. The bar and panels now close cleanly.
- **Show me says where a feature is when there's nothing to point at.** In
  2.1.19 that message never reached the bar, so nothing seemed to happen.

## 2.1.19 (2026-12-21)

- **Show me takes you to the feature.** Press Show me on a feature and Morse
  moves out of the way into the corner, brings the app to the front, finds
  the tab the feature is in, opens the page or menu it lives in when it
  isn't open, and rings it. When there's nothing on screen to point at (a
  shortcut, a change inside the app's code), Morse says where it is instead.

- **The list of apps opens at once.** Morse keeps the list of open apps
  ready, so the dropdown shows it the moment it opens and refreshes it
  behind the scenes. On macOS it reads the open apps from the system
  directly instead of asking System Events, which was slower.

## 2.1.18 (2026-12-21)

- **Morse gets into Chrome and other apps macOS locks.** On a Mac, most apps
  from a developer, Chrome among them, are signed so no other program can
  get into them as installed. Morse used to try, fail, and end with nothing
  built. Now it offers to reopen the app as a copy it can get into: the app
  closes and the copy opens with the same data, and a browser with your tabs.
  The app on your computer isn't changed. Apps macOS protects as part of the
  system (Messages, Safari) can't be got into at all, and Morse now says so
  at once and builds from outside the app.
- **One request has no spending limit of its own.** With a Morse account a
  request stopped once it had spent 1,000 credits ($10). Now your balance is
  the only limit: a request runs until it is done, you stop it, or the
  credits run out.

## 2.1.17 (2026-12-20)

- **Panels Morse adds over an app aren't blank on a Mac.** A panel with a
  search box, a list or a form showed its title and nothing else, and so did
  a page Morse added to its own window. macOS refused to run the page inside.
  Both now show and work.
- **No more stray asterisks in the bar.** What Morse says when it's done could
  show the marks an AI puts around bold words. The bar now shows only the
  words.

## 2.1.16 (2026-12-20)

- **"Try it" now means it's ready.** The bar said "Try it" the moment a
  feature first showed in the app, while Morse was still checking and fixing
  it. It now says "Checking" and what Morse is doing, until Morse is done.
  You can still keep or undo the feature meanwhile, and Undo stops the work.
- **Morse says when a feature isn't on screen.** A button drawn over an app
  whose window Morse couldn't find was still offered with "Try it". The bar
  now says "Not on screen" and what to do, and changes to "Try it" when the
  window shows. The same when the app was closed meanwhile.
- **A feature no longer vanishes when you keep it.** Some features add their
  button only when it isn't there yet. Keeping one took the button away
  until you turned the feature off and on.
- **A saved feature stays on when an app drops its connection.** Morse
  turned it off as if it were broken. Now it connects again and puts the
  feature back. A feature kept after Morse had already reopened the app for
  an earlier request also comes back when you restart the app.
- **An app Morse can't reach is reopened once, not again for each step.**

## 2.1.15 (2026-12-20)

- **Morse is open source.** The code is under the GNU Affero General Public
  License v3.0: use it, change it and share it, at work too. If you share a
  changed version or run it for others, offer them its code. The terms of
  service say the same, and now cover only your account, credits and Morse's
  online services.

- **The website answers the question first.** Each idea page now starts by
  saying whether the app already does it on a computer, how, and where that
  comes from, then how to add it with Morse. Pages for things apps have
  since built in say so. New pages list what Spotify, Discord and Apple
  Notes are missing, and every way to change an app on your computer.

- **A request runs until the work is done.** One request used to stop at 60
  steps, 300 actions or 30 minutes, and a big feature could end there half
  built. Those limits are gone: Morse works until the feature is built, you
  stop it, or the credits run out. When few credits are left it shows what
  works so far, to keep or undo, before they are gone. With a Morse account
  one request still stops at 1,000 credits ($10).
- **A busy minute no longer ends a request.** When Morse takes steps faster
  than an account allows in one minute, it waits for the next minute and
  goes on.

## 2.1.14 (2026-12-20)

- **Choosing an app is a small dropdown.** The app's name at the top of the
  bar opens a short list over the bar, with a search field: Morse, your
  sessions and your open apps. Before, the list took over the whole bar.
  Opened with no app behind it, Morse shows the same dropdown, open.

- **A feature you ask for in Morse itself gets built too.** Asked for a
  feature that watches how you use your apps and suggests what to add to
  them, Morse once offered to watch one task if you showed it one. Now it
  builds the page in the Morse window and the part that does the work, and
  it no longer offers to do a feature's job once by hand in the chat.

## 2.1.13 (2026-12-20)

2.1.12 was tagged but never published (its Windows build failed), so 2.1.13
is the first release with these changes.

- **Updates no longer wait while you look at Settings.** Morse restarts into
  a downloaded update by itself, but it waited while the Morse window was in
  front, so opening Settings to watch the update kept it from ever happening.
  Now only a request Morse is working on holds it back, and if you were
  looking at Settings it comes back in front on the new version. The row says
  "Waiting for Morse to finish…" while a request runs, and Restart now still
  restarts at once.
- **Morse builds what you ask for. It no longer reaches for the app's own
  settings.** Asked for a glass look in a browser, Morse once went to the
  browser's settings and installed a theme. Now it treats every request the
  way an engineer on that app would: it works out what you mean, breaks it
  into steps, learns how the app is built, and writes the feature into the
  app itself, with a switch of its own where the app keeps its switches. It
  never installs an extension or a theme, never changes the app's settings
  for you, and never sends you to them. If part of a request can't be
  built, Morse says what it tried.
- **Asked for a feature, Morse builds it instead of telling you where the
  app's menu is.** Asked to add translation to texts in Messages, Morse once
  replied with how to Control-click a message and choose Translate. What the
  app already has is now where Morse starts, not its answer: it builds the
  feature in, so it is there by itself. If a request ends with nothing
  built, Morse checks its own answer once before you see it.
- **A request about a browser is about the browser.** Morse now builds for
  the browser's own pages (settings, new tab, history, downloads) and the
  bars around them, not for the website that happens to be open in the tab.
  A page pattern written with the browser's own name (`brave://settings`)
  reaches the same pages as `chrome://settings`.
- **A long request shows what it has before it runs out of steps.** Morse
  keeps the last steps of a request for showing you what works and saying
  what is missing. Before, a request that spent all its steps studying an
  app stopped with nothing to show. And a request that stops at its step
  limit after it has shown a change now ends with that change to keep or
  undo, not with "Didn't work".
- **More on the website.** 96 more idea pages, one for each
  feature people search for in an app (Spotify stats, folder sizes in File
  Explorer, exporting Apple Notes and more), listed app by app on /ideas.
  The docs are on the site now, at /docs, and /alternatives sets Morse next
  to Spicetify, BetterDiscord, Vencord and Cheat Engine, with when each one
  is the better pick.

## 2.1.11 (2026-12-20)

- **Updates install and reopen by themselves, every time.** Restarting into
  an update often closed Morse and left it closed, with the update not
  installed, so you had to open it again yourself. Now Morse installs the
  update and opens again on its own.
- **Restart to update does it now.** Pressing it, or clicking the "ready"
  notice, restarts into the update straight away, even while Morse is working
  on something. When Morse restarts by itself, it still waits until you're
  done.

## 2.1.10 (2026-12-20)

- **The Morse window is a normal window.** It opens bigger, you can resize it
  and move it like any other window, and it opens where you left it next time.
- **Your features show their app's icon.** Each app on the Features page shows
  its own icon, and a feature on a website shows the site's icon. Older
  features no longer land under "Other apps": they're grouped by their app or
  site.

- **Changes to native apps go inside their window.** The buttons, fields
  and labels Morse adds now sit in the app's own toolbar or panel, made of
  the app's own controls, in its light or dark look, and they move with the
  window. This works in Mac apps, in Windows apps built from standard
  Windows controls, and in GTK apps (many Linux apps). Clicking one can run
  the app's own functions and reach your Morse Backend. Apps that draw their
  own controls still get the panel over the window.
- **Morse learns how the app talks to its server.** While building a
  feature, Morse can now hear which addresses the app calls, what it sends
  and what comes back (never the content itself), and which part of the app
  called each one. Features it builds can answer the app in its own shape, so
  the app's own screens show them.
- **New parts match the app's look.** Morse reads the app's colours, fonts
  and its own button and field styles before it draws anything new.
- **Morse can check what a feature saved.** It can look in a feature's
  database while building, so it sees what was stored, without changing it.
- **Sharing a feature shares all of it.** An exported feature now includes
  the part that runs on your Morse Backend, so it works on the other
  computer. It still arrives turned off. Features that would run commands
  or open your folders can't be shared this way.
- **Features can send you notifications.** A feature can now tell you when
  something happens, such as a price drop or a failed build, even with the
  app it belongs to closed. A feature can send at most five a minute.
  Clicking one opens your features in Morse.
- **Your features' data is backed up.** Morse keeps copies of each feature
  and everything it saved: before each new version of it, and once a day
  when something changed, for a week. If an update to a feature loses
  data, Morse can put the feature back as it was.
- **Features can search by meaning.** A feature can find the note about
  money owed even when no note says "invoice". It runs on your computer,
  inside the feature's own storage.
- **Better feature ideas and fuller reach.** Morse's idea writer and builder now know about every way Morse can reach an app — live screen reading, audio and virtual mic, local network rules, terminals, 3D games, multi-app workflows, and local tools — and the website and README show them too.

## 2.1.9 (2026-12-20)

- **A smaller app list.** Choosing an app is now one short list you can type
  in. Apps where Morse is working show how it's going, with a check on the one
  on screen and an X to end it. Press the app's name at the top to open the
  list, and again to go back.
- **The Morse window opens above the bar.** Pressing Settings in the bar used
  to open the Morse window behind it, with its bottom hidden. Now it opens
  just above the bar, and gets shorter when there isn't room.
- **The first idea shows the moment the bar opens.** The empty box used to
  show "Add a feature to …" for a second and a half, and the first time you
  opened an app it waited on Morse's server for 2 to 4 seconds more. Now an
  idea starts typing in the bar's first frame. Morse keeps the ideas it has
  waiting for each app, so they're ready after a restart or an update too. The
  first time you open an app with Morse, it starts with its own list, and
  Morse's server's ideas follow from the second one on.

- **Ideas on the website.** New pages show how to add the features people
  search for most: Spotify lyrics translation, live translation in Zoom and
  Teams, iMessage and Discord translation, scheduled messages in WhatsApp
  and Discord, a Spotify sleep timer, and cheat menus for games. A page of
  ideas for every kind of app is linked from the foot of every page. The
  site's old addresses now lead to trymorse.xyz.

- **The menu bar icon opens Morse.** Clicking Morse in the menu bar now opens
  the bar over the app you're in, like the shortcut. Click it again to put the
  bar away. Its menu used to hold your features, the server switch and more;
  right-click it now for just Settings and Quit. On Linux any click shows that
  menu, with Open Morse at the top.
- **Your features are in the Morse window.** The Features page lists them by
  app, each with a switch to turn it off or on, and Remove. The data each one
  keeps and the sites it reaches are on its row. What you added to Morse
  itself, pages and items, is listed above them.
- **A simpler Settings page.** Pick an app, Reduce motion and Run the server
  with are gone: the bar, the shortcut and the menu bar icon open Morse over
  your apps, Morse follows your computer's reduce motion setting, and the
  server picks how to run by itself. Settings now says when another app has
  taken Morse's shortcut. Changes to Morse never restyle the Settings page, so
  its switch is always there.

## 2.1.7 (2026-12-20)

- **New ideas every time you open Morse.** The empty box used to type the
  same short list. Now Morse writes new ideas for the app in front of you each
  time: the features that app's users have asked for and never got. A few big
  ones, some new buttons and panels, and a quick shortcut or two. It leaves out
  what the app already has, what you already built and what it showed you
  lately. Press Tab to take the one on screen. Ideas are free and don't use
  your credits. Signed out or offline, Morse shows its own list, now rewritten.
- **The Dock icon opens Morse over your app.** Clicking Morse in the Dock now
  brings up the bar over the app you were just in, ready to type, instead of
  the Morse window. With no app open, it shows the list of apps to choose
  from. The Morse window is still in the menu bar icon's menu.
- **Morse works over full-screen apps again.** Opening Morse over an app in
  full screen (the shortcut, the Dock, or the menu bar icon's "Open Morse
  here") used to send you back to the desktop to see it. The bar and what
  Morse draws over apps now appear right over the full-screen app, and the
  app stays in front.

## 2.1.5 (2026-12-19)

- **Updates install themselves.** Once a new Morse has downloaded, Morse
  restarts into it on its own as soon as you're not using it (no bar open,
  nothing running, waiting on you or waiting to be kept, the Morse window
  not in front), and opens again behind the app you're in. If the Morse
  window was open, it comes back, and a quiet notice says Morse updated. No
  more "Restart to update" to remember. This starts with the update after
  2.1.5: getting to 2.1.5 still installs the old way, when you quit or
  choose Restart to update.

## 2.1.4 (2026-12-19)

- **Closing Morse no longer loses your work.** Esc, Close or the shortcut
  only put Morse away. It keeps working, and a change you haven't kept stays
  on the app. Press the shortcut over the same app and Morse is where you
  left it: the request, the steps, a question waiting for you, or the change
  to keep or undo.

- **Minimize.** While Morse builds, shrink it to a small bar in the corner of
  the screen. It shows what Morse is doing and for how long, then "Needs you"
  or "Ready to try". Open brings the whole bar back where it was.

- **Your sessions, in one list.** Choose an app (press the app's name at the
  top) now lists every app Morse is open in, with how each is going. Open one
  to go to it, or end it. Ending one that is still working or has a change to
  keep asks first.

- **A notice when Morse is done.** If Morse is out of sight when it needs you,
  finishes or hits a problem, a quiet notification says so. Click it to go
  back.

- **No more daily limit on Morse's models.** Your credits are all there is:
  use them whenever you like, as fast as you like, until they run out. The
  bar used to stop you with "You've used today's limit" even when you had
  credits left. The foot of the bar now shows how many credits you have
  left, and a press opens your account to buy more.

## 2.1.2 (2026-12-18)

- **Morse takes you to what it added.** Right after a change is ready, Morse
  scrolls to it in the app and rings it for a moment (buttons and panels Morse
  draws pulse), and the card says where it is. "Show me" on the card, and on
  each feature in your list, does it again.

## 2.1.1 (2026-12-18)

- **Big pictures no longer stop a run.** A screenshot of a large window on a
  Retina screen, or a big picture you attached, was too large for Morse's
  server, and the run ended with "A picture is too large to send". Morse now
  makes each picture at most 2048 pixels wide or tall, the most the model
  uses, before sending it.

## 2.1.0 (2026-12-18)

- **Change Morse itself.** Morse is now always first in the list of apps, and
  pressing the shortcut in the Morse window opens Morse on Morse. Ask for a
  new look, a button in the bar that runs a request you use often, an item in
  Morse's menu, or a page of your own in the Morse window, with its own data.
  Morse never changes the screens where you give an OK or sign in, or the
  Keys and Account pages. To see Morse as it shipped, turn off "Changes to
  Morse" in Morse's menu or in Settings.

- **Buttons and pages that features add to an app work.** Their code didn't
  run before. It now runs in a closed-off frame, and it reaches only its own
  feature on your computer.

- **Watching Morse work costs your computer almost nothing.**
  The dots that sweep while it works and the light that runs along the line
  it's on used to make the bar redraw itself about 60 times a second. They
  look the same, but your computer's graphics chip moves them now, and the bar
  does about a seventh of the work while you wait.

## 2.0.14 (2026-12-18)

- **Morse works on Electron apps that turn off its debugging port.** Some
  apps (OpenCode, for one) take the port away themselves unless they're a
  beta, so reopening them with one did nothing and Morse said it couldn't
  connect. Now Morse notices, and offers to open a copy of the app that keeps
  the port. The app on your computer isn't changed; macOS may ask once
  whether the copy can use the app's saved passwords.

- **Morse is in the Dock.** On a Mac, Morse now has a Dock icon and shows in
  Cmd-Tab like any app. Clicking it, or opening Morse from Applications, opens
  the Morse window, where **Pick an app** brings up the overlay to change an
  app. The shortcut still opens Morse over the app you're in. Because Morse is
  in the Dock, macOS no longer lets its overlay come up over apps in full
  screen.

- **New versions arrive sooner.** A running Morse looks for a new version
  every 10 minutes instead of every 4 hours, so it has the update ready soon
  after it's out. Releases build faster too: the two Mac versions (Apple
  chips and Intel) build at the same time instead of one after the other.

## 2.0.13 (2026-12-18)

- **Morse asks for Accessibility itself.** On a Mac, Morse needs
  Accessibility to click buttons and read menus in other apps. Before, Morse
  wasn't in that list in System Settings, so you couldn't turn it on. Now
  Morse shows "Open Settings", adds itself to the list and opens it. Turn
  Morse on there and it carries on by itself. You can also allow it from the
  first-run screen or from Settings, under "Let Morse use your apps".

- **See how much you've used today.** A small bar at the foot of the
  overlay shows today's use of Morse's models. Press it to see the percent
  used, when it resets, and a way to get more. It replaces the credits
  count, and running out now says "out of usage".

- **A real contact address.** The terms, the privacy policy and the site now
  give support@trymorse.xyz, which reaches a person, and the empty slots that
  were left in them are gone. They also say that accounts run on Morse's own
  servers.

- **Morse builds without stopping to ask.** It runs the commands and changes
  the files a feature needs by itself, and the bar shows each one as it
  happens. Each one is also written to `~/.morse/logs/autopilot.log`, so you
  can see later what ran. It doesn't stop to ask you questions either: it
  picks what fits your request and says what it chose.
- **Some places are always off limits.** Morse never reads or changes your
  keys and sign-ins, and never changes what starts programs by itself: shell
  startup files, login items, autostart, scheduled jobs and git hooks. Before
  it changes one of your files, it keeps a copy in `~/.morse/backups` for 30
  days, so the change can be put back.
- **Fewer features that don't work.** Morse checks the code it writes before
  anything reaches your app or the Morse server: a typo, a missing piece or a
  database change that fails is found and fixed first, with the exact line.
  When a change breaks while it runs, Morse sees where and fixes it, instead
  of telling you it works.
- **Faster changes to bigger features.** Morse changes the lines that need
  changing instead of writing whole files again, and finds its way around its
  own code faster.
- **Buying plans and credits works.** Plans and credit packs are sold through
  Link, Stripe's reseller service, which works out and collects sales tax and
  VAT where you live. You can pay in your own currency. Before this, the
  payment page didn't open.

- **The bar opens the moment you press the shortcut.** On macOS and Windows,
  Morse used to find the app in front before it drew anything, which took a
  third of a second or more. Now the bar is there at once, with the app's name,
  and you can start typing. If you press Enter before Morse is ready, your
  request waits and goes as soon as it is.
- **Less work while the bar sits open.** The idea typed into the empty box no
  longer redraws the whole bar for each letter, a timer redraws once a second,
  and a busy run draws its updates once per frame. Morse stops checking the
  pointer while the bar is hidden or the pointer rests.

## 2.0.10 (2026-12-18)

- **Windows scripts ask first too.** On Windows, a feature could run a
  PowerShell script without the card Morse shows first. Now every script
  asks, and the card shows the exact script that runs, nothing left out.
- **A feature that works across apps asks first.** Before a feature acts on a
  second app, or on the whole computer, Morse shows you which ones and waits
  for your OK. Only the apps you saw on the card are saved with it.
- **Morse never looks inside itself.** Morse's tools that read an app's code
  can't be pointed at Morse's own window, service or server, which hold your
  keys and sign-ins.
- **Steadier.** Reading a file stops at 64 MB, a text pattern that could
  freeze Morse is refused, and the server no longer restarts on every request
  when it runs without Docker.

## 2.0.9 (2026-12-18)

- Morse now includes a 60fps GPU pixel-capture and OCR/UI reconstruction engine (for SIP apps, Canvas/WebGL apps, iframes, and 3D games), real HTTPS TLS MITM with reversible OS proxy support (keeping banking/payment/auth hosts untouched), official .NET 6-9 (`DOTNET_STARTUP_HOOKS`) managed instrumentation, ban-safe compositor mode for 3D games plus an offline Vulkan layer, real SHM audio in the macOS virtual mic and Windows WASAPI Process Loopback, real TTY and open-terminal (`tmux`/`kitty`/`iTerm2`) hooks, true multi-app `targets` orchestration, and auto-synthesized update-safe signatures.
- Morse now runs on seven OS and hardware layers across macOS, Windows, and Linux: system hotkeys/clipboard/window control, terminal streams, local HTTP/HTTPS proxy with safety pass-through, live window capture and virtual camera, anti-cheat-aware graphics frame hooks, 3-OS audio/virtual-mic helpers, stripped-binary signature synthesis and memory scanning, streaming backend sockets, and managed local AI daemons.
- Morse now supports interactive web overlays over any window (with keyboard input and backend access), multi-app and system-wide mods, Firefox and worker/network rules, pure C-ABI WebView and JVM bridges, safe APFS shadow clones for hardened Mac apps, live macOS/Windows/Linux sound EQ/pitch/MIDI helpers, and backend WebSockets, local commands, folders, and packages.
- Morse now tries every write instead of stopping early on hardened Mac apps, system web views (Tauri, WebView2, WKWebView, WebKitGTK), JVM/Qt/ObjC/Dart/CLR runtimes, playback sound filters, virtual MIDI and microphone devices, Apple Events/COM scripting, document imports, unnamed controls, or host commands and files.
- Morse tries the request you make. It stops when a tool is missing, the input is wrong, or the page is a password or payment page.
- **Bigger ideas in the empty box.** The ideas Morse types while it waits,
  here and on the website, now change what the app itself can do: rewind a
  page, fork a tab, make a web app work offline, put back the files a command
  changed. No more things any extension already does.
- **Morse asks before it runs a command or touches your files.** Before it
  runs a command on your computer, or reads or changes a file outside its own
  folder, Morse shows you the exact command or file and waits for your OK.
  It never reads your keys and sign-ins (like `~/.ssh` and your keychain), even
  with an OK, and commands don't get Morse's own keys. A feature that runs a
  program, uses a folder or downloads code packages says so on its card first,
  and can't do more than you allowed, even if it changes later. Packages come
  from the npm registry by version only.
- **Morse asks before it acts outside the app.** Before a feature runs a
  command in a terminal or types into one, reads what you copied, reads
  another app's window or changes a second app, Morse shows you exactly what
  and waits for your OK. A shortcut a feature adds needs Cmd, Ctrl or Alt.
  A shared feature that does any of this can't be imported: ask Morse to build
  it, so you see each step first. A feature's helpers and commands get only
  what you allowed, with none of Morse's keys, also when the server runs in
  Docker.
- **Features stay in their box.** A feature's code can no longer reach past
  Morse's limits through Node's module loader, read the server's settings or
  other files through `process`, or open other databases from its own. The
  server's container now runs Node 24 with npm 12.

### Getting Morse

- **A much smaller download.** The Mac download is about 3 MB instead of
  240 MB. Morse now uses the web view your computer already has instead of
  bringing its own browser. The first time it opens, it downloads the one
  part it needs to run (about 27 MB, checked before it's used) and shows how
  far along it is. The tools that read and change an app's own code now
  download the first time a feature needs them. Morse updates itself to this
  version as usual.
- **A better-looking install.** The install command shows Morse's name in
  big letters, a live download bar, a tick for each step, and the shortcut to
  press when it's done. In a log or with NO_COLOR set, it prints plain lines.
  If the connection drops during the download, it says so plainly.
- **The Windows download builds again.** The release stopped on Windows
  before making the installer.
- **Install with one command.** On a Mac or Linux, `curl -fsSL
  https://getmorse.vercel.app/install.sh | sh` in Terminal; on Windows, `irm
  https://getmorse.vercel.app/install.ps1 | iex` in PowerShell. It downloads
  the newest Morse for your computer, checks it, installs it and opens it,
  without an admin password and without macOS or Windows asking for
  permission to open it. "Or with your agent" on the site copies a request
  you can paste into Claude Code, Codex or Cursor.
- **The install command works while a new version is still building.** If
  the newest release doesn't have your computer's file yet, the command
  installs the newest one that does, instead of failing. When there's none
  yet, it says so, rather than telling you to check your connection.
- **Macs update themselves too.** Morse now installs its own updates on a
  Mac, the way it already did on Windows and Linux: it downloads the new
  version in the background, checks it, and swaps it in when you quit or
  choose Restart to update. Updates come from Morse's releases on GitHub.
- **Mac permissions stay after an update.** Morse for Mac is now signed with
  Morse's own certificate, so macOS knows each new version is the same app and
  keeps Accessibility and Screen Recording. Morse also installs only updates
  signed with that certificate.

### The website

- **New address: trymorse.xyz.** The site, the install command and the
  pages Stripe sends you back to after paying all use it.
- **A home page with room to breathe.** The line, the install command and
  the Morse bar, then five demos. Each one is the Morse overlay going through
  its real steps (the request, Building, Try it with Keep, Change and Undo)
  next to the app's real icon: a Zoom call that hears you in Japanese,
  iMessage bubbles in English, a cheat window for Undertale, a terminal that
  asks your phone before a force push, and Spotify lyrics translated as the
  song plays. The long idea list, the FAQ and the feature sections are gone.
- **The demos are the real overlay.** Each one is the overlay from the Morse
  app itself, not a picture of it. It types its request and builds when you
  scroll to it. Keep, Change and Undo answer the way they do in Morse, then
  the demo plays again; the rest of the overlay is there to see, not to use.
- **Mac, Windows and Linux logos.** The Download button shows the logo of
  the computer you're on, the install box shows them on its Mac and Linux
  and Windows buttons, and the download page lists the three systems Morse
  runs on.
- **The Morse bar shows each app's real icon** as it types ideas for
  Ghostty, Spotify, Slack, Chrome, Figma and more.
- **The glass top bar is back**: Demos, Pricing and Download, floating over
  the sky and darkening as you scroll.
- **A new pricing page.** Free, Starter and Pro side by side under the same
  sky as the home page, in white cards like the Morse bar. Pro is marked as
  the best value (it comes with 300 extra credits). A switch shows
  every plan in dollars or in credits. Prices are read from the same place
  Morse charges from, and the 250 free credits come with a new account.
- **After paying**, the site says the payment went through and that your
  credits arrive in Morse in a moment.

### Speed

- **Morse stays quick with many saved changes.** Morse checks your running
  apps every few seconds to bring saved changes back. With hundreds of saved
  changes, each check held Morse up for about 160 ms. It now takes under 2 ms,
  so the shortcut and a running request no longer wait behind it.
- **Apps that keep their pages to themselves no longer cost seconds.** When an
  app won't hand Morse its pages as they open, Morse reaches each page at once
  instead of waiting 1.5 seconds first. Opening a page went from about 5.5
  seconds to under 0.1 seconds there, and attaching from 1.5 seconds to about
  10 ms. Changes reach several open tabs together: 12 tabs take half the time.
- **Native changes are checked sooner.** After native code goes into an app,
  Morse used to wait 1.5 seconds before looking at it. It now looks every
  tenth of a second and is done as soon as the code has run and the app is
  still fine, about 0.3 seconds.
- **On a Mac, checking that an app is yours takes one step.** Morse asked
  about each of an app's processes in turn. A browser has dozens, so this
  held Morse up for about 90 ms each time it reached an app. It now asks once.
- **On a Mac, reading an app's controls takes about a quarter of the
  requests.** Morse reads the buttons, fields and text in an app's window
  through System Events, one slow request at a time. It now asks for each
  detail of all of a control's children together, instead of for each child
  in turn: about 4 times fewer requests for the same result. A password
  field's text is still never read.
- **Finding the code behind a feature in a big app is about twice as fast.**
  When the agent looks for the code that uses a piece of text or calls a
  function in a large program, such as a 200 MB browser, Morse reads the whole
  program. That now takes about half a second instead of one, and finding
  what calls a function takes about a quarter of the time.
- **The shortcut no longer waits for the network.** The bar waited for your
  credits balance from Morse's server before it even asked which app you
  were over. It now opens with the last balance it knew and shows the new one
  a moment later: with a slow connection, about 180 ms became about 30 ms.
- **Opening the bar with many saved changes is quicker.** Morse reads your
  saved changes together instead of one after another: with 500 of them,
  about 80 ms became about 30 ms. The tray menu is rebuilt once when several
  changes come back together, not once for each.
- **The first shortcut press after Morse starts is as quick as the rest.**
  Drawing the bar took about 39 ms the first time and 5 ms after that. Morse
  now draws it once, hidden, while it waits, so the first time takes about
  7 ms. The Morse window and the bar also keep their compiled code between
  openings, so the Morse window opens about a quarter sooner.
- **Features answer faster.** The Morse Backend reads and lists saved data,
  the jobs a feature has waiting, and the updates a feature sends to the app
  without building every row again. Listing saved data by a prefix reads only
  the keys it returns. Checking for new updates when there are none is one
  quick lookup.
- **A changed feature is ready sooner.** Morse keeps a started worker ready for
  the next change, so a feature you change again is running in about 7 ms
  instead of 50 ms. The spare worker stops after a minute if nothing uses it.
- **Each step on Morse's models waits less on Morse's own server.** The
  server's checks before and after the model run side by side where they don't
  depend on each other: about 30 ms less per step.
- **A change you turn off comes off at once.** It no longer waits for Morse to
  list every running app first, which on Windows could take several seconds.
  Turning it back on doesn't make Morse list every app again either, so it
  comes back in about a second instead of over 15 seconds on Windows.
- **Morse no longer stops answering while it looks through your apps.**
  Finding and checking running apps now happens on the side. On Windows this
  could take over 15 seconds, and Morse didn't respond to anything meanwhile.
- **A fix:** a message to the Morse service with a character such as "é" or
  an emoji could arrive garbled if the character was split between two reads.
- **A fix on Windows:** if the app and the `morse` command started the Morse
  service at the same moment, the one that didn't start could replace the
  running service's key, and then nothing could connect to it until Morse was
  restarted.
- **A fix:** a Morse Backend feature kept in a folder reached through a link
  (on macOS, `/tmp` and `/var` are links) failed to load, saying its own
  handler was outside its folder.
- **A fix:** after Morse reopened an app so it could change it, the change
  could fail with "this program shows no page right now" when Morse got there
  before the app had opened its first page.

### Building features

- **Timers over any app.** Morse can add a stopwatch, a countdown or a clock
  to any app, in the bar it draws over the app's window. It keeps counting by
  itself, with start, pause and reset, and nothing is added to the app's own
  program. Before, asking for a timer in an app like Ghostty showed one for a
  moment, then Morse took it away and said it couldn't be done: it looked for
  the timer among the app's own buttons, where Morse's bar never shows, and
  gave up. It now checks with a picture of the screen.
- **Move what Morse adds.** Drag a bar or panel Morse added over an app to
  another spot by its edge or its words (not its buttons). It stays inside the
  app's window, and stays where you put it: when you keep the feature, and
  each time the app opens again.
- **Set a countdown's time.** A stopped countdown has − and + to make it a
  minute shorter or longer, up to a day. Morse remembers the time you set.
- **Your keys, in one place.** The Morse window has a Keys page: add your own
  key for OpenAI, Anthropic, Google Gemini, ElevenLabs and other services, or
  any key by name, for the features Morse builds to use. It shows each key by
  its last four characters and which features use it; replace or remove one
  there (Morse says which features stop working). When a feature asks for a
  key you saved, the bar says "Use your saved OpenAI key" and asks only for
  the keys you haven't saved.
- **Keys are locked, and each feature gets only its own.** Saved keys are
  encrypted, and what unlocks them is kept in your Mac's Keychain (on Windows
  your sign-in, on Linux your keyring). Keys you typed in before move there
  by themselves. A feature can only read the keys you allowed it, even if
  another feature asks for the same one, and removing a key or a feature
  takes that access away at once. Keys are wiped from feature logs and from
  anything Morse's models read back, and voice to text no longer sees them.
- **The new feature stays on screen.** Keep, Change and Undo stayed up for
  about a second before: Morse went on checking its work and the bar went
  back to "Building". It now stays until you choose.
- **Ideas while the box is empty.** The bar types ideas for the app in front
  and deletes them again, one after another: "Explain every error in plain
  words the moment a command fails" in a terminal, "Translate the lyrics line
  by line as the song plays" in Spotify. Press Tab to use the one shown. With
  reduced motion they change without typing.
- **Steps made for your request.** While Morse works, the bar lists the steps
  Morse planned for what you asked (for example "Add a 5-minute countdown at
  the top right"), and ticks each one only when Morse has done it. Before, it
  showed the same five steps for every request and ticked ones it never did,
  such as "Building the server part" for a timer. Until Morse has planned,
  the bar shows only what it is doing now.
- **Morse's own icon.** The app has its icon now: Morse's mark from the menu
  bar on a dark tile, in the Dock, Finder, the installer and the Windows and
  Linux packages. The website uses the same mark: in its header and footer,
  its tab icon, its home-screen icon and its link preview.
- **The shortcut over every app.** With the bar open over one app, pressing
  the shortcut in another app opens the bar there. Before, it only closed the
  bar, and you had to press again. Back in the same app, it brings the bar
  back as it was. While Morse is building, or a change waits for Keep or
  Undo, it brings that bar forward instead, so switching apps never throws
  the work away.
- **Quit always quits.** If Morse's background part stopped answering, Quit
  could wait for it for ever and Morse stayed open. Quitting now waits a few
  seconds at most.
- **Move Morse's bar.** Drag the bar by its top (the app's name) to see what
  is under it. It stays on the screen.
- **The app's own icon.** The bar shows the app's real icon again on macOS
  26, where it showed a blank one for every app.
- **Plain words while Morse reads an app.** "Reading what REA learned" now
  says "Reading what Morse learned about this app".
- **Morse's whole reply, when nothing was added.** When Morse finishes without
  adding a feature (it answered a question, or it couldn't add it), the bar
  shows its reply in full, with a way to close it. Before, the reply was cut
  off after one line and had a tick next to it, even when it said it couldn't
  be done.
- **Abliteration's models on credits.** The model menu lists GLM 5.3
  (abliterated) under Top models and Abliterated Large Flash under Fast
  models, from [abliteration.ai](https://abliteration.ai/), with the Z.ai
  logo. They are charged at Abliteration's prices with the same 60% margin.
  GLM 5.3 (abliterated) reads text only, so pictures go to it as a line of
  text. The crossed-out "GLM 5.3, Soon" entry is gone. See
  [docs/models-and-credits.md](docs/models-and-credits.md).
- **A universal shortcut for any app.** Morse runs in the background, and the
  shortcut works over whatever app is in front of you: websites, Electron apps
  and native apps alike. You no longer open apps "through" Morse. See
  [ARCHITECTURE.md](ARCHITECTURE.md).
- **It works out how any app works.** Morse uses
  [REA](https://github.com/morluto/rea) to read how an app is built (web code,
  native programs, .NET and more), and changes it through the app's web layer,
  its own program, or its buttons and menus with a bar drawn on top.
- **Built by Morse's own models.** Every feature is built by Morse's models
  (OpenAI's), working inside Morse with a fixed set of tools. Pick the model in
  the bar's model menu. Settings no longer has "Built by" or a model choice,
  and other AI tools and API keys you set up before are no longer used.
- **The Morse server.** For features that need work behind the scenes, Morse
  runs a small server on your computer (with Docker or without), beside the
  app and its company's own untouched servers. Example: synced lyrics for a
  song that has none, made from the audio you're already playing.
- **Better results in apps' own programs.** Morse finds the app's own
  functions first, checks that each change really runs, says plainly when a
  change crashed the app, and can show live text from the app's program in a
  feature's bar. A kept feature comes back only in apps on your own desktop.
- **A busy model doesn't end a request.** Morse waits and tries again when the
  model service is busy, and tells the model to finish up before it runs out of
  steps. A request that stops part way can be continued.
- **Reopening an app keeps what it was showing.** When Morse reopens an app
  once to change it, a browser on macOS comes back on the page it was showing.
  On Windows, Morse waits for the app's helpers to close before it starts it
  again.

### Accounts and credits

- **Accounts live on Morse's own servers.** Signing in, your credits and
  payments run at api.trymorse.xyz, on Morse's own AWS account, with daily
  backups. The sign-in email comes from no-reply@trymorse.xyz.
- **A downloaded Morse finds its account and server.** Each release carries
  where Morse's account service and server are, so signing in and Morse's
  models work without setting anything up.
- **Out of credits says how to fix it.** When a request stops because the
  credits ran out, the bar offers Add credits, which opens your account,
  instead of Try again.
- **Credits show up after you pay.** After the payment page opens, the
  account page checks every few seconds, for up to 3 minutes, and shows the
  new credits or plan as soon as they arrive.
- **No credits you can't use.** Signed out, the account page and the bar no
  longer show credits on this computer that Morse's models can't spend: they
  ask you to sign in, and new accounts start with free credits.
- **Changing plans pays for what you paid.** Moving from Starter to Pro in
  the middle of a month adds Pro's credits for the share of the month you
  paid for (2,200 for $20 of Pro). Before, it added a full month, or
  Starter's credits instead of Pro's.
- **No payment goes missing.** A payment Morse can't match to a plan or
  pack (another price, amount or currency) no longer disappears: it is kept
  for the owner to settle, and nothing is charged twice.
- **One plan at a time.** Choosing a plan while you have one sends you to
  Manage plan to change it, instead of starting a second subscription.
- **Tax and terms at checkout.** Checkout adds sales tax where it is owed
  and asks you to accept the terms before paying. After paying you land on a
  page that says your credits are on the way.
- **Refunds take back their share.** A refund takes back the same share of
  the credits that payment added (all 3,300 for a refunded Pro month, not
  3,000), and partial refunds add up. A refund that fails gives them back.
- **Prices are final:** Starter $10 a month for 1,000 credits, Pro $30 for
  3,300, packs $10 for 1,000 and $25 for 2,600.
- **A Morse account.** Sign in with your email and a 6-digit code (Settings,
  Account). Your credits live on your account, and you can buy more there.
- **Prices.** Starter is $10 a month for 1,000 credits and Pro $30 a month for
  3,300. Packs are $10 for 1,000 credits and $25 for 2,600, and never expire.
  A new account starts with 250 free credits. When credits run low, the
  credits label in the bar becomes **Add credits**.
- **Credits match OpenAI's own prices**, checked on 2026-11-27, and long
  requests cost less: the parts that repeat from step to step are cached.
- **Morse's server for Morse's models (not online yet).** Signed in, each step
  of a request goes to Morse's server, which runs the model with its own key,
  takes the step's credits from your account once (even if the step is sent
  again), and keeps limits so nobody can run up a bill. The tools still run on
  your computer.
- **A request can't run away.** One request stops at 300 credits, 60 steps,
  300 actions or 30 minutes, and says which limit it reached.

### Safety and privacy

- **Morse asks before a feature connects to a site or uses a key.** The first
  time a feature on the Morse server wants to reach a website or use one of
  your keys, the bar asks you, and nothing is set up until you say yes. A key
  you type there stays on this computer. It asks again only when the feature
  wants something new.
- **Shared features arrive turned off.** A feature you import runs nothing
  until you turn it on, so you can read it first.
- **Only you can talk to Morse.** The Morse app and the `morse` command prove
  to Morse in the background, and it to them, that they hold a key only your
  account can read. On Windows, another account on the same computer can't
  reach Morse or pose as it.
- **Morse's folder is private.** `~/.morse` and everything Morse writes in it
  can be read only by you, even if an older Morse made some of it readable by
  others.
- **Features on the Morse server stay inside their limits.** A feature's code
  can reach only its own files and what Morse gives it: no other files, no
  programs, and no websites except the ones it lists.
- **Usage and crash reports, behind one switch.** Morse sends usage counts,
  what its models cost, and crash reports, never what you ask for or what's in
  your apps. Turn them off in Settings, **Share usage and crash reports**.
- **Draft terms of service and privacy policy**, in
  [docs/legal/](docs/legal/). They are drafts for review and not in effect
  yet.

### The app

- **Sign in when you first open Morse.** The first screen asks for your
  email and sends a 6-digit code. Type or paste it and you're in, with free
  credits for Morse's models. "Not now" skips it. The Account page uses the
  same two steps, and "Send a new code" comes back after a minute.
- **Continue with Google or GitHub.** Next to the email code, once they're
  switched on: your browser opens, you pick your account there, and Morse
  signs you in when you're back. Cancel stops waiting.
- **Sign in without leaving the app you're in.** "Sign in for free credits"
  under the request box, or a request that needs an account, now opens the
  sign-in right in Morse instead of the Morse window. Once you're in, your
  balance shows and you can send the request again.
- **Plain words while buying is closed.** Until payments open, "Buy credits"
  says so and that your free credits work now.
- **Opening Morse opens Morse.** Open it from the Dock, the Start menu, the
  app list or the install command, and it shows the apps you have open: type
  a name or press one to start. Before, it only sat in the menu bar or the
  tray until you pressed the shortcut.
- **Switch apps without opening Morse again.** Press the app's name at the
  top of Morse to pick another one. It works between requests, not while
  Morse is in the middle of one.
- **Updates restart cleanly on Linux.** After Restart to update, the new
  Morse waits for the old one to close instead of quitting, so Morse is open
  again afterwards. Morse also stays out of sight when it starts with your
  computer or comes back from an update.
- **Morse updates itself.** The app checks for a new version now and then,
  downloads it in the background, and installs it when you quit or choose
  **Restart to update** in Settings. It never restarts while Morse is working
  on a feature. The background service is replaced with the new version too.
- **Reduce motion and the welcome stay set.** Settings used to forget both.
- **The app runs on a current Electron (45).** Version 33, which no longer
  gets security fixes, is gone. Nothing you see changes. Copying a saved
  feature to share it waits until the copy is done.
- **A new website**, with pricing, downloads and the legal pages.
- **Removed:** the v1 subsystem that reached apps only over the browser's
  debugging protocol (`daemon/`, `core/`, `runtime/`, `native-dbi/`,
  `desktop-app/`), its old website and build scripts. The project is now
  `src/`, `backend/`, `app/`, `cloud/`, `supabase/` and `site/`.

### Earlier (v1)

- **Download update installs Morse.** When a newer version is published, Download update downloads it, checks it against the release, replaces this copy and opens Morse again. If the download or the install can't finish, Morse says so and keeps this version.

## 0.3.4 (2026-10-27)

- **Move a captured look.** The dots on a capture show you can pick it up. Drag it onto the page and Morse rebuilds that look where you drop it. **Use it here** does the same for what you pointed at, or for the page. Click the capture again, or press Backspace, to clear the pick. **Remove** takes it out of the bar.
- **First run shows the app.** Setup stands on a night sky, with a window of Morse beside the steps. Each step has an icon. The app you pick has one Open button.
- **A zoomed app stays in the picture.** Morse crops the picture to what you pointed at, including when the app is zoomed out.
- **Stopping a change stops it.** If you stop while Morse is still fixing the change, it stops.

## 0.3.3 (2026-10-27)

- **Your apps have cheat codes.** The desktop welcome, in-app prompts, CLI, website and docs share the same direct language about removing unwanted features and building your own. Core branding is updated in every supported language.
- **A clearer desktop app.** App search and filters, connection status, model setup, navigation and saving mods have additional checks and fixes.
- **Native controls on macOS.** Morse includes a native control picker with Accessibility setup for supported actions outside web content.
- **More reliable changes.** Failed or cancelled drafts are cleaned up, incomplete responses are rejected, and saved mods have regression coverage.
- **Self-hosted AI setup.** Connect an existing compatible model server from the desktop app.

## 0.3.2 (2026-10-26)

- **Check for updates works.** The installed app was missing a file it needs to start, so Settings couldn't see whether a newer Morse was published. It starts, and Check for updates says if you're up to date.
- **Check for updates.** Settings has a button that looks for a newer Morse and says whether you're up to date, or that an update is available.
- **The website is [getmorse.vercel.app](https://getmorse.vercel.app/).** Share links and the gallery list use that address.

## 0.3.1 (2026-10-25)

- **Change the keys that open the bar.** Settings shows the keys. Press the ones you want. Morse uses those from then on.
- **Quieter windows.** The restart window and the update window use a thin line. The update window shows the Morse mark and how far the download has got.
- **The Mods list is easier to read.** An app's name is on its own line. The number of mods is on the line under it.
- **Your apps is one list.** The apps sit on one surface, with a thin line between them.
- **Connected means Morse is in the app.** An app is not marked Connected while Morse is still starting.
- **On a Mac, Morse remembers that you allowed it to open your apps.** After it restarts, it does not ask again.
- **A new film on the website.** It shows the latest Morse and stays under a minute.
- **No more Chrome extension.** The Morse app opens websites the way it opens
  apps: pick Chrome, Edge, Brave, Arc or Vivaldi in the Morse app and it opens
  with Morse, so your mods and your style work on every site. Nothing to
  install in the browser, nothing to pair.
- **Still signed in to everything.** A browser opens with Morse on a copy of
  your everyday profile: sign-ins, saved passwords, tabs and extensions come
  along the first time (a clone on a Mac), and new sign-ins every time after.
  Your everyday profile is only read. With **Always open with Morse**, a
  browser opened from the Dock opens again with Morse when you have website
  mods on.
- **Glass on a Mac.** The Morse app's sidebar and first run show the Mac's own
  translucent material, like Zephium's window.
- **Undo for Delete and for going back.** Deleting a mod, in the Mods panel
  or in the Morse app's Mods list, shows Undo, and the mod comes back as it
  was, history and all. Bringing back an older version shows Undo too.
- **Smarter changes at the same speed.** Every change uses Opus (Claude Code or
  an Anthropic key): it thinks briefly for small changes and longer for new
  features, new looks and second tries.
- **The model sees what you see.** A picture of the app, around what you
  pointed at, goes with your words, so what it adds matches the app: its dark
  or light mode, colors, fonts and spacing.
- **The Morse app updates itself.** It checks for a new version at start and
  every 4 hours, downloads it in the background, checks it against the
  release's checksums, and puts it in when no app is connected or when you
  quit Morse.
- **The Morse app finds Claude Code and Codex on a Mac** when it's opened from
  Finder or the Dock, not only from a terminal.
- **Open the bar**, beside each connected app in the Morse app, opens Morse's
  bar in that app when the shortcut does nothing (another app may own ⌥Space).
- **Your mods are always there.** Open an app with mods from the Dock, Finder
  or the Start menu, and the Morse app opens it again with Morse a moment
  later. **Always open with Morse** is on unless you turn it off; Morse opens
  at login for it.
- **A new first run.** Morse's name forms out of dots with a short sound, then
  three short steps: the AI Morse found, how it works, and an app to try. It
  follows [Zephium](https://github.com/zephium-browser/zephium)'s first run;
  the dots and the sound are Zephium's (Mozilla Public License 2.0).
- **A change that does nothing never says it's done.** Morse learns what
  moves on the page by itself (a song's elapsed time) before a change, so a
  change that did nothing is caught and tried again; if it still does
  nothing, it comes off and Morse says so.
- **New things line up.** Morse measures whether what a change adds sits in
  the middle of its row, and fixes it when it doesn't.
- **A calmer bar.** No step-by-step tips on top of the bar, a one-line "first
  change" card, and only Save and Undo after a change (Edit code and Share
  are in ⋯).
- **Typing after you pick something is easier.** The page stops lighting up
  under the mouse once something is chosen; click something else to choose
  that instead.
- **One working animation**, over what's changing, instead of three.
- **Faster voice** with a whisper on your computer: it transcribes once when
  you stop, on every core, instead of again and again while you talk.

## 0.2.0 (2026-10-25)

Version 0.2.0, the first version for other people to install.

### Getting Morse

- **One app.** Morse is the Morse app: download it, open it, done. It finds
  Claude Code or Codex by itself, lists your apps with their own icons and
  opens them with Morse. Nobody needs Node, npm or a terminal. Its first
  screen: the model it will use, your apps, and **Use Morse in Chrome too**.
- **Morse in Chrome gets its model from the Morse app.** Its welcome page
  finds the app and asks it by itself: you click **Allow** in the app, and
  that's all. Without the app, it shows one button, **Download Morse** (and
  **Not now: try a sample**). The question "websites, desktop apps or
  both", the API key and the terminal command left the welcome page; the
  popup and the welcome page keep them for developers, under **Developer**
  and `?dev`.
- **Use Morse in Chrome** in the Morse app: until Morse is in the Chrome Web
  Store, it copies the extension to **Morse for Chrome** in your home
  folder, shows it, opens Chrome on its extensions page, and shows one
  picture of where to click (Developer mode, Load unpacked). With a store
  listing, it opens that page instead.
- The Morse app's window is in your language (the nine languages Morse has).
- The website and the README say the same: **Download Morse**, then (for
  websites) Use Morse in Chrome. The `morse` command is in "For developers".
- The Morse app has one download for each computer (Mac, Windows, Linux),
  rebuilt from `main` on every change, in the `preview` release.
- For developers: `morse setup --auto` and `morse doctor --offline` are new.

### Describe a change

- Press the shortcut (⌥Space on a Mac, Ctrl+Shift+Space on Windows and
  Linux). Point at something and describe a change. Or point at nothing and
  describe a change to the whole page.
- What you pointed at turns into a grid of small squares while the model
  writes. Changes to how things look show up before it finishes.
- If the new code fails, Morse shows the model what went wrong, and the model
  tries again.
- Ask for more ("make it smaller") to change the same mod. Step back, go back
  to any of the last 20 versions, or fix a mod that stopped working.
- Hold the shortcut and talk instead of typing.
- Bring a feature from one app to another: **Take this** on a command palette,
  a dark mode switch or a notice in one app or site, then **Bring here** in
  another, or just type “add VS Code's command palette here”. Morse builds it
  from that app's own fonts, colors and corners. Chrome and desktop apps share
  what you took once they are paired.

### Where it works

- Websites, with the Chrome extension.
- Desktop apps built from web pages, tested on VSCodium, Obsidian and Joplin.
  `morse launch obsidian` opens the app again with Morse. Morse never changes
  the app's files. When Morse opens an Electron app itself, the app gets a
  private connection that only Morse can use. Other programs can't use it,
  as they could a debugging port. This works on Linux and macOS, and was
  tested on Linux.
- Changes to what a desktop app does, not only how it looks. The first time
  an app opens with Morse, Morse reads how it works inside: its commands, how
  its windows talk to the rest of it, and what its buttons do. It keeps that
  in `~/.morse/profiles` and gives your model the parts that fit your
  request. A change can then run the app's own commands ("add a button that
  formats the document" in VSCodium). `morse profile <app>` shows what Morse
  found.
- Morse: an app for your computer, so you don't need a terminal or
  Node. It lists your apps and opens them with Morse. It chooses and checks
  your model, and runs the Morse helper for Chrome. Chrome asks once and you
  click Allow, with no code to type. It shows your mods and checks. The first
  run is one screen: the model it found, and your apps to open. It waits in
  the tray or menu bar. It opens at login only if you turn that on. It is
  built as a Linux AppImage. The macOS and Windows builds are set up but not
  tried yet.

### Models

- Claude Code or Codex with your own plan, or an Anthropic or OpenAI API key.
  `morse setup` finds what you have and asks which to use.
- No Morse account and no Morse server.
- Morse uses two strong models from the one you chose. It never uses a small
  one unless you name it. Small changes use the first one (Claude Code:
  sonnet). New buttons, new features and new looks go to the strongest one
  (Claude Code: opus). If the first model's change doesn't work, the stronger
  one tries before Morse gives up. In Settings, Model can be Automatic, Always
  fast or Always best.

### Without a model

- Edit tools: hide, move, resize, rename, recolor, change text size,
  duplicate. Saved as one mod, with undo and redo.
- Page tools: dark or light mode, bigger or smaller text, hide ads and
  pop-ups, focus mode.
- Easier to use: higher contrast, bigger click targets, an easier to read
  font, underlined links, no animations, a focus outline, a reading ruler.
  Read aloud, and Check this page with Fix it.

### Ask and find

- Ask about the app instead of changing it. You get a plain answer with
  numbered markers. Show me shows where to click. Explain this page says what
  the screen is for.

### Mods

- Save any change as a mod. It comes back next time, even after a restart.
  Turn mods on and off, edit their code, or delete them in the Mods panel.
- Share a mod as a link, a file, or a script that runs in Tampermonkey
  without Morse. Before you install a shared mod, Morse tells you what it
  does.
- The gallery: example mods for apps people use every day. "Mods for this
  site" shows them in the bar and the Mods panel. 38 of them were tested on
  the real page or demo app, and still work after a reload. They include dark
  modes, reading modes, contents that stay in view, keyboard shortcuts, a
  focus timer, and copy and download buttons. The gallery page has
  categories, search, and before and after pictures. It shows which mods
  work without Chrome's “Allow User Scripts”.
- One shortcut (⌥⇧0) turns off every mod on a page. Pause Morse on one site
  or everywhere. Back up every mod to one file.
- Mod packs: share several mods together as a link or a file. When you
  install one, you see every mod first and untick the ones you don't want. A
  team can keep its pack at an address. Morse checks it at most once a day
  and shows what changed before anything updates. Commands:
  `morse pack make | install | list`.

### Install

- `npm install -g morse-cli` adds the `morse` command. The Chrome extension
  comes with it (`morse extension` shows where).
- `npm run store` makes the zip for the Chrome Web Store and prints its
  SHA-256. This store build leaves out the address only tests use.
  `npm run store:smoke` tries that zip in a fresh browser.
  the store submission doc goes through the submission.
- The welcome page asks one question: websites, desktop apps or both. Then
  you connect in one click. With Morse open, click **Use Claude
  Code**, and Morse asks you to Allow. No code to type, no terminal.
  Or paste an Anthropic API key. A practice page guides your first change.
  Then a site you choose opens with Morse ready. “Allow User Scripts” comes up
  only when a change needs it, with a picture of the switch.
  the onboarding notes has the before and after.
- The Morse icon sits on a dark tile, so it shows on light backgrounds too.
- Needs Chrome 138 or later, the first with the "Allow User Scripts" switch.
- A privacy policy that says exactly what leaves your computer:
  [docs/privacy.md](docs/privacy.md).
- Try Morse on the website first, with nothing to install. The real Morse
  runs in a small music app and a news site on the page, with sample answers
  for a few changes. Save one and reload the app. It comes back.

### Known issues

- On a page that keeps adding and removing content (a chat, a live feed), a
  mod that watches it can hold on to the items the page dropped, so memory
  grows over a long session. Reloading the page frees it..
- The macOS and Windows apps are not signed yet. The first time, open Morse,
  then System Settings, Privacy & Security, Open Anyway (Mac), or More info,
  Run anyway (Windows).
- Morse on macOS and Windows was only checked by GitHub's build machines, not
  on a real computer.

## 0.1.0

A first working version for local models: point, describe, and a model on
your computer rewrote the page. Replaced by 0.2.0, which uses the model you
already have.
