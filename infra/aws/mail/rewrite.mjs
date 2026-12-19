// The pure part of the support-inbox forwarder (forward.mjs): how a received
// message is rewritten for forwarding, and which messages aren't forwarded.
// No AWS imports, so the Node tests (tests/infra/mail.test.js) load it as is.

// Headers that belong to the original delivery and would make the forwarded
// copy fail checks or look like it came from the sender.
const DROP = new Set(["return-path", "sender", "message-id", "dkim-signature", "domainkey-signature", "x-ses-dkim-signature", "x-ses-receipt", "received-spf", "authentication-results", "arc-seal", "arc-message-signature", "arc-authentication-results"]);

/** The header block as a list of { name, line } (a folded header is one entry). */
function headersOf(block) {
  const out = [];
  for (const raw of block.split(/\r?\n/)) {
    if (/^[ \t]/.test(raw) && out.length) out[out.length - 1].line += "\r\n" + raw;
    else if (raw) out.push({ name: raw.slice(0, Math.max(0, raw.indexOf(":"))).trim().toLowerCase(), line: raw });
  }
  return out;
}

const valueOf = (h) => h.line.slice(h.line.indexOf(":") + 1).replace(/\r?\n[ \t]+/g, " ").trim();

/** A display name safe inside a quoted header: no quotes, backslashes, line breaks or control characters. */
export function safeName(s, max = 64) {
  const clean = String(s || "").replace(/[\u0000-\u001f\u007f"\\]/g, "").replace(/\s+/g, " ").trim();
  return clean.length > max ? clean.slice(0, max - 1) + "…" : clean;
}

/** "Jane Doe <jane@x.com>" -> "Jane Doe"; "jane@x.com" -> "jane@x.com". */
export function senderLabel(from) {
  const v = String(from || "").trim();
  const m = v.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  if (m) return safeName(m[1] || m[2]);
  return safeName(v);
}

/**
 * Rewrite one raw message (a Buffer or string, RFC 5322) for forwarding.
 * Returns a Buffer: the same body, with From, Reply-To and the delivery
 * headers changed as the comment at the top says.
 */
export function rewrite(raw, { from, label = "Morse" }) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), "utf8");
  // The header block ends at the first blank line; the body is passed on as bytes.
  const text = buf.toString("latin1");
  let end = text.indexOf("\r\n\r\n"), sep = 4;
  if (end < 0) { end = text.indexOf("\n\n"); sep = 2; }
  if (end < 0) { end = text.length; sep = 0; }
  const headers = headersOf(text.slice(0, end));
  const body = buf.subarray(end + sep);

  const fromH = headers.find((h) => h.name === "from");
  const replyH = headers.find((h) => h.name === "reply-to");
  const original = fromH ? valueOf(fromH) : "";
  const kept = headers.filter((h) => !DROP.has(h.name) && h.name !== "from" && h.name !== "reply-to");

  const who = senderLabel(original) || "Someone";
  const lines = [`From: "${who} via ${safeName(label)}" <${from}>`];
  // Replies go to whoever the sender asked for, or to the sender.
  const replyTo = replyH ? valueOf(replyH) : original;
  if (replyTo && !/[\r\n]/.test(replyTo)) lines.push(`Reply-To: ${replyTo}`);
  for (const h of kept) lines.push(h.line.replace(/\r?\n/g, "\r\n"));
  return Buffer.concat([Buffer.from(lines.join("\r\n") + "\r\n\r\n", "latin1"), body]);
}

/** Why a received message isn't forwarded, or null to forward it. */
export function refusal(receipt = {}) {
  if (receipt.virusVerdict?.status === "FAIL") return "virus";
  if (receipt.spamVerdict?.status === "FAIL") return "spam";
  if (receipt.dmarcVerdict?.status === "FAIL" && String(receipt.dmarcPolicy || "").toLowerCase() === "reject") return "dmarc reject";
  return null;
}
