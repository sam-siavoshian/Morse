//! The private scheme that serves Morse's pages, with the same allowlist and
//! CSPs as app/shell.js (`fileFor`, `cspFor`): the overlay, settings and parts
//! pages (html, css, js) from app/ui, the sandboxed frame (frame.html, .js)
//! the Morse window and the parts windows run added code in, and /tokens.css
//! from design/. Nothing else exists under it. The first-run window gets its
//! own three files, built into the host, and the same tokens.
//!
//! A page's URL is `morse-app://localhost/<file>` on macOS and Linux. WebView2
//! serves custom schemes only as `http://morse-app.localhost/<file>`; wry hands
//! the handler the first form on every platform.

use http::{header, Method, Request, Response, StatusCode};
use std::path::Path;
use url::Url;

pub const SCHEME: &str = "morse-app";
pub const HOST: &str = "localhost";

/// app/shell.js's CSP, unchanged: every page but the two below.
pub const CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'";

/// The Morse window and the parts page: the same, and they may frame frame.html (only that: 'self').
pub const CSP_FRAMING: &str = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'self'";

/// frame.html, where code a change added runs (a Morse window page, an
/// interactive overlay part): its own opaque origin (sandbox), so it can't
/// reach the page that framed it or that page's window.morse; no network;
/// and eval, because the code arrives as a message, not a file.
/// frame.js is named by its address too (macOS and Linux, then Windows): in an
/// opaque origin WebKit's 'self' matches nothing on a custom scheme, so the
/// script was refused and every panel was blank.
pub const FRAME_CSP: &str = "default-src 'none'; script-src 'self' morse-app://localhost/frame.js http://morse-app.localhost/frame.js 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'; sandbox allow-scripts";

/// The CSP a response to `path` carries.
pub fn csp_for(path: &str) -> &'static str {
    match path {
        "/frame.html" => FRAME_CSP,
        "/settings.html" | "/parts.html" => CSP_FRAMING,
        _ => CSP,
    }
}

/// Who asked: a Morse page or the first-run window. Each sees only its files.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Who {
    Page,
    Setup,
}

#[derive(Debug, PartialEq)]
pub enum Source {
    /// A file under the app's resources, by path components (never from the request).
    Resource(&'static [&'static str]),
    /// A file compiled into the host.
    Embedded(&'static [u8]),
}

const SETUP_HTML: &[u8] = include_bytes!("../setup/setup.html");
const SETUP_JS: &[u8] = include_bytes!("../setup/setup.js");
const SETUP_CSS: &[u8] = include_bytes!("../setup/setup.css");
const TOKENS_CSS: &[u8] = include_bytes!("../../../design/tokens.css");

/// The file at `path` for `who`, and its type. Only exact names match: a
/// request can't name a path of its own, so there is nothing to traverse.
pub fn file_for(path: &str, who: Who) -> Option<(Source, &'static str)> {
    use Source::*;
    const HTML: &str = "text/html";
    const CSS: &str = "text/css";
    const JS: &str = "text/javascript";
    Some(match (who, path) {
        (Who::Page, "/tokens.css") => (Resource(&["design", "tokens.css"]), CSS),
        (Who::Page, "/overlay.html") => (Resource(&["app", "ui", "overlay.html"]), HTML),
        (Who::Page, "/overlay.css") => (Resource(&["app", "ui", "overlay.css"]), CSS),
        (Who::Page, "/overlay.js") => (Resource(&["app", "ui", "overlay.js"]), JS),
        (Who::Page, "/settings.html") => (Resource(&["app", "ui", "settings.html"]), HTML),
        (Who::Page, "/settings.css") => (Resource(&["app", "ui", "settings.css"]), CSS),
        (Who::Page, "/settings.js") => (Resource(&["app", "ui", "settings.js"]), JS),
        (Who::Page, "/parts.html") => (Resource(&["app", "ui", "parts.html"]), HTML),
        (Who::Page, "/parts.css") => (Resource(&["app", "ui", "parts.css"]), CSS),
        (Who::Page, "/parts.js") => (Resource(&["app", "ui", "parts.js"]), JS),
        (Who::Page, "/frame.html") => (Resource(&["app", "ui", "frame.html"]), HTML),
        (Who::Page, "/frame.js") => (Resource(&["app", "ui", "frame.js"]), JS),
        (Who::Setup, "/setup.html") => (Embedded(SETUP_HTML), HTML),
        (Who::Setup, "/setup.js") => (Embedded(SETUP_JS), JS),
        (Who::Setup, "/setup.css") => (Embedded(SETUP_CSS), CSS),
        (Who::Setup, "/tokens.css") => (Embedded(TOKENS_CSS), CSS),
        _ => return None,
    })
}

