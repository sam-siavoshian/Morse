// The site's pages. Each returns { path, file, title, description, body }.
// Copy rules (docs/WRITING.md): plain words, short sentences, sentence case,
// numbers as digits, no exclamation marks.

import { PRICING, INSTALL, AGENT_PROMPT } from "./config.js";
import { BAR_IDEAS } from "./ideas.js";
import { escapeHtml as esc, renderMarkdown } from "./markdown.js";
import { markSvg } from "./mark.js";

const money = n => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;
const count = n => n.toLocaleString("en-US");
const cents = v => (v < 1 ? `$${v.toFixed(2)}` : money(v));

// The install command, with Copy, a Mac and Linux / Windows switch, and "Or
// with your agent". site/assets/site.js makes the buttons work; without it
// both commands show as text. tone: "glass" over the sky, "solid" elsewhere.
function installBox(tone) {
  return `<div class="install install-${tone}" data-install data-unix="${esc(INSTALL.unix)}" data-windows="${esc(INSTALL.windows)}" data-prompt="${esc(AGENT_PROMPT)}">
      <div class="install-os" role="group" aria-label="Your computer" data-js hidden>
        <button type="button" data-os="unix" aria-pressed="true">Mac and Linux</button>
        <button type="button" data-os="windows" aria-pressed="false">Windows</button>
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

// The demos: each a small looping scene (site/assets/scenes.js) and one line.
// A scene is decoration (aria-hidden); the caption and a sentence for screen
// readers say what happens. data-steps: how long each step shows, in ms.
// data-at="2" (or "2-3"): on from that step (to that step). data-type-at:
// typed at that step. data-count-at: counts up at that step.
// The demos: each is the Morse overlay going through its real states over the
// app (see docs/screenshots/v2/overlay-*.png): the request typed into the
// bar, "Building" with its steps, then "Try it" with what was built and Keep,
// Change, Undo. assets/scenes.js plays them; the page holds the last state.
const GLYPH = {
  server: icon(`<rect width="20" height="8" x="2" y="2" rx="2"/><rect width="20" height="8" x="2" y="14" rx="2"/><path d="M6 6h.01"/><path d="M6 18h.01"/>`),
  data: icon(`<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14a9 3 0 0 0 18 0V5"/><path d="M3 12a9 3 0 0 0 18 0"/>`),
  audio: icon(`<path d="M2 10v3"/><path d="M6 6v11"/><path d="M10 3v18"/><path d="M14 8v7"/><path d="M18 5v13"/><path d="M22 10v3"/>`),
  mic: icon(`<path d="M12 19v3"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><rect x="9" y="2" width="6" height="13" rx="3"/>`),
  phone: icon(`<rect width="14" height="20" x="5" y="2" rx="2"/><path d="M12 18h.01"/>`),
  send: icon(`<path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/>`),
  game: icon(`<path d="M6 11h4"/><path d="M8 9v4"/><path d="M15 12h.01"/><path d="M18 10h.01"/><path d="M17.32 5H6.68a4 4 0 0 0-3.98 3.59C2.6 9.42 2 14.46 2 16a3 3 0 0 0 3 3c1 0 1.5-.5 2-1l1.41-1.41A2 2 0 0 1 9.83 16h4.34a2 2 0 0 1 1.41.59L17 18c.5.5 1 1 2 1a3 3 0 0 0 3-3c0-1.55-.6-6.58-.69-7.26A4 4 0 0 0 17.32 5z"/>`),
  check: icon(`<path d="M20 6 9 17l-5-5"/>`),
  pencil: icon(`<path d="M21.17 6.81a1 1 0 0 0-3.98-3.98L3.84 16.17a2 2 0 0 0-.5.83l-1.32 4.35a.5.5 0 0 0 .62.62l4.35-1.32a2 2 0 0 0 .83-.5z"/><path d="m15 5 4 4"/>`),
  undo: icon(`<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>`),
};

