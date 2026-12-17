// System WebView script injection (WebKitGTK, WKWebView, WebView2) after a
// native Frida attach succeeds. Speaks each WebView engine's stable C/COM ABI
// directly (zero dependency on optional Frida 17 ObjC/Java JS bridges), reuses
// Morse's web kit from src/adapters/web/kit.js, and wires a `window.morse.backend`
// bridge back through NativeFridaSession's backend handler.

import { runNowSource, offSource } from "../web/kit.js";

// In-page shim injected before mod code in system WebViews so `window.morse.backend(feature)`
// works identically to Chromium/Electron pages. Requests flow through the WebView's
// registered script-message handler or a hooked prompt bridge back to Frida -> Node.
export const WEBVIEW_BACKEND_SHIM = `(function () {
  if (window.morse && typeof window.morse.backend === "function") return;
  window.morse = window.morse || {};
  var pending = new Map();
  var seq = 0;
  window.__morseBackendReply = function (rid, payload) {
    var p = pending.get(rid);
    if (!p) return;
    pending.delete(rid);
    if (payload && payload.error) p.reject(new Error(payload.error));
    else p.resolve(payload);
  };
  function sendReq(feature, path, init) {
    return new Promise(function (resolve, reject) {
      var rid = "wv_" + (++seq) + "_" + Date.now().toString(36);
      pending.set(rid, { resolve: resolve, reject: reject });
      var msg = JSON.stringify({ type: "morse:backend", rid: rid, feature: feature, path: path || "/", init: init || {} });
      try {
        if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.morseBackend) {
          window.webkit.messageHandlers.morseBackend.postMessage(msg);
          return;
        }
        if (window.chrome && window.chrome.webview && typeof window.chrome.webview.postMessage === "function") {
          window.chrome.webview.postMessage(msg);
          return;
        }
        var sync = typeof window.prompt === "function" ? window.prompt("__morse_backend__:" + msg) : null;
        if (sync != null) {
          pending.delete(rid);
          var parsed = JSON.parse(sync);
          if (parsed && parsed.error) reject(new Error(parsed.error));
          else resolve(parsed);
          return;
        }
      } catch (e) {
        pending.delete(rid);
        reject(e);
      }
    });
  }
  window.morse.backend = function (feature) {
    return {
      fetch: function (path, init) { return sendReq(feature, path, init); },
      get: function (path) { return sendReq(feature, path, { method: "GET" }); },
      post: function (path, body) {
        return sendReq(feature, path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: typeof body === "string" ? body : JSON.stringify(body),
        });
      },
    };
  };
})();`;

export function compileWebViewPayload(id, { css, js, deep } = {}) {
  return {
    id,
    runSource: `${WEBVIEW_BACKEND_SHIM}\n${runNowSource(id, { css, js, deep: !!deep })}`,
    offSource: offSource(id),
  };
}