/// The pages the shell can name (win.create's `page`).
pub fn page_file(page: &str) -> Option<&'static str> {
    match page {
        "overlay" => Some("overlay.html"),
        "settings" => Some("settings.html"),
        "parts" => Some("parts.html"),
        _ => None,
    }
}

/// The URL a window loads for `file`, as Tauri takes it (the scheme form; wry
/// turns it into WebView2's http form on Windows).
pub fn url_for(file: &str, query: Option<&str>) -> Url {
    let mut u = Url::parse(&format!("{SCHEME}://{HOST}/{file}")).expect("a fixed URL parses");
    if let Some(q) = query.map(clean_query).filter(|q| !q.is_empty()) {
        u.set_query(Some(&q));
    }
    u
}

/// The same URL as the web view reports it in navigations.
pub fn seen_url(u: &Url) -> String {
    if cfg!(windows) {
        let mut s = format!("http://{SCHEME}.{HOST}{}", u.path());
        if let Some(q) = u.query() {
            s.push('?');
            s.push_str(q);
        }
        s
    } else {
        u.to_string()
    }
}

/// A query string from the shell, re-encoded pair by pair (at most 16 pairs
/// of 256 bytes), so nothing but key=value pairs reaches the page's URL.
pub fn clean_query(q: &str) -> String {
    let q = q.strip_prefix('?').unwrap_or(q);
    let mut out = url::form_urlencoded::Serializer::new(String::new());
    for (k, v) in url::form_urlencoded::parse(q.as_bytes()).take(16) {
        if !k.is_empty() && k.len() <= 256 && v.len() <= 256 {
            out.append_pair(&k, &v);
        }
    }
    out.finish()
}

/// Whether a navigation may go ahead in a window that loaded `start`: only to
/// that page again (a reload) and, for the sandboxed frames in the Morse
/// window and the parts page, about:srcdoc, about:blank and frame.html (which
/// runs nothing when it is a window's page itself: app/renderer/src/frame).
/// Anything else is refused, as Electron's will-navigate handler did.
pub fn navigation_allowed(start: &Url, to: &Url) -> bool {
    if matches!(to.as_str(), "about:srcdoc" | "about:blank") {
        return true;
    }
    let seen = match Url::parse(&seen_url(start)) {
        Ok(u) => u,
        Err(_) => return false,
    };
    let framing = matches!(seen.path(), "/settings.html" | "/parts.html") && to.path() == "/frame.html" && to.query().is_none();
    seen.scheme() == to.scheme() && seen.host_str() == to.host_str() && seen.port() == to.port() && (seen.path() == to.path() || framing)
}

