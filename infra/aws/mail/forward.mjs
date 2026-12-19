// Morse's support inbox: SES receives mail for support@<domain> (mail.yaml),
// stores the raw message in S3, then calls this function, which sends it on
// to the owner's own inbox (FORWARD_TO).
//
// A forwarded message can't keep the sender's From: SES only sends from
// Morse's verified domain, and the sender's DKIM signature wouldn't match. So
// From becomes "<sender> via Morse <support@...>", and Reply-To keeps the
// sender, so replying from the inbox goes back to them.
//
// It sends only to FORWARD_TO, and only for mail SES received for Morse's
// own rule, so it can't be used to relay mail anywhere else. Spam, mail the
// virus scan didn't pass, and mail failing the sender's DMARC reject policy are
// dropped, not forwarded; a sender whose address DMARC didn't confirm is marked
// "[unverified]" in the name, and X-Morse-Checks says what SES found.

import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
import { checksLine, refusal, rewrite, verified } from "./rewrite.mjs";

const s3 = new S3Client({});
const ses = new SESv2Client({});

export async function handler(event) {
  const { BUCKET, PREFIX = "inbox/", FORWARD_TO, FROM_ADDRESS } = process.env;
  if (!BUCKET || !FORWARD_TO || !FROM_ADDRESS) throw new Error("BUCKET, FORWARD_TO and FROM_ADDRESS must be set");
  for (const record of event?.Records || []) {
    const { mail = {}, receipt = {} } = record.ses || {};
    const id = String(mail.messageId || "");
    if (!/^[A-Za-z0-9._-]{1,200}$/.test(id)) { console.error("mail: a record with no usable message id, skipped"); continue; }
    const why = refusal(receipt);
    if (why) { console.log(JSON.stringify({ mail: "dropped", id, why })); continue; }
    const obj = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: PREFIX + id }));
    const raw = Buffer.from(await obj.Body.transformToByteArray());
    const data = rewrite(raw, { from: FROM_ADDRESS, unverified: !verified(receipt), checks: checksLine(receipt) });
    await ses.send(new SendEmailCommand({
      FromEmailAddress: FROM_ADDRESS,
      Destination: { ToAddresses: [FORWARD_TO] },
      Content: { Raw: { Data: data } },
    }));
    console.log(JSON.stringify({ mail: "forwarded", id, bytes: data.length, verified: verified(receipt) }));
  }
  return { ok: true };
}
