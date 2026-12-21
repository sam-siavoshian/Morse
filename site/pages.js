// The site's pages. Each returns { path, file, title, description, body }.
// Copy rules (docs/WRITING.md): plain words, short sentences, sentence case,
// numbers as digits, no exclamation marks.

import { SITE, PRICING, INSTALL, AGENT_PROMPT } from "./config.js";
import { DEFAULT_MODEL, modelList } from "../src/agent/models.js";
import { BAR_IDEAS } from "./ideas.js";
import { escapeHtml as esc, renderMarkdown } from "./markdown.js";
import { markSvg } from "./mark.js";
import { osIcon } from "./os.js";

const money = n => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;
const count = n => n.toLocaleString("en-US");
const cents = v => (v < 1 ? `$${v.toFixed(2)}` : money(v));

// Who makes Morse and what the site is, for search engines (schema.org). The
// WebSite name is what Google shows as the site's name in results; the
// alternate names are what people type to find it.
const ORG_ID = `${SITE.url}#organization`;
export const organization = () => ({
  "@type": "Organization", "@id": ORG_ID, name: SITE.name, url: SITE.url,
  logo: `${SITE.url}assets/icon-512.png`, email: SITE.contactEmail,
});
const website = () => ({
  "@type": "WebSite", "@id": `${SITE.url}#website`, name: SITE.name,
  alternateName: SITE.alternateNames, url: SITE.url, publisher: { "@id": ORG_ID },
});

// Morse as an app: what it runs on and what it costs, prices from
// src/billing/plans.js. No ratings or reviews: there are none to show yet.
export function softwareApplication(description) {
  const offer = (name, price, extra = {}) => ({ "@type": "Offer", name, price: String(price), priceCurrency: PRICING.currency, url: `${SITE.url}pricing`, ...extra });
  return {
    "@type": "SoftwareApplication", "@id": `${SITE.url}#app`, name: SITE.name, url: SITE.url, description,
    applicationCategory: "UtilitiesApplication", operatingSystem: "macOS, Windows, Linux",
    downloadUrl: `${SITE.url}download`, image: `${SITE.url}assets/og-image.jpg`, publisher: { "@id": ORG_ID },
    featureList: [
      "Works on web, Electron, Safari, native Mach-O, PE and ELF apps, .NET 6-9, Java, Qt, Flutter, Apple's locked apps, Canvas and WebGL tools, terminals and 3D games",
      "Live 60fps GPU screen capture, fast native OCR, pixel watchers and interactive floating web overlays and HUDs",
      "Live audio playback filters, virtual microphone for calls, virtual MIDI for music apps and virtual camera output",
      "Local HTTP and HTTPS rules, WebSocket frame tools, global shortcuts, clipboard watchers, window tiling and live tmux, kitty and iTerm2 control",
      "Multi-app workflows connecting two or more apps on your computer",
      "Private local server per feature with SQLite, scheduled jobs, real-time WebSockets, local command-line tools, local files, packages, background helpers and local AI models",
    ],
    offers: [
      offer(`Free: ${count(PRICING.startingCredits)} credits to start`, 0),
      ...PRICING.plans.map(p => offer(`${p.name}: ${count(p.credits)} credits a month`, p.price, {
        priceSpecification: { "@type": "UnitPriceSpecification", price: String(p.price), priceCurrency: PRICING.currency, billingDuration: "P1M", referenceQuantity: { "@type": "QuantitativeValue", value: 1, unitCode: "MON" } },
      })),
    ],
  };
}
export const graph = (...nodes) => [{ "@context": "https://schema.org", "@graph": nodes }];

