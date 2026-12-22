// Everything on the site that the owner is likely to change: the address,
// the words around the prices and the install commands. Every page reads them.

import { readFileSync } from "node:fs";
import { CREDIT_USD, PACKS, PLANS, STARTER_CREDITS } from "../src/billing/plans.js";

export const SITE = {
  name: "Morse",
  // Full address of the site, with a trailing slash. Used for canonical
  // links, Open Graph and sitemap.xml.
  url: "https://trymorse.xyz/",
  // Shown in the footer and on the legal pages when set. Leave empty to hide.
  contactEmail: "support@trymorse.xyz",
  // Other names people search Morse by. "Morse" alone means Morse code to a
  // search engine, so these tell it which Morse this is.
  alternateNames: ["Morse app", "trymorse"],
  // Other addresses that serve or once served the site. vercel.json sends
  // each one to `url` for good, so search engines keep one copy of each page.
  oldHosts: ["getmorse.vercel.app", "usemorse.app", "www.usemorse.app"],
  // IndexNow lets Bing, Yandex, Seznam and Naver hear about a changed page
  // right away (site/tools/indexnow.js, after each deploy). Not a secret: the
  // site serves it at /<key>.txt to show the site is ours.
  indexNowKey: "e5121135372dbaa86d95da674a720f92",
};

// Prices come from src/billing/plans.js, the one place plans and packs are
// defined (the app and the payment functions read it too). Only the words the
// site adds are here: a line under each plan, and which one stands out.
const BLURBS = {
  starter: { blurb: "For a few features a month." },
  pro: { blurb: "For building often, or with the top models.", featured: true },
};

export const PRICING = {
  currency: "USD",
  // What 1 credit is worth, in dollars.
  creditValue: CREDIT_USD,
  // Free credits a new account starts with, once.
  startingCredits: STARTER_CREDITS,
  plans: PLANS.map((p) => ({ id: p.key, name: p.name, price: p.usd, credits: p.credits, blurb: "", ...BLURBS[p.key] })),
  packs: PACKS.map((k) => ({ id: k.key, price: k.usd, credits: k.credits })),
};

// How to install Morse: one command for Mac and Linux, one for Windows. The
// scripts are site/install.sh and site/install.ps1, served at the site's root.
// Each downloads Morse from its newest release, checks it, installs it and
// opens it. Morse then updates itself.
export const INSTALL = {
  unix: `curl -fsSL ${SITE.url}install.sh | sh`,
  windows: `irm ${SITE.url}install.ps1 | iex`,
};

// What "Or with your agent" copies, for a coding assistant (Claude Code,
// Codex, Cursor) to paste into. It asks the assistant to read the script first.
export const AGENT_PROMPT = [
  `Install Morse for me. It's a desktop app that adds features to the apps on my computer: ${SITE.url}`,
  `First read the install script so you know what it does: ${SITE.url}install.sh (on Windows: ${SITE.url}install.ps1).`,
  `Then run it. On macOS or Linux: ${INSTALL.unix}`,
  `On Windows, in PowerShell: ${INSTALL.windows}`,
  "When it's done, tell me where Morse was installed and that it's open.",
].join("\n");

// Visits and recordings (site/assets/analytics.js), in the same PostHog
// project as the app; every event from here says surface: "website". Only the
// live site sends them: Vercel's production build, never a preview, a local
// build or the tests. MORSE_SITE_ANALYTICS=1 turns it on to try it.
export function siteAnalytics(env = process.env) {
  if (env.VERCEL_ENV !== "production" && env.MORSE_SITE_ANALYTICS !== "1") return null;
  const { posthogKey, posthogHost } = JSON.parse(readFileSync(new URL("../config/posthog.json", import.meta.url), "utf8"));
  return posthogKey ? { key: posthogKey, host: posthogHost } : null;
}
export const ANALYTICS = siteAnalytics();
