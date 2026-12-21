// /alternatives/<tool>: Morse next to a tool people search an alternative to.
// Only tools with search evidence (Google, Bing, YouTube and DuckDuckGo
// suggest "<tool> alternative" or "<tool> mac", checked 2026-12-20):
// BetterDiscord, Cheat Engine, Vencord, Spicetify.
//
// These pages must be fair: say plainly when the other tool is the better
// pick, and never claim Morse avoids an app's terms. Every fact about the
// other tool comes from its own site or terms, listed under Sources, checked
// on SOURCES_CHECKED. Recheck them before changing a page.

import { answerSection } from "./answer-section.js";
import { SITE, PRICING } from "./config.js";
import { escapeHtml as esc } from "./markdown.js";
import { installBox, graph } from "./pages.js";
import { IDEA_PAGES } from "./idea-pages.js";

export const SOURCES_CHECKED = "20 December 2026";

const MORSE = {
  computers: "Mac, Windows and Linux",
  how: "Describe the feature in your own words. Morse works out how the app works and builds it.",
  price: `${PRICING.startingCredits} free credits to start, then plans from $${Math.min(...PRICING.plans.map(p => p.price))} a month`,
  library: "No library of add-ons yet. You ask for each feature.",
};

export const COMPARE_PAGES = [
  {
    slug: "spicetify", tool: "Spicetify", app: "Spotify",
    title: "Spicetify alternative: add the Spotify feature you want",
    description: "Spicetify adds themes and extensions people have made. Morse builds the Spotify feature nobody has made yet, from a sentence. A fair comparison.",
    h1: "A Spicetify alternative for features nobody has made yet",
    lead: "Spicetify changes Spotify with themes and extensions from its Marketplace. Morse builds the feature you describe, in Spotify or any other app.",
    rows: [
      ["What it is", "A command-line tool that changes the Spotify app, with themes and extensions.", "A desktop app that adds features to any app on your computer."],
      ["Computers", "Mac (including Apple silicon), Windows and Linux.", MORSE.computers],
      ["How you get a feature", "Install an extension or theme someone made, or write the code yourself.", MORSE.how],
      ["When Spotify updates", "Its FAQ says to run spicetify backup apply after any Spotify update, and a new Spotify may not be supported yet.", "Morse adds your kept features back each time Spotify opens. If an update breaks one, ask Morse again."],
      ["Price", "Free, and its code is public.", MORSE.price],
      ["Ready-made add-ons", "A Marketplace of extensions and themes.", MORSE.library],
    ],
    better: ["A theme or extension that does what you want already exists.", "You want it free.", "You're happy in the command line."],
    morse: ["Nobody has made the feature you want.", "You'd rather describe it than write code.", "You want features in your other apps too, not only Spotify."],
    terms: ["Spotify's User Guidelines don't allow modifying its apps. That is true for any tool that changes the Spotify app, Spicetify and Morse alike.", "https://www.spotify.com/us/legal/user-guidelines/"],
    sources: [["Spicetify", "https://spicetify.app/"], ["Spicetify: getting started", "https://spicetify.app/docs/getting-started"], ["Spicetify FAQ", "https://spicetify.app/docs/faq"], ["Spotify User Guidelines", "https://www.spotify.com/us/legal/user-guidelines/"]],
    ideas: ["spotify-lyrics-translation", "spotify-sleep-timer"],
  },
  {
    slug: "betterdiscord", tool: "BetterDiscord", app: "Discord",
    title: "BetterDiscord alternative: build any Discord feature",
    description: "BetterDiscord installs plugins and themes people have made. Morse builds the Discord feature you describe, on Mac, Windows or Linux. A fair comparison.",
    h1: "A BetterDiscord alternative for the feature no plugin has",
    lead: "BetterDiscord adds plugins and themes to the Discord app. Morse builds the feature you describe, in Discord or any other app.",
    rows: [
      ["What it is", "A change to the Discord app that loads plugins and themes.", "A desktop app that adds features to any app on your computer."],
      ["Computers", "Windows, Mac and Linux, in the standard Discord app (not the web version).", MORSE.computers],
      ["How you get a feature", "Install a plugin or theme someone made. Plugins in its official list are checked by hand for harmful code.", MORSE.how],
      ["When Discord updates", "A Discord update can remove it, and it has to be put back.", "Morse adds your kept features back each time Discord opens. If an update breaks one, ask Morse again."],
      ["Price", "Free, and its code is public.", MORSE.price],
      ["Ready-made add-ons", "A large library of plugins and themes.", MORSE.library],
    ],
    better: ["A plugin already does what you want.", "You want it free.", "You want a big library to browse."],
    morse: ["No plugin does what you want.", "You'd rather describe a feature than find or write one.", "You want the same in your other apps: Slack, WhatsApp, Teams."],
    terms: ["Discord's terms don't allow software that modifies its services. BetterDiscord's own FAQ says it goes against them, and the same is true of any tool that changes the Discord app, Morse included.", "https://discord.com/terms"],
    sources: [["BetterDiscord", "https://betterdiscord.app/"], ["BetterDiscord FAQ", "https://docs.betterdiscord.app/users/getting-started/faq"], ["Discord Terms of Service", "https://discord.com/terms"]],
    ideas: ["discord-auto-translate", "discord-schedule-message"],
  },
  {
    slug: "vencord", tool: "Vencord", app: "Discord",
    title: "Vencord alternative: the Discord feature you describe",
    description: "Vencord comes with over 100 plugins. For anything else you build it yourself. Morse builds the Discord feature you describe. A fair comparison.",
    h1: "A Vencord alternative for the plugin that doesn't exist",
    lead: "Vencord turns on plugins that come with it. A plugin of your own means building Vencord yourself. Morse builds the feature from a sentence.",
    rows: [
      ["What it is", "A change to the Discord app with over 100 plugins built in.", "A desktop app that adds features to any app on your computer."],
      ["Computers", "Windows, Mac and Linux, plus a browser extension.", MORSE.computers],
      ["How you get a feature", "Turn on a plugin that comes with it. For your own, build Vencord from its code; its docs say they don't help with custom plugins.", MORSE.how],
      ["Price", "Free, and its code is public.", MORSE.price],
      ["Ready-made add-ons", "Over 100 plugins, built in.", MORSE.library],
    ],
    better: ["One of its built-in plugins does what you want.", "You want it free.", "You also want it in the browser."],
    morse: ["None of the plugins does it, and you don't want to write one.", "You want the feature in other apps too."],
    terms: ["Discord's terms don't allow software that modifies its services. That covers any tool that changes the Discord app, Vencord and Morse alike.", "https://discord.com/terms"],
    sources: [["Vencord", "https://vencord.dev/"], ["Vencord: custom plugins", "https://docs.vencord.dev/installing/custom-plugins/"], ["Discord Terms of Service", "https://discord.com/terms"]],
    ideas: ["discord-auto-translate", "discord-schedule-message"],
  },
  {
    slug: "cheat-engine", tool: "Cheat Engine", app: "your games",
    title: "Cheat Engine alternative for Mac, Windows and Linux",
    description: "Cheat Engine finds and changes numbers in a game's memory. Morse builds the cheat window or change you describe, on Mac, Windows or Linux.",
    h1: "A Cheat Engine alternative: say what to change",
    lead: "With Cheat Engine you hunt for the right number in a game's memory and change it. With Morse you say what you want, and it builds a window for it.",
    rows: [
      ["What it is", "A tool for changing single-player games on your computer, by finding and editing values in memory.", "A desktop app that adds features to any app or game on your computer."],
      ["Computers", "Windows and Mac, with a Linux version too.", MORSE.computers],
      ["How you change a game", "Search the game's memory for a value, narrow it down, then change or freeze it. Tables other people made help.", "Say what you want: more gold, a cheat window, a key that skips a fight. Morse builds it."],
      ["Price", "Free.", MORSE.price],
      ["Ready-made add-ons", "Cheat tables people share for many games.", MORSE.library],
    ],
    better: ["Someone already made a cheat table for your game.", "You want it free, and you like digging into memory yourself."],
    morse: ["You'd rather describe the change than search memory.", "You want a window with buttons, not a list of numbers.", "You also want to change your other apps."],
    terms: ["Use either one in games you play on your own. Online games ban cheating, and you can lose your account. Cheat Engine says it's made for single-player games too.", "https://www.cheatengine.org/aboutce.php"],
    sources: [["Cheat Engine: about", "https://www.cheatengine.org/aboutce.php"], ["Cheat Engine: downloads", "https://www.cheatengine.org/downloads.php"]],
    ideas: ["ai-game-mods"],
  },
];

