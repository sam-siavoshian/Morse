// The site's pages. Each returns { path, file, title, description, body }.
// Copy rules (docs/WRITING.md): plain words, short sentences, sentence case,
// numbers as digits, no exclamation marks.

import { PRICING, INSTALL, AGENT_PROMPT } from "./config.js";
import { IDEA_GROUPS, ANY_APP, IDEA_COUNT } from "./ideas.js";
import { shot } from "./layout.js";
import { escapeHtml as esc, renderMarkdown } from "./markdown.js";

const money = n => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;
const count = n => n.toLocaleString("en-US");
const cents = v => (v < 1 ? `$${v.toFixed(2)}` : money(v));

const FAQ = [
  ["Which apps does Morse work with?",
    "Apps on your Mac, Windows or Linux computer. Apps built like web pages inside, such as Slack, Discord, VS Code and Spotify, are the easiest. Other apps can work too. Some apps are protected by your computer's security. Then Morse tells you and stops."],
  ["Do I need to know how to code?",
    "No. You say what you want in plain words. Morse works out how the app is built and writes the feature. It may ask you a question, or ask before a step."],
  ["What is the Morse Backend?",
    "A small server that Morse runs on your own computer. When a feature needs to store data or do work in the background, that part runs there. Your boards, saved tab sets and logs stay on your computer."],
  ["What leaves my computer?",
    "When you ask for a feature, your request and what Morse learned about the app go to the AI model you picked, so it can build the feature. Your saved features and their data stay on your computer."],
  ["Does Morse change the app's files?",
    "No. Morse adds your features while the app is open. It never edits the app's files. A feature you keep comes back each time you open the app."],
  ["Can I undo a feature?",
    "Yes. After Morse builds a feature, you try it and choose keep, change or undo. Later you can turn a saved feature off, or remove it, from the Features list."],
  ["How do credits work?",
    `Each request uses credits for what the model uses, step by step. 1 credit is ${cents(PRICING.creditValue)}. The bar shows how many you have left. When you run out, the request stops and tells you.`],
  ["Will the app maker mind?",
    "Morse changes only your copy of the app, on your computer, while it's open. It never edits the app's files and never touches the app maker's servers. If you're not sure an app allows changes, check its terms."],
  ["What won't Morse do?",
    "Morse works only on your own apps, on your own computer. It does not get around DRM, licence checks, paywalls, anti-cheat or your computer's security. It never touches the app maker's servers. If something like that blocks a change, Morse tells you and stops."],
];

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
      <p class="install-where"><span data-install-where>Paste it in Terminal.</span> It installs Morse, opens it, and Morse keeps itself up to date.</p>
      <p class="install-alt" data-no-js>On Windows, in PowerShell: <code>${esc(INSTALL.windows)}</code></p>
      <button type="button" class="install-agent" data-install-agent data-js hidden>
        <span data-install-agent-label>Or with your agent</span>
        <span class="install-agents" aria-hidden="true"><i class="agent-claude"></i><i class="agent-openai"></i><i class="agent-cursor"></i></span>
      </button>
      <p class="visually-hidden" role="status" data-install-status></p>
    </div>`;
}

// Bold requests, each one inside Morse's limits (AGENTS.md): your own copy,
// on your computer, never around DRM, licence checks, paywalls, anti-cheat or
// the computer's security.
const DARES = [
  ["Rip it out", "Delete every AI button they forced into this app.", "Gone from your copy. Undo brings them back."],
  ["Rip it out", "Hide the stories, the shorts and the For you tab.", "Keep the app. Lose the parts built to keep you scrolling."],
  ["Turn it back on", "Let me paste into this box again.", "Some apps block paste and right-click. Your copy doesn't have to."],
  ["Skip it", "Stop asking me ‘Are you sure?’", "The box you click through 50 times a day, gone."],
  ["Build it in", "Add synced lyrics to songs that don't have any.", "A part in Spotify, and a part on your computer that turns the song's audio into timed lyrics."],
  ["Build it in", "Keep every board I draw and let me search old ones.", "It saves each board and finds it by the words on it, after a restart too."],
];

// The bar's small icons, the app's own (Lucide, as in Overlay.tsx): features,
// settings, close; and send.
const icon = inner => `<svg viewBox="0 0 24 24" width="18" height="18">${inner}</svg>`;
const BAR_TOOLS = [
  icon(`<path d="M10 22V7a1 1 0 0 0-1-1H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5a1 1 0 0 0-1-1H2"/><rect x="14" y="2" width="8" height="8" rx="1"/>`),
  icon(`<path d="M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915"/><circle cx="12" cy="12" r="3"/>`),
  icon(`<path d="M18 6 6 18"/><path d="m6 6 12 12"/>`),
].join("");
const SEND = icon(`<path d="m5 12 7-7 7 7"/><path d="M12 19V5"/>`);

// The ideas section: the Morse bar typing them (site/assets/ideas.js), then
// every idea from src/shared/ideas.json, by kind of app.
function ideasSection() {
  const firstApp = IDEA_GROUPS[0].apps[0];
  const group = (label, apps, ideas) => `      <div class="ideas-group" data-idea-group data-apps="${esc(apps.join("|"))}">
        <h3>${esc(label)}</h3>
        ${apps.length ? `<p class="ideas-apps">${esc(apps.join(", "))}</p>` : `<p class="ideas-apps">Whatever is in front</p>`}
        <ul>