// The install command, with Copy, a Mac and Linux / Windows switch, and "Or
// with your agent". site/assets/site.js makes the buttons work; without it
// both commands show as text. tone: "glass" over the sky, "solid" elsewhere.
export function installBox(tone) {
  return `<div class="install install-${tone}" data-install data-unix="${esc(INSTALL.unix)}" data-windows="${esc(INSTALL.windows)}" data-prompt="${esc(AGENT_PROMPT)}">
      <div class="install-os" role="group" aria-label="Your computer" data-js hidden>
        <button type="button" data-os="unix" aria-pressed="true">${osIcon("apple", 15)}${osIcon("linux", 15)}Mac and Linux</button>
        <button type="button" data-os="windows" aria-pressed="false">${osIcon("windows", 13)}Windows</button>
      </div>
      <div class="install-cmd">
        <span class="install-sign" data-install-sign aria-hidden="true">$</span>
        <code data-install-cmd>${esc(INSTALL.unix)}</code>
        <button type="button" class="install-copy" data-install-copy data-js hidden>Copy</button>
      </div>
      <p class="install-where" data-install-where>Paste it in Terminal.</p>
      <p class="install-alt" data-no-js>On Windows, in PowerShell: <code>${esc(INSTALL.windows)}</code></p>
      <button type="button" class="install-agent" data-install-agent data-js hidden>
        <span data-install-agent-label>Or with your agent</span>
        <span class="install-agents" aria-hidden="true"><i class="agent-claude"></i><i class="agent-openai"></i><i class="agent-cursor"></i></span>
      </button>
      <p class="visually-hidden" role="status" data-install-status></p>
    </div>`;
}

// The bar's small icons, the app's own (Lucide, as in Overlay.tsx): features,
// settings, close; and send.
const icon = inner => `<svg viewBox="0 0 24 24" width="18" height="18">${inner}</svg>`;
const BAR_TOOLS = [
  icon(`<path d="M10 22V7a1 1 0 0 0-1-1H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5a1 1 0 0 0-1-1H2"/><rect x="14" y="2" width="8" height="8" rx="1"/>`),
  icon(`<path d="M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915"/><circle cx="12" cy="12" r="3"/>`),
  icon(`<path d="M18 6 6 18"/><path d="m6 6 12 12"/>`),
].join("");
const SEND = icon(`<path d="m5 12 7-7 7 7"/><path d="M12 19V5"/>`);

const MARK = markSvg({ size: 18 });
const appIcon = (file, size = 20) => `<img class="app-icon" src="/assets/img/apps/${file}.webp" width="${size}" height="${size}" alt="">`;

// The Morse bar in the hero, typing the ideas from src/shared/ideas.json
// (site/assets/ideas.js) while the app above it changes. The ideas ride along
// as JSON; "<" is escaped so no idea can close the script tag.
function heroBar() {
  const first = BAR_IDEAS.groups[0];
  const json = JSON.stringify(BAR_IDEAS).replace(/</g, "\\u003c");
  return `<figure class="hero-bar">
      <div class="ideas-bar" data-ideas-bar aria-hidden="true">
        <div class="ideas-bar-head">
          <img class="app-icon" data-idea-icon src="/assets/img/apps/${esc(first.icon)}.webp" width="24" height="24" alt="">
          <span class="ideas-app" data-idea-app>${esc(first.app)}</span>
          <span class="ideas-tools">${BAR_TOOLS}</span>
        </div>
        <div class="ideas-box">
          <p class="ideas-text"><span data-idea-text>Add a feature to ${esc(first.app)}</span><span class="ideas-caret"></span></p>
          <span class="ideas-send">${SEND}</span>
        </div>
      </div>
      <figcaption class="visually-hidden">The Morse bar over an app, suggesting features to build in it.</figcaption>
      <script type="application/json" id="bar-ideas">${json}</script>
    </figure>`;
}

