// /ideas and /ideas/<slug>: one page for each feature people search for and
// an app doesn't have, and a page of ideas for every kind of app.
//
// Each page here answers a search people really make (Google, Bing, YouTube
// and DuckDuckGo suggest these words after a few letters, checked 2026-12-20):
// "spotify lyrics translation", "zoom live translation", "imessage auto
// translate", "discord auto translate", "teams live translation", "whatsapp
// schedule message", "discord schedule message", "spotify sleep timer", and
// for games "ai mod maker" and "ai cheat menu". Add a page only for a search
// like these, and only for something Morse can build.
//
// Copy rules: docs/WRITING.md. Say what Morse does; don't say what another
// company's app can or can't do. "mod" and "cheat menu" are allowed on the
// games page, because they're the words people search for there.

import { SITE } from "./config.js";
import { escapeHtml as esc } from "./markdown.js";
import { IDEA_GROUPS, ANY_APP } from "./ideas.js";
import { DEMOS, demo, installBox, graph } from "./pages.js";

// What each part of a feature is called on the page (the overlay's three kinds).
const PART = { app: app => `In ${app}`, server: () => "On the Morse server", data: () => "Its data" };

// The pages. demo: a demo in DEMOS to show (its request and parts are used).
// kind: the heading in site/ideas.js whose ideas the page lists. mac: the app
// is only on Mac. The rest is the page's own words.
export const IDEA_PAGES = [
  {
    slug: "spotify-lyrics-translation", app: "Spotify", demo: "spotify", kind: "Music",
    title: "Spotify lyrics translation on Mac, Windows and Linux: Morse",
    description: "Translate Spotify lyrics line by line in the desktop app, in time with the song. Ask Morse once, and every song you play gets it.",
    h1: "Translate Spotify lyrics as the song plays",
    lead: "Every line in your language, under the original, in time with the song. In the Spotify app on your computer.",
    notes: ["Name your language when you ask. English is only the example.", "Songs with no lyrics in Spotify get them too."],
  },
  {
    slug: "zoom-live-translation", app: "Zoom", demo: "zoom", kind: "Meetings",
    title: "Zoom live translation, both ways, in your voice: Morse",
    description: "Add two-way live translation to Zoom calls on your computer. The call hears you in their language, in your voice, and you hear them in yours.",
    h1: "Live translation in Zoom, both ways",
    lead: "You speak your language. The call hears theirs, in your voice. Their replies reach your headphones in yours.",
    notes: ["The other people on the call don't need Morse.", "Name both languages when you ask. Japanese is only the example."],
  },
  {
    slug: "imessage-auto-translate", app: "Messages", name: "iMessage", demo: "messages", kind: "Chat", mac: true,
    title: "iMessage auto translate on your Mac: Morse",
    description: "Translate iMessage texts as they arrive in Messages on your Mac, and send your replies in the other person's language. Set it up for each chat.",
    h1: "Translate iMessage as it arrives",
    lead: "Read every text in your language and reply in theirs. Same chat, in Messages on your Mac.",
    notes: ["Messages is a Mac app, so this one is for Mac.", "Set it up for one person or for every chat."],
  },
  {
    slug: "discord-auto-translate", app: "Discord", kind: "Chat",
    title: "Discord auto translate for every message: Morse",
    description: "Translate Discord messages into your language as they arrive, in the Discord app on Mac, Windows or Linux. No bot to add to the server.",
    h1: "Translate Discord messages as they arrive",
    lead: "Every message in your language, right in the channel. It runs on your computer: no bot, nothing to add to the server.",
    request: "Translate every message into English as it arrives. Keep the original a click away.",
    parts: [["app", "Each message shows in your language as it arrives, with the original a click away."], ["data", "Translations kept on your computer, so scrolling back is instant."]],
    notes: ["Only you see the translations. Nobody else in the server needs anything.", "Discord is built like a web page inside, the kind of app Morse finds easiest."],
  },
  {
    slug: "teams-live-translation", app: "Microsoft Teams", kind: "Meetings",
    title: "Microsoft Teams live translation for calls and chat: Morse",
    description: "Add live translation to Microsoft Teams on your computer: captions in your language during calls, and chat messages translated as they arrive.",
    h1: "Live translation in Microsoft Teams",
    lead: "Captions in your language while people talk, and chat in your language as it arrives. In the Teams app on your computer.",
    request: "During calls, show live captions in English. Translate chat messages into English as they arrive.",
    parts: [["app", "Captions in your language under the call, and chat messages translated in place."], ["server", "Turns what people say into text and translates it as they talk."]],
    notes: ["Only you see the translation. The others on the call don't need Morse.", "Name your language when you ask. English is only the example."],
  },
  {
    slug: "whatsapp-schedule-message", app: "WhatsApp", kind: "Chat",
    title: "Schedule WhatsApp messages on your computer: Morse",
    description: "Add message scheduling to the WhatsApp app on your computer. Write it now, pick a time, and it goes out then. Make it repeat every week if you like.",
    h1: "Schedule messages in WhatsApp",
    lead: "Write it now, pick a time, and WhatsApp sends it then. In the WhatsApp app on your computer.",
    request: "Let me schedule a message to send later, with a list of what's waiting to go out.",
    parts: [["app", "A clock next to Send to pick a time, and a list of messages waiting to go out."], ["data", "Your scheduled messages, kept on your computer."]],
    notes: ["Messages go out from your computer, so it needs to be on, with WhatsApp open, at the time.", "Ask for a repeat too: every Monday at 9, for example."],
  },
  {
    slug: "discord-schedule-message", app: "Discord", kind: "Chat",
    title: "Schedule Discord messages in the desktop app: Morse",
    description: "Add message scheduling to Discord on your computer. Pick a time and the message goes out as you, in any channel or DM. No bot to add.",
    h1: "Schedule messages in Discord",
    lead: "Pick a time and your message goes out then, in any channel or DM. It's sent as you, not by a bot.",
    request: "Let me schedule a message to send later in any channel or DM, with a list of what's waiting.",
    parts: [["app", "A clock next to the message box to pick a time, and a list of what's waiting to go out."], ["data", "Your scheduled messages, kept on your computer."]],
    notes: ["Messages go out from your computer, so it needs to be on, with Discord open, at the time.", "Nobody needs to add anything to the server."],
  },
  {
    slug: "spotify-sleep-timer", app: "Spotify", kind: "Music",
    title: "Spotify sleep timer for Mac, Windows and Linux: Morse",
    description: "Add a sleep timer to the Spotify app on your computer. Pick 15, 30 or 60 minutes, or the end of the song, and the music fades out.",
    h1: "A sleep timer for Spotify on your computer",
    lead: "Pick how long, and the music fades out and stops. In the Spotify app on your computer.",
    request: "Add a sleep timer that fades the music out.",
    parts: [["app", "A timer button next to the volume: 15, 30 or 60 minutes, or the end of the song."]],
    notes: ["Say how you want it: how slow the fade is, or stop at the end of the album.", "It's yours to change later. Ask again and Morse changes it."],
  },
  {
    slug: "ai-game-mods", app: "UNDERTALE", name: "your games", demo: "undertale",
    title: "AI mod maker for your games, with cheat menus: Morse",
    description: "Make game mods and cheat menus with AI. Press a shortcut over a game on Mac, Windows or Linux, say what to change, and Morse builds it.",
    h1: "Make mods and cheat menus for your games",
    lead: "Press a shortcut over a game and say what you want: more gold, a cheat window, a button that skips a fight. Morse works out how the game works and builds it.",
    notes: [
      "Use it in games you play on your own. Online games ban cheating, and you can lose your account.",
      "Looking for Cheat Engine on a Mac? Morse runs on Mac, Windows and Linux, and you say what to change instead of hunting for numbers yourself.",
    ],
    ideas: [
      "A window to set health, gold and items",
      "Skip any fight with one key",
      "Save anywhere, not only at save points",
      "Slow the game down for a hard part",
      "Show a map of what I've already explored",
      "Show a timer and splits for a speedrun",
    ],
  },
].map(p => {
  const d = p.demo ? DEMOS.find(x => x.id === p.demo) : null;
  if (p.demo && !d) throw new Error(`site/idea-pages.js: no demo "${p.demo}" in DEMOS`);
  const group = p.kind ? IDEA_GROUPS.find(g => g.label === p.kind) : null;
  if (p.kind && !group) throw new Error(`site/idea-pages.js: no kind of app "${p.kind}" in site/ideas.js`);
  return {
    ...p,
    name: p.name || p.app,
    icon: d?.icon || null,
    request: p.request || d.request,
    parts: p.parts || d.parts,
    demoEntry: d,
    ideas: p.ideas || group.ideas,
    ideasFor: group ? group.label.toLowerCase() : "games",
  };
});

