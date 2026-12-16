// Where the vault's master key lives: the system's own keychain when there is
// one, so the key file on disk is useless without it.
//
//   macOS    the login Keychain, through /usr/bin/security. The key goes in on
//            stdin (security -i), never on a command line another program
//            could read.
//   Linux    the Secret Service (GNOME Keyring, KWallet) through secret-tool,
//            the key on stdin.
//   Windows  DPAPI: the key is sealed to the person's Windows sign-in and the
//            sealed bytes are kept in ~/.morse/keys.key.dpapi.
//   else     a file only this account can read (~/.morse/keys.key, 0600).
//
// createKeychain(opts) → { kind, available(), read(), write(key) }
//   kind       "keychain" | "file": what keeps the key
//   read()     → Buffer | null (null: nothing stored yet). Throws when the
//              keychain is there but won't answer (locked, refused): the
//              caller must not make a new key then, or saved keys are lost.
//   write(key) stores the 32-byte key and reads it back to be sure.

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { promises as fs, existsSync } from "node:fs";
import path from "node:path";

const SERVICE = "Morse keys";
const LINUX_SERVICE = "morse-keys";
const TIMEOUT_MS = 15000;

/** Run a program with `input` on stdin: { code, stdout, stderr }. Never through a shell. */
export function run(cmd, args, { input = "", env } = {}) {
  return new Promise((resolve) => {
    let p;
    try { p = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, ...(env && { env }) }); }
    catch (e) { resolve({ code: -1, stdout: "", stderr: String(e?.message || e) }); return; }
    let stdout = "", stderr = "";
    const timer = setTimeout(() => p.kill("SIGKILL"), TIMEOUT_MS);
    p.stdout.on("data", (d) => { stdout = (stdout + d).slice(-65536); });
    p.stderr.on("data", (d) => { stderr = (stderr + d).slice(-4096); });
    p.on("error", (e) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: String(e?.message || e) }); });
    p.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? -1, stdout, stderr }); });
    p.stdin.on("error", () => {});
    p.stdin.end(input);
  });
}

const fromHex = (s) => {
  const t = String(s || "").trim();
  return /^[0-9a-f]{64}$/i.test(t) ? Buffer.from(t, "hex") : null;
};

export function createKeychain({ home, platform = process.platform, env = process.env, run: runCmd = run } = {}) {
  if (!home) throw new Error("createKeychain needs the Morse folder");
  // One item per Morse folder, so a test folder never touches the real key.
  const account = `morse-${crypto.createHash("sha256").update(path.resolve(home)).digest("hex").slice(0, 16)}`;
  const fileKey = path.join(home, "keys.key");
  const dpapiFile = path.join(home, "keys.key.dpapi");

  const fileStore = {
    kind: "file",
    async available() { return true; },
    async read() {
      try { return fromHex(await fs.readFile(fileKey, "utf8")); } catch (e) { if (e.code === "ENOENT") return null; throw e; }
    },
    async write(key) {
      await fs.mkdir(home, { recursive: true, mode: 0o700 });
      const tmp = `${fileKey}.${process.pid}.tmp`;
      await fs.writeFile(tmp, key.toString("hex"), { mode: 0o600 });
      await fs.rename(tmp, fileKey);
      await fs.chmod(fileKey, 0o600).catch(() => {});
    },
  };

  if (platform === "darwin") {
    const security = "/usr/bin/security";
    return {
      kind: "keychain",
      async available() { return existsSync(security) && (await runCmd(security, ["default-keychain"])).code === 0; },
      async read() {
        const r = await runCmd(security, ["find-generic-password", "-s", SERVICE, "-a", account, "-w"]);
        if (r.code === 0) return fromHex(r.stdout);
        if (r.code === 44 || /could not be found/i.test(r.stderr)) return null; // errSecItemNotFound
        throw new Error(`The Keychain didn't give Morse its key (${r.stderr.trim() || `exit ${r.code}`}).`);
      },
      async write(key) {
        // `security -i` reads the command from stdin, so the key never shows in a process list.
        const r = await runCmd(security, ["-i"], { input: `add-generic-password -U -s "${SERVICE}" -a ${account} -w ${key.toString("hex")}\n` });
        if (r.code !== 0) throw new Error(`The Keychain didn't keep Morse's key (${r.stderr.trim() || `exit ${r.code}`}).`);
      },
    };
  }

  if (platform === "linux") {
    const args = ["service", LINUX_SERVICE, "account", account];
    return {
      kind: "keychain",
      async available() {
        if (!env.DBUS_SESSION_BUS_ADDRESS) return false;
        const r = await runCmd("secret-tool", ["lookup", ...args]);
        return r.code !== -1 && !/not provided by any|Cannot autolaunch|org\.freedesktop\.secrets/i.test(r.stderr);
      },
      async read() {
        const r = await runCmd("secret-tool", ["lookup", ...args]);
        if (r.code === 0) return fromHex(r.stdout);
        if (r.code === 1 && !r.stderr.trim()) return null;
        throw new Error(`The keyring didn't give Morse its key (${r.stderr.trim() || `exit ${r.code}`}).`);
      },
      async write(key) {
        const r = await runCmd("secret-tool", ["store", `--label=${SERVICE}`, ...args], { input: key.toString("hex") });
        if (r.code !== 0) throw new Error(`The keyring didn't keep Morse's key (${r.stderr.trim() || `exit ${r.code}`}).`);
      },
    };
  }

  if (platform === "win32") {
    const ps = ["-NoProfile", "-NonInteractive", "-Command"];
    const seal = (op) => "Add-Type -AssemblyName System.Security; $in = [Console]::In.ReadToEnd().Trim(); " +
      (op === "protect"
        ? "$out = [Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::ASCII.GetBytes($in), $null, 'CurrentUser'); [Convert]::ToBase64String($out)"
        : "$out = [Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($in), $null, 'CurrentUser'); [Text.Encoding]::ASCII.GetString($out)");
    return {
      kind: "keychain",
      async available() { return (await runCmd("powershell.exe", [...ps, "exit 0"])).code === 0; },
      async read() {
        let sealed;
        try { sealed = (await fs.readFile(dpapiFile, "utf8")).trim(); } catch (e) { if (e.code === "ENOENT") return null; throw e; }
        const r = await runCmd("powershell.exe", [...ps, seal("unprotect")], { input: sealed });
        if (r.code !== 0) throw new Error(`Windows didn't unseal Morse's key (${r.stderr.trim() || `exit ${r.code}`}).`);
        return fromHex(r.stdout);
      },
      async write(key) {
        const r = await runCmd("powershell.exe", [...ps, seal("protect")], { input: key.toString("hex") });
        const sealed = r.stdout.trim();
        if (r.code !== 0 || !sealed) throw new Error(`Windows didn't seal Morse's key (${r.stderr.trim() || `exit ${r.code}`}).`);
        await fs.mkdir(home, { recursive: true, mode: 0o700 });
        const tmp = `${dpapiFile}.${process.pid}.tmp`;
        await fs.writeFile(tmp, sealed, { mode: 0o600 });
        await fs.rename(tmp, dpapiFile);
      },
    };
  }

  return fileStore;
}

/** The store to use for a new vault: the keychain when it answers, else the file. */
export async function pickStore(opts) {
  const kc = createKeychain(opts);
  if (kc.kind === "keychain" && (await kc.available().catch(() => false))) return kc;
  return createKeychain({ ...opts, platform: "none" });
}

/** The store a vault says it was made with. */
export function storeFor(kind, opts) {
  return kind === "keychain" ? createKeychain(opts) : createKeychain({ ...opts, platform: "none" });
}
