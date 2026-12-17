// infra/aws: Morse's backend on its own AWS account. These pin the parts that
// must agree across files: the keys the box signs with, the token shape the
// cloud server accepts, the client-IP header, which functions are reachable,
// and what the bundle carries.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { newSecrets, signJwt, smtpPassword } from "../../infra/aws/keys.mjs";
import { createVerifier } from "../../cloud/src/jwt.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel) => fs.readFile(path.join(root, rel), "utf8");
const claims = (jwt) => JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString());

test("keys: four fresh secrets, and the anon and service keys are HS256 JWTs signed with the JWT secret", () => {
  const now = 1_800_000_000;
  const a = newSecrets(now), b = newSecrets(now);
  assert.deepEqual(Object.keys(a).sort(), ["anon-key", "jwt-secret", "postgres-password", "service-role-key"]);
  for (const k of Object.keys(a)) assert.notEqual(a[k], b[k], `${k} is new each time`);
  assert.match(a["postgres-password"], /^[0-9a-f]{64}$/, "no character a URL or .env would mangle");
  assert.match(a["jwt-secret"], /^[0-9a-f]{96}$/);
  for (const [key, role] of [["anon-key", "anon"], ["service-role-key", "service_role"]]) {
    const [h, p, s] = a[key].split(".");
    assert.deepEqual(JSON.parse(Buffer.from(h, "base64url")), { alg: "HS256", typ: "JWT" });
    assert.equal(createHmac("sha256", a["jwt-secret"]).update(`${h}.${p}`).digest("base64url"), s, `${key} is signed with the JWT secret`);
    assert.deepEqual(claims(a[key]), { role, iss: "supabase", iat: now, exp: now + 10 * 365 * 24 * 3600 });
  }
});

test("keys: the SES SMTP password follows AWS's derivation (version 4, 32-byte signature, per region)", () => {
  const secret = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
  const p = smtpPassword(secret, "us-west-2");
  const raw = Buffer.from(p, "base64");
  assert.equal(raw.length, 33);
  assert.equal(raw[0], 0x04);
  // Independent of keys.mjs: the documented chain, written out.
  let k = createHmac("sha256", `AWS4${secret}`).update("11111111").digest();
  for (const m of ["us-west-2", "ses", "aws4_request", "SendRawEmail"]) k = createHmac("sha256", k).update(m).digest();
  assert.deepEqual(raw.subarray(1), k);
  assert.equal(smtpPassword(secret, "us-west-2"), p, "the same key gives the same password");
  assert.notEqual(smtpPassword(secret, "us-east-1"), p, "the region is part of it");
});

test("keys: the command line refuses a bad region and unknown commands", () => {
  const run = (args, input = "") => {
    try { execFileSync(process.execPath, [path.join(root, "infra/aws/keys.mjs"), ...args], { input, stdio: "pipe" }); return 0; }
    catch (e) { return e.status; }
  };
  assert.equal(run(["smtp", "us-west-2; rm -rf /"], "x"), 2);
  assert.equal(run(["smtp"], "x"), 2);
  assert.equal(run(["nope"]), 2);
  assert.equal(run(["smtp", "us-west-2"], "secret"), 0);
});

test("a session token shaped like the box's GoTrue issues passes the cloud server's check (iss = <url>/auth/v1)", async () => {
  const compose = await read("infra/aws/box/compose.yml");
  assert.match(compose, /GOTRUE_JWT_ISSUER: \$\{PUBLIC_URL\}\/auth\/v1/);
  assert.match(compose, /GOTRUE_JWT_AUD: authenticated/);
  const { "jwt-secret": secret } = newSecrets();
  const url = "https://d111111abcdef8.cloudfront.net";
  const t = Math.floor(Date.now() / 1000);
  const token = signJwt({ sub: "0b6a6f8e-4c47-4a4c-9a8f-8d3c4f5b2a11", aud: "authenticated", role: "authenticated", iss: `${url}/auth/v1`, iat: t, exp: t + 3600 }, secret);
  const verify = createVerifier({ secret, issuer: `${url}/auth/v1` });
  assert.equal((await verify(token)).userId, "0b6a6f8e-4c47-4a4c-9a8f-8d3c4f5b2a11");
  const other = signJwt({ sub: "0b6a6f8e-4c47-4a4c-9a8f-8d3c4f5b2a11", aud: "authenticated", role: "authenticated", iss: "https://elsewhere/auth/v1", iat: t, exp: t + 3600 }, secret);
  await assert.rejects(verify(other), "another issuer is refused");
  await assert.rejects(verify(newSecrets()["anon-key"]), "the anon key is no sign-in");
});

