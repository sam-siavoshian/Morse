// Before the first paint (imported first by each page): the theme, motion and
// the OS on <html>, the attributes the kit's tokens read. Morse has no sky and
// no theme setting of its own: it follows the computer (light or dark), so the
// overlay sits right beside the app it is drawn over. Reduced motion follows
// the OS, or Morse's own setting (applyMotion).

const root = document.documentElement;
const dark = window.matchMedia?.("(prefers-color-scheme: dark)");
const still = window.matchMedia?.("(prefers-reduced-motion: reduce)");
let motionSetting = false;

/** The theme a screenshot or test pins, else the computer's. */
const pinned = new URLSearchParams(location.search).get("theme");

function applyTheme() {
  const theme = pinned === "light" || pinned === "dark" ? pinned : dark?.matches ? "dark" : "light";
  root.setAttribute("data-theme", theme);
  root.setAttribute("data-appearance", "system");
}

export function applyMotion(reduceFromSettings?: boolean) {
  if (typeof reduceFromSettings === "boolean") motionSetting = reduceFromSettings;
  const reduce = motionSetting || !!still?.matches || new URLSearchParams(location.search).get("motion") === "reduce";
  root.setAttribute("data-motion", reduce ? "reduce" : "full");
  if (reduce) root.setAttribute("data-reduce-motion", "true");
  else root.removeAttribute("data-reduce-motion");
}

const agent = navigator.userAgent || "";
root.setAttribute("data-os", agent.includes("Windows") ? "windows" : agent.includes("Mac") ? "macos" : "linux");
applyTheme();
applyMotion();
dark?.addEventListener?.("change", applyTheme);
still?.addEventListener?.("change", () => applyMotion());