const DEMOS = [
  {
    id: "zoom", app: "Zoom", icon: "zoom",
    caption: "Zoom thinks I speak Japanese.",
    says: "In Zoom you ask Morse to translate the call both ways. It builds a live interpreter: you speak English, the call hears Japanese in your voice, and their Japanese reaches your headphones as English.",
    request: "Translate this call both ways. They hear me in Japanese, in my voice. I hear them in English.",
    making: "Making Zoom bilingual",
    steps: ["Looking at Zoom", "Listening to the call", "Learning your voice", "Adding it to Zoom", "Testing it"],
    title: "Live interpreter", blurb: "You speak English. The call hears Japanese, in your voice.",
    parts: [["app", "In Zoom", "A Japanese switch next to Mute."], ["mic", "Your voice", "Learned from the first 30 seconds you talk."], ["audio", "Your headphones", "Their Japanese, in English, only for you."]],
  },
  {
    id: "messages", app: "Messages", icon: "messages",
    caption: "iMessage translated the bubble.",
    says: "In Messages you ask Morse to show a friend's texts in English and send your replies in Japanese. Each bubble turns English as it arrives, and what you type goes out in Japanese.",
    request: "Show Yuki's texts in English, and send my replies to her in Japanese.",
    making: "Making Messages bilingual",
    steps: ["Looking at Messages", "Reading the chat", "Adding translation", "Testing it"],
    title: "Two-way translation", blurb: "Read English. Send Japanese. Same chat.",
    parts: [["app", "In Messages", "Each bubble turns English as it arrives."], ["send", "When you send", "What you type goes out in Japanese."], ["data", "Saved data", "The original, a tap away."]],
  },
  {
    id: "undertale", app: "UNDERTALE", icon: "undertale",
    caption: "Undertale got a cheat window.",
    says: "In Undertale you ask Morse for a cheat window. It builds one that sets HP, gold and LOVE as you play and skips any fight.",
    request: "Give me a cheat window: max HP, 9,999 gold, and let me skip any fight.",
    making: "Making a cheat window",
    steps: ["Looking at UNDERTALE", "Finding HP and gold", "Building the window", "Testing it"],
    title: "Cheat window", blurb: "Opens over the game with Option-C.",
    parts: [["app", "In UNDERTALE", "HP, gold and LOVE, changed as you play."], ["game", "Fights", "Skip any fight with one key."], ["data", "Saved data", "Your real save, kept aside."]],
  },
  {
    id: "ghostty", app: "Ghostty", icon: "ghostty",
    caption: "My terminal asks my phone before a force push.",
    says: "In Ghostty you ask Morse to check with your phone before any force push. A force push now waits until you tap Allow on your phone.",
    request: "Before any force push, ask my phone first.",
    making: "Making a push guard",
    steps: ["Looking at Ghostty", "Watching for git push --force", "Connecting your phone", "Testing it"],
    title: "Push guard", blurb: "A force push waits for Allow on your phone.",
    parts: [["app", "In Ghostty", "Holds the push and shows what it would overwrite."], ["phone", "Your phone", "A notice with Allow and Deny."], ["server", "Server", "Brings your answer back in a second."]],
  },
  {
    id: "spotify", app: "Spotify", icon: "spotify",
    caption: "Spotify translates the song as it plays.",
    says: "In Spotify you ask Morse to translate the lyrics line by line. Every line shows in English under the original, in time with the song.",
    request: "Translate the lyrics line by line as the song plays.",
    making: "Making translated lyrics",
    steps: ["Looking at Spotify", "Finding the lyrics", "Translating", "Adding it to Spotify", "Testing it"],
    title: "Translated lyrics", blurb: "Every line in English, under the original, in time.",
    parts: [["app", "In Spotify", "Under the lyrics, synced to the song."], ["server", "Server", "Finds lyrics for songs that have none."], ["data", "Saved data", "Kept, so replays are instant."]],
  },
];

const TYPE_MS = 42; // assets/scenes.js types one letter every 42 ms

// The overlay's states as steps for assets/scenes.js: 0 the empty bar, 1 the
// request typed, 2.. "Building" (one step per line), last "Try it".
export function overlayScene(d) {
  const n = d.steps.length;
  const build = `2-${1 + n}`;
  const tryAt = 2 + n;
  const timing = [900, d.request.length * TYPE_MS + 900, ...d.steps.map((_, k) => (k ? 750 : 950)), 4800];
  const clock = ["", "", ...d.steps.map((_, k) => `${k + 1}s`), ""].join("|");
  const part = ([kind, title, sub]) => `<li><span class="ob-part-icon">${kind === "app" ? appIcon(d.icon, 18) : GLYPH[kind]}</span><span><b>${esc(title)}</b><span>${esc(sub)}</span></span></li>`;
  const html = `<div class="ideas-bar ob">
          <div class="ideas-bar-head">${appIcon(d.icon, 22)}<span class="ideas-app">${esc(d.app)}</span><span class="ob-status ob-building" data-at="${build}">Building</span><span class="ob-status ob-try" data-at="${tryAt}">Try it</span><span class="ideas-tools">${BAR_TOOLS}</span></div>
          <div class="ob-panel" data-at="0-1">
            <div class="ideas-box ob-box"><p class="ideas-text"><span class="ob-typed" data-type-at="1" data-until="1" data-text="${esc(d.request)}"></span><span class="ob-hint">Add a feature to ${esc(d.app)}</span></p><span class="ideas-send">${SEND}</span></div>
          </div>
          <div class="ob-panel ob-work" data-at="${build}">
            <p class="ob-making"><span class="ob-dots"><i></i><i></i><i></i><i></i></span><span>${esc(d.making)}</span><span class="ob-clock" data-by-step="${clock}"></span><span class="ob-stop">Stop</span></p>
            <p class="ob-quote">“${esc(d.request)}”</p>
            <ol class="ob-steps">${d.steps.map((t, k) => `<li data-at="${3 + k}"><span class="ob-mark">${GLYPH.check}</span>${esc(t)}</li>`).join("")}</ol>
          </div>
          <div class="ob-panel ob-done" data-at="${tryAt}">
            <p class="ob-title"><b>${esc(d.title)}</b> ${esc(d.blurb)}</p>
            <ul class="ob-parts">${d.parts.map(part).join("")}</ul>
            <p class="ob-actions"><span class="ob-keep">${GLYPH.check}Keep<kbd>↵</kbd></span><span class="ob-change">${GLYPH.pencil}Change</span><span class="ob-undo">${GLYPH.undo}Undo</span></p>
          </div>
        </div>`;
  return { html, steps: timing.join(",") };
}