// The demos: the Morse app's own overlay, one per app, each in a frame of its
// own (/demo/<id>.html, demoFrame below). build.js copies the overlay in
// from app/ui, so it is the same code and look as in Morse. In the frame,
// site/assets/demo.js stands in for Morse's service: it types the request
// when the demo comes into view and sends it, says Morse's steps while it
// builds, then shows the feature to try. Keep, Change, Undo, Stop, the model
// menu and the features list all work; any other request gets a plain reply
// that the website can't build it.
// parts: what the overlay lists under the feature, in the three kinds it
// knows: "app" (In <app>), "server" (Server), "data" (Saved data).
export const DEMOS = [
  {
    id: "zoom", app: "Zoom", icon: "zoom",
    caption: "Zoom thinks I speak Japanese.",
    says: "In Zoom you ask Morse to translate the call both ways. It builds a live interpreter: you speak English, the call hears Japanese in your voice, and their Japanese reaches your headphones as English.",
    request: "Translate this call both ways. They hear me in Japanese, in my voice. I hear them in English.",
    steps: ["Looking at Zoom", "Listening to the call", "Learning your voice", "Adding it to Zoom", "Testing it"],
    title: "Live interpreter", blurb: "You speak English. The call hears Japanese, in your voice.",
    parts: [["app", "A Japanese switch next to Mute. Their Japanese reaches your headphones in English."], ["server", "Speaks your words in Japanese, in your voice."], ["data", "Your voice, learned from the first 30 seconds you talk."]],
  },
  {
    id: "messages", app: "Messages", icon: "messages",
    caption: "iMessage translated the bubble.",
    says: "In Messages you ask Morse to show a friend's texts in English and send your replies in Japanese. Each bubble turns English as it arrives, and what you type goes out in Japanese.",
    request: "Show Yuki's texts in English, and send my replies to her in Japanese.",
    steps: ["Looking at Messages", "Reading the chat", "Adding translation", "Testing it"],
    title: "Two-way translation", blurb: "Read English. Send Japanese. Same chat.",
    parts: [["app", "Each bubble turns English as it arrives. What you type goes out in Japanese."], ["data", "The original texts, a tap away."]],
  },
  {
    id: "undertale", app: "UNDERTALE", icon: "undertale",
    caption: "Undertale got a cheat window.",
    says: "In Undertale you ask Morse for a cheat window. It builds one that sets HP, gold and LOVE as you play and skips any fight.",
    request: "Give me a cheat window: max HP, 9,999 gold, and let me skip any fight.",
    steps: ["Looking at UNDERTALE", "Finding HP and gold", "Building the window", "Testing it"],
    title: "Cheat window", blurb: "Opens over the game with Option-C.",
    parts: [["app", "HP, gold and LOVE change as you play. Skip any fight with one key."], ["data", "Your real save, kept aside."]],
  },
  {
    id: "ghostty", app: "Ghostty", icon: "ghostty",
    caption: "My terminal asks my phone before a force push.",
    says: "In Ghostty you ask Morse to check with your phone before any force push. A force push now waits until you tap Allow on your phone.",
    request: "Before any force push, ask my phone first.",
    steps: ["Looking at Ghostty", "Watching for git push --force", "Connecting your phone", "Testing it"],
    title: "Push guard", blurb: "A force push waits for Allow on your phone.",
    parts: [["app", "Holds a force push and shows what it would overwrite."], ["server", "Sends your phone a notice with Allow and Deny, and brings your answer back."]],
  },
  {
    id: "spotify", app: "Spotify", icon: "spotify",
    caption: "Spotify translates the song as it plays.",
    says: "In Spotify you ask Morse to translate the lyrics line by line. Every line shows in English under the original, in time with the song.",
    request: "Translate the lyrics line by line as the song plays.",
    steps: ["Looking at Spotify", "Finding the lyrics", "Translating", "Adding it to Spotify", "Testing it"],
    title: "Translated lyrics", blurb: "Every line in English, under the original, in time.",
    parts: [["app", "Each line in English under the original, in time with the song."], ["server", "Finds lyrics for songs that have none."], ["data", "Translations kept, so replays are instant."]],
  },
];

// What a demo's frame gets (site/assets/demo.js reads it): the app, the
// request and what Morse says while it builds it, Morse's real list of models
// for the overlay's model menu, and a new account's credits.
export function demoData(d) {
  return {
    id: d.id, app: d.app, icon: `/assets/img/apps/${d.icon}.webp`,
    request: d.request, steps: d.steps, title: d.title, blurb: d.blurb,
    parts: d.parts.map(([kind, summary]) => ({ kind, summary })),
    catalog: { models: modelList(), defaultModel: DEFAULT_MODEL },
    credits: PRICING.startingCredits,
  };
}

