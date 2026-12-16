// The public website (site/): builds it into a temporary folder and checks
// the pages, links, titles, descriptions and wording.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs, existsSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { build, INSTALL_SCRIPTS } from "../../site/build.js";
import { SITE, PRICING, INSTALL, AGENT_PROMPT } from "../../site/config.js";
import { renderMarkdown } from "../../site/markdown.js";
import { CREDIT_USD, PACKS, PLANS, STARTER_CREDITS } from "../../src/billing/plans.js";
import { pathToFileURL } from "node:url";
import IDEAS from "../../src/shared/ideas.json" with { type: "json" };
import { KINDS, ideaGroups, BAR_IDEAS } from "../../site/ideas.js";
import { createScene } from "../../site/assets/scenes.js";
import { finalState, overlayScene } from "../../site/pages.js";
import { TIMING as SITE_TIMING, typingAt, sequence } from "../../site/assets/ideas.js";

let out;
const PAGES = ["index.html", "pricing/index.html", "download/index.html", "paid/index.html", "terms/index.html", "privacy/index.html"];
const html = {};

before(async () => {
  out = await fs.mkdtemp(path.join(os.tmpdir(), "morse-site-"));
  await build({ out });
  for (const p of [...PAGES, "404.html"]) html[p] = await fs.readFile(path.join(out, p), "utf8");
});
after(async () => { await fs.rm(out, { recursive: true, force: true }); });

