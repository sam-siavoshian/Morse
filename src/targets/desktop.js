// Linux .desktop entry parsing. Pure text functions, so Linux app discovery is
// testable against fixture files. Salvaged from v1 daemon/apps.js.

// The [Desktop Entry] group (localized keys like Name[de] are left out).
export function parseDesktopEntry(text) {
  const out = {};
  let inEntry = false;
  for (const line of String(text).split(/\r?\n/)) {
    const g = line.match(/^\[(.+)\]\s*$/);
    if (g) { inEntry = g[1] === "Desktop Entry"; continue; }
    const m = inEntry && line.match(/^([A-Za-z0-9-]+)\s*=\s*(.*)$/);
    if (m && !(m[1] in out)) out[m[1]] = m[2].trim();
  }
  return out;
}

// The program an Exec= line runs: its first real word, past `env VAR=value`
// and quoting, ignoring %U/%F field codes.
export function execProgram(exec) {
  const words = [...String(exec || "").matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)]
    .map(m => (m[1] != null ? m[1].replace(/\\(.)/g, "$1") : m[2]));
  let i = 0;
  if (/(^|\/)env$/.test(words[0] || "")) {
    for (i = 1; /^-|^[A-Za-z_]\w*=/.test(words[i] || ""); i++) if (/^(-u|--unset)$/.test(words[i])) i++;
  }
  return words[i] && !words[i].startsWith("%") ? words[i] : null;
}
