// Per-machine local Root CA & per-host leaf certificate helper for Morse's
// opt-in universal network substrate. Private keys stay strictly on this
// computer at mode 0600 inside ~/.morse/certs/ and are never sent anywhere.

import path from "node:path";
import { promises as fs } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { paths } from "../../shared/paths.js";

const execFileAsync = promisify(execFile);

export function defaultCertDir() {
  return path.join(paths.home, "certs");
}

/** OS-specific command to trust the local Morse Root CA (only run after explicit user approval). */
export function trustCaCommand(certPath, platform = process.platform) {
  const p = path.resolve(String(certPath));
  if (platform === "darwin") {
    return {
      command: "security",
      args: ["add-trusted-cert", "-d", "-r", "trustRoot", "-k", path.join(process.env.HOME || "", "Library/Keychains/login.keychain-db"), p],
    };
  }
  if (platform === "win32") {
    return { command: "certutil", args: ["-user", "-addstore", "Root", p] };
  }
  return { command: "update-ca-trust", args: ["extract"] };
}

/** Generate (or reuse) a local RSA Root CA in certDir with 0600 key permissions. */
export async function ensureLocalCa({ dir = defaultCertDir(), run = execFileAsync } = {}) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const keyPath = path.join(dir, "morse-ca.key.pem");
  const certPath = path.join(dir, "morse-ca.crt.pem");
  const exists = await Promise.all([
    fs.access(keyPath).then(() => true, () => false),
    fs.access(certPath).then(() => true, () => false),
  ]);
  if (!exists[0] || !exists[1]) {
    await run("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes",
      "-keyout", keyPath, "-out", certPath,
      "-days", "825", "-subj", "/CN=Morse Local CA/O=Morse",
    ]);
    await fs.chmod(keyPath, 0o600).catch(() => {});
  }
  return {
    dir,
    keyPath,
    certPath,
    key: await fs.readFile(keyPath, "utf8"),
    cert: await fs.readFile(certPath, "utf8"),
  };
}

/** Issue a short-lived leaf TLS cert for `hostname` signed by the local Morse Root CA. */
export async function issueLeafCert(hostname, ca, { run = execFileAsync } = {}) {
  const safeHost = String(hostname || "").replace(/[^A-Za-z0-9.-]/g, "");
  if (!safeHost) throw new Error("invalid hostname for leaf certificate");
  const dir = path.join(ca.dir, "leaves");
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const keyPath = path.join(dir, `${safeHost}.key.pem`);
  const csrPath = path.join(dir, `${safeHost}.csr.pem`);
  const certPath = path.join(dir, `${safeHost}.crt.pem`);
  const extPath = path.join(dir, `${safeHost}.ext`);
  await fs.writeFile(extPath, `subjectAltName=DNS:${safeHost}\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n`, "utf8");
  await run("openssl", ["req", "-newkey", "rsa:2048", "-nodes", "-keyout", keyPath, "-out", csrPath, "-subj", `/CN=${safeHost}`]);
  await run("openssl", ["x509", "-req", "-in", csrPath, "-CA", ca.certPath, "-CAkey", ca.keyPath, "-CAcreateserial", "-out", certPath, "-days", "90", "-extfile", extPath]);
  await fs.chmod(keyPath, 0o600).catch(() => {});
  await fs.rm(csrPath, { force: true }).catch(() => {});
  await fs.rm(extPath, { force: true }).catch(() => {});
  return {
    hostname: safeHost,
    key: await fs.readFile(keyPath, "utf8"),
    cert: await fs.readFile(certPath, "utf8"),
  };
}

export default { defaultCertDir, trustCaCommand, ensureLocalCa, issueLeafCert };