// A scene's last step, written into the page: what shows without the script
// (and what reduced motion shows). assets/scenes.js plays it from step 0.
export function finalState(scene, steps) {
  const last = steps - 1;
  const on = (spec) => { const [a, b] = spec.split("-").map(Number); return last >= a && last <= (Number.isFinite(b) ? b : last); };
  return scene
    .replace(/<(\w+)([^>]*?) data-at="([\d-]+)"([^>]*)>/g, (m, tag, pre, spec, post) => {
      if (!on(spec)) return m;
      const attrs = pre + post;
      return /class="/.test(attrs)
        ? `<${tag}${pre.replace(/class="([^"]*)"/, 'class="$1 on"')} data-at="${spec}"${post.replace(/class="([^"]*)"/, 'class="$1 on"')}>`
        : `<${tag}${pre} class="on" data-at="${spec}"${post}>`;
    })
    .replace(/(data-type-at="(\d+)"(?: data-until="(\d+)")? data-text="([^"]*)">)<\//g, (m, open, at, until, text) => (until !== undefined && Number(until) < last ? m : `${open}${text}</`))
    .replace(/(data-count-at="\d+" data-from="\d+" data-to="(\d+)">)\d+/g, (m, open, to) => `${open}${Number(to).toLocaleString("en-US")}`)
    .replace(/(data-by-step="([^"]*)">)<\//g, (m, open, values) => `${open}${values.split("|")[Math.min(last, values.split("|").length - 1)]}</`);
}

function demo(d) {
  const { html, steps } = overlayScene(d);
  return `<figure class="demo" id="demo-${d.id}">
        <figcaption class="demo-copy"><img class="demo-icon" src="/assets/img/apps/${d.icon}-lg.webp" width="112" height="112" alt=""><span class="demo-caption">${esc(d.caption)}</span><span class="visually-hidden"> ${esc(d.says)}</span></figcaption>
        <div class="scene scene-${d.id}" data-scene data-steps="${steps}" aria-hidden="true">
        ${finalState(html, steps.split(",").length)}
        </div>
      </figure>`;
}

export function home() {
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
    scripts: ["ideas.js", "scenes.js"],
    title: "Morse: move faster than the team that builds your apps",
    description: "Press a shortcut over any app on your Mac, Windows or Linux computer, say what's missing, and Morse builds it into your copy.",
    body,
  };
}

// The words of a heading, each in its own span so the CSS can slide them up
// one after another.
const cutWords = text => text.split(" ").map((w, i) => `<span class="cut"><span style="--i:${i}">${esc(w)}</span></span>`).join(" ");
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
  const card = (t, k) => `
      <li class="plan${t.featured ? " plan-featured" : ""}" style="--i:${k + 2}">
        ${t.featured ? `<span class="plan-tag">Best value</span>` : ""}
        <p class="price"><span class="amount" data-price="${t.price}" data-credits="${t.credits}">${money(t.price)}</span><span class="unit" data-unit-price="${esc(t.unit)}" data-unit-credits="${esc(t.creditUnit)}">${esc(t.unit)}</span></p>
        <h3>${esc(t.name)}</h3>
        <p class="plan-blurb">${esc(t.blurb)}</p>
        <div class="plan-includes">
          <h4>${esc(t.heading)}</h4>
          <ul>${t.items.map(i => `<li><span class="plan-check">${CHECK}</span>${esc(i)}</li>`).join("")}</ul>
        </div>
        <a class="plan-btn" href="/download">${esc(t.button)}</a>
      </li>`;
  const pack = k => `
      <li class="pack"><span class="pack-credits">${per(k.credits)}</span><span class="pack-price">${money(k.price)}</span>${extra(k) > 0 ? `<span class="pack-extra">${count(extra(k))} extra</span>` : ""}</li>`;
  const body = `
<section class="price-head" aria-labelledby="pricing-title">
  <div class="wrap price-head-row">
    <div>
      <h1 id="pricing-title">${cutWords("Plans and pricing")}</h1>
      <p class="lead reveal" style="--i:1">Morse uses credits to build your features. Get them every month, or add a pack when you need more.</p>
    </div>
    <div class="price-switch reveal" role="group" aria-label="Show plans in" data-price-switch hidden style="--i:1">
      <button type="button" aria-pressed="true" data-show="price">Price</button>
      <button type="button" aria-pressed="false" data-show="credits">Credits <span class="price-switch-tag">1¢ each</span></button>
    </div>
  </div>
</section>
<section class="section-tight" aria-labelledby="plans-title">
  <div class="wrap">
    <h2 id="plans-title" class="visually-hidden">Plans</h2>
    <ul class="plans reveal" style="--i:2">${tiers.map(card).join("")}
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
    title: "Pricing: Morse",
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
    title: "Get Morse for Mac, Windows and Linux",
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
    title: `${heading}: Morse`,
    description,
    body,
  };
}