const path = p => `/ideas/${p.slug}`;

function breadcrumbs(p) {
  const items = [["Morse", SITE.url], ["Ideas", `${SITE.url}ideas`], ...(p ? [[p.h1, SITE.url + path(p).slice(1)]] : [])];
  return { "@type": "BreadcrumbList", itemListElement: items.map(([name, item], i) => ({ "@type": "ListItem", position: i + 1, name, item })) };
}

const shortcut = mac => mac
  ? `Press <kbd>Option</kbd>+<kbd>Space</kbd>.`
  : `Press <kbd>Option</kbd>+<kbd>Space</kbd> on a Mac, or <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Space</kbd> on Windows and Linux.`;

export function ideaPage(p) {
  const others = IDEA_PAGES.filter(o => o !== p);
  const body = `
<section class="page-head">
  <div class="wrap narrow">
    <p><a class="link muted" href="/ideas">All ideas</a></p>
    <h1>${esc(p.h1)}</h1>
    <p class="lead">${esc(p.lead)}</p>
  </div>
</section>
${p.demoEntry ? `<section class="demos" aria-label="Try it">
  <div class="wrap">
    ${demo(p.demoEntry)}
  </div>
</section>` : ""}
<section class="section section-tight" aria-labelledby="how-title">
  <div class="wrap narrow prose">
    <h2 id="how-title">How to add it</h2>
    <ol class="numbered">
      <li>Install Morse and open ${esc(p.app)}${p.slug === "ai-game-mods" ? ", or any game" : ""}.</li>
      <li>${shortcut(p.mac)}</li>
      <li>Type what you want, for example: <q>${esc(p.request)}</q></li>
      <li>Try it. Then keep it, change it or undo it. A kept feature comes back each time you open ${p.slug === "ai-game-mods" ? "the game" : esc(p.app)}.</li>
    </ol>
    <h2>What you get</h2>
    <ul class="ticks">${p.parts.map(([kind, text]) => `<li><strong>${esc(PART[kind](p.app))}:</strong> ${esc(text)}</li>`).join("")}</ul>
    <h2>Good to know</h2>
    <ul>${[...p.notes, "Your apps, your saved features and their data stay on your computer.", "Building it uses credits. A new account starts with free credits."].map(n => `<li>${esc(n)}</li>`).join("")}</ul>
    <h2>More to add to ${esc(p.name)}</h2>
    <p>Ideas to try, not finished results:</p>
    <ul>${p.ideas.map(i => `<li>${esc(i)}</li>`).join("")}</ul>
    <h2>Other ideas</h2>
    <ul>${others.map(o => `<li><a href="${path(o)}">${esc(o.h1)}</a></li>`).join("")}</ul>
  </div>
</section>
<section class="cta" aria-labelledby="cta-title">
  <div class="wrap">
    <h2 id="cta-title">Add it to ${esc(p.name)}</h2>
    ${installBox("solid")}
  </div>
</section>`;
  return {
    path: path(p),
    file: `ideas/${p.slug}/index.html`,
    title: p.title,
    description: p.description,
    structured: graph(breadcrumbs(p)),
    body,
  };
}

