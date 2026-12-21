// What an app is missing on a computer (/apps/<app>), for the apps people
// search "<app> missing features" for. The table is site/answers.js, so it says
// the same as the idea pages. And /how-to-modify-apps: every way to change an
// app, Morse last.

import { escapeHtml as esc } from "./markdown.js";
import { SITE } from "./config.js";
import { graph, installBox } from "./pages.js";
import { IDEA_PAGES, HUBS } from "./idea-pages.js";
import { ANSWERS } from "./answers.js";
import { answerSection } from "./answer-section.js";

export const APP_PAGES = [
  {
    app: "Spotify",
    title: "Spotify missing features on a computer: Morse",
    description: "What the Spotify desktop app doesn't do yet, feature by feature: stats, light mode, lyrics translation, visualizer. With a way to get each one.",
    lead: "Some features are only in the phone app. Some aren't anywhere. Here is each one, and how to get it on your computer.",
  },
  {
    app: "Discord",
    title: "Discord missing features and how to add them: Morse",
    description: "What Discord doesn't do on a computer yet: translate messages, caption calls, save a chat. With what works today, and how to add the rest.",
    lead: "Translation, captions, saving a chat. What Discord does itself today, and how to add what it doesn't.",
  },
  {
    app: "Apple Notes",
    title: "Apple Notes missing features on a Mac: Morse",
    description: "What Apple Notes on a Mac doesn't do, as of macOS 27: word count, backlinks, version history, a board. With the free way around each one.",
    lead: "Notes gained a lot in macOS 27. These are the gaps that are left, the free way around each, and how to add it to Notes itself.",
  },
].map(p => ({ ...p, path: HUBS[p.app], slug: HUBS[p.app].split("/").pop() }));

const STATUS = { missing: "Not there", partial: "Partly", exists: "Built in" };
// "Not on a computer... it's in the phone app" isn't "partly" to someone at a computer.
const statusOf = a => (a.status === "partial" && /^Not\b/.test(a.answer) && /phone/i.test(a.answer) ? "Phone only" : STATUS[a.status]);

const crumbs = (name, path) => ({
  "@type": "BreadcrumbList",
  itemListElement: [["Ideas", "ideas"], [name, path.slice(1)]].map(([n, u], i) => ({ "@type": "ListItem", position: i + 1, name: n, item: SITE.url + u })),
});

const cta = `<section class="cta" aria-labelledby="cta-title">
  <div class="wrap">
    <h2 id="cta-title">Describe the feature. Morse builds it.</h2>
    ${installBox("solid")}
  </div>
</section>`;

export function appPage(a) {
  const pages = IDEA_PAGES.filter(p => p.app === a.app && ANSWERS[p.slug]);
  if (pages.length < 3) throw new Error(`site/app-pages.js: only ${pages.length} idea pages for ${a.app}`);
  const h1 = `What ${a.app} is missing on a computer`;
  const body = `
<section class="page-head">
  <div class="wrap narrow">
    <p><a class="link muted" href="/ideas">All ideas</a></p>
    <h1>${esc(h1)}</h1>
    <p class="lead">${esc(a.lead)}</p>
  </div>
</section>
<section class="section section-tight" aria-labelledby="list-title">
  <div class="wrap narrow prose">
    ${answerSection(a.slug)}<h2 id="list-title">Feature by feature</h2>
    <div class="table-wrap"><table>
      <thead><tr><th>Question</th><th>In ${esc(a.app)}</th><th>Add it</th></tr></thead>
      <tbody>${pages.map(p => `<tr><th scope="row">${esc(ANSWERS[p.slug].question)}</th><td>${statusOf(ANSWERS[p.slug])}</td><td><a href="/ideas/${p.slug}">${esc(p.h1)}</a></td></tr>`).join("")}</tbody>
    </table></div>
    <p>Each page says what ${esc(a.app)} does itself, the way to do it without Morse, and how to add it with Morse.</p>
    <h2>Something else missing?</h2>
    <p>Open ${esc(a.app)}, press the Morse shortcut and say what you want. <a href="/how-to-modify-apps">See every way to change an app</a>.</p>
  </div>
</section>
${cta}`;
  return { path: a.path, file: `apps/${a.slug}/index.html`, title: a.title, description: a.description, structured: graph(crumbs(h1, a.path)), body };
}

export function howToModifyApps() {
  const h1 = "How to change an app on your computer";
  const body = `
<section class="page-head">
  <div class="wrap narrow">
    <p><a class="link muted" href="/ideas">All ideas</a></p>
    <h1>${h1}</h1>
    <p class="lead">Five ways, from the quickest to the most work. Start at the top: the first one that does what you want is the right one.</p>
  </div>
</section>
<section class="section section-tight" aria-labelledby="answer">
  <div class="wrap narrow prose">
    ${answerSection("how-to-modify-apps")}<h2>1. The app's own settings</h2>
    <p>Look here first. Apps add options all the time, and many hide them. Open Settings and search for the word you'd use.</p>
    <h2>2. The app's own add-ons</h2>
    <p>VS Code, Obsidian, Excel, Chrome and many others have a store of add-ons. Someone may have made the one you need. Check who made it and when it was last updated.</p>
    <h2>3. Scripts and shortcuts around the app</h2>
    <p>On a Mac, the Shortcuts app and AppleScript can press an app's buttons for you. On Windows, AutoHotkey and PowerToys can. They repeat steps the app already has. They don't add a new part to it.</p>
    <h2>4. Tools made for one app</h2>
    <p>Some apps have a tool of their own that changes them, like BetterDiscord and Vencord for Discord or Spicetify for Spotify. You pick from what others have made. <a href="/alternatives">See how they compare</a>.</p>
    <h2>5. Describe the change to Morse</h2>
    <p>For when nothing above does it. Press a shortcut over the app, say what's missing, and Morse works out how the app works and builds it into your copy. Then you keep it, change it or undo it. It uses credits, and a new account starts with free ones.</p>
    <h2>Before you change an app</h2>
    <ul>
      <li>Some apps' terms don't allow changing them. Discord's and Spotify's don't. That covers Morse too.</li>
      <li>Leave online games with anti-cheat alone. You can lose your account.</li>
      <li>An app update can undo your change. Morse adds a kept feature back each time the app opens.</li>
    </ul>
    <h2>Start from an app</h2>
    <ul>${APP_PAGES.map(a => `<li><a href="${a.path}">What ${esc(a.app)} is missing on a computer</a></li>`).join("")}<li><a href="/ideas">Ideas for every kind of app</a></li></ul>
  </div>
</section>
${cta}`;
  return {
    path: "/how-to-modify-apps",
    file: "how-to-modify-apps/index.html",
    title: "How to modify apps on Mac, Windows and Linux: Morse",
    description: "Five ways to change an app on your computer, from its own settings and add-ons to scripts and AI, and what to check before you do.",
    structured: graph(crumbs(h1, "/how-to-modify-apps")),
    body,
  };
}
