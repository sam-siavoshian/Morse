// The sandboxed frame (app/ui/frame.html) in the web view Morse uses on a Mac,
// served as app/host/src/scheme.rs serves it: a custom scheme, each page with
// its CSP. Offscreen: no window opens. tests/app/webkit-frame.test.js runs it.
//   webkit-frame <app/ui> <CSP of the framing page> <CSP of frame.html>
// Prints the messages the frame sent, one JSON array.
import WebKit

let ui = URL(fileURLWithPath: CommandLine.arguments[1]), topCSP = CommandLine.arguments[2], frameCSP = CommandLine.arguments[3]
let top = "<!doctype html><html><body><iframe id=\"f\" sandbox=\"allow-scripts\" src=\"/frame.html\"></iframe><script src=\"/top.js\"></script></body></html>"
let topJS = """
const f = document.getElementById("f"), got = [];
const code = `const say = (x) => morse.emit(x);
document.getElementById("x").textContent = "drawn"; say("drew: " + document.getElementById("x").textContent);
try { parent.document.title; say("REACHED THE PARENT"); } catch { say("parent blocked"); }
const s = document.createElement("script"); s.src = "morse-app://localhost/other.js"; s.onload = () => say("LOADED ANOTHER FILE"); s.onerror = () => say("other file blocked"); document.body.append(s);
fetch("morse-app://localhost/top.js").then(() => say("REACHED THE NETWORK"), () => say("network blocked"));`;
addEventListener("message", (e) => {
  if (e.source !== f.contentWindow) return;
  got.push(e.data.req ? e.data.req.name : e.data.type + (e.data.message ? ": " + e.data.message : ""));
  if (e.data.type === "morse:frame-ready") f.contentWindow.postMessage({ type: "morse:frame-load", js: code,
    html: `<b id="x">html</b><img src="x" onerror="morse.emit('INLINE HANDLER RAN')">` }, "*");
});
setTimeout(() => window.webkit.messageHandlers.out.postMessage(JSON.stringify(got)), 1500);
"""

final class Host: NSObject, WKURLSchemeHandler, WKScriptMessageHandler {
  func webView(_ view: WKWebView, start task: WKURLSchemeTask) {
    let url = task.request.url!
    var body = Data(), type = "text/javascript", csp: String?
    switch url.path {
    case "/parts.html": body = Data(top.utf8); type = "text/html"; csp = topCSP
    case "/top.js": body = Data(topJS.utf8)
    case "/other.js": body = Data("1".utf8)
    case "/frame.html": body = (try? Data(contentsOf: ui.appendingPathComponent("frame.html"))) ?? body; type = "text/html"; csp = frameCSP
    case "/frame.js": body = (try? Data(contentsOf: ui.appendingPathComponent("frame.js"))) ?? body
    default: break
    }
    var headers = ["Content-Type": type + "; charset=utf-8"]
    headers["Content-Security-Policy"] = csp
    task.didReceive(HTTPURLResponse(url: url, statusCode: body.isEmpty ? 404 : 200, httpVersion: "HTTP/1.1", headerFields: headers)!)
    task.didReceive(body)
    task.didFinish()
  }
  func webView(_ view: WKWebView, stop task: WKURLSchemeTask) {}
  func userContentController(_ c: WKUserContentController, didReceive message: WKScriptMessage) { print(message.body); exit(0) }
}

let host = Host(), config = WKWebViewConfiguration()
config.setURLSchemeHandler(host, forURLScheme: "morse-app")
config.userContentController.add(host, name: "out")
let view = WKWebView(frame: NSRect(x: 0, y: 0, width: 400, height: 300), configuration: config)
view.load(URLRequest(url: URL(string: "morse-app://localhost/parts.html")!))
DispatchQueue.main.asyncAfter(deadline: .now() + 20) { print("[]"); exit(0) }
RunLoop.main.run()
