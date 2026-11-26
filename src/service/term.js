// Terminal colours + safe output for the `morse` command. Colours only reach a
// real terminal; piped or redirected output, NO_COLOR, or TERM=dumb get plain
// text. FORCE_COLOR turns them on. (Ported from v1 daemon/colors.js, kept local
// to the service so new code imports nothing from the salvage tree.)

export function colorOn({ stream = process.stdout, env = process.env } = {}) {
  if (env.NO_COLOR != null && env.NO_COLOR !== "") return false;
  if (env.FORCE_COLOR != null) return !/^(0|false)$/i.test(env.FORCE_COLOR);
  if (!stream?.isTTY) return false;
  return env.TERM !== "dumb";
}

export function painter(on = colorOn()) {
  const wrap = (code) => (on ? (s) => `\x1b[${code}m${s}\x1b[0m` : (s) => String(s));
  return { on, g: wrap(32), d: wrap(2), b: wrap(1), w: wrap(97), y: wrap(33), r: wrap(31), c: wrap(36) };
}

export const paint = painter();

// Strip control and bidi characters from anything that came from an app, a mod
// title or a window title before it reaches the terminal as one line. Built
// from code points so no raw control/bidi byte lives in this source file.
const UNSAFE = new RegExp(
  "[\\x00-\\x1f\\x7f-\\x9f\\u061c\\u200b\\u200e\\u200f\\u2028\\u2029\\u202a-\\u202e\\u2066-\\u2069\\ufeff]+",
  "g",
);
export const shown = (s) => String(s ?? "").replace(UNSAFE, " ");

// The Morse mark for the terminal (the 4×4 radar, corners off, as three rows).
export function logo(p = paint) {
  return `${p.w("▪▪▫")}\n${p.w("▫▪▪")} ${p.b("morse")} ${p.d("· the universal shortcut")}\n${p.w("▪▫▪")}`;
}
