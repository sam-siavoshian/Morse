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
import { KINDS, IDEA_COUNT, ideaGroups } from "../../site/ideas.js";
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
  for (const p of [...PAGES, "404.html", "sitemap.xml", "robots.txt", "assets/site.css", "assets/og-image.png"]) {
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
    assert.match(html[p], /<meta property="og:image" content="https:\/\/[^"]+\/assets\/og-image\.png">/, `${p} has no og:image`);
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
  [/(?<!anti-)\bcheat/i, "cheats"],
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

// The ideas section (#ideas): the same ideas as the Morse bar, typed the same way.

const ideasSection = () => html["index.html"].slice(html["index.html"].indexOf('id="ideas"'), html["index.html"].indexOf('id="go-further"'));
const decode = t => t.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");

test("the home page lists every idea from src/shared/ideas.json, once, and nothing else", () => {
  const section = ideasSection();
  assert.ok(section.length > 0, "the home page has #ideas");
  const shown = [...section.matchAll(/<li>([^<]*)<\/li>/g)].map(m => decode(m[1]));
  const source = [...IDEAS.groups.flatMap(g => g.ideas), ...IDEAS.anyApp];
  assert.deepEqual([...shown].sort(), [...source].sort());
  assert.equal(new Set(shown).size, shown.length, "each idea once");
  assert.equal(IDEA_COUNT, source.length);
  assert.match(section, new RegExp(`Here are all ${source.length},`), "the count in the copy is the real one");
  for (const idea of source) assert.ok(idea.length <= 80 && !idea.includes("!"), idea);
});

test("each kind of app has a heading and app names that match its list in ideas.json", () => {
  const groups = ideaGroups();
  assert.equal(groups.length, IDEAS.groups.length);
  IDEAS.groups.forEach((g, i) => {
    const match = new RegExp(g.match, "i");
    for (const app of groups[i].apps) assert.ok(match.test(app), `${app} must match /${g.match}/`);
  });
  assert.equal(new Set(KINDS.map(k => k.label)).size, KINDS.length, "headings differ");
  // A new kind of app in ideas.json can't go out without a heading, and a heading needs ideas.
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
  const section = ideasSection();
  assert.match(section, /<div class="ideas-bar" data-ideas-bar aria-hidden="true">/);
  assert.match(section, /<figcaption class="visually-hidden">[^<]+<\/figcaption>/, "a fixed label instead of the letters");
  assert.match(html["index.html"], /<script type="module" src="\/assets\/ideas\.js\?v=[0-9a-f]{10}"><\/script>/);
  for (const p of PAGES.filter(p => p !== "index.html")) assert.doesNotMatch(html[p], /ideas\.js/, p);
  const js = await fs.readFile(path.join(out, "assets", "ideas.js"), "utf8");
  assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/);
  assert.match(js, /IntersectionObserver/);
  assert.match(js, /visibilitychange/);
  assert.match(js, /prefers-reduced-motion/);
  const css = await fs.readFile(path.join(out, "assets", "site.css"), "utf8");
  assert.match(css, /\.ideas-box \{[^}]*height: calc\(/, "the box has a fixed height, so the page doesn't move as it types");
});
