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
const DEMOS = [
  {
    id: "zoom",
    caption: "Zoom thinks I speak Japanese.",
    says: "On a Zoom call you speak English. The other person hears Japanese, in your voice. Their Japanese reaches your headphones as English.",
    steps: "700,2400,2600,2600,3400",
    scene: `<div class="win win-dark">
        <div class="win-bar"><span class="win-dots"><i></i><i></i><i></i></span>${appIcon("zoom", 16)}<span>Zoom Meeting</span></div>
        <div class="zoom-tiles">
          <div class="zoom-tile" data-at="3-3"><span class="zoom-face">KS</span><span class="zoom-name">Kenji Sato</span></div>
          <div class="zoom-tile zoom-you" data-at="1-1"><span class="zoom-face">You</span><span class="zoom-name">You</span></div>
        </div>
        <div class="zoom-lines">
          <p data-at="1-4"><span class="who">You say</span>Can we ship this on Friday?</p>
          <p data-at="2-4"><span class="who">Kenji hears, in your voice</span><span lang="ja">金曜日に出荷できますか？</span></p>
          <p data-at="3-4"><span class="who">Kenji says</span><span lang="ja">はい、大丈夫です。金曜日にしましょう。</span></p>
          <p data-at="4"><span class="who">In your headphones</span>Yes, that works. Let's do Friday.</p>
        </div>
      </div>`,
  },
  {
    id: "messages",
    caption: "iMessage translated the bubble.",
    says: "A Japanese text arrives in Messages and the bubble turns to English. You type English in the normal box, and the message goes out in Japanese.",
    steps: "700,1500,2000,2600,3400",
    scene: `<div class="win win-messages">
        <div class="win-bar"><span class="win-dots"><i></i><i></i><i></i></span>${appIcon("messages", 16)}<span>Yuki</span></div>
        <div class="msgs">
          <p class="msgs-time">Today 6:41 PM</p>
          <div class="bubble bubble-in" data-at="1-4"><span class="bubble-was" lang="ja">今夜ごはん行かない？</span><span class="bubble-now" data-at="2-4">Want to get dinner tonight?</span></div>
          <div class="bubble bubble-out" data-at="4" lang="ja">いいね。いつもの店で7時は？</div>
          <p class="bubble-note" data-at="4">Sent in Japanese</p>
        </div>
        <div class="compose"><span class="compose-text" data-type-at="3" data-until="3" data-text="Sounds good. 7 at the usual place?"></span><span class="compose-hint">iMessage</span></div>
      </div>`,
  },
  {
    id: "stardew",
    caption: "Stardew Valley got a cheat window.",
    says: "A cheat window over Stardew Valley: energy that never runs out, a clock that stops, and the gold set to 999,999.",
    steps: "900,1600,1600,2200,3400",
    scene: `<div class="game">
        <div class="game-hud">
          <span class="game-clock"><span data-by-step="Mon. 6:00 pm|Mon. 6:10 pm|Mon. 6:10 pm|Mon. 6:10 pm|Mon. 6:10 pm"></span></span>
          <span class="game-gold"><span data-count-at="3" data-from="500" data-to="999999">500</span>g</span>
          <span class="game-energy"><i data-at="1"></i></span>
        </div>
        <div class="cheats">
          <div class="cheats-head">${MARK}<span>Stardew Valley</span><span class="cheats-tag">Cheats</span></div>
          <div class="cheat"><span>Energy never runs out</span><span class="switch" data-at="1"></span></div>
          <div class="cheat"><span>Stop the clock</span><span class="switch" data-at="2"></span></div>
          <div class="cheat"><span>Gold</span><span class="cheat-value"><span data-count-at="3" data-from="500" data-to="999999">500</span></span></div>
          <div class="cheat"><span>Walk speed</span><span class="speed"><i class="speed-1"></i><i class="speed-3" data-at="4"></i><b>1x</b><b>2x</b><b>3x</b></span></div>
        </div>
      </div>`,
  },
  {
    id: "ghostty",
    caption: "My terminal asks my phone before a force push.",
    says: "In Ghostty you type a force push. A notice reaches your phone, you tap Allow, and only then does the push run.",
    steps: "600,2100,1700,900,3400",
    scene: `<div class="win win-dark win-term">
        <div class="win-bar"><span class="win-dots"><i></i><i></i><i></i></span>${appIcon("ghostty", 16)}<span>Ghostty</span></div>
        <div class="term">
          <p><span class="term-dir">~/app</span> <span class="term-cmd" data-type-at="1" data-text="git push --force origin main"></span><span class="term-caret"></span></p>
          <p class="term-out" data-at="2-3">Waiting for your phone</p>
          <p class="term-out term-ok" data-at="4">Allowed on your phone. Pushing to main.</p>
        </div>
      </div>
      <div class="phone-note" data-at="2-3">
        <div class="phone-note-head">${appIcon("ghostty", 18)}<span>Ghostty</span><span class="phone-note-time">now</span></div>
        <p>Run <b>git push --force origin main</b>?</p>
        <div class="phone-note-actions"><span>Deny</span><span class="phone-allow" data-at="3">Allow</span></div>
      </div>`,
  },
  {
    id: "spotify",
    caption: "Spotify translates the song as it plays.",
    says: "Spotify plays a Japanese song. Under each line of the lyrics, its English appears as the line is sung.",
    steps: "700,2200,2200,2200,3200",
    scene: `<div class="win win-dark win-spotify">
        <div class="win-bar"><span class="win-dots"><i></i><i></i><i></i></span>${appIcon("spotify", 16)}<span>Spotify</span></div>
        <div class="song">
          <div class="song-meta"><div class="song-cover"></div><p class="song-title">Hoshizora</p><p class="song-artist">Sora</p></div>
          <div class="song-lines">
            <p data-at="1"><span lang="ja">夜空に浮かぶ星を数えて</span><span class="en">Counting the stars across the night sky</span></p>
            <p data-at="2"><span lang="ja">君の名前をそっと呼んだ</span><span class="en">I softly called your name</span></p>
            <p data-at="3"><span lang="ja">風が答えを運んでくる</span><span class="en">The wind carries back the answer</span></p>
            <p data-at="4"><span lang="ja">明日もきっと会えるから</span><span class="en">Because I'll surely see you tomorrow</span></p>
          </div>
        </div>
      </div>`,
  },
];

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
  return `<figure class="demo" id="demo-${d.id}">
        <div class="scene scene-${d.id}" data-scene data-steps="${d.steps}" aria-hidden="true">
      ${finalState(d.scene, d.steps.split(",").length)}
        </div>
        <figcaption><span class="demo-caption">${esc(d.caption)}</span><span class="visually-hidden"> ${esc(d.says)}</span></figcaption>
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

export function pricing() {
  const P = PRICING;
  const per = credits => `${count(credits)} credits`;
  const plans = P.plans.map(p => `
      <li class="plan${p.featured ? " plan-featured" : ""}">
        <h3>${esc(p.name)}</h3>
        <p class="price"><span class="amount">${money(p.price)}</span><span class="unit">/month</span></p>
        <p class="plan-credits">${per(p.credits)} every month</p>
        <p class="plan-blurb">${esc(p.blurb)}</p>
        <a class="btn ${p.featured ? "btn-primary" : "btn-ghost"}" href="/download">Get started</a>
      </li>`).join("");
  const packs = P.packs.map(k => `
      <li class="pack"><span class="pack-credits">${per(k.credits)}</span><span class="pack-price">${money(k.price)}</span></li>`).join("");
  const body = `
