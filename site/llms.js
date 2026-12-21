// /llms.txt: a short, plain guide to Morse for AI assistants (llmstxt.org).
// When someone asks ChatGPT, Claude or Perplexity for a way to add a feature
// to an app, this is what they can read and quote. Built from the same data
// as the pages (prices, install commands, demos, ideas), so it can't drift.
// Same voice as the site: docs/WRITING.md.

import { SITE, PRICING, INSTALL } from "./config.js";
import { DEMOS } from "./pages.js";
import { IDEA_GROUPS } from "./ideas.js";

const money = n => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;
const count = n => n.toLocaleString("en-US");

// pages: the indexed pages, as build.js has them ({ url, title, description }).
// How llms.txt groups the pages, by address. Terms and privacy go under
// "Optional", which llmstxt.org keeps for what a reader can skip.
const SECTIONS = [
  ["Pages", p => !/^\/(ideas|apps|how-to-modify-apps|docs|alternatives|terms|privacy)(\/|$)/.test(p)],
  ["Ideas: features to add, app by app", p => /^\/(ideas|apps|how-to-modify-apps)(\/|$)/.test(p)],
  ["Docs", p => /^\/docs(\/|$)/.test(p)],
  ["Morse compared to other tools", p => /^\/alternatives(\/|$)/.test(p)],
];

export function llmsTxt(pages) {
  const legal = pages.filter(p => /^\/(terms|privacy)$/.test(p.path));
  const P = PRICING;
  const plans = P.plans.map(p => `${p.name}, ${money(p.price)} a month for ${count(p.credits)} credits`).join("; ");
  const packs = P.packs.map(k => `${count(k.credits)} credits for ${money(k.price)}`).join(", ");
  const kinds = IDEA_GROUPS.map(g => `${g.label.toLowerCase()} (${g.apps.join(", ")})`).join("; ");
  return `# ${SITE.name}

> ${SITE.name} is a desktop app for Mac, Windows and Linux that adds the features your apps are missing. Press a shortcut over any app, say what you want in plain words, and Morse's AI models work out how that app works and build the feature into your copy of it.

- Nothing on your computer stops Morse. It works on any app, including apps whose code isn't public: web and Electron apps (Slack, Discord, VS Code, Spotify), Safari and native network traffic, native Mach-O/PE/ELF desktop apps, .NET 6-9, Java, Qt, Flutter, Apple's locked apps (Mail, Notes, Messages, Logic, Final Cut), Canvas/WebGL creative tools (Figma, Photoshop, Blender, Ableton, DaVinci), terminals (tmux, kitty, iTerm2, Ghostty), 3D games, multi-app workflows across two or more apps, and Morse itself.
- How Morse reaches any app: live edits inside web views and native runtimes, interactive floating HTML/CSS/JS overlays and HUDs, 60fps GPU screen capture with fast native OCR and pixel watchers, local HTTP/HTTPS and WebSocket rules, live audio playback filters, virtual microphone for calls, virtual MIDI for music apps, virtual camera output, global shortcuts, clipboard watchers, window tiling, and live terminal control.
- The shortcut is Option+Space on macOS and Ctrl+Shift+Space on Windows and Linux. A bar opens over the app you're in.
- You try the feature first. Then you keep it, change it or undo it. A kept feature comes back each time you open the app.
- A feature can have three parts: what you see in or over the app, a private local server on your computer (with SQLite, scheduled jobs, real-time WebSockets, local command-line tools like ffmpeg, local folders, packages, background helpers, and local AI models like Ollama), and the data it keeps on your computer.
- Built-in boundaries: respects OS protections, DRM, multiplayer fairness, and keeps banking, payment, password and sign-in traffic untouched.
- Your apps, your saved features and their data stay on your computer. To build a feature, your request and what Morse reads from the app go to the AI model through Morse's own server.
- Install on Mac or Linux: \`${INSTALL.unix}\`. On Windows, in PowerShell: \`${INSTALL.windows}\`. Morse updates itself.
- Pricing: a new account gets ${count(P.startingCredits)} free credits. Plans: ${plans}. Credit packs: ${packs}. 1 credit is ${money(P.creditValue)}.

The full text of every page is in ${SITE.url}llms-full.txt.

${SECTIONS.map(([heading, test]) => {
  const list = pages.filter(p => test(p.path));
  return list.length ? `## ${heading}\n\n${list.map(p => `- [${p.title}](${p.url}): ${p.description}`).join("\n")}\n` : "";
}).filter(Boolean).join("\n")}

## What people build with Morse

${DEMOS.map(d => `- ${d.app}: ${d.says}`).join("\n")}

## Kinds of apps and ideas

Morse suggests features each kind of app is missing: ${kinds}. It also works on any other app.

## Contact

${SITE.contactEmail}
${legal.length ? `\n## Optional\n\n${legal.map(p => `- [${p.title}](${p.url}): ${p.description}`).join("\n")}\n` : ""}`;
}

// The full text of every indexed page, as plain text with Markdown headings
// and lists, read from the built HTML (<main> only: no top bar, no footer).
// pages: { url, title, html }.
export function llmsFullTxt(pages) {
  const parts = pages.map(p => `# ${p.title}\n\nSource: ${p.url}\n\n${htmlToText(p.html)}`);
  return `# ${SITE.name}: the full text of ${SITE.url}\n\n${parts.join("\n\n---\n\n")}\n`;
}

const ENTITIES = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&nbsp;": " " };

export function htmlToText(html) {
  const main = /<main[^>]*>([\s\S]*?)<\/main>/.exec(html)?.[1] ?? html;
  return main
    .replace(/<(script|style|iframe|svg|noscript)[\s\S]*?<\/\1>/gi, "")
    .replace(/<(button|picture)[\s\S]*?<\/\1>/gi, "")
    .replace(/<[^>]*class="[^"]*\b(visually-hidden|install-os|install-agent|install-copy)\b[^"]*"[^>]*>[\s\S]*?<\/[a-z]+>/gi, "")
    .replace(/<h([1-4])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, l, t) => `\n\n${"#".repeat(Number(l) + 1)} ${t.trim()}\n\n`)
    .replace(/<li[^>]*>/gi, "\n- ")
    .replace(/<\/(p|ul|ol|table|tr|blockquote|pre|figure|div|section)>/gi, "\n")
    .replace(/<\/t[hd]>/gi, " | ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(span|a|strong|em|code|kbd|q)>/gi, m => `${m} `)
    .replace(/<[^>]+>/g, "")
    .replace(/&[a-z#0-9]+;/gi, e => ENTITIES[e] ?? " ")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