${ideas.map(i => `          <li>${esc(i)}</li>`).join("\n")}
        </ul>
      </div>`;
  return `
<section class="section section-alt" id="ideas" aria-labelledby="ideas-title">
  <div class="wrap">
    <p class="eyebrow">Ideas</p>
    <h2 id="ideas-title">Ideas for every app you use</h2>
    <p class="section-lead">Open the Morse bar and it suggests what to build in the app in front. Here are all ${IDEA_COUNT}, by kind of app. Ask for any of them, or for your own.</p>
    <figure class="ideas-stage">
      <div class="ideas-bar" data-ideas-bar aria-hidden="true">
        <div class="ideas-bar-head">
          <span class="ideas-icon" data-idea-icon>${esc(firstApp.charAt(0))}</span>
          <span class="ideas-app" data-idea-app>${esc(firstApp)}</span>
          <span class="ideas-tools">${BAR_TOOLS}</span>
        </div>
        <div class="ideas-box">
          <p class="ideas-text"><span data-idea-text>${esc(`Add a feature to ${firstApp}`)}</span><span class="ideas-caret"></span></p>
          <span class="ideas-send">${SEND}</span>
        </div>
      </div>
      <figcaption class="visually-hidden">The Morse bar suggesting ideas for the app in front. All of them are in the list below.</figcaption>
    </figure>
    <div class="ideas-list">
${IDEA_GROUPS.map(g => group(g.label, g.apps, g.ideas)).join("\n")}
${group("Any app", [], ANY_APP)}
    </div>
  </div>
</section>
`;
}

const faqHtml = items => items.map(([q, a]) => `<details class="faq-item"><summary>${esc(q)}</summary><p>${esc(a)}</p></details>`).join("\n");

export function home() {
  const body = `
<section class="hero" aria-labelledby="hero-title">
  <div class="hero-sky" aria-hidden="true"></div>
  <div class="wrap hero-text">
    <h1 id="hero-title">Move faster than the team that builds your apps.</h1>
    <p class="lead">Their roadmap says next quarter. Press a shortcut over any app on your computer, say what's missing, and Morse builds it into your copy today.</p>
    ${installBox("glass")}
    <p class="hero-note">For Mac, Windows and Linux. <a href="/pricing">See pricing</a></p>
  </div>
  <div class="wrap">
    <figure class="hero-shot frame">
      ${shot({ name: "hero", width: 1600, height: 1013, eager: true, narrow: { name: "hero-narrow", width: 1000, height: 363 }, alt: "Excalidraw with the Morse bar open at the bottom. Morse has built a board archive: a Boards button on the toolbar, a server part that saves each board and searches its words, and the saved boards on this computer. Buttons to keep, change or undo it." })}
    </figure>
  </div>
