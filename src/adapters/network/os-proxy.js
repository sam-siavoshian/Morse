// Reversible OS Proxy Configuration Helper for Morse's Opt-In Network Substrate.
//
// Captures the user's prior OS proxy state before enabling 127.0.0.1:<port> and
// guarantees restoration on revert(), detach(), or daemon exit.

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function parseMacProxyState(output) {
  const s = String(output || "");
  const enabled = /Enabled:\s*Yes/i.test(s);
  const server = (/Server:\s*(.+)/i.exec(s)?.[1] || "").trim();
  const port = (/Port:\s*(\d+)/i.exec(s)?.[1] || "").trim();
  return { enabled, server, port };
}

export async function enableOsProxy({
  host = "127.0.0.1",
  port,
  platform = process.platform,
  service = null,
  run = (file, args) => execFileAsync(file, args, { encoding: "utf8", timeout: 10_000 }).then((r) => r.stdout),
} = {}) {
  if (!port) throw new Error("enableOsProxy requires a local proxy port");

  if (platform === "darwin") {
    let svc = service;
    if (!svc) {
      const list = String(await run("networksetup", ["-listallnetworkservices"]).catch(() => ""));
      const services = list.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("*") && !/^An asterisk/i.test(l));
      svc = services.find((s) => /Wi-Fi|Ethernet|USB/i.test(s)) || services[0] || "Wi-Fi";
    }
    const prevHttp = parseMacProxyState(await run("networksetup", ["-getwebproxy", svc]).catch(() => ""));
    const prevHttps = parseMacProxyState(await run("networksetup", ["-getsecurewebproxy", svc]).catch(() => ""));

    await run("networksetup", ["-setwebproxy", svc, host, String(port)]);
    await run("networksetup", ["-setsecurewebproxy", svc, host, String(port)]);
    await run("networksetup", ["-setwebproxystate", svc, "on"]);
    await run("networksetup", ["-setsecurewebproxystate", svc, "on"]);

    let restored = false;
    const restore = async () => {
      if (restored) return;
      restored = true;
      if (prevHttp.enabled && prevHttp.server) {
        await run("networksetup", ["-setwebproxy", svc, prevHttp.server, prevHttp.port || "8080"]).catch(() => {});
        await run("networksetup", ["-setwebproxystate", svc, "on"]).catch(() => {});
      } else {
        await run("networksetup", ["-setwebproxystate", svc, "off"]).catch(() => {});
      }
      if (prevHttps.enabled && prevHttps.server) {
        await run("networksetup", ["-setsecurewebproxy", svc, prevHttps.server, prevHttps.port || "8080"]).catch(() => {});
        await run("networksetup", ["-setsecurewebproxystate", svc, "on"]).catch(() => {});
      } else {
        await run("networksetup", ["-setsecurewebproxystate", svc, "off"]).catch(() => {});
      }
    };
    return { platform, service: svc, proxy: `${host}:${port}`, restore };
  }

  if (platform === "win32") {
    const key = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
    const prevRaw = String(await run("reg", ["query", key, "/v", "ProxyEnable"]).catch(() => ""));
    const prevEnabled = /0x1\b/i.test(prevRaw);
    const prevSrvRaw = String(await run("reg", ["query", key, "/v", "ProxyServer"]).catch(() => ""));
    const prevServer = (/ProxyServer\s+REG_SZ\s+(.+)/i.exec(prevSrvRaw)?.[1] || "").trim();

    await run("reg", ["add", key, "/v", "ProxyServer", "/t", "REG_SZ", "/d", `${host}:${port}`, "/f"]);
    await run("reg", ["add", key, "/v", "ProxyEnable", "/t", "REG_DWORD", "/d", "1", "/f"]);

    let restored = false;
    const restore = async () => {
      if (restored) return;
      restored = true;
      await run("reg", ["add", key, "/v", "ProxyEnable", "/t", "REG_DWORD", "/d", prevEnabled ? "1" : "0", "/f"]).catch(() => {});
      if (prevServer) await run("reg", ["add", key, "/v", "ProxyServer", "/t", "REG_SZ", "/d", prevServer, "/f"]).catch(() => {});
    };
    return { platform, proxy: `${host}:${port}`, restore };
  }

  // Linux: gsettings (GNOME) + env variables for launched apps
  const prevMode = String(await run("gsettings", ["get", "org.gnome.system.proxy", "mode"]).catch(() => "'none'")).trim();
  await run("gsettings", ["set", "org.gnome.system.proxy.http", "host", `'${host}'`]).catch(() => {});
  await run("gsettings", ["set", "org.gnome.system.proxy.http", "port", String(port)]).catch(() => {});
  await run("gsettings", ["set", "org.gnome.system.proxy.https", "host", `'${host}'`]).catch(() => {});
  await run("gsettings", ["set", "org.gnome.system.proxy.https", "port", String(port)]).catch(() => {});
  await run("gsettings", ["set", "org.gnome.system.proxy", "mode", "'manual'"]).catch(() => {});

  let restored = false;
  const restore = async () => {
    if (restored) return;
    restored = true;
    await run("gsettings", ["set", "org.gnome.system.proxy", "mode", prevMode || "'none'"]).catch(() => {});
  };
  return {
    platform,
    proxy: `${host}:${port}`,
    env: { HTTP_PROXY: `http://${host}:${port}`, HTTPS_PROXY: `http://${host}:${port}` },
    restore,
  };
}

export default { parseMacProxyState, enableOsProxy };