const visibleText = src => src
  .replace(/<!doctype[^>]*>/i, "")
  .replace(/<!--[\s\S]*?-->/g, "")
  .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
  .replace(/<[^>]+>/g, " ")
  .replace(/&[a-z#0-9]+;/gi, " ");

// Text people read, plus alt text and meta content.
const wording = src => visibleText(src) + " " + [...src.matchAll(/(?:alt|content|aria-label|title)="([^"]*)"/g)].map(m => m[1]).join(" ");

test("every page is built, with the sitemap and robots.txt", () => {
  for (const p of [...PAGES, "404.html", "sitemap.xml", "robots.txt", "assets/site.css", "assets/og-image.jpg"]) {
    assert.ok(existsSync(path.join(out, p)), `${p} is missing`);
  }
});

test("each page has its own title, a description and link previews", () => {
  const titles = new Set();
  for (const p of PAGES) {
    const title = /<title>([^<]+)<\/title>/.exec(html[p])?.[1]?.trim();
    const desc = /<meta name="description" content="([^"]+)">/.exec(html[p])?.[1]?.trim();
    assert.ok(title, `${p} has no title`);
    assert.ok(desc && desc.length >= 50 && desc.length <= 170, `${p} description should be 50 to 170 characters: ${desc}`);
    assert.ok(!titles.has(title), `${p} repeats the title ${title}`);
    titles.add(title);
    assert.match(html[p], /<meta property="og:image" content="https:\/\/[^"]+\/assets\/og-image\.jpg">/, `${p} has no og:image`);
    assert.match(html[p], /<link rel="canonical" href="https:\/\//, `${p} has no canonical link`);
    assert.match(html[p], /<meta name="viewport" content="width=device-width, initial-scale=1">/);
    assert.equal((html[p].match(/<h1[\s>]/g) || []).length, 1, `${p} should have exactly one h1`);
  }
});

test("every internal link and picture resolves", () => {
  const resolve = href => {
    const clean = decodeURIComponent(href.split("#")[0].split("?")[0]);
    const file = path.join(out, clean);
    if (existsSync(file) && statSync(file).isFile()) return true;
    return existsSync(path.join(file, "index.html")) || existsSync(file + ".html");
  };
  for (const p of [...PAGES, "404.html"]) {
    const refs = [
      ...[...html[p].matchAll(/(?:href|src)="([^"]+)"/g)].map(m => m[1]),
      ...[...html[p].matchAll(/srcset="([^"]+)"/g)].flatMap(m => m[1].split(",").map(s => s.trim().split(/\s+/)[0])),
    ];
    for (const ref of refs) {
      if (/^(https?:|mailto:)/.test(ref)) {
        assert.ok(!/github\.com/i.test(ref), `${p} links to ${ref}`);
        continue;
      }
      assert.ok(ref.startsWith("/") || ref.startsWith("#"), `${p}: use site-absolute links, not ${ref}`);
      if (ref.startsWith("#")) continue;
      assert.ok(resolve(ref), `${p} links to ${ref}, which is not built`);
      const hash = ref.split("#")[1];
      if (hash) {
        const target = ref.split("#")[0] === "/" ? html["index.html"] : html[p];
        assert.match(target, new RegExp(`id="${hash}"`), `${p} links to ${ref}, which has no #${hash}`);
      }
    }
  }
});

test("every picture has alt text", () => {
  for (const p of PAGES) {
    for (const m of html[p].matchAll(/<img\b[^>]*>/g)) {
      // An app's icon always sits beside the app's name, so it says nothing more.
      if (/class="(app|demo)-icon"/.test(m[0])) { assert.match(m[0], /alt=""/, m[0]); continue; }
      assert.match(m[0], /alt="[^"]{10,}"/, `${p}: ${m[0].slice(0, 80)} needs real alt text`);
    }
  }
});

const BANNED = [
  [/open[\s-]?source/i, "open source"],
  [/\bMIT\b/, "MIT"],
  [/star (us )?on github/i, "star on GitHub"],
  [/github/i, "GitHub"],
  [/revolutionary/i, "revolutionary"],
  [/supercharg/i, "supercharge"],
  [/\bunlock/i, "unlock"],
  [/seamless/i, "seamless"],
  [/effortless/i, "effortless"],
  [/\bmagic/i, "magic"],
  [/remov\w* (the |a |any )?paywall/i, "remove paywalls"],
  [/premium features/i, "premium features"],
  [/\bcrack/i, "cracks"],
  [/\bbypass/i, "bypass"],
  [/\bhack/i, "hack"],
];

test("the wording keeps to the rules: no banned words, no exclamation marks", () => {
  for (const p of [...PAGES, "404.html"]) {
    const words = wording(html[p]);
    for (const [re, name] of BANNED) assert.ok(!re.test(words), `${p} says "${name}": ${words.match(re)?.[0]}`);
    assert.ok(!visibleText(html[p]).includes("!"), `${p} has an exclamation mark`);
  }
});

test("prices come from site/config.js", () => {
  const page = visibleText(html["pricing/index.html"]).replace(/\s+/g, " ");
  for (const plan of PRICING.plans) {
    assert.ok(page.includes(plan.name), `${plan.name} missing`);
    assert.ok(page.includes(`$${plan.price}`), `$${plan.price} missing`);
    assert.ok(page.includes(`${plan.credits.toLocaleString("en-US")} credits`), `${plan.credits} credits missing`);
  }
  for (const pack of PRICING.packs) assert.ok(page.includes(`$${pack.price}`) && page.includes(`${pack.credits.toLocaleString("en-US")} credits`));
  assert.ok(page.includes(`1 credit is $${PRICING.creditValue.toFixed(2)}`));
});

test("sitemap and robots list the pages", async () => {
  const sitemap = await fs.readFile(path.join(out, "sitemap.xml"), "utf8");
  for (const u of ["", "pricing", "download", "terms", "privacy"]) assert.ok(sitemap.includes(`<loc>${SITE.url}${u}</loc>`), `sitemap misses /${u}`);
  const robots = await fs.readFile(path.join(out, "robots.txt"), "utf8");
  assert.ok(robots.includes(`Sitemap: ${SITE.url}sitemap.xml`));
  assert.match(html["404.html"], /<meta name="robots" content="noindex">/);
});

test("the legal pages render the Markdown in docs/legal", async () => {
  for (const name of ["terms", "privacy"]) {
    const md = await fs.readFile(new URL(`../../docs/legal/${name}.md`, import.meta.url), "utf8");
    const { title } = renderMarkdown(md);
    if (title) assert.ok(html[`${name}/index.html`].includes(`<h1>${title.replace(/&/g, "&amp;")}</h1>`), `${name} page lacks its heading`);
    const firstPara = md.split("\n\n").find(b => b.trim() && !b.startsWith("#"));
    const words = firstPara.replace(/^>\s*/gm, "").replace(/[*_`[\]()]/g, "").split(/\s+/).slice(0, 4).join(" ");
    assert.ok(visibleText(html[`${name}/index.html`]).replace(/\s+/g, " ").includes(words), `${name} page lacks "${words}"`);
  }
});

test("the Markdown renderer covers what legal documents use, and escapes HTML", () => {
  const { html: out, title, headings } = renderMarkdown([
    "# Terms of service",
    "",
    "Last updated: **1 December 2026**. See [privacy](/privacy).",
    "",
    "## 1. Who we are",
    "",
    "- one",
    "- two with `code`",
    "  - nested",
    "",
    "1. first",
    "2. second",
    "",
    "| Plan | Price |",
    "|---|---|",
    "| Starter | $10 |",
    "",
    "> A quote",
    "",
    "<script>alert(1)</script>",
  ].join("\n"));
  assert.equal(title, "Terms of service");
  assert.deepEqual(headings.map(h => h.id), ["1-who-we-are"]);
  assert.match(out, /<strong>1 December 2026<\/strong>/);
  assert.match(out, /<a href="\/privacy">privacy<\/a>/);
  assert.match(out, /<ul><li>one<\/li><li>two with <code>code<\/code><ul><li>nested<\/li><\/ul><\/li><\/ul>/);
  assert.match(out, /<ol><li>first<\/li><li>second<\/li><\/ol>/);
  assert.match(out, /<td>Starter<\/td><td>\$10<\/td>/);
  assert.match(out, /<blockquote><p>A quote<\/p><\/blockquote>/);
  assert.ok(!out.includes("<script>"));
  assert.match(out, /&lt;script&gt;/);
});

test("the install scripts are served from the site's root, as the install commands fetch them", async () => {
  for (const f of INSTALL_SCRIPTS) {
    const here = await fs.readFile(new URL(`../../site/${f}`, import.meta.url), "utf8");
    assert.equal(await fs.readFile(path.join(out, f), "utf8"), here, `${f} is published as written`);
  }
  assert.equal(INSTALL.unix, `curl -fsSL ${SITE.url}install.sh | sh`);
  assert.equal(INSTALL.windows, `irm ${SITE.url}install.ps1 | iex`);
  assert.match(SITE.url, /^https:\/\//, "the commands fetch the scripts over https");
});

test("the home page and the download page lead with the install command, for every computer", () => {
  const attr = (v) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  for (const p of ["index.html", "download/index.html"]) {
    const box = /<div class="install install-\w+" data-install[\s\S]*?data-install-status><\/p>\s*<\/div>/.exec(html[p])?.[0];
    assert.ok(box, `${p} has no install box`);
    assert.ok(box.includes(`data-unix="${attr(INSTALL.unix)}"`) && box.includes(`data-windows="${attr(INSTALL.windows)}"`));
    assert.ok(box.includes(`data-prompt="${attr(AGENT_PROMPT)}"`));
    // Without the script, both commands show as text and the buttons stay hidden.
    assert.ok(box.includes(`<code data-install-cmd>${attr(INSTALL.unix)}</code>`));
    assert.ok(visibleText(box).includes(INSTALL.windows));
    for (const m of box.matchAll(/<(button|div)\b[^>]*data-js[^>]*>/g)) assert.match(m[0], /\bhidden\b/, `${m[0]} shows before the script runs`);
    assert.match(html[p], /<script src="\/assets\/site\.js\?v=[0-9a-f]{10}" defer><\/script>/);
  }
  const hero = html["index.html"].slice(html["index.html"].indexOf('<section class="hero"'), html["index.html"].indexOf("</section>"));
  assert.match(hero, /class="install install-glass"/, "the hero leads with the install command");
});

test("what the agent button copies asks the assistant to read the script before running it", () => {
  assert.ok(AGENT_PROMPT.indexOf(`${SITE.url}install.sh`) < AGENT_PROMPT.indexOf(INSTALL.unix));
  assert.ok(AGENT_PROMPT.includes(INSTALL.unix) && AGENT_PROMPT.includes(INSTALL.windows));
  assert.ok(!/github/i.test(AGENT_PROMPT));
});

test("the site's script only writes text, and every icon it shows is there", async () => {
  const js = await fs.readFile(path.join(out, "assets", "site.js"), "utf8");
  assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
  const css = await fs.readFile(path.join(out, "assets", "site.css"), "utf8");
  for (const m of css.matchAll(/url\("(\/assets\/[^"]+)"\)/g)) assert.ok(existsSync(path.join(out, m[1])), `site.css uses ${m[1]}, which is not built`);
});

test("the prices on the site are the ones Morse charges (src/billing/plans.js), and final", () => {
  assert.deepEqual(PRICING.plans.map(({ id, name, price, credits }) => ({ id, name, price, credits })), PLANS.map(p => ({ id: p.key, name: p.name, price: p.usd, credits: p.credits })));
  assert.deepEqual(PRICING.packs.map(({ id, price, credits }) => ({ id, price, credits })), PACKS.map(k => ({ id: k.key, price: k.usd, credits: k.credits })));
  assert.equal(PRICING.creditValue, CREDIT_USD);
  assert.equal(PRICING.startingCredits, STARTER_CREDITS);
  for (const p of PRICING.plans) assert.ok(p.blurb, `${p.name} has a line under it`);
  const page = visibleText(html["pricing/index.html"]).replace(/\s+/g, " ");
  assert.ok(!/not final|may change/i.test(page), "no draft notice");
  assert.ok(page.includes(`A new account starts with ${STARTER_CREDITS.toLocaleString("en-US")} free credits`), "the free credits are per account");
  assert.ok(!/new install/i.test(page));
});

test("the pricing cards switch between price and credits, with numbers from the billing plans", () => {
  const page = html["pricing/index.html"];
  const cards = [...page.matchAll(/<li class="plan[^"]*"[\s\S]*?<\/li>\s*(?=<li class="plan|<\/ul>)/g)].map(m => m[0]);
  assert.equal(cards.length, 1 + PRICING.plans.length, "Free, then each plan");
  const nums = cards.map(c => /data-price="(\d+)" data-credits="(\d+)"/.exec(c).slice(1).map(Number));
  assert.deepEqual(nums, [[0, STARTER_CREDITS], ...PLANS.map(p => [p.usd, p.credits])]);
  assert.equal(cards.filter(c => /plan-featured/.test(c)).length, 1, "one plan stands out");
  // "Extra" is what a plan gives beyond its price at 1 credit = CREDIT_USD.
  for (const p of PLANS) {
    const extra = p.credits - Math.round(p.usd / CREDIT_USD);
    const card = cards.find(c => c.includes(`<h3>${p.name}</h3>`));
    if (extra > 0) assert.ok(card.includes(`${extra.toLocaleString("en-US")} of them extra`), `${p.name} says ${extra} extra`);
    else assert.doesNotMatch(card, /extra/, `${p.name} has no extra credits`);
  }
  for (const k of PACKS) {
    const extra = k.credits - Math.round(k.usd / CREDIT_USD);
    if (extra > 0) assert.match(page, new RegExp(`${k.credits.toLocaleString("en-US")} credits</span><span class="pack-price">\\$${k.usd}</span><span class="pack-extra">${extra} extra`));
  }
  assert.match(page, /<div class="install-os" role="group" aria-label="[^"]+" data-price-switch hidden/, "the switch waits for the script");
  assert.match(page, /<section class="hero hero-price"[\s\S]*<div class="hero-sky"/, "the same sky as the home page");
  assert.doesNotMatch(visibleText(page), /popular/i, "no claim we can't back");
});

test("after paying, people land on /paid; it isn't indexed or in the sitemap", async () => {
  assert.match(html["paid/index.html"], /<meta name="robots" content="noindex">/);
  assert.ok(visibleText(html["paid/index.html"]).includes("Your credits arrive in Morse in a moment. You can close this tab."));
  for (const p of PAGES.filter(p => p !== "paid/index.html")) assert.doesNotMatch(html[p], /name="robots"/, `${p} is indexed`);
  const sitemap = await fs.readFile(path.join(out, "sitemap.xml"), "utf8");
  assert.ok(!sitemap.includes("/paid"));
  const vercel = JSON.parse(await fs.readFile(new URL("../../vercel.json", import.meta.url), "utf8"));
  assert.ok(vercel.redirects.some(r => r.source === "/" && r.destination === "/paid" && r.permanent === false && r.has?.[0]?.type === "query" && r.has[0].key === "paid"), "/?paid=1 goes to /paid");
});

test("the install scripts are served as plain text", async () => {
  const vercel = JSON.parse(await fs.readFile(new URL("../../vercel.json", import.meta.url), "utf8"));
  const rule = vercel.headers.find(h => new RegExp(`^${h.source}$`).test("/install.sh") && new RegExp(`^${h.source}$`).test("/install.ps1"));
  assert.ok(rule, "a header rule covers both scripts");
  const get = k => rule.headers.find(h => h.key === k)?.value;
  assert.equal(get("Content-Type"), "text/plain; charset=utf-8");
  assert.equal(get("X-Content-Type-Options"), "nosniff");
});

// The home page: the Morse bar in the hero, then the demos.

const home = () => html["index.html"];
const heroOf = () => home().slice(home().indexOf('<section class="hero"'), home().indexOf("</section>"));

test("the home page is the hero, the demos and the install command, nothing else", () => {
  const sections = [...home().matchAll(/<section class="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(sections, ["hero", "demos", "cta"]);
  assert.equal([...home().matchAll(/class="install install-\w+" data-install/g)].length, 2, "the install command at the top and at the end");
  const words = /<h1[^>]*>([^<]+)<\/h1>\s*<p class="lead">([^<]+)<\/p>/.exec(heroOf());
  assert.ok(words, "a line and a lead");
  assert.ok((words[1] + " " + words[2]).split(/\s+/).length <= 25, "the hero stays short");
});

test("the top bar is the glass pill: brand, Demos, Pricing and Download, on every page", () => {
  for (const p of [...PAGES, "404.html"]) {
    const nav = /<header class="nav">[\s\S]*?<\/header>/.exec(html[p])?.[0];
    assert.ok(nav, `${p} has no top bar`);
    assert.match(nav, /<div class="nav-bar">/);
    assert.deepEqual([...nav.matchAll(/class="nav-link[^"]*" href="([^"]+)"/g)].map(m => m[1]), ["/#demos", "/pricing"], p);
    assert.match(nav, /class="nav-download" href="\/download"/);
    assert.match(nav, /data-os-glyph/, "the Apple logo, which site.js takes away on other computers");
  }
  assert.match(home(), /id="demos"/, "Demos leads somewhere");
});

test("the bar types the ideas from src/shared/ideas.json, under each app's real icon", () => {
  const json = /<script type="application\/json" id="bar-ideas">([\s\S]*?)<\/script>/.exec(home())?.[1];
  assert.ok(json, "the ideas ride along with the page");
  assert.doesNotMatch(json, /</, "no idea can close the script tag");
  assert.deepEqual(JSON.parse(json), BAR_IDEAS);
  const source = new Set([...IDEAS.groups.flatMap(g => g.ideas), ...IDEAS.anyApp]);
  for (const idea of [...BAR_IDEAS.groups.flatMap(g => g.ideas), ...BAR_IDEAS.any]) assert.ok(source.has(idea), `${idea} isn't in ideas.json`);
  assert.deepEqual(BAR_IDEAS.any, IDEAS.anyApp);
  assert.ok(BAR_IDEAS.groups.length >= 10);
  for (const g of BAR_IDEAS.groups) {
    assert.match(g.icon, /^[a-z]+$/, g.icon);
    assert.ok(existsSync(path.join(out, "assets", "img", "apps", `${g.icon}.webp`)), `${g.icon}.webp is missing`);
    const kind = IDEAS.groups.find(k => k.ideas.includes(g.ideas[0]));
    assert.match(g.app, new RegExp(kind.match, "i"), `${g.app} shows ideas for /${kind.match}/`);
  }
  // A JSON string that tries to end the script tag is escaped.
  const evil = JSON.stringify({ x: "</script><img src=x onerror=alert(1)>" }).replace(/</g, "\\u003c");
  assert.doesNotMatch(evil, /<\/script/i);
  assert.deepEqual(JSON.parse(evil), { x: "</script><img src=x onerror=alert(1)>" });
});

test("each kind of app has a heading and app names that match its list in ideas.json", () => {
  const groups = ideaGroups();
  assert.equal(groups.length, IDEAS.groups.length);
  IDEAS.groups.forEach((g, i) => {
    const match = new RegExp(g.match, "i");
    for (const app of groups[i].apps) assert.ok(match.test(app), `${app} must match /${g.match}/`);
  });
  assert.equal(new Set(KINDS.map(k => k.label)).size, KINDS.length, "headings differ");
  assert.throws(() => ideaGroups({ ...IDEAS, groups: [...IDEAS.groups, { match: "blender", ideas: ["x"] }] }), /blender.*exactly 1 heading/);
  assert.throws(() => ideaGroups({ ...IDEAS, groups: IDEAS.groups.slice(1) }), /no ideas in src\/shared\/ideas.json for Terminals/);
});

test("the bar types exactly what the app's empty box types, with the app's timing", async () => {
  const app = await import(pathToFileURL(path.join(import.meta.dirname, "..", "..", "app", "renderer", "src", "overlay", "ideas.ts")).href);
  assert.deepEqual(SITE_TIMING, app.TIMING);
  const first = "Add a feature to Ghostty";
  const ideas = ["Explain every error in plain words", "Add a dark mode to this app", "Find any file"];
  for (const reduced of [false, true]) {
    for (let ms = 0; ms < 60_000; ms += 7) {
      assert.equal(typingAt(first, ideas, ms, { reduced }).text, app.placeholderAt(first, ideas, ms, { reduced }).text, `at ${ms} ms${reduced ? ", reduced motion" : ""}`);
    }
  }
  // The index says whose app to show, also in the pause before an idea.
  assert.equal(typingAt(first, ideas, 0).index, -1);
  const pause = SITE_TIMING.first + first.length * SITE_TIMING.erase + 10;
  assert.deepEqual(typingAt(first, ideas, pause), { text: "", index: 0 });
  assert.equal(typingAt(first, [], 99_999).text, first);
});

test("the bar's order shows every idea once, changes app every time, and starts with the first kind", () => {
  let seed = 7;
  const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const groups = ideaGroups();
  const steps = sequence(groups, IDEAS.anyApp, random);
  const all = [...groups.flatMap(g => g.ideas), ...IDEAS.anyApp];
  assert.deepEqual(steps.map(s => s.text).sort(), [...all].sort());
  assert.equal(steps[0].app, groups[0].apps[0], "the page shows this app before the script runs");
  const kindOf = text => groups.findIndex(g => g.ideas.includes(text));
  const own = steps.filter(s => kindOf(s.text) >= 0);
  for (const s of own) assert.ok(groups[kindOf(s.text)].apps.includes(s.app), `${s.text} shows under one of its own apps, not ${s.app}`);
  for (let i = 1; i < own.length; i++) {
    if (own[i].app === own[i - 1].app) assert.equal(kindOf(own[i].text), kindOf(own[i - 1].text), "the app name only stays when the kind does (one kind left at the end)");
  }
  assert.deepEqual(sequence([], [], random), []);
});

test("the typing is hidden from screen readers, runs only on the home page, and only writes text", async () => {
  const hero = heroOf();
  assert.match(hero, /<div class="ideas-bar" data-ideas-bar aria-hidden="true">/);
  assert.match(hero, /<figcaption class="visually-hidden">[^<]+<\/figcaption>/, "a fixed label instead of the letters");
  assert.match(home(), /<script type="module" src="\/assets\/ideas\.js\?v=[0-9a-f]{10}"><\/script>/);
  for (const p of PAGES.filter(p => p !== "index.html")) assert.doesNotMatch(html[p], /ideas\.js|scenes\.js/, p);
  const js = await fs.readFile(path.join(out, "assets", "ideas.js"), "utf8");
  assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/);
  assert.match(js, /IntersectionObserver/);
  assert.match(js, /visibilitychange/);
  assert.match(js, /prefers-reduced-motion/);
  assert.match(js, /setAttribute\("src", `\/assets\/img\/apps\/\$\{/, "the icon only ever points at our own app icons");
  const css = await fs.readFile(path.join(out, "assets", "site.css"), "utf8");
  assert.match(css, /\.ideas-box \{[^}]*height: calc\(/, "the box has a fixed height, so the page doesn't move as it types");
});

// The demos: looping scenes, each with one line under it.

const DEMO_IDS = ["zoom", "messages", "undertale", "ghostty", "spotify"];
const demoOf = id => /<figure class="demo" id="demo-[^"]+">[\s\S]*?<\/figure>/g;

test("each demo is a scene screen readers skip, with a caption they read", () => {
  const figures = [...home().matchAll(demoOf())].map(m => m[0]);
  assert.deepEqual(figures.map(f => /id="demo-([^"]+)"/.exec(f)[1]), DEMO_IDS);
  for (const f of figures) {
    assert.match(f, /<div class="scene scene-[a-z]+" data-scene data-steps="(\d+,)+\d+" aria-hidden="true">/);
    assert.match(f, /<span class="demo-caption">[^<]{10,}<\/span>/);
    assert.match(f, /<span class="visually-hidden">[^<]{20,}<\/span>/, "what happens, in words");
  }
  assert.match(home(), /Zoom thinks I speak Japanese\./);
  assert.match(home(), /iMessage translated the bubble\./);
  assert.match(home(), /<script type="module" src="\/assets\/scenes\.js\?v=[0-9a-f]{10}"><\/script>/);
  for (const m of home().matchAll(/<img class="(?:app|demo)-icon"[^>]* src="([^"]+)"|<img class="(?:app|demo)-icon" src="([^"]+)"/g)) assert.ok(existsSync(path.join(out, m[1] || m[2])), m[1] || m[2]);
  assert.equal([...home().matchAll(/<img class="demo-icon" src="\/assets\/img\/apps\/[a-z]+-lg\.webp"/g)].length, DEMO_IDS.length, "each demo shows its app's real icon");
});

test("each demo plays the overlay's real states, with time to type the request", () => {
  const d = { app: "Zoom", icon: "zoom", request: "Make it so", making: "Making it", steps: ["One", "Two", "Three"], title: "It", blurb: "Done.", parts: [["app", "In Zoom", "Here."], ["data", "Saved data", "There."]] };
  const { html, steps } = overlayScene(d);
  const t = steps.split(",").map(Number);
  assert.equal(t.length, 3 + d.steps.length, "empty bar, typed, one step per line, Try it");
  assert.ok(t[1] >= d.request.length * 42, "the typing finishes before Building");
  assert.match(html, /data-at="0-1"/);
  assert.match(html, new RegExp(`class="ob-panel ob-work" data-at="2-${1 + d.steps.length}"`));
  assert.match(html, new RegExp(`class="ob-panel ob-done" data-at="${2 + d.steps.length}"`));
  assert.equal([...html.matchAll(/<li data-at="(\d+)"><span class="ob-mark">/g)].map(m => Number(m[1])).join(), "3,4,5", "a line checks off each step");
  // Text from the demo's data is escaped.
  const evil = overlayScene({ ...d, request: '<img src=x onerror=alert(1)>"', title: "<b>x</b>" }).html;
  assert.doesNotMatch(evil, /<img src=x|<b>x<\/b>/);
});

test("without the script, each scene shows how it ends", () => {
  for (const [f] of home().matchAll(demoOf())) {
    assert.match(f, /class="ob-panel ob-done on"/, "the overlay shows what was built");
    assert.match(f, /class="ob-status ob-try on"/);
    assert.doesNotMatch(f, /class="ob-panel ob-work on"|class="ob-panel on"/, "and only that");
  }
  const steps = 5;
  assert.equal(finalState('<i data-at="1"></i><i data-at="1-2"></i><i class="a" data-at="4"></i>', steps), '<i class="on" data-at="1"></i><i data-at="1-2"></i><i class="a on" data-at="4"></i>');
  assert.equal(finalState('<span data-type-at="3" data-text="Hi"></span>', steps), '<span data-type-at="3" data-text="Hi">Hi</span>');
  assert.equal(finalState('<span data-type-at="3" data-until="3" data-text="Hi"></span>', steps), '<span data-type-at="3" data-until="3" data-text="Hi"></span>', "typing that clears stays clear");
  assert.equal(finalState('<b data-count-at="3" data-from="5" data-to="1200">5</b>', steps), '<b data-count-at="3" data-from="5" data-to="1200">1,200</b>');
  assert.equal(finalState('<b data-by-step="a|b|c"></b>', steps), '<b data-by-step="a|b|c">c</b>');
});

// A small stand-in for the page, enough for scenes.js: elements with
// attributes, classes and text, and timers we move by hand.
function fakeScene(steps, children) {
  const make = attrs => {
    const el = { attrs: { ...attrs }, textContent: "", classes: new Set(),
      getAttribute: k => (k in el.attrs ? el.attrs[k] : null), hasAttribute: k => k in el.attrs,
      setAttribute: (k, v) => { el.attrs[k] = String(v); } };
    el.classList = { toggle: (c, on) => (on ? el.classes.add(c) : el.classes.delete(c)), add: c => el.classes.add(c), remove: c => el.classes.delete(c) };
    return el;
  };
  const root = make({ "data-steps": steps });
  const kids = children.map(make);
  root.querySelectorAll = sel => kids.filter(k => k.hasAttribute(sel.slice(1, -1)));
  let now = 0; let id = 0; const timers = new Map();
  const clock = {
    setTimer: (fn, ms) => { timers.set(++id, { fn, at: now + ms }); return id; },
    clearTimer: t => timers.delete(t),
    tick(ms) { const end = now + ms; for (;;) { const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0]; if (!due) break; timers.delete(due[0]); now = due[1].at; due[1].fn(); } now = end; },
    pending: () => timers.size,
  };
  return { root, kids, clock };
}

test("a scene plays its steps, types, counts, loops, and stops when paused", () => {
  const { root, kids: [shown, range, typed, counted, byStep], clock } = fakeScene("100,100,2000", [
    { "data-at": "1" }, { "data-at": "0-1" }, { "data-type-at": "1", "data-until": "1", "data-text": "abc" },
    { "data-count-at": "2", "data-from": "0", "data-to": "5000" }, { "data-by-step": "x|y|z" },
  ]);
  const scene = createScene(root, clock);
  scene.play();
  assert.equal(scene.step, 0);
  assert.ok(!shown.classes.has("on") && range.classes.has("on"));
  assert.equal(byStep.textContent, "x");
  clock.tick(100);
  assert.equal(scene.step, 1);
  assert.ok(shown.classes.has("on") && range.classes.has("on"));
  clock.tick(60);
  assert.ok(typed.textContent.length > 0 && typed.textContent.length < 3, "it types letter by letter");
  clock.tick(40);
  assert.equal(scene.step, 2);
  assert.equal(typed.textContent, "", "typing clears after data-until");
  assert.ok(!range.classes.has("on"));
  clock.tick(500);
  assert.ok(Number(counted.textContent.replace(/,/g, "")) > 0 && counted.textContent !== "5,000", "it counts up");
  clock.tick(700);
  assert.equal(counted.textContent, "5,000");
  assert.equal(byStep.textContent, "z");
  clock.tick(1300);
  assert.equal(root.attrs["data-step"], "0", "it loops back to the start");
  assert.equal(counted.textContent, "0");
  scene.pause();
  assert.equal(clock.pending(), 0, "nothing runs while paused");
  const at = scene.step;
  clock.tick(10_000);
  assert.equal(scene.step, at);
  scene.play(); scene.play();
  clock.tick(100);
  assert.equal(scene.step, at + 1, "playing twice doesn't double the speed");
});

test("typing left over from one step never writes into the next", () => {
  const { root, kids: [typed], clock } = fakeScene("50,50,50", [{ "data-type-at": "1", "data-until": "1", "data-text": "a long line that takes a while" }]);
  const scene = createScene(root, clock);
  scene.play();
  clock.tick(120);
  assert.equal(scene.step, 2);
  assert.equal(typed.textContent, "");
  clock.tick(25);
  assert.equal(typed.textContent, "", "the rest of the letters were cancelled");
});

test("with reduced motion a scene shows its last step and stays", () => {
  const { root, kids: [last, counted], clock } = fakeScene("100,100,100", [{ "data-at": "2" }, { "data-count-at": "2", "data-from": "1", "data-to": "9" }]);
  const scene = createScene(root, { ...clock, reduced: true });
  scene.play();
  assert.equal(scene.step, 2);
  assert.ok(last.classes.has("on"));
  assert.equal(counted.textContent, "9");
  assert.equal(clock.pending(), 0);
  // A scene without steps does nothing.
  const empty = fakeScene("", []);
  createScene(empty.root, empty.clock).play();
  assert.equal(empty.clock.pending(), 0);
});

test("the scenes only write text, pause off screen and in a hidden tab, and keep their size", async () => {
  const js = await fs.readFile(path.join(out, "assets", "scenes.js"), "utf8");
  assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
  assert.match(js, /IntersectionObserver/);
  assert.match(js, /visibilitychange/);
  assert.match(js, /prefers-reduced-motion/);
  const css = await fs.readFile(path.join(out, "assets", "site.css"), "utf8");
  assert.match(css, /\.scene \{[^}]*height: \d+px/, "a scene has a fixed height, so the page doesn't move as it plays");
  assert.match(css, /prefers-reduced-motion: reduce/);
});