export function ideasIndex() {
  const kinds = IDEA_GROUPS.map(g => `
    <h3>${esc(g.label)}</h3>
    <p class="muted">${esc(g.apps.join(", "))}</p>
    <ul>${g.ideas.map(i => `<li>${esc(i)}</li>`).join("")}</ul>`).join("");
  const body = `
<section class="page-head">
  <div class="wrap narrow">
    <h1>Ideas for your apps</h1>
    <p class="lead">What people ask Morse to add, app by app. Press the shortcut over the app and ask for any of these, or for something of your own.</p>
  </div>
</section>
<section class="section section-tight" aria-labelledby="asked-title">
  <div class="wrap narrow prose">
    <h2 id="asked-title">Often asked for</h2>
    <ul>${IDEA_PAGES.map(p => `<li><a href="${path(p)}">${esc(p.h1)}</a>. ${esc(p.lead)}</li>`).join("")}</ul>
    <h2>By kind of app</h2>
    <p>Ideas to try, not finished results.</p>${kinds}
    <h3>Any app</h3>
    <ul>${ANY_APP.map(i => `<li>${esc(i)}</li>`).join("")}</ul>
  </div>
</section>
<section class="cta" aria-labelledby="cta-title">
  <div class="wrap">
    <h2 id="cta-title">Your apps. Your rules.</h2>
    ${installBox("solid")}
  </div>
</section>`;
  return {
    path: "/ideas",
    file: "ideas/index.html",
    current: "ideas",
    title: "Features to add to Spotify, Zoom, Discord and more: Morse",
    description: "Ideas for features to add to the apps on your computer, from live translation in Zoom to a sleep timer in Spotify. Ask Morse and it builds them.",
    structured: graph(breadcrumbs(null)),
    body,
  };
}