// A demo's frame: the overlay's own stylesheet and script (copied from
// app/ui by build.js), demo.js before them as the bridge, and the demo as
// JSON ("<" escaped, so nothing in it can close the script tag).
export function demoFrame(d, version) {
  const json = JSON.stringify(demoData(d)).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="robots" content="noindex">
<title>Morse in ${esc(d.app)}</title>
<link rel="stylesheet" href="/assets/overlay/overlay.css?v=${version}">
<link rel="stylesheet" href="/assets/demo.css?v=${version}">
<script type="application/json" id="morse-demo">${json}</script>
<script src="/assets/demo.js?v=${version}"></script>
<script type="module" src="/assets/overlay/overlay.js?v=${version}"></script>
</head>
<body data-page="overlay"><div id="root"></div></body>
</html>
`;
}

export function demo(d) {
  return `<figure class="demo" id="demo-${d.id}">
        <figcaption class="demo-copy"><img class="demo-icon" src="/assets/img/apps/${d.icon}-lg.webp" width="112" height="112" alt=""><span class="demo-caption">${esc(d.caption)}</span><span class="visually-hidden"> ${esc(d.says)}</span></figcaption>
        <div class="scene scene-${d.id}">
          <iframe class="demo-frame" src="/demo/${d.id}.html" title="Morse in ${esc(d.app)}. Try it: send the request, then keep, change or undo what it builds." loading="lazy"></iframe>
        </div>
      </figure>`;
}

// What Google shows under the link: the words people search with, not a list
// of how Morse works (that's further down the page).
const HOME_DESCRIPTION = "Press a shortcut over any app on your Mac, Windows or Linux computer, say what's missing, and Morse builds it into your copy. Free credits to start.";

const CAPABILITIES = [
  {
    title: "Every app and binary",
    text: "Web and Electron apps, Safari, native Mach-O, PE and ELF programs, .NET 6–9, Java, Qt, Flutter, Apple's locked apps, Canvas and WebGL tools, terminals, and 3D games.",
  },
  {
    title: "60fps screen vision and floating UI",
    text: "Live GPU frame capture, fast OCR, and pixel watchers paired with interactive floating windows and HUDs over locked apps, creative canvases, and 3D games.",
  },
  {
    title: "Live sound, voice, MIDI and camera",
    text: "Reshape playback audio with EQ, pitch and transcription, speak through a virtual microphone on calls, drive DAWs with virtual MIDI, or feed a virtual camera.",
  },
  {
    title: "Whole-computer and multi-app reach",
    text: "Connect two or more apps so an event in one acts in another, plus global shortcuts, clipboard watchers, window tiling, local HTTPS rules, and live tmux, kitty or iTerm2 control.",
  },
  {
    title: "A private local server per feature",
    text: "SQLite storage, scheduled jobs, real-time two-way WebSockets, local command-line tools like ffmpeg, local folders, packages, background helpers, and local AI models like Ollama.",
  },
  {
    title: "Revertible and on your computer",
    text: "Every feature runs on your machine, respects OS protections, DRM, multiplayer fairness and private banking traffic, and comes off cleanly with Undo.",
  },
];

export function home() {
  const reachCards = CAPABILITIES.map(c => `<li class="reach-card"><h3>${esc(c.title)}</h3><p>${esc(c.text)}</p></li>`).join("\n        ");
  const body = `
<section class="hero" aria-labelledby="hero-title">
  <div class="hero-sky" aria-hidden="true"></div>
  <div class="wrap hero-text">
    <h1 id="hero-title">Move faster than the team that builds your apps.</h1>
    <p class="lead">Press a shortcut over any app. Say what's missing. Morse builds it in.</p>
    ${installBox("glass")}
  </div>
  <div class="wrap">${heroBar()}</div>
</section>

<section class="demos" id="demos" aria-label="Demos">
  <div class="wrap">
    ${DEMOS.map(demo).join("\n    ")}
    <div class="reach" id="capabilities" aria-labelledby="reach-title">
      <div class="reach-head">
        <h2 id="reach-title">Nothing on your computer stops Morse.</h2>
        <p class="lead">If one door into an app is closed, Morse uses the next — from inside the app's own code and network traffic to 60fps screen vision, sound, terminals, and a private local server.</p>
      </div>
      <ul class="reach-grid">
        ${reachCards}
      </ul>
    </div>
  </div>
</section>

<section class="cta" aria-labelledby="cta-title">
  <div class="wrap">
    <h2 id="cta-title">Your apps. Your rules.</h2>
    ${installBox("solid")}
  </div>
</section>`;
  return {
    path: "/",
    file: "index.html",
    scripts: ["ideas.js"],
    title: "Morse: modify any app with AI on Mac, Windows and Linux",
    description: HOME_DESCRIPTION,
    structured: graph(organization(), website(), softwareApplication(HOME_DESCRIPTION)),
    body,
  };
}

const CHECK = icon(`<path d="M20 6 9 17l-5-5"/>`);

export function pricing() {
  const P = PRICING;
  const per = credits => `${count(credits)} credits`;
  // Credits a plan gives beyond what its price buys at 1 credit = creditValue.
  const extra = p => p.credits - Math.round(p.price / P.creditValue);
  const tiers = [
    { name: "Free", price: 0, credits: P.startingCredits, unit: "to start", creditUnit: "credits to start", blurb: "Try Morse on your own apps first.", button: "Download",
      heading: "Free includes:", items: [`${per(P.startingCredits)} to start`, "Every model, top and fast", "Mac, Windows and Linux"] },
    ...P.plans.map((p, k) => ({ ...p, unit: "/month", creditUnit: "credits a month", button: "Get started",
      heading: `Everything in ${k ? P.plans[k - 1].name : "Free"}, plus:`,
      items: [`${per(p.credits)} every month`, ...(extra(p) > 0 ? [`${count(extra(p))} of them extra, free`, "Room for the top models"] : ["Add a credit pack any time", "Credits left, in the Morse bar"])] })),
  ];
  const card = t => `
      <li class="plan${t.featured ? " plan-featured" : ""}">
        <div class="plan-head"><h3>${esc(t.name)}</h3>${t.featured ? `<span class="plan-tag">Best value</span>` : ""}</div>
        <p class="price"><span class="amount" data-price="${t.price}" data-credits="${t.credits}">${money(t.price)}</span><span class="unit" data-unit-price="${esc(t.unit)}" data-unit-credits="${esc(t.creditUnit)}">${esc(t.unit)}</span></p>
        <p class="plan-blurb">${esc(t.blurb)}</p>
        <div class="plan-includes">
          <h4>${esc(t.heading)}</h4>
          <ul>${t.items.map(i => `<li>${CHECK}${esc(i)}</li>`).join("")}</ul>
        </div>
        <a class="btn ${t.featured ? "btn-primary" : "btn-ghost"} plan-btn" href="/download">${esc(t.button)}</a>
      </li>`;
  const pack = k => `
      <li class="pack"><span class="pack-credits">${per(k.credits)}</span><span class="pack-price">${money(k.price)}</span>${extra(k) > 0 ? `<span class="pack-extra">${count(extra(k))} extra</span>` : ""}</li>`;
  const body = `
<section class="hero hero-price" aria-labelledby="pricing-title">
  <div class="hero-sky" aria-hidden="true"></div>
  <div class="wrap hero-text">
    <h1 id="pricing-title">Plans and pricing</h1>
    <p class="lead">Morse uses credits to build your features. Get them every month, or add a pack when you need more.</p>
    <div class="install-glass">
      <div class="install-os" role="group" aria-label="Show plans in" data-price-switch hidden>
        <button type="button" aria-pressed="true" data-show="price">Price</button>
        <button type="button" aria-pressed="false" data-show="credits">Credits</button>
      </div>
    </div>
  </div>
  <div class="wrap plans-wrap">
    <h2 id="plans-title" class="visually-hidden">Plans</h2>
    <ul class="plans">${tiers.map(card).join("")}
    </ul>
  </div>
</section>
<section class="section-tight" aria-labelledby="packs-title">
  <div class="wrap packs-row">
    <div>
      <h2 id="packs-title">Credit packs</h2>
      <p>Pay once and add credits to any plan, from the Morse bar.</p>
    </div>
    <ul class="packs">${P.packs.map(pack).join("")}
    </ul>
  </div>
</section>
<section class="section-tight section-last" aria-labelledby="credits-title">
  <div class="wrap packs-row">
    <div>
      <h2 id="credits-title">How credits work</h2>
      <p>Prices are in ${esc(P.currency)}.</p>
    </div>
    <ul class="ticks">
      <li>1 credit is ${cents(P.creditValue)}.</li>
      <li>Each request uses credits for what the AI model uses, step by step.</li>
      <li>Top models give the best results and use more credits. Fast models use fewer.</li>
      <li>The Morse bar shows how many credits you have left.</li>
      <li>When you run out, the request stops and tells you. Add a pack to carry on.</li>
      ${P.startingCredits ? `<li>A new account starts with ${count(P.startingCredits)} free credits, so you can try Morse first.</li>` : ""}
    </ul>
  </div>
</section>`;
  const cheapest = Math.min(...P.plans.map(p => p.price));
  return {
    path: "/pricing",
    file: "pricing/index.html",
    current: "pricing",
    title: `Morse pricing: free to start, plans from ${money(cheapest)} a month`,
    description: `Morse plans start at ${money(cheapest)} a month. Credits pay for the AI model that builds your features, and you can add credit packs any time.`,
    body,
  };
}

export function download() {
  const body = `
<section class="page-head">
  <div class="wrap narrow">
    <h1>Get Morse</h1>
    <p class="lead">One command installs Morse, opens it, and keeps it up to date. For Mac, Windows and Linux.</p>
    <ul class="systems" aria-label="Morse runs on">
      <li>${osIcon("apple", 20)}macOS</li>
      <li>${osIcon("windows", 17)}Windows</li>
      <li>${osIcon("linux", 20)}Linux</li>
    </ul>
  </div>
</section>
<section class="section section-tight" aria-label="Install">
  <div class="wrap narrow">
    ${installBox("solid")}
  </div>
</section>
<section class="section section-tight" aria-labelledby="what-title">
  <div class="wrap narrow">
    <h2 id="what-title">What the command does</h2>
    <ol class="numbered">
      <li>Downloads the newest Morse for your computer: Apple silicon or Intel Mac, Windows, or Linux (x86_64).</li>
      <li>Checks the download against the release's list of checksums. If it doesn't match, nothing is installed.</li>
      <li>Puts Morse in Applications on a Mac, in your apps on Windows, or in ~/Applications on Linux. No admin password.</li>
      <li>Opens Morse. From then on, Morse updates itself.</li>
    </ol>
    <p>Read the scripts first if you like: <a class="link" href="/install.sh">install.sh</a> for Mac and Linux, <a class="link" href="/install.ps1">install.ps1</a> for Windows.</p>
  </div>
</section>
<section class="section section-tight" aria-labelledby="after-title">
  <div class="wrap narrow">
    <h2 id="after-title">After you install</h2>
    <ol class="numbered">
      <li>Morse stays in your menu bar or tray.</li>
      <li>Open the app you want to change. Press <kbd>Option</kbd>+<kbd>Space</kbd> on a Mac, or <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Space</kbd> on Windows and Linux.</li>
      <li>Say what you want added, removed or changed.</li>
      <li>Try it. Then keep it, change it or undo it.</li>
    </ol>
    <p>Morse uses credits to build features. <a class="link" href="/pricing">See pricing</a>.</p>
  </div>
</section>`;
  return {
    path: "/download",
    file: "download/index.html",
    current: "download",
    title: "Download Morse for Mac, Windows and Linux",
    description: "Install Morse with one command on Mac, Windows or Linux. It checks the download, opens Morse, and Morse keeps itself up to date.",
    body,
  };
}

// Where Stripe sends people after they pay (the payment functions' success_url;
// vercel.json also sends /?paid=1 here). Not in the sitemap, not indexed.
export function paid() {
  const body = `
<section class="page-head">
  <div class="wrap narrow">
    <h1>Payment received</h1>
    <p class="lead">Your credits arrive in Morse in a moment. You can close this tab.</p>
    <p class="muted">If they don't show up in a few minutes, open the Morse window and check your account there.</p>
  </div>
</section>`;
  return {
    path: "/paid",
    file: "paid/index.html",
    title: "Payment received: Morse",
    description: "Your payment went through. Your credits arrive in Morse in a moment, and you can close this tab.",
    noindex: true,
    body,
  };
}

// A legal page from docs/legal/<name>.md.
export function legal({ slug, markdown, fallbackTitle, description }) {
  const { html, title } = renderMarkdown(markdown);
  const heading = title || fallbackTitle;
  const body = `
<section class="page-head">
  <div class="wrap narrow"><h1>${esc(heading)}</h1></div>
</section>
<section class="section section-legal">
  <div class="wrap narrow prose">
${html}
  </div>
</section>`;
  return {
    path: `/${slug}`,
    file: `${slug}/index.html`,
    current: slug,
    // "Morse privacy policy" already names Morse; don't say it twice.
    title: /\bMorse\b/.test(heading) ? heading : `${heading}: Morse`,
    description,
    body,
  };
}
