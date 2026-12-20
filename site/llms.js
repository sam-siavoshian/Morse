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
export function llmsTxt(pages) {
  const P = PRICING;
  const plans = P.plans.map(p => `${p.name}, ${money(p.price)} a month for ${count(p.credits)} credits`).join("; ");
  const packs = P.packs.map(k => `${count(k.credits)} credits for ${money(k.price)}`).join(", ");
  const kinds = IDEA_GROUPS.map(g => `${g.label.toLowerCase()} (${g.apps.join(", ")})`).join("; ");
  return `# ${SITE.name}

> ${SITE.name} is a desktop app for Mac, Windows and Linux that adds the features your apps are missing. Press a shortcut over any app, say what you want in plain words, and Morse's AI models work out how that app works and build the feature into your copy of it.

- Works on any app on your computer, including apps whose code isn't public: apps built like web pages (Slack, Discord, VS Code, Spotify), regular desktop apps, games, the apps that come with your computer, and Morse itself.
- The shortcut is Option+Space on macOS and Ctrl+Shift+Space on Windows and Linux. A bar opens over the app you're in.
- You try the feature first. Then you keep it, change it or undo it. A kept feature comes back each time you open the app.
- A feature can have three parts: what you see in the app, a part that runs behind the scenes on the Morse server on your computer, and the data it keeps on your computer.
- Your apps, your saved features and their data stay on your computer. To build a feature, your request and what Morse reads from the app go to the AI model through Morse's own server.
- Install on Mac or Linux: \`${INSTALL.unix}\`. On Windows, in PowerShell: \`${INSTALL.windows}\`. Morse updates itself.
- Pricing: a new account gets ${count(P.startingCredits)} free credits. Plans: ${plans}. Credit packs: ${packs}. 1 credit is ${money(P.creditValue)}.

## Pages

${pages.map(p => `- [${p.title}](${p.url}): ${p.description}`).join("\n")}

## What people build with Morse

${DEMOS.map(d => `- ${d.app}: ${d.says}`).join("\n")}

## Kinds of apps and ideas

Morse suggests features each kind of app is missing: ${kinds}. It also works on any other app.

## Contact

${SITE.contactEmail}
`;
}
