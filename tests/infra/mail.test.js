// The support inbox (infra/aws/mail.yaml, infra/aws/mail/): how a received
// message is rewritten for forwarding, what is dropped, and that the stack
// can only forward to the owner and only mail SES received for Morse.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checksLine, refusal, rewrite, safeName, senderLabel, verified } from "../../infra/aws/mail/rewrite.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const FROM = "support@trymorse.xyz";
const split = (buf) => { const t = buf.toString("latin1"); const i = t.indexOf("\r\n\r\n"); return { head: t.slice(0, i), body: buf.subarray(i + 4) }; };

const MSG = [
  "Return-Path: <jane@example.com>",
  "Received: from mx.example.com by inbound-smtp.us-west-2.amazonaws.com",
  "DKIM-Signature: v=1; a=rsa-sha256; d=example.com;",
  "\tb=abc123",
  'From: "Jane Doe" <jane@example.com>',
  "To: support@trymorse.xyz",
  "Subject: =?UTF-8?B?SGVsbG8g8J+Riw==?=",
  "Message-ID: <1@example.com>",
  "Content-Type: text/plain; charset=utf-8",
  "",
  "Hi, my credits didn't arrive.",
  "",
].join("\r\n");

test("forwarded mail comes from Morse's address, and replying goes back to the sender", () => {
  const { head, body } = split(rewrite(MSG, { from: FROM }));
  assert.match(head, /^From: "Jane Doe via Morse" <support@trymorse\.xyz>\r\n/);
  assert.match(head, /\r\nReply-To: "Jane Doe" <jane@example\.com>\r\n/);
  assert.match(head, /\r\nTo: support@trymorse\.xyz\r\n/);
  assert.match(head, /\r\nSubject: =\?UTF-8\?B\?SGVsbG8g8J\+Riw==\?=/, "encoded subject kept as is");
  assert.equal(body.toString("utf8"), "Hi, my credits didn't arrive.\r\n");
  assert.equal((head.match(/^From:/gim) || []).length, 1, "one From");
});

test("the original delivery's signature and envelope headers are dropped, folded lines included", () => {
  const { head } = split(rewrite(MSG, { from: FROM }));
  for (const gone of [/Return-Path:/i, /DKIM-Signature:/i, /b=abc123/, /Message-ID:/i]) assert.doesNotMatch(head, gone);
  assert.match(head, /\r\nReceived: from mx\.example\.com/, "trace headers stay");
});

test("a Reply-To the sender set is kept instead of their From", () => {
  const msg = 'From: a@example.com\r\nReply-To: help@example.com\r\nSubject: x\r\n\r\nbody';
  const { head } = split(rewrite(msg, { from: FROM }));
  assert.match(head, /\r\nReply-To: help@example\.com\r\n/);
  assert.equal((head.match(/^Reply-To:/gim) || []).length, 1);
  assert.match(head, /^From: "a@example\.com via Morse" <support@trymorse\.xyz>/);
});