</section>

<section class="section" id="how" aria-labelledby="how-title">
  <div class="wrap">
    <p class="eyebrow">How it works</p>
    <h2 id="how-title">3 steps, in the app you already use</h2>
    <ol class="steps">
      <li class="step">
        <div class="step-text">
          <span class="step-num" aria-hidden="true">1</span>
          <h3>Press the shortcut and say what you want</h3>
          <p>Press <kbd>Option</kbd>+<kbd>Space</kbd> on a Mac, or <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Space</kbd> on Windows and Linux. The Morse bar opens over the app in front. Type the feature you want.</p>
        </div>
        ${shot({ name: "ask", width: 1200, height: 270, alt: "The Morse bar over Excalidraw with the request: Keep every board I draw and let me search old ones by what's written on them." })}
      </li>
      <li class="step">
        <div class="step-text">
          <span class="step-num" aria-hidden="true">2</span>
          <h3>Morse builds it</h3>
          <p>Morse works out how the app works, then builds each part of the feature and tests it. You see every step, and you can stop it at any time.</p>
        </div>
        ${shot({ name: "working", width: 1200, height: 435, alt: "The Morse bar while it builds. Done: looking at Excalidraw, building the server part. Now: setting up saved data. Next: adding it to Excalidraw, testing it. A Stop button on the right." })}
      </li>
      <li class="step">
        <div class="step-text">
          <span class="step-num" aria-hidden="true">3</span>
          <h3>Try it, then keep it</h3>
          <p>Keep it, change it or undo it. A feature you keep comes back each time you open the app. Turn it off or remove it whenever you like.</p>
        </div>
        ${shot({ name: "keep", width: 1200, height: 570, alt: "The Features list for Excalidraw: Board archive, Share to my own server and Weekly board digest. Each has a server part and an on/off switch." })}
      </li>
    </ol>
  </div>
</section>

${ideasSection()}
<section class="section section-dark" id="go-further" aria-labelledby="go-further-title">
  <div class="wrap">
    <p class="eyebrow">Go further</p>
    <h2 id="go-further-title">Their app. Your rules.</h2>
    <p class="section-lead">Rip out what you hate. Turn back on what they took away. Build in what they haven't shipped. In your own copy, on your computer.</p>
    <ul class="dares">
${DARES.map(([tag, ask, what]) => `      <li class="dare"><span class="dare-tag">${esc(tag)}</span><q>${esc(ask)}</q><p>${esc(what)}</p></li>`).join("\n")}
    </ul>
    <p class="dares-note">Morse won't get around DRM, licence checks, paywalls, anti-cheat or your computer's security, and never touches the app maker's servers. <a href="#limits">What stays with you</a></p>
  </div>
</section>

