// A throwaway minisign key, made fresh for each test that needs one, and
// signatures in the exact text Tauri's signer writes (base64 of the minisign
// files). Never a real key: nothing here touches the disk.
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";

const b64 = (s) => Buffer.from(s, "utf8").toString("base64");

export function testKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const keyId = randomBytes(8);
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(12);
  const pubkey = b64(`untrusted comment: minisign public key: ${Buffer.from(keyId).reverse().toString("hex").toUpperCase()}\n${Buffer.concat([Buffer.from("Ed"), keyId, raw]).toString("base64")}\n`);
  // signature(bytes, { version, prehashed }): the .sig file's content.
  const signature = (bytes, { version = null, prehashed = true, comment = null } = {}) => {
    const message = prehashed ? createHash("blake2b512").update(bytes).digest() : bytes;
    const sig = sign(null, message, privateKey);
    const trusted = comment ?? `timestamp:${Math.floor(Date.now() / 1000)}\tfile:test${version ? `\tversion:${version}` : ""}`;
    const global = sign(null, Buffer.concat([sig, Buffer.from(trusted, "utf8")]), privateKey);
    return b64(`untrusted comment: signature from tauri secret key\n${Buffer.concat([Buffer.from(prehashed ? "ED" : "Ed"), keyId, sig]).toString("base64")}\ntrusted comment: ${trusted}\n${global.toString("base64")}\n`);
  };
  return { pubkey, signature };
}
