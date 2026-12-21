// The public website (site/): builds it into a temporary folder and checks
// the pages, links, titles, descriptions and wording.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs, existsSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { build, INSTALL_SCRIPTS, OVERLAY_FILES } from "../../site/build.js";
import { SITE, PRICING, INSTALL, AGENT_PROMPT } from "../../site/config.js";
import { renderMarkdown } from "../../site/markdown.js";
import { CREDIT_USD, PACKS, PLANS, STARTER_CREDITS } from "../../src/billing/plans.js";
import { pathToFileURL } from "node:url";
import IDEAS from "../../src/shared/ideas.json" with { type: "json" };
import { KINDS, ideaGroups, BAR_IDEAS } from "../../site/ideas.js";
import { DEMOS, demoData, demoFrame } from "../../site/pages.js";
import { osIcon, OS_ICONS } from "../../site/os.js";
import { DEFAULT_MODEL, modelList } from "../../src/agent/models.js";
import vm from "node:vm";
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
        const file = ref.split("#")[0];
        const target = file === "/" ? html["index.html"] : file === "" ? html[p] : readFileSync(path.join(out, decodeURIComponent(file.split("?")[0])), "utf8");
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

test("no page people read has an unfilled slot, a draft notice or a missing contact", async () => {
  // "[CONTACT EMAIL]", "[OWNER TO CONFIRM: …]", "[WEBSITE HOST, for example Vercel]": a slot left
  // for someone to fill. Markdown links ("[text](url)") start lowercase or are followed by "(".
  const slot = /\[[A-Z][A-Z0-9 /,.'-]{2,}(?::[^\]]*)?\](?!\()/;
  const docs = ["docs/legal/terms.md", "docs/legal/privacy.md", "docs/troubleshooting.md", "docs/getting-started.md", "docs/models-and-credits.md"];
  for (const f of docs) {
    const md = await fs.readFile(new URL(`../../${f}`, import.meta.url), "utf8");
    assert.doesNotMatch(md, slot, `${f} has an unfilled slot`);
    assert.doesNotMatch(md, /\bdraft\b|not yet in effect/i, `${f} still says it is a draft`);
  }
  for (const p of PAGES) assert.doesNotMatch(visibleText(html[p]), slot, `${p} shows an unfilled slot`);
  for (const name of ["terms", "privacy"]) {
    const text = visibleText(html[`${name}/index.html`]);
    assert.ok(text.includes(SITE.contactEmail), `${name} page doesn't give ${SITE.contactEmail}`);
    assert.match(text, /Effective date: \d{1,2} [A-Z][a-z]+ \d{4}/, `${name} page has no effective date`);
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
  // The first idea types at once; the index says whose app to show, also in the pause before an idea.
  assert.deepEqual(typingAt(first, ideas, 0), { text: "E", index: 0 });
  const pause = ideas[0].length * (SITE_TIMING.type + SITE_TIMING.erase) + SITE_TIMING.hold + 10;
  assert.deepEqual(typingAt(first, ideas, pause), { text: "", index: 1 }, "the pause after the first idea already shows the second one's app");
  assert.deepEqual(typingAt(first, [], 99_999), { text: first, index: -1 });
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
  for (const p of PAGES.filter(p => p !== "index.html")) assert.doesNotMatch(html[p], /ideas\.js|\/demo\//, p);
  const js = await fs.readFile(path.join(out, "assets", "ideas.js"), "utf8");
  assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/);
  assert.match(js, /IntersectionObserver/);
  assert.match(js, /visibilitychange/);
  assert.match(js, /prefers-reduced-motion/);
  assert.match(js, /setAttribute\("src", `\/assets\/img\/apps\/\$\{/, "the icon only ever points at our own app icons");
  const css = await fs.readFile(path.join(out, "assets", "site.css"), "utf8");
  assert.match(css, /\.ideas-box \{[^}]*height: calc\(/, "the box has a fixed height, so the page doesn't move as it types");
});

// The demos: the Morse app's own overlay, each in a frame of its own, with
// site/assets/demo.js standing in for Morse's service.

const DEMO_IDS = ["zoom", "messages", "undertale", "ghostty", "spotify"];
const demoOf = () => /<figure class="demo" id="demo-[^"]+">[\s\S]*?<\/figure>/g;

test("each demo is the Morse overlay in a frame, with its app's icon and a caption screen readers read", () => {
  const figures = [...home().matchAll(demoOf())].map(m => m[0]);
  assert.deepEqual(figures.map(f => /id="demo-([^"]+)"/.exec(f)[1]), DEMO_IDS);
  for (const [i, f] of figures.entries()) {
    const id = DEMO_IDS[i];
    assert.match(f, new RegExp(`<iframe class="demo-frame" src="/demo/${id}\\.html" title="Morse in [^"]+\\. Try it: [^"]+" loading="lazy"></iframe>`));
    assert.match(f, /<span class="demo-caption">[^<]{10,}<\/span>/);
    assert.match(f, /<span class="visually-hidden">[^<]{20,}<\/span>/, "what happens, in words");
    assert.match(f, new RegExp(`<img class="demo-icon" src="/assets/img/apps/[a-z]+-lg\\.webp"`), "the app's real icon");
  }
  assert.match(home(), /Zoom thinks I speak Japanese\./);
  assert.match(home(), /iMessage translated the bubble\./);
  for (const m of home().matchAll(/<img class="(?:app|demo)-icon"[^>]* src="([^"]+)"|<img class="(?:app|demo)-icon" src="([^"]+)"/g)) assert.ok(existsSync(path.join(out, m[1] || m[2])), m[1] || m[2]);
  assert.doesNotMatch(home(), /scenes\.js|data-scene/, "the drawn scenes are gone");
});

test("the demo frames run the app's own overlay, unchanged, behind demo.js, and aren't indexed", async () => {
  for (const f of OVERLAY_FILES) {
    const copied = await fs.readFile(path.join(out, "assets", "overlay", f));
    assert.ok(copied.equals(await fs.readFile(path.join(process.cwd(), "app", "ui", f))), `${f} is the app's, byte for byte`);
  }
  const sitemap = await fs.readFile(path.join(out, "sitemap.xml"), "utf8");
  assert.doesNotMatch(sitemap, /\/demo/);
  for (const d of DEMOS) {
    const page = await fs.readFile(path.join(out, "demo", `${d.id}.html`), "utf8");
    assert.match(page, /<meta name="robots" content="noindex">/);
    const order = ["/assets/overlay/overlay.css", "/assets/demo.css", 'id="morse-demo"', "/assets/demo.js", "/assets/overlay/overlay.js"].map(x => page.indexOf(x));
    assert.ok(order.every(i => i > 0) && order.every((i, k) => !k || i > order[k - 1]), "demo.js sets up the bridge before the overlay reads it");
    assert.match(page, /<script type="module" src="\/assets\/overlay\/overlay\.js\?v=[0-9a-f]{10}"><\/script>/);
    assert.match(page, /<body data-page="overlay"><div id="root"><\/div><\/body>/, "the same page the app loads");
    const json = JSON.parse(/<script type="application\/json" id="morse-demo">([\s\S]*?)<\/script>/.exec(page)[1]);
    assert.deepEqual(json, demoData(d));
    assert.ok(existsSync(path.join(out, json.icon)), json.icon);
  }
  // Only our own pages may put a demo in a frame.
  const vercel = JSON.parse(await fs.readFile(path.join(process.cwd(), "vercel.json"), "utf8"));
  const demoHeaders = Object.fromEntries(vercel.headers.find(h => h.source === "/demo/(.*)").headers.map(h => [h.key, h.value]));
  assert.equal(demoHeaders["Content-Security-Policy"], "frame-ancestors 'self'");
  assert.equal(demoHeaders["X-Frame-Options"], "SAMEORIGIN");
  assert.equal(demoHeaders["X-Robots-Tag"], "noindex");
  // Nothing in a demo's words can end the JSON's script tag.
  const evil = demoFrame({ ...DEMOS[0], request: "</script><script>alert(1)</script>", app: "<b>x</b>" }, "0000000000");
  assert.doesNotMatch(evil, /<\/script><script>alert|<b>x<\/b>/);
});

test("a demo's frame gets Morse's real models and a new account's credits, and its parts are the overlay's own kinds", () => {
  for (const d of DEMOS) {
    const data = demoData(d);
    assert.deepEqual(data.catalog, { models: modelList(), defaultModel: DEFAULT_MODEL });
    assert.equal(data.credits, STARTER_CREDITS);
    assert.ok(data.parts.length >= 1 && data.parts.every(p => ["app", "server", "data"].includes(p.kind) && p.summary.length > 10), d.id);
    assert.equal(data.parts[0].kind, "app", "what it adds to the app comes first");
    assert.ok(data.steps.length >= 3 && data.steps.length <= 7, "the overlay shows at most 7 steps");
  }
});

// demo.js in a sandbox: the bridge it gives the overlay, with timers moved by hand.
function runBridge(d = DEMOS[0], { focused = false } = {}) {
  let now = 0, id = 0; const timers = new Map();
  const tick = (ms) => { const end = now + ms; for (;;) { const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0]; if (!due) break; timers.delete(due[0]); now = due[1].at; due[1].fn(); } now = end; };
  const focusCalls = [];
  class HTMLElement { focus(o) { focusCalls.push(o); } }
  class HTMLTextAreaElement extends HTMLElement {}
  Object.defineProperty(HTMLTextAreaElement.prototype, "value", { set() {}, get() { return ""; }, configurable: true });
  const handlers = {};
  const page = { controls: [], active: null, mutated: null };
  const ctx = {
    document: {
      getElementById: () => ({ textContent: JSON.stringify(demoData(d)) }),
      querySelector: () => null,
      querySelectorAll: () => page.controls,
      get activeElement() { return page.active; },
      documentElement: {},
      hasFocus: () => focused,
    },
    navigator: { userAgent: "Mac" },
    matchMedia: () => ({ matches: false }),
    addEventListener: (type, fn) => { handlers[type] = fn; },
    MutationObserver: class { constructor(fn) { page.mutated = fn; } observe() {} },
    setTimeout: (fn, ms) => { timers.set(++id, { fn, at: now + ms }); return id; },
    clearTimeout: (t) => timers.delete(t),
    HTMLElement, HTMLTextAreaElement, Event: class {},
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(readFileSync(path.join(process.cwd(), "site", "assets", "demo.js"), "utf8"), ctx);
  const heard = [];
  const morse = ctx.window.morse;
  for (const ch of ["morse:open", "session.event", "morse:mods", "morse:hide"]) morse.on(ch, (p) => heard.push([ch, ch === "session.event" ? p.event : p]));
  const events = () => heard.filter(([ch]) => ch === "session.event").map(([, e]) => e);
  const opens = () => heard.filter(([ch]) => ch === "morse:open").length;
  return { morse, heard, events, opens, tick, focusCalls, HTMLElement, handlers, page, clear: () => (heard.length = 0) };
}
const control = (tagName, text = "") => {
  const el = { tagName, textContent: text, attrs: new Set() };
  el.hasAttribute = (k) => el.attrs.has(k);
  el.toggleAttribute = (k, on) => (on ? el.attrs.add(k) : el.attrs.delete(k));
  el.closest = () => (tagName === "BUTTON" ? el : null);
  return el;
};

test("demo.js opens the overlay over the demo's app, builds the demo's request step by step, then shows the feature", () => {
  const d = DEMOS.find(x => x.id === "spotify");
  const b = runBridge(d);
  b.morse.send("morse:ready");
  const [ch, open] = b.heard[0];
  assert.equal(ch, "morse:open");
  assert.deepEqual(JSON.parse(JSON.stringify(open)), { target: { name: "Spotify", icon: "/assets/img/apps/spotify.webp" }, capabilities: {}, sessionId: "demo", settings: { catalog: demoData(d).catalog, credits: { balance: STARTER_CREDITS } } });
  assert.deepEqual(JSON.parse(JSON.stringify(b.heard[1])), ["morse:mods", { mods: [] }]);

  b.clear();
  b.morse.send("morse:submit", { text: d.request });
  b.tick(100);
  assert.equal(b.events().length, 0, "nothing before Morse starts");
  b.tick(60_000);
  const ev = b.events();
  const plans = ev.filter(e => e.type === "plan");
  assert.equal(plans.length, d.steps.length + 1);
  assert.deepEqual(JSON.parse(JSON.stringify(plans[0].steps.map(s => s.state))), ["now", ...d.steps.slice(1).map(() => "next")]);
  assert.ok(plans.at(-1).steps.every(s => s.state === "done"), "every step done before the feature shows");
  assert.deepEqual(JSON.parse(JSON.stringify(ev.filter(e => e.type === "progress").map(e => e.line))), d.steps);
  const preview = ev.at(-2);
  assert.equal(preview.type, "preview");
  // The run's end is what makes the bar say "Try it": without it the demo would stay on "Checking".
  assert.equal(ev.at(-1).type, "done");
  assert.deepEqual(ev.at(-1).mod, preview.mod);
  assert.equal(preview.summary, d.blurb);
  assert.equal(preview.mod.title, d.title);
  assert.deepEqual(JSON.parse(JSON.stringify(preview.mod.parts)), [
    { kind: "ui", summary: d.parts[0][1] }, { kind: "backend", summary: d.parts[1][1] }, { kind: "ui", storage: true, summary: d.parts[2][1] },
  ], "In Spotify, Server, Saved data");
});

test("demo.js: Keep, Undo and Change answer as in Morse, then the demo plays again from the top", () => {
  const b = runBridge(DEMOS[0]);
  b.morse.send("morse:ready");

  b.clear();
  b.morse.send("morse:keep");
  b.tick(700);
  assert.equal(b.events().map(e => e.type).join(), "kept", "Keep closes the overlay");
  assert.equal(b.opens(), 0);
  b.tick(1200);
  assert.equal(b.opens(), 1, "then it opens again");
  assert.ok(b.heard.filter(([ch]) => ch === "morse:mods").every(([, m]) => m.mods.length === 0), "nothing is kept between plays");

  b.clear();
  b.morse.send("morse:undo");
  b.tick(600);
  assert.equal(b.events().map(e => e.type).join(), "reverted", "Undo says Undone.");
  b.tick(1800);
  assert.equal(b.opens(), 1);

  // Change only changes the overlay, so demo.js hears the click itself.
  b.clear();
  const change = control("BUTTON", "Change");
  b.handlers.click({ isTrusted: true, target: change });
  b.tick(1600);
  assert.equal(b.opens(), 1, "Change shows what it asks, then plays again");
  b.clear();
  b.handlers.click({ isTrusted: true, target: control("BUTTON", "Model") });
  b.handlers.click({ isTrusted: false, target: change });
  b.tick(5000);
  assert.equal(b.opens(), 0, "other buttons, and clicks a script makes, don't restart it");

  // A press mid-build cancels the rest of the build.
  b.morse.send("morse:submit");
  b.tick(1000);
  b.morse.send("morse:undo");
  b.clear();
  b.tick(60_000);
  assert.ok(!b.events().some(e => e.type === "preview"), "the old build doesn't finish over the new play");

  // Nothing else does anything.
  b.clear();
  for (const ch of ["morse:cancel", "morse:close", "morse:mod", "morse:settings", "settings:set", "morse:size", "morse:drag", "morse:interactive"]) b.morse.send(ch, { action: "remove", id: "x" });
  b.tick(10_000);
  assert.equal(b.heard.length, 0);
  return b.morse.invoke("anything").then(() => assert.fail("invoke answers nothing"), (e) => assert.match(e.message, /demo/));
});

test("demo.js leaves only Keep, Change and Undo working: every other control is inert, and only their keys work", () => {
  const b = runBridge(DEMOS[0]);
  const [keep, change, undo, model, close, box, send] = [["BUTTON", "Keep ⏎"], ["BUTTON", "Change"], ["BUTTON", "Undo"], ["BUTTON", "GPT-6.2 Sol"], ["BUTTON", ""], ["TEXTAREA"], ["BUTTON", ""]].map(([t, x]) => control(t, x));
  b.page.controls = [keep, change, undo, model, close, box, send];
  b.page.mutated();
  assert.deepEqual([keep, change, undo].map(c => c.hasAttribute("inert")), [false, false, false]);
  assert.deepEqual([model, close, box, send].map(c => c.hasAttribute("inert")), [true, true, true, true]);

  const press = (key, active = null, isTrusted = true) => {
    b.page.active = active;
    let blocked = false;
    b.handlers.keydown({ key, isTrusted, preventDefault() { blocked = true; }, stopImmediatePropagation() {} });
    return blocked;
  };
  assert.equal(press("Escape"), true, "Esc doesn't close it");
  assert.equal(press("a"), true);
  assert.equal(press("Enter"), true, "Enter on nothing doesn't Keep");
  assert.equal(press("Tab"), false);
  assert.equal(press("Enter", undo), false);
  assert.equal(press(" ", keep), false);
  assert.equal(press("Enter", model), true);
  assert.equal(press("x", null, false), false, "the demo's own typing goes through");
});

test("demo.js doesn't pull the page to a demo: the overlay's focus only moves once someone uses it", () => {
  const idle = runBridge(DEMOS[0], { focused: false });
  new idle.HTMLElement().focus();
  assert.equal(idle.focusCalls.length, 0);
  const used = runBridge(DEMOS[0], { focused: true });
  new used.HTMLElement().focus({ focusVisible: true });
  assert.deepEqual(JSON.parse(JSON.stringify(used.focusCalls)), [{ focusVisible: true, preventScroll: true }]);
});

test("demo.js only writes through the overlay's bridge and its composer, and keeps nothing", async () => {
  const js = await fs.readFile(path.join(out, "assets", "demo.js"), "utf8");
  assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function|fetch\(|XMLHttpRequest|localStorage|sessionStorage|document\.cookie|postMessage/);
  assert.match(js, /IntersectionObserver/);
  assert.match(js, /prefers-reduced-motion/);
  const css = await fs.readFile(path.join(out, "assets", "site.css"), "utf8");
  assert.match(css, /\.scene \{[^}]*height: \d+px/, "a demo has a fixed height, so the page doesn't move as the overlay changes");
  assert.match(css, /\.demo-frame \{[^}]*background: transparent/);
});

// The logos of the systems Morse runs on.

test("the macOS, Windows and Linux logos come from one sprite, next to the words that name them", async () => {
  const sprite = await fs.readFile(path.join(out, "assets", "img", "os.svg"), "utf8");
  for (const name of OS_ICONS) assert.match(sprite, new RegExp(`<symbol id="${name}" viewBox="[\\d .]+"><path fill="currentColor" d="[MmLlHhVvCcSsQqTtAaZz0-9 .,\\-e]+"/></symbol>`), name);
  assert.doesNotMatch(sprite.replace(/<!--[\s\S]*?-->/g, ""), /<script|on\w+=|href=|<use|<image|<foreignObject/i, "only drawings, nothing that runs or loads");
  assert.throws(() => osIcon("beos"));
  assert.match(osIcon("windows", 13), /^<svg class="os-icon os-windows" viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" focusable="false"><use href="\/assets\/img\/os\.svg#windows"\/><\/svg>$/);
  for (const p of PAGES) {
    const glyphs = [...html[p].matchAll(/<svg class="os-icon os-(\w+)"[^>]*data-os-glyph="(\w+)"([^>]*)>/g)];
    assert.deepEqual(glyphs.map(g => [g[1], g[2], /hidden/.test(g[3])]), [["apple", "mac", false], ["windows", "windows", true], ["linux", "linux", true]], `${p}: the Download button has all three, Apple's showing until site.js picks`);
  }
  assert.match(home(), /data-os="unix" aria-pressed="true"><svg class="os-icon os-apple"[^>]*>.*?<\/svg><svg class="os-icon os-linux"[^>]*>.*?<\/svg>Mac and Linux<\/button>/);
  assert.match(home(), /data-os="windows" aria-pressed="false"><svg class="os-icon os-windows"[^>]*>.*?<\/svg>Windows<\/button>/);
  assert.match(html["download/index.html"], /<ul class="systems" aria-label="Morse runs on">\s*<li><svg class="os-icon os-apple"[\s\S]*?macOS<\/li>\s*<li><svg class="os-icon os-windows"[\s\S]*?Windows<\/li>\s*<li><svg class="os-icon os-linux"[\s\S]*?Linux<\/li>/);
  const js = await fs.readFile(path.join(out, "assets", "site.js"), "utf8");
  assert.match(js, /toggleAttribute\("hidden", g\.dataset\.osGlyph !== os\)/);
});
