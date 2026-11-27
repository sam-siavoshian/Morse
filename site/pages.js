// The site's pages. Each returns { path, file, title, description, body }.
// Copy rules (docs/WRITING.md): plain words, short sentences, sentence case,
// numbers as digits, no exclamation marks.

import { PRICING, DOWNLOADS } from "./config.js";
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
  ["What won't Morse do?",
    "Morse works only on your own apps, on your own computer. It does not get around DRM, licence checks, paywalls, anti-cheat or your computer's security. It never touches the app maker's servers. If something like that blocks a change, Morse tells you and stops."],
];

const faqHtml = items => items.map(([q, a]) => `<details class="faq-item"><summary>${esc(q)}</summary><p>${esc(a)}</p></details>`).join("\n");

export function home() {
  const body = `
<section class="hero" aria-labelledby="hero-title">
  <div class="hero-sky" aria-hidden="true"></div>
  <div class="wrap hero-text">
    <h1 id="hero-title">Add the features your apps are missing.</h1>
    <p class="lead">Press a shortcut over any app on your computer and say what you want. Morse studies how the app works and builds the feature into your copy of it.</p>
    <div class="actions">
      <a class="btn btn-primary btn-lg" href="/download">Download Morse</a>
      <a class="btn btn-glass btn-lg" href="/pricing">See pricing</a>
    </div>
    <p class="hero-note">For Mac, Windows and Linux.</p>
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
    <h2 id="cta-title">Try it on an app you use every day.</h2>
    <div class="actions">
      <a class="btn btn-primary btn-lg" href="/download">Download Morse</a>
      <a class="btn btn-ghost btn-lg" href="/pricing">See pricing</a>
    </div>
  </div>
</section>`;
  return {
    path: "/",
    file: "index.html",
    title: "Morse: add the features your apps are missing",
    description: "Press a shortcut over any app on your Mac, Windows or Linux computer and say what you want. Morse builds the feature into your copy of the app.",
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
    ${P.draft ? `<p class="notice" role="note">These prices are not final and may change before launch.</p>` : ""}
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
      ${P.startingCredits ? `<li>A new install starts with ${count(P.startingCredits)} credits, so you can try Morse first.</li>` : ""}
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
  const any = DOWNLOADS.some(d => d.url);
  const cards = DOWNLOADS.map(d => `
      <li class="os">
        <h2>${esc(d.name)}</h2>
        ${d.url
          ? `<a class="btn btn-primary" href="${esc(d.url)}">Download for ${esc(d.name)}</a>`
          : `<span class="btn btn-disabled" aria-disabled="true">Coming soon</span>${any ? `<p class="muted">The ${esc(d.name)} installer is coming.</p>` : ""}`}
      </li>`).join("");
  const body = `
<section class="page-head">
  <div class="wrap narrow">
    <h1>Download Morse</h1>
    <p class="lead">For Mac, Windows and Linux.</p>
    ${any ? "" : `<p class="notice" role="note">Installers are coming. They will be on this page when they're ready.</p>`}
  </div>
</section>
<section class="section section-tight" aria-label="Installers">
  <div class="wrap">
    <ul class="oses">${cards}
    </ul>
  </div>
</section>
<section class="section section-tight" aria-labelledby="after-title">
  <div class="wrap narrow">
    <h2 id="after-title">After you install</h2>
    <ol class="numbered">
      <li>Open Morse. It stays in your menu bar or tray.</li>
      <li>Open the app you want to change. Press <kbd>Option</kbd>+<kbd>Space</kbd> on a Mac, or <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Space</kbd> on Windows and Linux.</li>
      <li>Say what you want added or changed.</li>
      <li>Try the feature. Then keep it, change it or undo it.</li>
    </ol>
    <p>Morse uses credits to build features. <a class="link" href="/pricing">See pricing</a>.</p>
  </div>
</section>`;
  return {
    path: "/download",
    file: "download/index.html",
    current: "download",
    title: "Download Morse for Mac, Windows and Linux",
    description: "Get Morse for Mac, Windows or Linux. Press a shortcut over an app on your computer and say what feature you want added.",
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
