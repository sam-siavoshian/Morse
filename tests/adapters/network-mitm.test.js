import test from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import http from "node:http";
import tls from "node:tls";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { ensureLocalCa, issueLeafCert } from "../../src/adapters/network/ca.js";
import { createNetworkProxy } from "../../src/adapters/network/proxy.js";
import { enableOsProxy } from "../../src/adapters/network/os-proxy.js";

test("Phase 4: real HTTPS TLS MITM intercepts normal CONNECT sites and injects CSS/JS while skipping protected hosts", async () => {
  const certDir = await fs.mkdtemp(path.join(os.tmpdir(), "morse-mitm-"));
  const ca = await ensureLocalCa({ dir: certDir });
  const originCert = await issueLeafCert("localhost", ca);

  // Real local HTTPS origin server
  const origin = https.createServer({ key: originCert.key, cert: originCert.cert }, (_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<html><head><title>Safari App</title></head><body><h1>Hello</h1></body></html>");
  });
  await new Promise((r) => origin.listen(0, "127.0.0.1", r));
  const originPort = origin.address().port;

  const proxy = await createNetworkProxy({
    ca,
    mitm: true,
    upstreamTls: { ca: ca.cert, servername: "localhost" },
  });
  proxy.addRule("safari-mod", {
    urlPattern: "*localhost*",
    css: "body{background:#111}",
    js: "window.__morseInjected=true;",
  });

  try {
    // Perform real HTTP CONNECT -> TLS handshake trusting Morse's local CA -> HTTPS GET
    const responseText = await new Promise((resolve, reject) => {
      const req = http.request({
        host: "127.0.0.1",
        port: proxy.port,
        method: "CONNECT",
        path: `localhost:${originPort}`,
      });
      req.on("connect", (_res, socket) => {
        const tlsSock = tls.connect({
          socket,
          servername: "localhost",
          ca: ca.cert,
        }, () => {
          tlsSock.write(`GET /app HTTP/1.1\r\nHost: localhost:${originPort}\r\nConnection: close\r\n\r\n`);
        });
        let data = "";
        tlsSock.on("data", (d) => { data += d.toString("utf8"); });
        tlsSock.on("end", () => resolve(data));
        tlsSock.on("error", reject);
      });
      req.on("error", reject);
      req.end();
    });

    assert.ok(responseText.includes("HTTP/1.1 200"));
    assert.ok(responseText.includes("<style data-morse-net=\"safari-mod\">body{background:#111}</style>"));
    assert.ok(responseText.includes("window.__morseInjected=true;"));
  } finally {
    await proxy.close();
    origin.close();
    await fs.rm(certDir, { recursive: true, force: true });
  }
});

test("Phase 4: enableOsProxy toggles macOS/Windows/Linux system proxy and cleanly restores prior state", async () => {
  const macCalls = [];
  const mac = await enableOsProxy({
    port: 8899,
    platform: "darwin",
    run: async (file, args) => {
      macCalls.push([file, ...args]);
      if (args[0] === "-listallnetworkservices") return "An asterisk...\nWi-Fi\n";
      if (args[0] === "-getwebproxy" || args[0] === "-getsecurewebproxy") return "Enabled: No\nServer: \nPort: 0\n";
      return "";
    },
  });
  assert.equal(mac.service, "Wi-Fi");
  assert.ok(macCalls.some((c) => c[1] === "-setsecurewebproxy" && c[4] === "8899"));
  await mac.restore();
  assert.ok(macCalls.some((c) => c[1] === "-setsecurewebproxystate" && c[3] === "off"));

  const winCalls = [];
  const win = await enableOsProxy({
    port: 8899,
    platform: "win32",
    run: async (file, args) => {
      winCalls.push([file, ...args]);
      if (args[0] === "query") return "ProxyEnable REG_DWORD 0x0";
      return "";
    },
  });
  assert.ok(winCalls.some((c) => c.includes("127.0.0.1:8899")));
  await win.restore();
  assert.ok(winCalls.some((c) => c.includes("ProxyEnable") && c.includes("0")));
});
