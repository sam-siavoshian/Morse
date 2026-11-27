// The sign-in check: Supabase access tokens, by the project's JWT secret or
// by its public keys (JWKS).
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createVerifier } from "../src/jwt.js";
import { hsToken, signWith, SECRET, USER } from "./helpers.js";

const now = () => Date.now();

test("secret: a good token gives the user; bad ones are refused in plain words", async () => {
  const verify = createVerifier({ secret: SECRET, issuer: "https://p.supabase.co/auth/v1", now });
  const iss = "https://p.supabase.co/auth/v1";
  const ok = await verify(hsToken({ iss, email: "a@b.co" }));
  assert.equal(ok.userId, USER);
  assert.equal(ok.email, "a@b.co");

  const bad = [
    hsToken({ iss }, { secret: "another-secret" }),                        // signed by someone else
    hsToken({ iss, exp: Math.floor(Date.now() / 1000) - 120 }),             // expired
    hsToken({ iss, nbf: Math.floor(Date.now() / 1000) + 600 }),             // not yet
    hsToken({ iss, aud: "other" }),
    hsToken({ iss: "https://evil.example/auth/v1" }),
    hsToken({ iss, role: "anon" }),                                         // the anon key is a JWT too
    hsToken({ iss, role: "service_role" }),
    hsToken({ iss, sub: "not-a-uuid" }),
    hsToken({ iss }).split(".").slice(0, 2).join(".") + ".",                // no signature
    "not a token",
    "",
  ];
  for (const t of bad) await assert.rejects(verify(t), (e) => e.status === 401 && /Sign in/.test(e.message), t.slice(0, 40));

  // alg "none" is never taken.
  const none = `${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.${hsToken({ iss }).split(".")[1]}.`;
  await assert.rejects(verify(none), /Sign in/);
  // A token within the 30 s leeway still counts.
  assert.ok(await verify(hsToken({ iss, exp: Math.floor(Date.now() / 1000) - 10 })));
});

test("JWKS: ES256 and RS256 keys, fetched once and cached; a new key id fetches again", async () => {
  const ec = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const rsa = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const ec2 = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  let keys = [{ ...ec.publicKey.export({ format: "jwk" }), kid: "k1", alg: "ES256" }, { ...rsa.publicKey.export({ format: "jwk" }), kid: "k2", alg: "RS256" }];
  let fetches = 0;
  let t = Date.now();
  const f = async (url) => { fetches++; assert.equal(url, "https://p.supabase.co/auth/v1/.well-known/jwks.json"); return { ok: true, json: async () => ({ keys }) }; };
  const verify = createVerifier({ jwksUrl: "https://p.supabase.co/auth/v1/.well-known/jwks.json", fetch: f, now: () => t });

  assert.equal((await verify(signWith(ec.privateKey, "ES256", "k1"))).userId, USER);
  assert.equal((await verify(signWith(rsa.privateKey, "RS256", "k2"))).userId, USER);
  assert.equal(fetches, 1);
  // Signed by a key that isn't the project's.
  await assert.rejects(verify(signWith(ec2.privateKey, "ES256", "k1")), /Sign in/);
  // A rotated key: an unknown kid fetches the keys again (at most once a minute).
  keys = [...keys, { ...ec2.publicKey.export({ format: "jwk" }), kid: "k3", alg: "ES256" }];
  t += 61_000;
  assert.ok(await verify(signWith(ec2.privateKey, "ES256", "k3")));
  assert.equal(fetches, 2);
  await assert.rejects(verify(signWith(ec2.privateKey, "ES256", "k9")), /Sign in/);
  await assert.rejects(verify(signWith(ec2.privateKey, "ES256", "k9")), /Sign in/);
  assert.equal(fetches, 2);                 // the misses within a minute don't hammer Supabase
  // An HS256 token is refused when only JWKS is set (no secret to forge with).
  await assert.rejects(verify(hsToken()), /Sign in/);
});

test("JWKS: Supabase can't be reached, so nobody gets in", async () => {
  const verify = createVerifier({ jwksUrl: "https://p.supabase.co/jwks", fetch: async () => { throw new Error("offline"); } });
  const ec = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  await assert.rejects(verify(signWith(ec.privateKey, "ES256", "k1")), /Sign in/);
  assert.throws(() => createVerifier({}), /JWT secret or a JWKS URL/);
});
