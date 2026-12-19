// The backend's generated secrets, for deploy.sh (and local tests).
//
//   node infra/aws/keys.mjs new             JSON: postgres-password, jwt-secret,
//                                            anon-key, service-role-key
//   node infra/aws/keys.mjs smtp <region>   SES SMTP password for the IAM secret
//                                            access key read on stdin
//
// The anon and service keys are HS256 JWTs signed with the JWT secret, the
// same shape Supabase issues (role, iss "supabase", ten years). The anon key
// ships in the app and is public by design; row-level security decides what it
// may read. The service key bypasses that and never leaves AWS.
import { createHmac, randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const b64url = (buf) => Buffer.from(buf).toString("base64url");

export function signJwt(payload, secret) {
  const head = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64url(JSON.stringify(payload));
  const sig = createHmac("sha256", secret).update(`${head}.${body}`).digest();
  return `${head}.${body}.${b64url(sig)}`;
}

export function newSecrets(now = Math.floor(Date.now() / 1000)) {
  const jwtSecret = randomBytes(48).toString("hex");
  const exp = now + 10 * 365 * 24 * 3600;
  return {
    "postgres-password": randomBytes(32).toString("hex"),
    "jwt-secret": jwtSecret,
    "anon-key": signJwt({ role: "anon", iss: "supabase", iat: now, exp }, jwtSecret),
    "service-role-key": signJwt({ role: "service_role", iss: "supabase", iat: now, exp }, jwtSecret),
  };
}

// AWS's documented derivation of an SES SMTP password from a secret access key.
export function smtpPassword(secretAccessKey, region) {
  const hmac = (key, msg) => createHmac("sha256", key).update(msg).digest();
  let sig = hmac(`AWS4${secretAccessKey}`, "11111111");
  for (const part of [region, "ses", "aws4_request", "SendRawEmail"]) sig = hmac(sig, part);
  return Buffer.concat([Buffer.from([0x04]), sig]).toString("base64");
}

// The command line only when this file is what node runs: imported (by
// tests/infra/aws.test.js, maybe in a test process shared with other files),
// process.argv is someone else's.
const isMain = (() => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
const [cmd, arg] = isMain ? process.argv.slice(2) : [];
if (cmd === "new") {
  process.stdout.write(JSON.stringify(newSecrets()));
} else if (cmd === "smtp") {
  if (!/^[a-z]{2}-[a-z]+-\d$/.test(arg || "")) { console.error("give the region, e.g. us-west-2"); process.exit(2); }
  let input = "";
  process.stdin.on("data", (d) => (input += d)).on("end", () => process.stdout.write(smtpPassword(input.trim(), arg)));
} else if (cmd) {
  console.error("usage: keys.mjs new | smtp <region>");
  process.exit(2);
}