export const WEBVIEW_AGENT_SOURCE = String.raw`
// ---- system WebView script injection (WebKitGTK, WKWebView, WebView2) -----

function __detectWebViewEngine(preferred) {
  if (preferred && preferred !== "auto") return preferred;
  if (Module.findGlobalExportByName("webkit_web_view_evaluate_javascript")
      || Module.findGlobalExportByName("webkit_web_view_run_javascript")) return "webkit2gtk";
  if (findModule("WebKit") || Module.findGlobalExportByName("WKWebView")) return "wkwebview";
  if (findModule("WebView2Loader") || findModule("EmbeddedBrowserWebView")) return "webview2";
  if (Process.platform === "darwin") return "wkwebview";
  if (Process.platform === "windows") return "webview2";
  return "webkit2gtk";
}

// Forward a JSON backend request emitted by a WebView page into Frida's host
// backend channel (src/adapters/native/backend-bridge.js) and deliver the reply
// back into the page via evalFn(replyJs).
function __forwardWebViewBackend(jsonStr, evalFn) {
  try {
    var req = JSON.parse(String(jsonStr));
    if (!req || req.type !== "morse:backend" || !req.rid) return false;
    recv("morse:backend:reply:" + req.rid, function (reply) {
      try {
        var js = "window.__morseBackendReply && window.__morseBackendReply(" + JSON.stringify(req.rid) + "," + JSON.stringify(reply.result || { error: reply.error || "failed" }) + ");";
        evalFn(js);
      } catch (e) {}
    });
    send({ type: "morse:backend", rid: req.rid, feature: req.feature, path: req.path, init: req.init || {} });
    return true;
  } catch (e) {
    return false;
  }
}

// ---- WebKitGTK (Linux): immediate live GTK widget walk + hooks ------------

function __evalWebKitGtk(viewPtr, jsSource) {
  // WebKitGTK 6.0: webkit_web_view_evaluate_javascript(view, script, length, world, source_uri, cancellable, cb, user_data)
  var eval6 = Module.findGlobalExportByName("webkit_web_view_evaluate_javascript");
  if (eval6) {
    var fn6 = new NativeFunction(eval6, "void", ["pointer", "pointer", "ssize_t", "pointer", "pointer", "pointer", "pointer", "pointer"]);
    var src6 = __str(jsSource);
    fn6(viewPtr, src6, -1, NULL, NULL, NULL, NULL, NULL);
    return true;
  }
  // WebKitGTK 4.0/4.1: webkit_web_view_run_javascript(view, script, cancellable, cb, user_data)
  var run4 = Module.findGlobalExportByName("webkit_web_view_run_javascript");
  if (run4) {
    var fn4 = new NativeFunction(run4, "void", ["pointer", "pointer", "pointer", "pointer", "pointer"]);
    var src4 = __str(jsSource);
    fn4(viewPtr, src4, NULL, NULL, NULL);
    return true;
  }
  return false;
}

function __findLiveWebKitGtkViews() {
  var found = [];
  var getType = Module.findGlobalExportByName("webkit_web_view_get_type");
  var isA = Module.findGlobalExportByName("g_type_check_instance_is_a");
  var listTop = Module.findGlobalExportByName("gtk_window_list_toplevels");
  if (!getType || !isA || !listTop) return found;
  var fnWebType = new NativeFunction(getType, "size_t", []);
  var fnIsA = new NativeFunction(isA, "int", ["pointer", "size_t"]);
  var fnTop = new NativeFunction(listTop, "pointer", []);
  var webType = fnWebType();

  var getFirst = Module.findGlobalExportByName("gtk_widget_get_first_child");
  var getNext = Module.findGlobalExportByName("gtk_widget_get_next_sibling");
  var fnFirst = getFirst ? new NativeFunction(getFirst, "pointer", ["pointer"]) : null;
  var fnNext = getNext ? new NativeFunction(getNext, "pointer", ["pointer"]) : null;

  var seen = new Set();
  function walk(widget) {
    if (!widget || widget.isNull()) return;
    var k = widget.toString();
    if (seen.has(k)) return;
    seen.add(k);
    try {
      if (fnIsA(widget, webType)) found.push(widget);
    } catch (e) {}
    if (fnFirst && fnNext) {
      var child = fnFirst(widget);
      while (child && !child.isNull()) {
        walk(child);
        child = fnNext(child);
      }
    }
  }

  try {
    // GList { gpointer data; GList *next; GList *prev; }
    var node = fnTop();
    var guard = 0;
    while (node && !node.isNull() && ++guard < 256) {
      var win = node.readPointer();
      walk(win);
      node = node.add(Process.pointerSize).readPointer();
    }
  } catch (e) {}
  return found;
}

function __installWebKitGtk(spec) {
  var a = spec.action;
  var views = new Set();
  var listeners = [];
  var st = newStats(spec, null);

  var injectView = function (viewPtr) {
    if (!viewPtr || viewPtr.isNull()) return;
    views.add(viewPtr.toString());
    st.hits++; st.last = Date.now();
    try { __evalWebKitGtk(viewPtr, a.runSource); }
    catch (e) { failed(st, spec.id, "webkit2gtk", e); }
  };

  // Inject into already-open WebKitWebView widgets immediately.
  var live = __findLiveWebKitGtkViews();
  for (var l = 0; l < live.length; l++) injectView(live[l]);

  // Also hook entry points so newly created or navigated views get the script.
  var hooks = [
    "webkit_web_view_load_uri",
    "webkit_web_view_load_html",
    "webkit_web_view_get_uri",
    "webkit_web_view_get_user_content_manager",
    "webkit_web_view_evaluate_javascript",
    "webkit_web_view_run_javascript",
  ];
  for (var i = 0; i < hooks.length; i++) {
    var p = Module.findGlobalExportByName(hooks[i]);
    if (!p) continue;
    try {
      listeners.push(Interceptor.attach(p, {
        onEnter: function (args) {
          var vp = args[0];
          if (vp && !vp.isNull() && !views.has(vp.toString())) {
            var captured = ptr(vp.toString());
            views.add(captured.toString());
            setTimeout(function () { injectView(captured); }, 0);
          }
        },
      }));
    } catch (e) {}
  }

  var addScript = Module.findGlobalExportByName("webkit_user_content_manager_add_script");
  if (!listeners.length && !live.length && !addScript) {
    throw new Error("WebKitGTK symbols not found in this process");
  }

  installed.set(spec.id, {
    advanced: true,
    stats: st,
    cleanup: function () {
      for (var j = 0; j < listeners.length; j++) { try { listeners[j].detach(); } catch (e) {} }
      if (a.offSource) {
        views.forEach(function (k) { try { __evalWebKitGtk(ptr(k), a.offSource); } catch (e) {} });
      }
      views.clear();
    },
  });
}

// ---- WKWebView (macOS): pure libobjc C-ABI (works in Frida 17 without ObjC JS bridge) --

function __objcAbi() {
  var getClass = Module.findGlobalExportByName("objc_getClass");
  var selReg = Module.findGlobalExportByName("sel_registerName");
  var msgSend = Module.findGlobalExportByName("objc_msgSend");
  if (!getClass || !selReg || !msgSend) return null;
  var fnClass = new NativeFunction(getClass, "pointer", ["pointer"]);
  var fnSel = new NativeFunction(selReg, "pointer", ["pointer"]);
  var msg0 = new NativeFunction(msgSend, "pointer", ["pointer", "pointer"]);
  var msg1 = new NativeFunction(msgSend, "pointer", ["pointer", "pointer", "pointer"]);
  var msg2 = new NativeFunction(msgSend, "pointer", ["pointer", "pointer", "pointer", "pointer"]);
  var msgCount = new NativeFunction(msgSend, "size_t", ["pointer", "pointer"]);
  var msgAt = new NativeFunction(msgSend, "pointer", ["pointer", "pointer", "size_t"]);
  var msgBool1 = new NativeFunction(msgSend, "int", ["pointer", "pointer", "pointer"]);
  var msgInitScript = new NativeFunction(msgSend, "pointer", ["pointer", "pointer", "pointer", "long", "int"]);

  function cls(name) { return fnClass(Memory.allocUtf8String(name)); }
  function sel(name) { return fnSel(Memory.allocUtf8String(name)); }
  function nsStr(s) {
    var NSString = cls("NSString");
    if (NSString.isNull()) return NULL;
    return msg1(NSString, sel("stringWithUTF8String:"), Memory.allocUtf8String(String(s)));
  }
  return { cls: cls, sel: sel, nsStr: nsStr, msg0: msg0, msg1: msg1, msg2: msg2, msgCount: msgCount, msgAt: msgAt, msgBool1: msgBool1, msgInitScript: msgInitScript };
}

function __findLiveWkWebViewsAbi(abi) {
  var found = [];
  var wkCls = abi.cls("WKWebView");
  var appCls = abi.cls("NSApplication");
  if (wkCls.isNull() || appCls.isNull()) return found;
  var app = abi.msg0(appCls, abi.sel("sharedApplication"));
  if (app.isNull()) return found;
  var wins = abi.msg0(app, abi.sel("windows"));
  if (wins.isNull()) return found;
  var sCount = abi.sel("count");
  var sAt = abi.sel("objectAtIndex:");
  var sContent = abi.sel("contentView");
  var sSubviews = abi.sel("subviews");
  var sIsKind = abi.sel("isKindOfClass:");

  function walk(view) {
    if (!view || view.isNull()) return;
    if (abi.msgBool1(view, sIsKind, wkCls)) found.push(view);
    var subs = abi.msg0(view, sSubviews);
    if (!subs || subs.isNull()) return;
    var n = abi.msgCount(subs, sCount);
    for (var i = 0; i < n && i < 256; i++) walk(abi.msgAt(subs, sAt, i));
  }

  var wn = abi.msgCount(wins, sCount);
  for (var w = 0; w < wn && w < 64; w++) {
    var win = abi.msgAt(wins, sAt, w);
    var cv = abi.msg0(win, sContent);
    walk(cv);
  }
  return found;
}

function __installWkWebView(spec) {
  var a = spec.action;
  var st = newStats(spec, null);
  var listeners = [];
  var views = new Map(); // ptrStr -> ptr

  var abi = __objcAbi();
  if (!abi) throw new Error("libobjc runtime symbols not found in this process");

  var sEval = abi.sel("evaluateJavaScript:completionHandler:");
  var sConfig = abi.sel("configuration");
  var sUcc = abi.sel("userContentController");
  var sAddScript = abi.sel("addUserScript:");
  var sAlloc = abi.sel("alloc");
  var sInitUserScript = abi.sel("initWithSource:injectionTime:forMainFrameOnly:");
  var wkUserScriptCls = abi.cls("WKUserScript");

  var evalOn = function (viewPtr, source) {
    var ns = abi.nsStr(source);
    if (ns.isNull()) return;
    abi.msg2(viewPtr, sEval, ns, NULL);
  };

  var applyTo = function (viewPtr) {
    if (!viewPtr || viewPtr.isNull()) return;
    views.set(viewPtr.toString(), viewPtr);
    st.hits++; st.last = Date.now();
    try {
      evalOn(viewPtr, a.runSource);
      if (!wkUserScriptCls.isNull()) {
        var cfg = abi.msg0(viewPtr, sConfig);
        if (cfg && !cfg.isNull()) {
          var ucc = abi.msg0(cfg, sUcc);
          if (ucc && !ucc.isNull()) {
            var script = abi.msgInitScript(abi.msg0(wkUserScriptCls, sAlloc), sInitUserScript, abi.nsStr(a.runSource), 1, 0);
            if (script && !script.isNull()) abi.msg1(ucc, sAddScript, script);
          }
        }
      }
    } catch (e) { failed(st, spec.id, "wkwebview", e); }
  };

  // Inject into every live WKWebView immediately via pure libobjc C ABI.
  var live = __findLiveWkWebViewsAbi(abi);
  for (var i = 0; i < live.length; i++) applyTo(live[i]);

  // Hook navigation entry points so newly created or navigated WKWebViews also get the script.
  var navMethods = ["- loadRequest:", "- loadHTMLString:baseURL:"];
  for (var m = 0; m < navMethods.length; m++) {
    try {
      var impInfo = __resolveObjcImp("WKWebView", navMethods[m]);
      listeners.push(Interceptor.attach(impInfo.address, {
        onEnter: function (args) {
          var v = ptr(args[0].toString());
          setTimeout(function () { applyTo(v); }, 50);
        },
      }));
    } catch (e) {}
  }

  installed.set(spec.id, {
    advanced: true,
    stats: st,
    cleanup: function () {
      for (var k = 0; k < listeners.length; k++) { try { listeners[k].detach(); } catch (e) {} }
      if (a.offSource) {
        views.forEach(function (vp) { try { evalOn(vp, a.offSource); } catch (e) {} });
      }
      views.clear();
    },
  });
}

// ---- WebView2 (Windows): COM vtable ExecuteScript + AddScriptToExecuteOnDocumentCreated --

// ICoreWebView2 COM vtable slot indices (Microsoft WebView2 SDK):
//   27: AddScriptToExecuteOnDocumentCreated(LPCWSTR javaScript, ICoreWebView2AddScriptToExecuteOnDocumentCreatedCompletedHandler *handler)
//   29: ExecuteScript(LPCWSTR javaScript, ICoreWebView2ExecuteScriptCompletedHandler *handler)
// ICoreWebView2Controller COM vtable slot index:
//   25: get_CoreWebView2(ICoreWebView2 **coreWebView2)
function __callWebView2Com(coreWebView2Ptr, jsSource, addForDocCreated) {
  if (!coreWebView2Ptr || coreWebView2Ptr.isNull()) return false;
  var vtbl = coreWebView2Ptr.readPointer();
  if (!vtbl || vtbl.isNull()) return false;
  var wsrc = Memory.allocUtf16String(String(jsSource));
  var slotExec = vtbl.add(29 * Process.pointerSize).readPointer();
  var fnExec = new NativeFunction(slotExec, "int", ["pointer", "pointer", "pointer"]);
  fnExec(coreWebView2Ptr, wsrc, NULL);
  if (addForDocCreated) {
    var slotAdd = vtbl.add(27 * Process.pointerSize).readPointer();
    var fnAdd = new NativeFunction(slotAdd, "int", ["pointer", "pointer", "pointer"]);
    fnAdd(coreWebView2Ptr, wsrc, NULL);
  }
  return true;
}

function __installWebView2(spec) {
  var a = spec.action;
  var st = newStats(spec, null);
  var mod = findModule("WebView2Loader") || findModule("EmbeddedBrowserWebView");
  if (!mod) throw new Error("WebView2 module (WebView2Loader / EmbeddedBrowserWebView) not loaded in this process");
  var create = mod.findExportByName("CreateCoreWebView2EnvironmentWithOptions") || mod.findExportByName("CreateCoreWebView2Environment");
  var listeners = [];
  var webviews = new Map(); // ptrStr -> ICoreWebView2*

  var attachCore = function (corePtr) {
    if (!corePtr || corePtr.isNull()) return;
    var k = corePtr.toString();
    if (webviews.has(k)) return;
    webviews.set(k, corePtr);
    st.hits++; st.last = Date.now();
    try { __callWebView2Com(corePtr, a.runSource, true); }
    catch (e) { failed(st, spec.id, "webview2", e); }
  };

  if (create) {
    listeners.push(Interceptor.attach(create, {
      onEnter: function (args) {
        // arg3 (WithOptions) or arg0 (plain) is ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler*
        var handler = args[3] && !args[3].isNull() ? args[3] : args[0];
        if (!handler || handler.isNull()) return;
        try {
          var hVtbl = handler.readPointer();
          var invokePtr = hVtbl.add(3 * Process.pointerSize).readPointer(); // IUnknown(0,1,2) + Invoke(3)
          listeners.push(Interceptor.attach(invokePtr, {
            onEnter: function (iArgs) {
              // Invoke(this, HRESULT result, ICoreWebView2Environment *env)
              var envPtr = iArgs[2];
              if (!envPtr || envPtr.isNull()) return;
              try {
                var eVtbl = envPtr.readPointer();
                var createCtrlPtr = eVtbl.add(3 * Process.pointerSize).readPointer();
                listeners.push(Interceptor.attach(createCtrlPtr, {
                  onEnter: function (cArgs) {
                    var cHandler = cArgs[2];
                    if (!cHandler || cHandler.isNull()) return;
                    var chVtbl = cHandler.readPointer();
                    var cInvokePtr = chVtbl.add(3 * Process.pointerSize).readPointer();
                    listeners.push(Interceptor.attach(cInvokePtr, {
                      onEnter: function (ciArgs) {
                        var ctrlPtr = ciArgs[2];
                        if (!ctrlPtr || ctrlPtr.isNull()) return;
                        try {
                          var ctVtbl = ctrlPtr.readPointer();
                          var getCorePtr = ctVtbl.add(25 * Process.pointerSize).readPointer();
                          var fnGetCore = new NativeFunction(getCorePtr, "int", ["pointer", "pointer"]);
                          var outPtr = Memory.alloc(Process.pointerSize);
                          if (fnGetCore(ctrlPtr, outPtr) === 0) attachCore(outPtr.readPointer());
                        } catch (e) {}
                      },
                    }));
                  },
                }));
              } catch (e) {}
            },
          }));
        } catch (e) {}
      },
    }));
  }

  installed.set(spec.id, {
    advanced: true,
    stats: st,
    cleanup: function () {
      for (var i = 0; i < listeners.length; i++) { try { listeners[i].detach(); } catch (e) {} }
      if (a.offSource) {
        webviews.forEach(function (cp) { try { __callWebView2Com(cp, a.offSource, false); } catch (e) {} });
      }
      webviews.clear();
    },
  });
}

function installWebView(spec) {
  var engine = __detectWebViewEngine(spec.action && spec.action.engine);
  if (engine === "webkit2gtk") { __installWebKitGtk(spec); return; }
  if (engine === "wkwebview") { __installWkWebView(spec); return; }
  if (engine === "webview2") { __installWebView2(spec); return; }
  throw new Error("unknown webview engine: " + engine);
}
`;