test("a sender's name can't break out of the From header", () => {
  assert.equal(safeName('Eve"\r\nBcc: victim@x.com'), "EveBcc: victim@x.com");
  assert.equal(safeName("a".repeat(200)).length, 64);
  assert.doesNotMatch(senderLabel('"Eve \\" x" <eve@x.com>'), /["\\\r\n]/);
  assert.equal(senderLabel("Jane Doe <jane@x.com>"), "Jane Doe");
  assert.equal(senderLabel("<jane@x.com>"), "jane@x.com");
  const msg = 'From: "Eve\r\n Bcc: victim@x.com" <eve@x.com>\r\nSubject: x\r\n\r\nbody';
  const { head } = split(rewrite(msg, { from: FROM }));
  assert.doesNotMatch(head, /^Bcc:/im, "no header comes from the name");
  assert.equal(head.split("\r\n").filter((l) => /^From:/i.test(l)).length, 1);
});

test("a body in any encoding is passed on byte for byte", () => {
  const bytes = Buffer.from([0x00, 0xff, 0xc3, 0xa9, 0x0d, 0x0a, 0x80]);
  const raw = Buffer.concat([Buffer.from("From: x@y.com\r\nContent-Type: application/octet-stream\r\n\r\n"), bytes]);
  assert.deepEqual(split(rewrite(raw, { from: FROM })).body, bytes);
});

test("mail with bare LF line ends, no From, or no body is still forwarded sensibly", () => {
  const lf = split(rewrite("From: x@y.com\nSubject: hi\n\nline one\nline two\n", { from: FROM }));
  assert.match(lf.head, /^From: "x@y\.com via Morse" <support@trymorse\.xyz>\r\nReply-To: x@y\.com\r\nSubject: hi$/);
  assert.equal(lf.body.toString(), "line one\nline two\n");
  const none = split(rewrite("Subject: hi\r\n\r\nx", { from: FROM }));
  assert.match(none.head, /^From: "Someone via Morse" <support@trymorse\.xyz>\r\nSubject: hi$/);
  assert.doesNotMatch(none.head, /Reply-To/);
  assert.match(rewrite("Subject: only headers", { from: FROM }).toString(), /Subject: only headers\r\n\r\n$/);
});

test("spam, mail the virus scan didn't pass, and mail its own domain says to reject aren't forwarded", () => {
  const clean = { virusVerdict: { status: "PASS" } };
  assert.equal(refusal({ ...clean, spamVerdict: { status: "PASS" } }), null);
  for (const status of ["FAIL", "GRAY", "PROCESSING_FAILED", undefined]) {
    assert.equal(refusal({ virusVerdict: { status } }), "virus scan didn't pass", `virus ${status} fails closed`);
  }
  assert.equal(refusal(), "virus scan didn't pass", "no scan at all isn't forwarded");
  assert.equal(refusal({ ...clean, spamVerdict: { status: "FAIL" } }), "spam");
  assert.equal(refusal({ ...clean, dmarcVerdict: { status: "FAIL" }, dmarcPolicy: "REJECT" }), "dmarc reject");
  assert.equal(refusal({ ...clean, dmarcVerdict: { status: "FAIL" }, dmarcPolicy: "NONE" }), null, "a domain with no reject policy still gets through");
});

test("only a DMARC pass counts as a checked sender; anything else is marked", () => {
  assert.equal(verified({ dmarcVerdict: { status: "PASS" } }), true);
  // SPF or DKIM can pass for a domain other than the one in From; only DMARC checks they match.
  assert.equal(verified({ spfVerdict: { status: "PASS" }, dkimVerdict: { status: "PASS" }, dmarcVerdict: { status: "GRAY" } }), false);
  assert.equal(verified({ spfVerdict: { status: "PASS" }, dmarcVerdict: { status: "FAIL" } }), false);
  assert.equal(verified(), false);
  const msg = "From: CEO <ceo@bank.com>\r\nSubject: pay\r\n\r\npay now";
  assert.match(split(rewrite(msg, { from: FROM, unverified: true })).head, /^From: "\[unverified\] CEO via Morse" <support@trymorse\.xyz>/);
  assert.match(split(rewrite(msg, { from: FROM })).head, /^From: "CEO via Morse"/);
});

test("the checks shown come from SES, never from headers the sender wrote", () => {
  const receipt = { spfVerdict: { status: "PASS" }, dkimVerdict: { status: "FAIL" }, dmarcVerdict: { status: "GRAY" }, spamVerdict: { status: "PASS" }, virusVerdict: { status: "PASS" } };
  assert.equal(checksLine(receipt), "spf=PASS dkim=FAIL dmarc=GRAY spam=PASS virus=PASS");
  assert.equal(checksLine({ spfVerdict: { status: "PASS\r\nBcc: x@y" } }), "spf=NONE dkim=NONE dmarc=NONE spam=NONE virus=NONE", "an odd verdict can't add a header");
  const forged = [
    "Authentication-Results: amazonses.com; spf=fail",
    "Authentication-Results: mx.google.com; dmarc=pass header.from=bank.com",
    "X-Original-Authentication-Results: trusted; dmarc=pass",
    "X-Morse-Checks: spf=PASS dkim=PASS dmarc=PASS",
    "From: CEO <ceo@bank.com>", "", "pay now",
  ].join("\r\n");
  const { head } = split(rewrite(forged, { from: FROM, unverified: true, checks: checksLine(receipt) }));
  assert.doesNotMatch(head, /Authentication-Results/i, "no authentication header from the message survives");
  assert.equal((head.match(/^X-Morse-Checks:/gim) || []).length, 1, "only Morse's own line");
  assert.match(head, /\r\nX-Morse-Checks: spf=PASS dkim=FAIL dmarc=GRAY spam=PASS virus=PASS(\r\n|$)/);
  assert.doesNotMatch(split(rewrite(forged, { from: FROM, checks: "dmarc=PASS\r\nBcc: x@y" })).head, /Bcc/, "a malformed checks line isn't written");
});

test("the mail stack forwards only to the owner, only mail SES got for Morse, and keeps the address out of the repo", () => {
  const yaml = readFileSync(path.join(ROOT, "infra/aws/mail.yaml"), "utf8");
  const fwd = readFileSync(path.join(ROOT, "infra/aws/mail/forward.mjs"), "utf8");
  const deploy = readFileSync(path.join(ROOT, "infra/aws/deploy.sh"), "utf8");
  assert.match(yaml, /ForwardTo:\n\s+Type: String\n\s+NoEcho: true/);
  assert.match(fwd, /Destination: \{ ToAddresses: \[FORWARD_TO\] \}/, "only ever to FORWARD_TO");
  assert.match(fwd, /unverified: !verified\(receipt\), checks: checksLine\(receipt\)/, "the handler marks unchecked senders and writes the checks");
  assert.match(yaml, /Action: ses:SendRawEmail\n\s+Resource: !Sub "arn:aws:ses:\$\{AWS::Region\}:\$\{AWS::AccountId\}:identity\/\$\{Domain\}"/, "can send only as Morse's domain");
  assert.match(yaml, /Principal: ses\.amazonaws\.com\n\s+SourceAccount: !Ref AWS::AccountId/, "only this account's SES may call it");
  assert.match(yaml, /BlockPublicPolicy: true/);
  assert.match(yaml, /ExpirationInDays: 90/);
  assert.match(yaml, /ScanEnabled: true/);
  assert.match(deploy, /\/morse\/mail\/forward-to/);
  assert.match(deploy, /set-active-receipt-rule-set --rule-set-name morse-mail/);
  assert.doesNotMatch(yaml + fwd + deploy, /@gmail\.com|@bubbaholding/i, "no personal address in the repo");
});
