// Pure C-ABI Native TLS Unpinning & Cleartext Buffer Hooks (Frida).
//
// For attachable native apps (Swift/ObjC/C++/Rust/Go/Electron/Unity) that pin
// TLS certificates or bypass OS proxies, these Frida script generators hook
// OpenSSL/BoringSSL (`SSL_read` / `SSL_write`) and macOS Security.framework
// (`SecTrustEvaluateWithError`) purely via Module exports + Interceptor.

/** Generate Frida script observing cleartext OpenSSL/BoringSSL traffic. */
export function buildSslTapScript({ maxBytes = 4096 } = {}) {
  const cap = Math.max(256, Math.min(65536, Number(maxBytes) || 4096));
  return `
(function () {
  var hooks = [];
  var sslWrite = Module.findGlobalExportByName("SSL_write");
  var sslRead = Module.findGlobalExportByName("SSL_read");
  if (sslWrite) {
    hooks.push(Interceptor.attach(sslWrite, {
      onEnter: function (args) {
        var len = args[2].toInt32();
        if (len > 0 && !args[1].isNull()) {
          var n = Math.min(len, ${cap});
          try { send({ kind: "tap", data: { dir: "out", len: len, preview: args[1].readUtf8String(n) } }); } catch (_) {}
        }
      }
    }));
  }
  if (sslRead) {
    hooks.push(Interceptor.attach(sslRead, {
      onEnter: function (args) { this.buf = args[1]; },
      onLeave: function (rv) {
        var len = rv.toInt32();
        if (len > 0 && this.buf && !this.buf.isNull()) {
          var n = Math.min(len, ${cap});
          try { send({ kind: "tap", data: { dir: "in", len: len, preview: this.buf.readUtf8String(n) } }); } catch (_) {}
        }
      }
    }));
  }
  return function () { for (var i = 0; i < hooks.length; i++) hooks[i].detach(); };
})();
`;
}

/** Generate Frida script to bypass macOS SecTrustEvaluateWithError certificate pinning (for local CA). */
export function buildMacTlsUnpinScript() {
  return `
(function () {
  var fn = Module.findGlobalExportByName("SecTrustEvaluateWithError");
  if (!fn) throw new Error("SecTrustEvaluateWithError not found");
  var h = Interceptor.attach(fn, {
    onEnter: function (args) { this.errPtr = args[1]; },
    onLeave: function (rv) {
      if (this.errPtr && !this.errPtr.isNull()) this.errPtr.writePointer(ptr(0));
      rv.replace(ptr(1));
    }
  });
  return function () { h.detach(); };
})();
`;
}

export default { buildSslTapScript, buildMacTlsUnpinScript };