<section class="page-head">
  <div class="wrap narrow">
    <h1>Pricing</h1>
    <p class="lead">Morse uses credits to build your features. Get them every month with a plan, or buy a pack when you need more.</p>
  </div>
</section>
<section class="section section-tight" aria-labelledby="plans-title">
  <div class="wrap">
    <h2 id="plans-title" class="visually-hidden">Monthly plans</h2>
    <ul class="plans">${plans}
    </ul>
  </div>
</section>
<section class="section section-tight" aria-labelledby="packs-title">
  <div class="wrap narrow">
    <h2 id="packs-title">Credit packs</h2>
    <p>Pay once and add credits to any plan.</p>
    <ul class="packs">${packs}
    </ul>
  </div>
</section>
<section class="section section-tight" aria-labelledby="credits-title">
  <div class="wrap narrow">
    <h2 id="credits-title">How credits work</h2>
    <ul class="ticks">
      <li>1 credit is ${cents(P.creditValue)}.</li>
      <li>Each request uses credits for what the AI model uses, step by step.</li>
      <li>Top models give the best results and use more credits. Fast models use fewer.</li>
      <li>The Morse bar shows how many credits you have left.</li>
      <li>When you run out, the request stops and tells you. Add a pack to carry on.</li>
      ${P.startingCredits ? `<li>A new account starts with ${count(P.startingCredits)} free credits, so you can try Morse first.</li>` : ""}
    </ul>
    <p class="muted">Prices are in ${esc(P.currency)}.</p>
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