test("per-IP limits key on the address CloudFront saw, which only CloudFront sets", async () => {
  const [compose, stack, caddy] = await Promise.all([read("infra/aws/box/compose.yml"), read("infra/aws/backend.yaml"), read("infra/aws/box/Caddyfile")]);
  assert.match(compose, /GOTRUE_RATE_LIMIT_HEADER: X-Morse-Client-IP/);
  // The viewer-request function overwrites the header with the viewer's own IP.
  assert.match(stack, /r\.headers\['x-morse-client-ip'\] = \{ value: event\.viewer\.ip \}/);
  assert.match(stack, /EventType: viewer-request/);
  // Only CloudFront reaches the box: no public address, ingress from its prefix list only.
  assert.match(stack, /SubnetId: !Ref PrivateSubnet/);
  assert.match(stack, /SourcePrefixListId: !Ref CloudFrontPrefixList/);
  assert.doesNotMatch(stack, /CidrIp: 0\.0\.0\.0\/0\s*\n\s*Description: CloudFront/);
  const caddyCode = caddy.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
  assert.doesNotMatch(caddyCode, /x-morse-client-ip/i, "the box never makes up the header itself");
});

test("the router: only Morse's three functions are reachable, and the two for signed-in people check the person", async () => {
  const caddy = await read("infra/aws/box/Caddyfile");
  const m = caddy.match(/path_regexp \^\/functions\/v1\/\(([^)]+)\)/);
  assert.ok(m, "the functions route is a whitelist");
  assert.deepEqual(m[1].split("|").sort(), ["billing-portal", "create-checkout", "stripe-webhook"]);
  const route = new RegExp(caddy.match(/path_regexp (\S+)/)[1]);
  for (const ok of ["/functions/v1/create-checkout", "/functions/v1/stripe-webhook", "/functions/v1/billing-portal/x"]) assert.ok(route.test(ok), ok);
  for (const no of ["/functions/v1/_shared/stripe.ts", "/functions/v1/main", "/functions/v1/create-checkoutx", "/functions/v1/../main"]) assert.ok(!route.test(no), no);
  // The router's own JWT check is off (stripe-webhook has none), so the others must check.
  assert.match(await read("infra/aws/box/compose.yml"), /VERIFY_JWT: "false"/);
  for (const fn of ["create-checkout", "billing-portal"]) {
    assert.match(await read(`supabase/functions/${fn}/index.ts`), /const user = await userOf\(req\);\s*\n\s*if \(!user\) return json\(\{ error: "Sign in first\." \}, 401\);/, `${fn} checks who's asking`);
  }
  assert.match(await read("supabase/functions/stripe-webhook/index.ts"), /constructEventAsync|constructEvent\(/, "the webhook checks Stripe's signature");
});

test("bundle.sh: the box's folder has its files, every migration and every function, and nothing else of the repo", async (t) => {
  const out = await fs.mkdtemp(path.join(os.tmpdir(), "morse-bundle-"));
  t.after(() => fs.rm(out, { recursive: true, force: true }));
  execFileSync("sh", [path.join(root, "infra/aws/bundle.sh"), path.join(out, "box")], { stdio: "pipe" });
  const box = path.join(out, "box");
  const ls = async (rel) => (await fs.readdir(path.join(box, rel))).sort();
  assert.deepEqual(await ls("migrations"), (await fs.readdir(path.join(root, "supabase/migrations"))).filter((f) => f.endsWith(".sql")).sort());
  assert.deepEqual(await ls("functions"), ["_shared", "billing-portal", "create-checkout", "main", "stripe-webhook"]);
  for (const f of ["compose.yml", "Caddyfile", "bootstrap.sh", "migrate.sh", "backup.sh", "templates/code.html", "db/roles.sql", "db/jwt.sql"]) {
    await fs.access(path.join(box, f));
  }
  for (const f of ["bootstrap.sh", "migrate.sh", "backup.sh"]) assert.ok((await fs.stat(path.join(box, f))).mode & 0o100, `${f} is executable`);
  await assert.rejects(fs.access(path.join(box, ".env")), "no secrets in the bundle");
  assert.throws(() => execFileSync("sh", [path.join(root, "infra/aws/bundle.sh"), box], { stdio: "pipe" }), "won't write into a folder that has files");
});

test("the sign-in email shows the code, and both templates GoTrue sends use it", async () => {
  assert.match(await read("infra/aws/box/templates/code.html"), /\{\{ \.Token \}\}/);
  const compose = await read("infra/aws/box/compose.yml");
  assert.match(compose, /GOTRUE_MAILER_TEMPLATES_MAGIC_LINK: http:\/\/gateway:8080\/code\.html/);
  assert.match(compose, /GOTRUE_MAILER_TEMPLATES_CONFIRMATION: http:\/\/gateway:8080\/code\.html/);
  assert.match(compose, /GOTRUE_MAILER_OTP_LENGTH: 6/);
  assert.doesNotMatch(compose, /"8080:8080"|- 8080/, "the template port isn't published");
});

test("the box's scripts parse", () => {
  for (const f of ["infra/aws/deploy.sh", "infra/aws/box/bootstrap.sh", "infra/aws/box/migrate.sh", "infra/aws/box/backup.sh"]) {
    execFileSync("bash", ["-n", path.join(root, f)], { stdio: "pipe" });
  }
  execFileSync("sh", ["-n", path.join(root, "infra/aws/bundle.sh")], { stdio: "pipe" });
});
