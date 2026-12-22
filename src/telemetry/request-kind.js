// What sort of thing a request asks for, worked out on this computer, so
// Morse can see what people use it for without ever sending their words: only
// the kind (one of KINDS) and a rough length leave.
//
//   requestKind(text)   -> "automate" | "ask" | ... | "other"
//   requestLength(text) -> "short" (up to 8 words) | "medium" (up to 30) | "long"
//
// English keywords, checked in order: the first kind that matches wins, so the
// specific ones come before the general ones (a button that exports is "export").

const RULES = [
  ["undo_or_remove", /^\s*(please\s+)?(undo|revert|remove|delete|get rid of|take (out|off|away)|turn off)\b/i],
  ["fix", /\b(fix|broken|bug|doesn'?t work|does not work|isn'?t working|not working|stopped working|crash(es|ed|ing)?|wrong|glitch)\b/i],
  ["ai", /\b(ai|gpt|chatgpt|claude|llm|summari[sz]e|summary|translat\w*|rewrite|auto-?reply|draft|suggest\w*|transcri\w*|caption\w*|subtitles?)\b/i],
  ["audio_video", /\b(audio|sound|music|voice|mic(rophone)?|volume|song|playlist|video|record(ing|er)?|equali[sz]er|webcam|camera)\b/i],
  ["game", /\b(game|cheat|aim|health bar|minimap|fps|crosshair|speedrun|enem(y|ies))\b/i],
  ["export_import", /\b(export|import|download|csv|pdf|spreadsheet|markdown|backup|back up|save (it |this |them )?(as|to))\b/i],
  ["connect", /\b(connect|integrat\w*|sync|webhook|api|slack|notion|github|calendar|send (it |this |them )?to|zapier|linear|jira)\b/i],
  ["notify", /\b(notif\w*|remind\w*|alert|alarm|ping me|tell me when|warn)\b/i],
  ["track", /\b(track\w*|count(er|s|ing)?|timer|countdown|stopwatch|stats|statistics|history|log|chart|graph|dashboard|streak|analytics|how (many|much|long))\b/i],
  ["automate", /\b(automat\w*|auto[- ]?\w+|every (time|day|hour|minute|morning|week)|whenever|schedul\w*|batch|bulk|all at once)\b/i],
  ["find", /\b(search|filter|sort|find|group by|tags?|labels?|folders?|organi[sz]e)\b/i],
  ["shortcut", /\b(shortcut|hotkey|keybind\w*|key(board)?( command)?|press(ing)?|gesture)\b/i],
  ["look", /\b(dark mode|light mode|theme|colou?rs?|font|bigger|smaller|wider|hide|transparen\w*|background|layout|compact|style|resize)\b/i],
  ["add_control", /\b(button|menu|sidebar|panel|toolbar|widget|tab|window|popup|bar|checkbox|field)\b/i],
  ["ask", /^\s*(what|why|how|who|when|where|which|is|are|can|could|does|do|did)\b|\?\s*$/i],
];

export const KINDS = [...RULES.map(([k]) => k), "other"];
export const LENGTHS = ["short", "medium", "long"];

export function requestKind(text) {
  const s = String(text ?? "").slice(0, 4000);
  for (const [kind, re] of RULES) if (re.test(s)) return kind;
  return "other";
}

export function requestLength(text) {
  const words = String(text ?? "").trim().split(/\s+/).filter(Boolean).length;
  return words <= 8 ? "short" : words <= 30 ? "medium" : "long";
}
