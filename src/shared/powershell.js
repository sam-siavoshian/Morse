// PowerShell's arguments for a script. The script goes base64-encoded
// (-EncodedCommand, UTF-16LE), so its quotes, here-strings and newlines reach
// PowerShell exactly as written instead of through Windows' command-line
// quoting, which mangles embedded double quotes. The output is UTF-8.
export function psArgs(script) {
  const s = `[Console]::OutputEncoding=[Text.Encoding]::UTF8\n${script}`;
  return ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(s, "utf16le").toString("base64")];
}

// The script back out of psArgs (tests and fixtures read it).
export function psScript(args) {
  const i = (args || []).indexOf("-EncodedCommand");
  return i < 0 ? (args || []).at(-1) : Buffer.from(String(args[i + 1]), "base64").toString("utf16le");
}
