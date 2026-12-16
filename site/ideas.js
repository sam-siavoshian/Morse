// The ideas the Morse bar types on the home page: the same list the app's empty
// box types (src/shared/ideas.json), read at build time so the two never differ.
//
// ideas.json says which apps a list is for with a pattern ("ghostty|terminal|
// iterm|..."). The site needs real apps to show, so each kind of app gets a
// heading and a few app names here, and `icon` names the one the bar shows,
// with its icon in site/assets/img/apps/<file>.webp. Every name must match its
// list's pattern and no other kind's names; the build stops if a list has no
// heading, so a new kind of app in ideas.json can't go out without one.

import IDEAS from "../src/shared/ideas.json" with { type: "json" };

export const KINDS = [
  { label: "Terminals", apps: ["Ghostty", "Terminal", "iTerm", "Warp"], icon: { app: "Ghostty", file: "ghostty" } },
  { label: "Music", apps: ["Spotify", "Apple Music", "Tidal"], icon: { app: "Spotify", file: "spotify" } },
  { label: "Chat", apps: ["Slack", "Discord", "WhatsApp", "Messages"], icon: { app: "Slack", file: "slack" } },
  { label: "Browsers", apps: ["Chrome", "Safari", "Arc", "Firefox"], icon: { app: "Chrome", file: "chrome" } },
  { label: "Notes", apps: ["Notes", "Notion", "Obsidian"], icon: { app: "Notes", file: "notes" } },
  { label: "Design", apps: ["Figma", "Excalidraw", "Canva"], icon: { app: "Figma", file: "figma" } },
  { label: "Code editors", apps: ["Cursor", "VS Code", "Xcode", "Zed"], icon: { app: "Cursor", file: "cursor" } },
  { label: "Mail", apps: ["Mail", "Outlook", "Superhuman"], icon: { app: "Mail", file: "mail" } },
  { label: "Meetings", apps: ["Zoom", "Google Meet", "FaceTime"], icon: { app: "Zoom", file: "zoom" } },
  { label: "Video", apps: ["VLC", "IINA", "QuickTime"], icon: { app: "QuickTime", file: "quicktime" } },
  { label: "Photos", apps: ["Photos", "Lightroom", "Pixelmator"], icon: { app: "Photos", file: "photos" } },
  { label: "Calendars", apps: ["Calendar", "Fantastical"], icon: { app: "Calendar", file: "calendar" } },
  { label: "Files", apps: ["Finder", "File Explorer"], icon: { app: "Finder", file: "finder" } },
  { label: "Spreadsheets", apps: ["Excel", "Numbers", "Google Sheets"] },
];

// Each list in ideas.json with its heading and app names, in ideas.json's order.
export function ideaGroups(ideas = IDEAS, kinds = KINDS) {
  const used = new Set();
  const groups = ideas.groups.map((g) => {
    const match = new RegExp(g.match, "i");
    const fits = kinds.filter((k) => k.apps.every((a) => match.test(a)));
    if (fits.length !== 1) {
      throw new Error(`site/ideas.js: the ideas for /${g.match}/ need exactly 1 heading in KINDS whose apps all match, found ${fits.length}`);
    }
    used.add(fits[0]);
    return { label: fits[0].label, apps: fits[0].apps, icon: fits[0].icon || null, ideas: [...g.ideas] };
  });
  const unused = kinds.filter((k) => !used.has(k));
  if (unused.length) throw new Error(`site/ideas.js: no ideas in src/shared/ideas.json for ${unused.map((k) => k.label).join(", ")}`);
  return groups;
}

export const IDEA_GROUPS = ideaGroups();
export const ANY_APP = [...IDEAS.anyApp];
// What the bar types: every kind of app that has an icon, as { app, icon, ideas },
// then the ideas for any app. The page carries this as JSON for assets/ideas.js.
export const BAR_IDEAS = {
  groups: IDEA_GROUPS.filter((g) => g.icon).map((g) => ({ app: g.icon.app, icon: g.icon.file, ideas: g.ideas })),
  any: ANY_APP,
};
