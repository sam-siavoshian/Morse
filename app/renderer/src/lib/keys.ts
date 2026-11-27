// The service's hotkey ("Ctrl+Shift+Space", "Alt+Space", "Meta+KeyK") in the
// form the kit's ShortcutHint reads ("ctrl+shift+space"), so the keys are drawn
// as the kit's keycaps with each platform's symbols.
export function hotkeyKeys(combo: string | undefined | null): string {
  return String(combo || "")
    .split("+")
    .filter(Boolean)
    .map((part) => {
      const p = part.replace(/^Key/, "").replace(/^Digit/, "");
      const map: Record<string, string> = { Control: "ctrl", Ctrl: "ctrl", Alt: "alt", Option: "alt", Shift: "shift", Meta: "meta", Command: "meta", Cmd: "meta", Super: "meta", Space: "space" };
      return map[p] ?? p.toLowerCase();
    })
    .join("+");
}
