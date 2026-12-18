import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { isProtectedTarget, injectIntoHtml } from "../../src/adapters/network/proxy.js";
import { attach as attachNetwork } from "../../src/adapters/network/index.js";
import { ensureLocalCa, trustCaCommand } from "../../src/adapters/network/ca.js";
import { buildSslTapScript, buildMacTlsUnpinScript } from "../../src/adapters/native/tls.js";
import { validatePart, adapterForPart } from "../../src/mods/schema.js";

test("Phase 3: protected banking/payment/password hosts are never intercepted", () => {
  assert.equal(isProtectedTarget("checkout.stripe.com", "https://checkout.stripe.com/pay"), true);
  assert.equal(isProtectedTarget("my.1password.com", "https://my.1password.com/vault"), true);
  assert.equal(isProtectedTarget("example.com", "https://example.com/login"), true);
  assert.equal(isProtectedTarget("news.ycombinator.com", "https://news.ycombinator.com/"), false);
  assert.equal(adapterForPart({ kind: "network", urlPattern: "*example.com*", css: "body{}" }), "network");
  assert.equal(validatePart({ kind: "network", urlPattern: "*example.com*", css: "body{}" }).ok, true);
});

test("Phase 3: network proxy injects CSS/JS into HTML (Safari-compatible) and reverts cleanly", async () => {
  // Start a local origin server serving an HTML page and an API endpoint
  const origin = http.createServer((req, res) => {
    if (req.url === "/page") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<html><head><title>App</title></head><body><h1>Hello</h1></body></html>");
    } else if (req.url === "/checkout") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<html><head></head><body>Checkout</body></html>");
    } else {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ live: true }));
    }
  });
  await new Promise((r) => origin.listen(0, "127.0.0.1", r));
  const originPort = origin.address().port;
  const netSess = await attachNetwork();
  try {
    const applied = await netSess.apply({
      kind: "network",
      urlPattern: `*127.0.0.1:${originPort}/*`,
      css: "body { background: #111; }",
      js: "window.__morseInjected = true;",
    });

    // Send an HTTP proxy request to netSess.proxyPort for origin/page
    const proxied = (reqPath) => new Promise((resolve, reject) => {
      // The proxy takes only Morse's own clients: its password is in proxyUrl.
      const u = new URL(netSess.proxyUrl);
      const auth = "Basic " + Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString("base64");
      const r = http.request({ host: "127.0.0.1", port: netSess.proxyPort, path: `http://127.0.0.1:${originPort}${reqPath}`, method: "GET", headers: { "proxy-authorization": auth } }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
      });
      r.on("error", reject);
      r.end();
    });

    const htmlRes = await proxied("/page");
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.body, /data-morse-net=/);
    assert.match(htmlRes.body, /__morseInjected/);

    // Protected path /checkout MUST NOT be rewritten
    const safeRes = await proxied("/checkout");
    assert.equal(safeRes.status, 200);
    assert.ok(!safeRes.body.includes("__morseInjected"), "protected checkout page must pass through untouched");

    // Revert removes injection
    await netSess.revert(applied.handle);
    const afterRevert = await proxied("/page");
    assert.ok(!afterRevert.body.includes("__morseInjected"));
  } finally {
    await netSess.detach();
    origin.closeAllConnections?.();
    await new Promise((r) => origin.close(r));
  }
});

test("Phase 3: local CA generation (0600 key) and Frida TLS hook scripts parse cleanly", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morse-p3-ca-"));
  try {
    const ca = await ensureLocalCa({ dir });
    assert.match(ca.cert, /BEGIN CERTIFICATE/);
    assert.match(ca.key, /BEGIN PRIVATE KEY/);
    const st = await fs.stat(ca.keyPath);
    assert.equal(st.mode & 0o777, 0o600);
    assert.equal(trustCaCommand(ca.certPath, "darwin").command, "security");
    assert.equal(trustCaCommand(ca.certPath, "win32").command, "certutil");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
  assert.doesNotThrow(() => new Function(buildSslTapScript()));
  assert.doesNotThrow(() => new Function(buildMacTlsUnpinScript()));
  assert.match(injectIntoHtml("<html><head></head><body></body></html>", { css: "a{}" }), /<style/);
});