/// The response to one request from a web view. `who` is None for a web view
/// that isn't Morse's (it gets nothing).
pub fn respond(req: &Request<Vec<u8>>, who: Option<Who>, resources: &Path) -> Response<Vec<u8>> {
    let not_found = || {
        Response::builder()
            .status(StatusCode::NOT_FOUND)
            .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
            .body(b"Not found".to_vec())
            .expect("a fixed response builds")
    };
    let Some(who) = who else { return not_found() };
    if req.method() != Method::GET {
        return not_found();
    }
    let uri = req.uri();
    if uri.scheme_str() != Some(SCHEME) || uri.host() != Some(HOST) {
        return not_found();
    }
    let Some((source, mime)) = file_for(uri.path(), who) else { return not_found() };
    let body = match source {
        Source::Embedded(b) => b.to_vec(),
        Source::Resource(parts) => {
            let file = parts.iter().fold(resources.to_path_buf(), |p, c| p.join(c));
            match std::fs::read(&file) {
                Ok(b) => b,
                Err(_) => return not_found(),
            }
        }
    };
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, format!("{mime}; charset=utf-8"))
        .header("Content-Security-Policy", csp_for(uri.path()))
        .header(header::CACHE_CONTROL, "no-store")
        .header("X-Content-Type-Options", "nosniff")
        .body(body)
        .unwrap_or_else(|_| not_found())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn get(uri: &str) -> Request<Vec<u8>> {
        Request::builder().method("GET").uri(uri).body(vec![]).unwrap()
    }

    fn root() -> std::path::PathBuf {
        // The repository has the stage's layout (app/ui, design/).
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
    }

    #[test]
    fn serves_exactly_shell_js_allowlist() {
        for f in ["overlay", "settings", "parts"] {
            for ext in ["html", "css", "js"] {
                assert!(file_for(&format!("/{f}.{ext}"), Who::Page).is_some(), "{f}.{ext}");
            }
        }
        for f in ["/frame.html", "/frame.js"] {
            assert!(file_for(f, Who::Page).is_some(), "{f}");
            assert!(file_for(f, Who::Setup).is_none(), "{f}");
        }
        assert!(file_for("/frame.css", Who::Page).is_none());
        assert_eq!(file_for("/tokens.css", Who::Page), Some((Source::Resource(&["design", "tokens.css"]), "text/css")));
        for bad in [
            "/", "", "/overlay.htm", "/OVERLAY.html", "overlay.html", "/../app/main.js", "/..%2fmain.js", "/app/ui/overlay.html",
            "/overlay.html/", "//overlay.html", "/main.js", "/preload.cjs", "/package.json", "/ui/overlay.html", "/tokens.css/..",
            "/setup.html", "/%6fverlay.html",
        ] {
            assert!(file_for(bad, Who::Page).is_none(), "{bad}");
        }
    }

    #[test]
    fn the_first_run_window_sees_only_its_own_files() {
        for f in ["/setup.html", "/setup.js", "/setup.css", "/tokens.css"] {
            assert!(matches!(file_for(f, Who::Setup), Some((Source::Embedded(_), _))), "{f}");
        }
        assert!(file_for("/overlay.html", Who::Setup).is_none());
        assert!(file_for("/settings.js", Who::Setup).is_none());
    }

    #[test]
    fn responds_with_the_csp_and_no_cache() {
        let r = respond(&get("morse-app://localhost/overlay.html"), Some(Who::Page), &root());
        assert_eq!(r.status(), 200);
        assert_eq!(r.headers()["content-security-policy"], CSP);
        assert_eq!(r.headers()["content-type"], "text/html; charset=utf-8");
        assert_eq!(r.headers()["cache-control"], "no-store");
        assert_eq!(r.headers()["x-content-type-options"], "nosniff");
        assert!(!r.body().is_empty());
        let t = respond(&get("morse-app://localhost/tokens.css"), Some(Who::Page), &root());
        assert_eq!(t.status(), 200);
        assert_eq!(t.headers()["content-type"], "text/css; charset=utf-8");
    }

    #[test]
    fn each_page_gets_its_csp_and_only_two_may_frame() {
        assert_eq!(csp_for("/overlay.html"), CSP);
        assert_eq!(csp_for("/settings.html"), CSP_FRAMING);
        assert_eq!(csp_for("/parts.html"), CSP_FRAMING);
        assert_eq!(csp_for("/frame.html"), FRAME_CSP);
        assert!(!CSP.contains("frame-src"), "the bar frames nothing (default-src 'none')");
        assert!(CSP_FRAMING.ends_with("; frame-src 'self'") && CSP_FRAMING.starts_with(CSP));
        // The frame: its own origin, no network, no inline script, no framing of its own.
        for d in ["sandbox allow-scripts", "connect-src 'none'", "default-src 'none'", "form-action 'none'", "base-uri 'none'"] {
            assert!(FRAME_CSP.contains(d), "{d}");
        }
        assert!(!FRAME_CSP.contains("allow-same-origin") && !FRAME_CSP.contains("'unsafe-inline' ;") && !FRAME_CSP.contains("script-src 'self' 'unsafe-inline'"));
        let r = respond(&get("morse-app://localhost/frame.html"), Some(Who::Page), &root());
        if r.status() == 200 {
            assert_eq!(r.headers()["content-security-policy"], FRAME_CSP);
        }
        let r = respond(&get("morse-app://localhost/settings.html"), Some(Who::Page), &root());
        assert_eq!(r.headers()["content-security-policy"], CSP_FRAMING);
    }

    #[test]
    fn refuses_other_methods_hosts_schemes_and_strangers() {
        let post = Request::builder().method("POST").uri("morse-app://localhost/overlay.html").body(vec![]).unwrap();
        assert_eq!(respond(&post, Some(Who::Page), &root()).status(), 404);
        for uri in ["morse-app://ui/overlay.html", "morse-app://evil/overlay.html", "http://localhost/overlay.html", "https://morse-app.localhost/overlay.html"] {
            assert_eq!(respond(&get(uri), Some(Who::Page), &root()).status(), 404, "{uri}");
        }
        assert_eq!(respond(&get("morse-app://localhost/overlay.html"), None, &root()).status(), 404);
        assert_eq!(respond(&get("morse-app://localhost/../../etc/passwd"), Some(Who::Page), &root()).status(), 404);
        assert_eq!(respond(&get("morse-app://localhost/overlay.html"), Some(Who::Page), Path::new("/nonexistent")).status(), 404);
    }

    #[test]
    fn query_strings_are_reencoded_and_bounded() {
        assert_eq!(clean_query("page=account"), "page=account");
        assert_eq!(clean_query("?page=account&x=1"), "page=account&x=1");
        assert_eq!(clean_query("a=<script>&b=\"'"), "a=%3Cscript%3E&b=%22%27");
        assert_eq!(clean_query("=nokey&k=v"), "k=v");
        let many = (0..40).map(|i| format!("k{i}=v")).collect::<Vec<_>>().join("&");
        assert_eq!(clean_query(&many).split('&').count(), 16);
        let u = url_for("settings.html", Some("page=account#frag"));
        assert_eq!(u.as_str(), "morse-app://localhost/settings.html?page=account%23frag");
        assert_eq!(url_for("overlay.html", None).as_str(), "morse-app://localhost/overlay.html");
    }

    #[test]
    fn navigation_stays_on_the_page() {
        let start = url_for("parts.html", None);
        let ok = |s: &str| navigation_allowed(&start, &Url::parse(s).unwrap());
        // The page again, in the form this platform's web view reports.
        assert!(ok(&seen_url(&start)));
        assert!(ok("about:srcdoc"));
        assert!(ok("about:blank"));
        if cfg!(windows) {
            assert!(!ok("morse-app://localhost/parts.html"));
        } else {
            assert!(ok("morse-app://localhost/parts.html"));
            // Off Windows the http form is the network (whatever listens on this computer).
            assert!(!ok("http://morse-app.localhost/parts.html"));
        }
        assert!(!ok("morse-app://localhost/settings.html"));
        // The parts page and the Morse window may load frame.html in their frames; the bar may not.
        let frame = if cfg!(windows) { "http://morse-app.localhost/frame.html" } else { "morse-app://localhost/frame.html" };
        assert!(ok(frame));
        assert!(!ok(&format!("{frame}?x=1")));
        let settings = url_for("settings.html", None);
        assert!(navigation_allowed(&settings, &Url::parse(frame).unwrap()));
        let bar = url_for("overlay.html", None);
        assert!(!navigation_allowed(&bar, &Url::parse(frame).unwrap()));
        assert!(!ok("https://example.com/"));
        assert!(!ok("http://morse-app.localhost/settings.html"));
        assert!(!ok("file:///etc/passwd"));
        assert!(!ok("javascript:alert(1)"));
        assert!(!ok("data:text/html,hi"));
    }
}
