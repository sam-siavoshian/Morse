// The pure part of the support-inbox forwarder (forward.mjs): how a received
// message is rewritten for forwarding, and which messages aren't forwarded.
// No AWS imports, so the Node tests (tests/infra/mail.test.js) load it as is.

// Headers that belong to the original delivery and would make the forwarded
// copy fail checks or look like it came from the sender.
const DROP = new Set(["return-path", "sender", "message-id", "dkim-signature", "domainkey-signature", "x-ses-dkim-signature", "x-ses-receipt", "received-spf", "authentication-results", "x-original-authentication-results", "x-morse-checks", "arc-seal", "arc-message-signature", "arc-authentication-results"]);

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
 * headers changed as the comment at the top says. unverified: the sender's
 * address couldn't be checked (verified() below), so the name says so.
 * checks: one line of what SES found (checksLine()), written by Morse; any
 * authentication header the sender sent is dropped, since it could be forged.
 */
export function rewrite(raw, { from, label = "Morse", unverified = false, checks = "" }) {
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

  const who = (unverified ? "[unverified] " : "") + (senderLabel(original) || "Someone");
  const lines = [`From: "${who} via ${safeName(label)}" <${from}>`];
  // Replies go to whoever the sender asked for, or to the sender.
  const replyTo = replyH ? valueOf(replyH) : original;
  if (replyTo && !/[\r\n]/.test(replyTo)) lines.push(`Reply-To: ${replyTo}`);
  if (checks && /^[a-z]+=[A-Z_]+( [a-z]+=[A-Z_]+)*$/.test(checks)) lines.push(`X-Morse-Checks: ${checks}`);
  for (const h of kept) lines.push(h.line.replace(/\r?\n/g, "\r\n"));
  return Buffer.concat([Buffer.from(lines.join("\r\n") + "\r\n\r\n", "latin1"), body]);
}

/**
 * Why a received message isn't forwarded, or null to forward it. Fails
 * closed on viruses: a scan that didn't run or didn't pass isn't forwarded.
 * Nothing is lost: the raw message stays in the bucket for 90 days.
 */
export function refusal(receipt = {}) {
  if (receipt.virusVerdict?.status !== "PASS") return "virus scan didn't pass";
  if (receipt.spamVerdict?.status === "FAIL") return "spam";
  if (receipt.dmarcVerdict?.status === "FAIL" && String(receipt.dmarcPolicy || "").toLowerCase() === "reject") return "dmarc reject";
  return null;
}

/**
 * The From address is the sender's: DMARC passed. Only DMARC checks that the
 * domain SPF or DKIM vouched for is the one in From; a domain with no DMARC
 * record (GRAY) can't be checked, so it counts as unverified.
 */
export function verified(receipt = {}) {
  return receipt.dmarcVerdict?.status === "PASS";
}

const VERDICT = (v) => (/^[A-Z_]{1,20}$/.test(String(v?.status || "")) ? v.status : "NONE");

/** "spf=PASS dkim=FAIL dmarc=GRAY spam=PASS virus=PASS": from SES's verdicts, never from the message. */
export function checksLine(receipt = {}) {
  return ["spf", "dkim", "dmarc", "spam", "virus"].map((k) => `${k}=${VERDICT(receipt[`${k}Verdict`])}`).join(" ");
}
