// The ideas on the home page: the same list the Morse bar types into an empty
// box (src/shared/ideas.json), read at build time so the two never differ.
//
// ideas.json says which apps a list is for with a pattern ("ghostty|terminal|
// iterm|..."). The site needs names to show, so each kind of app gets a
// heading and a few real app names here. Every name must match its list's
// pattern and no other kind's names; the build stops if a list has no
// heading, so a new kind of app in ideas.json can't go out without one.

import IDEAS from "../src/shared/ideas.json" with { type: "json" };

export const KINDS = [
  { label: "Terminals", apps: ["Ghostty", "Terminal", "iTerm", "Warp"] },
  { label: "Music", apps: ["Spotify", "Apple Music", "Tidal"] },
  { label: "Chat", apps: ["Slack", "Discord", "WhatsApp", "Messages"] },
  { label: "Browsers", apps: ["Chrome", "Safari", "Arc", "Firefox"] },
  { label: "Notes", apps: ["Notes", "Notion", "Obsidian"] },
  { label: "Design", apps: ["Figma", "Excalidraw", "Canva"] },
  { label: "Code editors", apps: ["Cursor", "VS Code", "Xcode", "Zed"] },
  { label: "Mail", apps: ["Mail", "Outlook", "Superhuman"] },
  { label: "Meetings", apps: ["Zoom", "Google Meet", "FaceTime"] },
  { label: "Video", apps: ["VLC", "IINA", "QuickTime"] },
  { label: "Photos", apps: ["Photos", "Lightroom", "Pixelmator"] },
  { label: "Calendars", apps: ["Calendar", "Fantastical"] },
  { label: "Files", apps: ["Finder", "File Explorer"] },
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
    return { label: fits[0].label, apps: fits[0].apps, ideas: [...g.ideas] };
  });
  const unused = kinds.filter((k) => !used.has(k));
  if (unused.length) throw new Error(`site/ideas.js: no ideas in src/shared/ideas.json for ${unused.map((k) => k.label).join(", ")}`);
  return groups;
}

export const IDEA_GROUPS = ideaGroups();
export const ANY_APP = [...IDEAS.anyApp];
export const IDEA_COUNT = IDEA_GROUPS.reduce((n, g) => n + g.ideas.length, 0) + ANY_APP.length;