const ext = (label, url) => `<a href="${esc(url)}" rel="noopener">${esc(label)}</a>`;

export function comparePage(c) {
  const related = c.ideas.map(s => IDEA_PAGES.find(p => p.slug === s));
  if (related.some(r => !r)) throw new Error(`site/compare-pages.js: ${c.slug} names an idea page that doesn't exist`);
  const others = COMPARE_PAGES.filter(o => o !== c);
  const body = `
<section class="page-head">
  <div class="wrap narrow">
    <p><a class="link muted" href="/alternatives">Alternatives</a></p>
    <h1>${esc(c.h1)}</h1>
    <p class="lead">${esc(c.lead)}</p>
  </div>
</section>
<section class="section section-tight" aria-labelledby="side-title">
  <div class="wrap narrow prose">
    ${answerSection(c.slug)}<h2 id="side-title">${esc(c.tool)} and Morse, side by side</h2>
    <div class="table-wrap"><table>
      <thead><tr><th></th><th>${esc(c.tool)}</th><th>Morse</th></tr></thead>
      <tbody>${c.rows.map(([label, them, us]) => `<tr><th scope="row">${esc(label)}</th><td>${esc(them)}</td><td>${esc(us)}</td></tr>`).join("")}</tbody>
    </table></div>
    <h2>Pick ${esc(c.tool)} when</h2>
    <ul>${c.better.map(b => `<li>${esc(b)}</li>`).join("")}</ul>
    <h2>Pick Morse when</h2>
    <ul>${c.morse.map(b => `<li>${esc(b)}</li>`).join("")}</ul>
    <h2>Good to know</h2>
    <p>${esc(c.terms[0])} (${ext("source", c.terms[1])})</p>
    <h2>Try it in ${esc(c.app)}</h2>
    <ul>${related.map(r => `<li><a href="/ideas/${r.slug}">${esc(r.h1)}</a></li>`).join("")}</ul>
    <h2>Sources</h2>
    <p>From each tool's own site and terms, checked ${SOURCES_CHECKED}.</p>
    <ul>${c.sources.map(([l, u]) => `<li>${ext(l, u)}</li>`).join("")}</ul>
    <h2>Other comparisons</h2>
    <ul>${others.map(o => `<li><a href="/alternatives/${o.slug}">${esc(o.tool)} and Morse</a></li>`).join("")}</ul>
  </div>
</section>
<section class="cta" aria-labelledby="cta-title">
  <div class="wrap">
    <h2 id="cta-title">Describe the feature. Morse builds it.</h2>
    ${installBox("solid")}
  </div>
</section>`;
  return {
    path: `/alternatives/${c.slug}`,
    file: `alternatives/${c.slug}/index.html`,
    current: "alternatives",
    title: c.title,
    description: c.description,
    structured: graph({ "@type": "BreadcrumbList", itemListElement: [["Morse", SITE.url], ["Alternatives", `${SITE.url}alternatives`], [c.h1, `${SITE.url}alternatives/${c.slug}`]].map(([name, item], i) => ({ "@type": "ListItem", position: i + 1, name, item })) }),
    body,
  };
}

export function alternativesIndex() {
  const body = `
<section class="page-head">
  <div class="wrap narrow">
    <h1>Morse and the tools people compare it to</h1>
    <p class="lead">Plugins, themes and cheat tables are made ahead of time by someone else. Morse builds the feature you describe, in any app. Here's when each one fits.</p>
  </div>
</section>
<section class="section section-legal">
  <div class="wrap narrow prose">
    <ul>${COMPARE_PAGES.map(c => `<li><a href="/alternatives/${c.slug}">${esc(c.tool)} and Morse</a>. ${esc(c.lead)}</li>`).join("")}</ul>
  </div>
</section>`;
  return {
    path: "/alternatives",
    file: "alternatives/index.html",
    current: "alternatives",
    title: "Morse vs Spicetify, BetterDiscord, Vencord and Cheat Engine",
    description: "How Morse compares to Spicetify, BetterDiscord, Vencord and Cheat Engine: what each one does, what it costs, and when each is the better pick.",
    structured: graph({ "@type": "BreadcrumbList", itemListElement: [["Morse", SITE.url], ["Alternatives", `${SITE.url}alternatives`]].map(([name, item], i) => ({ "@type": "ListItem", position: i + 1, name, item })) }),
    body,
  };
}