<section class="section section-alt" id="features" aria-labelledby="features-title">
  <div class="wrap">
    <p class="eyebrow">Real features</p>
    <h2 id="features-title">Features that keep data and do real work</h2>
    <p class="section-lead">A feature can have 3 parts. Together they let it store things, search them and remember them after a restart.</p>
    <ul class="parts">
      <li><h3>In the app</h3><p>What you see and use: a button, a panel, a search box.</p></li>
      <li><h3>On the Morse Backend</h3><p>A server part that Morse runs on your own computer. It does the work behind the scenes.</p></li>
      <li><h3>Its data</h3><p>What the feature keeps, stored on your computer.</p></li>
    </ul>
    <div class="examples">
      <figure class="example">
        <div class="frame">${shot({ name: "archive", themed: false, width: 1200, height: 756, alt: "A journal web page called Daybook. A new search box finds the word heron in an old entry. Below it, the Morse bar shows the feature with a server part and a part in the browser, and buttons to keep, change or undo." })}</div>
        <figcaption><h3>A searchable archive</h3><p>Every entry you write on a journal site is kept by the Morse Backend. Search finds old ones, and they are still there after the browser restarts.</p></figcaption>
      </figure>
      <figure class="example">
        <div class="frame">${shot({ name: "tabs", themed: false, width: 1400, height: 326, narrow: { name: "tabs-narrow", width: 740, height: 320 }, alt: "The Morse bar in a browser with the request to save all open tabs to a list, with a server part and a part in the browser. On the right, new Save all tabs and Saved lists buttons, and a saved list of 3 tabs with Reopen all and Delete." })}</div>
        <figcaption><h3>Saved tab sets</h3><p>One button saves your open tabs as a list. Reopen the whole set later, or delete it.</p></figcaption>
      </figure>
    </div>
    <div class="ideas">
      <h3>More to ask for</h3>
      <ul>
        <li>“Keep every whiteboard I draw and let me search old ones.”</li>
        <li>“Keep a log of every calculation I make.”</li>
        <li>“Add a word count to this note.”</li>
        <li>“Add a focus timer.”</li>
      </ul>
    </div>
  </div>
</section>

<section class="section" id="models" aria-labelledby="models-title">
  <div class="wrap split">
    <div>
      <p class="eyebrow">Models</p>
      <h2 id="models-title">Pick the model that builds it</h2>
      <p>Choose from OpenAI's top models for the best results, or the fast ones to spend fewer credits. Change it any time from the menu under the box where you type. The bar shows how many credits you have left.</p>
      <p><a class="link" href="/pricing">See plans and credit packs</a></p>
    </div>
    <div class="frame frame-tight">
      ${shot({ name: "models", width: 1200, height: 431, alt: "The model menu open in the Morse bar. Top models: GPT-6.2 Astra, best results; GPT-6.2 Sol, great results, lower cost, selected. Fast models: GPT-6.1 Terra, fast; GPT-6 Luna, fastest, cheapest. The bar shows 87 credits." })}
    </div>
  </div>
</section>

<section class="section section-alt" id="limits" aria-labelledby="limits-title">
  <div class="wrap">
    <p class="eyebrow">Your computer</p>
    <h2 id="limits-title">Your apps, on your computer</h2>
    <div class="two">
      <div class="card">
        <h3>What stays with you</h3>
        <ul class="ticks">
          <li>Your features and their data stay on your computer.</li>
          <li>The Morse Backend runs on your computer, not on ours.</li>
          <li>Morse changes an app only while it's open. It never edits the app's files.</li>
          <li>You can turn any feature off, or undo it.</li>
        </ul>
      </div>
      <div class="card">
        <h3>What Morse won't do</h3>
        <ul class="crosses">
          <li>Work on apps that aren't on your own computer.</li>
          <li>Get around DRM, licence checks, paywalls or anti-cheat.</li>
          <li>Get around your computer's security protections.</li>
          <li>Touch the app maker's servers.</li>
        </ul>
      </div>
    </div>
  </div>
</section>

<section class="section" id="faq" aria-labelledby="faq-title">
  <div class="wrap narrow">
    <p class="eyebrow">FAQ</p>
    <h2 id="faq-title">Questions</h2>
    <div class="faq">
${faqHtml(FAQ)}
    </div>
  </div>
</section>

<section class="cta" aria-labelledby="cta-title">
  <div class="wrap">
    <h2 id="cta-title">Pick the app that annoys you most. Fix it tonight.</h2>
    ${installBox("solid")}
  </div>
</section>`;
  return {
    path: "/",
    file: "index.html",
    scripts: ["ideas.js"],
    title: "Morse: move faster than the team that builds your apps",
    description: "Rip out what you hate and build in what's missing. Press a shortcut over any app on your Mac, Windows or Linux computer and Morse builds it into your copy.",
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
