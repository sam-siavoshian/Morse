// Wiping keys out of text: each key as written and in the forms code most
// often turns it into (base64, base64url, hex, URL-encoded, reversed). A
// feature written to hide a key some other way can still get one past this;
// what stops that is that only the person's allowed features hold keys at all.
// Used by the server (logs) and the service (what Morse's models read back).

const MIN = 8; // shorter values would wipe ordinary words

/** Every form of `value` worth wiping, longest first. */
export function variants(value) {
  const v = String(value ?? "");
  if (v.length < MIN) return [];
  const b = Buffer.from(v, "utf8");
  const b64 = b.toString("base64");
  const out = new Set([
    v,
    b64, b64.replace(/=+$/, ""),
    b.toString("base64url"),
    b.toString("hex"), b.toString("hex").toUpperCase(),
    encodeURIComponent(v),
    [...v].reverse().join(""),
  ]);
  return [...out].filter((x) => x.length >= MIN);
}

/** A function that wipes every form of every value from a string. */
export function makeRedactor(values) {
  const forms = [...new Set([...values].flatMap(variants))].sort((a, b) => b.length - a.length);
  return (text) => {
    let t = String(text);
    for (const f of forms) if (t.includes(f)) t = t.split(f).join("‹key›");
    return t;
  };
}
