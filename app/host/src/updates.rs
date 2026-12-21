//! Morse's own updates (tauri-plugin-updater): `latest.json` on the release
//! feed, every download checked against the minisign key compiled into the
//! host before it's kept.
//!
//! - update.check { url? }: the feed (or, in a development build only, the
//!   shell's MORSE_UPDATE_URL, https only).
//! - update.download: the update's archive, its signature checked; progress as events.
//! - update.install { restart, background? }: answered first, then the host
//!   quits to install (restart: and starts the new Morse; background: on
//!   macOS without bringing it to the front, for the restart Morse does by
//!   itself). With restart false the shell sends app.quit next and the install
//!   happens on the way out.
//! - macOS installs it the way app/mac-updater.js did: beside the running
//!   copy (or in ~/Applications when that one can't be replaced: translocated,
//!   on a disk image, in a folder this user can't change), checked against the
//!   running copy's code-signing requirement, then swapped in.

use crate::host::{lock, Host, Reply};
use crate::protocol::Params;
use crate::{hlog, shell};
use serde_json::{json, Map, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri_plugin_updater::{Update, UpdaterExt};

/// Whether, and how, the new Morse opens once installed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Relaunch {
    No,
    /// Opened and brought to the front (the person chose Restart to update).
    Front,
    /// Opened behind the app in front (Morse restarting by itself).
    Background,
}

impl Relaunch {
    /// The install helper's argument (mac::install).
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub fn arg(self) -> &'static str {
        match self {
            Relaunch::No => "0",
            Relaunch::Front => "1",
            Relaunch::Background => "2",
        }
    }
}

#[derive(Default)]
pub struct State {
    found: Mutex<Option<Update>>,
    bytes: Mutex<Option<(String, Arc<Vec<u8>>)>>,
    downloading: AtomicBool,
    on_quit: AtomicBool,
}

impl State {
    pub fn reset(&self) {
        *lock(&self.found) = None;
        self.on_quit.store(false, Ordering::SeqCst);
        // A download already made stays: the next shell can install it.
    }
}

/// The feed to check: the shell's (MORSE_UPDATE_URL) when it's https, in a
/// development build. A release build checks only the feed it was built with.
pub fn feed(url: Option<&str>) -> Result<Option<url::Url>, String> {
    feed_for(url, cfg!(debug_assertions))
}

fn feed_for(url: Option<&str>, dev: bool) -> Result<Option<url::Url>, String> {
    match url {
        None => Ok(None),
        Some(_) if !dev => {
            hlog!("update: another feed is for development builds only; checking Morse's own");
            Ok(None)
        }
        Some(u) => {
            let u = crate::host::https_url(u).map_err(|_| "the update feed must be an https link".to_string())?;
            u.parse().map(Some).map_err(|_| "not a link".into())
        }
    }
}

pub fn handle(h: &'static Host, _gen: u64, m: &str, p: &Map<String, Value>, answer: impl FnOnce(Reply) + Send + 'static) {
    match m {
        "update.check" => {
            let url = match feed(p.opt_str("url")) {
                Ok(u) => u,
                Err(e) => return answer(Err(e)),
            };
            tauri::async_runtime::spawn(async move { answer(check(h, url).await) });
        }
        "update.download" => {
            let Some(update) = lock(&h.updates.found).clone() else { return answer(Err("no update to download".into())) };
            if h.updates.downloading.swap(true, Ordering::SeqCst) {
                return answer(Err("already downloading".into()));
            }
            tauri::async_runtime::spawn(async move {
                let r = download(h, &update).await;
                h.updates.downloading.store(false, Ordering::SeqCst);
                answer(r);
            });
        }
        "update.install" => {
            let restart = p.bool_or("restart", false);
            let background = p.bool_or("background", false);
            let Some(update) = pending(h) else {
                return answer(Err("no update has been downloaded".into()));
            };
            answer(Ok(Value::Null));
            if restart {
                // The update goes with the restart: the shell ending resets this state.
                shell::restart_for_update(h, if background { Relaunch::Background } else { Relaunch::Front }, update);
            } else {
                h.updates.on_quit.store(true, Ordering::SeqCst);
            }
        }
        _ => answer(Err("unknown method".into())),
    }
}

async fn check(h: &Host, url: Option<url::Url>) -> Reply {
    let mut b = h.app.updater_builder().timeout(Duration::from_secs(30));
    if let Some(u) = url {
        b = b.endpoints(vec![u]).map_err(|e| e.to_string())?;
    }
    let updater = b.build().map_err(|e| e.to_string())?;
    match updater.check().await.map_err(|e| e.to_string())? {
        Some(u) => {
            let version = u.version.clone();
            *lock(&h.updates.found) = Some(u);
            Ok(json!({ "available": true, "version": version }))
        }
        None => {
            *lock(&h.updates.found) = None;
            Ok(json!({ "available": false }))
        }
    }
}

async fn download(h: &Host, update: &Update) -> Reply {
    if lock(&h.updates.bytes).as_ref().is_some_and(|(v, _)| *v == update.version) {
        return Ok(Value::Null);
    }
    let mut done: u64 = 0;
    let mut last = -1i64;
    // download() checks the signature before it returns the bytes.
    let bytes = update
        .download(
            |chunk, total| {
                done += chunk as u64;
                if let Some(t) = total.filter(|t| *t > 0) {
                    let pct = ((done as f64 / t as f64) * 100.0).min(100.0);
                    if pct as i64 != last {
                        last = pct as i64;
                        h.emit("update.progress", json!({ "percent": pct }));
                    }
                }
            },
            || {},
        )
        .await
        .map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    mac::check_download(&bytes)?;
    *lock(&h.updates.bytes) = Some((update.version.clone(), Arc::new(bytes)));
    Ok(Value::Null)
}

/// A downloaded update, ready to install: what was found and its checked bytes.
pub struct Pending {
    #[cfg_attr(target_os = "macos", allow(dead_code))] // macOS installs the bytes itself (mac::install)
    update: Update,
    bytes: Arc<Vec<u8>>,
}

/// The update downloaded for the version found, if there is one.
fn pending(h: &Host) -> Option<Pending> {
    let update = lock(&h.updates.found).clone()?;
    let (version, bytes) = lock(&h.updates.bytes).clone()?;
    (version == update.version).then_some(Pending { update, bytes })
}

/// Install what was downloaded. On Windows the installer takes over and the
/// process ends here. Returns whether something was installed.
pub fn install(h: &Host, relaunch: Relaunch) -> Result<bool, String> {
    let Some(p) = pending(h) else { return Ok(false) };
    install_pending(&p, relaunch)?;
    Ok(true)
}

pub fn install_pending(p: &Pending, relaunch: Relaunch) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        mac::install(&p.bytes, relaunch)?;
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = relaunch;
        p.update.install(p.bytes.as_slice()).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// The shell asked to install on quit (update.install { restart: false }).
pub fn install_on_quit(h: &Host) {
    if h.updates.on_quit.swap(false, Ordering::SeqCst) {
        match install(h, Relaunch::No) {
            Ok(_) => hlog!("update installed"),
            Err(e) => hlog!("update: {e}"),
        }
    }
}

#[cfg(target_os = "macos")]
pub mod mac {
    //! The macOS install (what app/mac-updater.js did for the Electron app).

    use crate::hlog;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::process::{Command, Stdio};

    /// The .app folder holding this executable (…/Morse.app/Contents/MacOS/Morse).
    pub fn bundle_of(exe: &Path) -> Option<PathBuf> {
        let macos = exe.parent()?;
        let contents = macos.parent()?;
        let app = contents.parent()?;
        let ok = macos.file_name()? == "MacOS" && contents.file_name()? == "Contents" && app.extension()? == "app";
        ok.then(|| app.to_path_buf())
    }

    /// Where the new copy goes: in place, unless this copy can't be replaced
    /// there (translocated, on a disk image, or in a folder this user can't change).
    pub fn install_dest(bundle: &Path, home: &Path, writable: impl Fn(&Path) -> bool) -> PathBuf {
        let s = bundle.to_string_lossy();
        let movable = !s.contains("/AppTranslocation/") && !s.starts_with("/Volumes/") && bundle.parent().is_some_and(&writable);
        if movable {
            bundle.to_path_buf()
        } else {
            home.join("Applications").join("Morse.app")
        }
    }

    fn can_write(dir: &Path) -> bool {
        let probe = dir.join(format!(".morse-write-{}", std::process::id()));
        let ok = fs::OpenOptions::new().write(true).create_new(true).open(&probe).is_ok();
        let _ = fs::remove_file(&probe);
        ok
    }

    fn work_dir() -> PathBuf {
        crate::paths::data_dir().join("update")
    }

    fn run(cmd: &str, args: &[&std::ffi::OsStr]) -> Result<String, String> {
        let out = Command::new(cmd).args(args).stdin(Stdio::null()).output().map_err(|e| format!("{cmd}: {e}"))?;
        if out.status.success() {
            Ok(String::from_utf8_lossy(&out.stdout).into_owned() + &String::from_utf8_lossy(&out.stderr))
        } else {
            let err = String::from_utf8_lossy(&out.stderr);
            Err(err.trim().lines().last().unwrap_or("failed").to_string())
        }
    }

    /// The running copy's designated requirement; None when it's ad-hoc signed
    /// (its requirement is its own cdhash, which no other build meets) or not
    /// signed. Anything else is an error: an update then isn't installed
    /// rather than installed unchecked.
    pub fn requirement_of(bundle: &Path) -> Result<Option<String>, String> {
        let out = Command::new("/usr/bin/codesign").arg("-d").arg("-r-").arg(bundle).stdin(Stdio::null()).output().map_err(|e| e.to_string())?;
        let text = String::from_utf8_lossy(&out.stdout).into_owned() + &String::from_utf8_lossy(&out.stderr);
        if !out.status.success() {
            if text.contains("code object is not signed at all") {
                return Ok(None);
            }
            return Err(format!("couldn't read this copy of Morse's signature: {}", text.trim().lines().last().unwrap_or("")));
        }
        parse_requirement(&text)
    }

    pub fn parse_requirement(text: &str) -> Result<Option<String>, String> {
        let req = text
            .lines()
            .find_map(|l| l.trim_start_matches('#').trim().strip_prefix("designated => "))
            .map(str::trim)
            .ok_or("couldn't read this copy of Morse's signature: it has no designated requirement")?;
        Ok((!req.starts_with("cdhash")).then(|| req.to_string()))
    }

    /// The app at `app` is intact and meets `req`.
    pub fn check_signer(app: &Path, req: Option<&str>) -> Result<(), String> {
        let Some(req) = req else { return Ok(()) };
        let r = format!("={req}");
        run("/usr/bin/codesign", &["--verify".as_ref(), "--deep".as_ref(), "--strict".as_ref(), "-R".as_ref(), r.as_ref(), app.as_os_str()])
            .map(|_| ())
            .map_err(|e| format!("the update isn't signed with Morse's certificate, so it wasn't installed ({e})"))
    }

    fn running_bundle() -> Result<PathBuf, String> {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        bundle_of(&exe).ok_or_else(|| "Morse isn't running from an app bundle".into())
    }

    /// Unpack the update (a .app.tar.gz; its signature already checked) into `into`.
    fn unpack(bytes: &[u8], into: &Path) -> Result<PathBuf, String> {
        let _ = fs::remove_dir_all(into);
        fs::create_dir_all(into).map_err(|e| e.to_string())?;
        let mut ar = tar::Archive::new(flate2::read::GzDecoder::new(bytes));
        ar.set_preserve_permissions(true);
        ar.set_overwrite(false);
        // unpack() refuses entries that leave `into` (absolute, `..`, through a link).
        ar.unpack(into).map_err(|e| format!("couldn't unpack the update: {e}"))?;
        top_app(into).ok_or_else(|| "the update has no app in it".into())
    }

    /// The top Morse.app in an unpacked update.
    pub fn top_app(dir: &Path) -> Option<PathBuf> {
        let mut names: Vec<String> = fs::read_dir(dir).ok()?.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n.ends_with(".app")).collect();
        names.sort_by(|a, b| (a != "Morse.app").cmp(&(b != "Morse.app")).then(a.cmp(b)));
        names.first().map(|n| dir.join(n))
    }

    /// Checked as soon as it's downloaded, so a bad one is never offered as
    /// Restart to update.
    pub fn check_download(bytes: &[u8]) -> Result<(), String> {
        let Ok(bundle) = running_bundle() else { return Ok(()) }; // a dev run: nothing to check against
        let req = requirement_of(&bundle)?;
        if req.is_none() {
            return Ok(());
        }
        let dir = work_dir().join(format!("check-{}", std::process::id()));
        let r = unpack(bytes, &dir).and_then(|app| check_signer(&app, req.as_deref()));
        let _ = fs::remove_dir_all(&dir);
        r
    }

    /// Move the running app aside and the new one into its place; if the
    /// second move fails, the running app goes back.
    pub fn swap_in_place(dest: &Path, next: &Path) -> Result<PathBuf, String> {
        let old = dest.with_extension("app.old");
        let _ = fs::remove_dir_all(&old);
        if dest.exists() {
            fs::rename(dest, &old).map_err(|e| e.to_string())?;
        }
        if let Err(e) = fs::rename(next, dest) {
            if !dest.exists() && old.exists() {
                let _ = fs::rename(&old, dest);
            }
            return Err(e.to_string());
        }
        Ok(old)
    }

    pub fn install(bytes: &[u8], relaunch: super::Relaunch) -> Result<(), String> {
        let bundle = running_bundle()?;
        let req = requirement_of(&bundle)?;
        let home = std::env::var_os("HOME").map(PathBuf::from).filter(|p| p.is_absolute()).ok_or("no home folder")?;
        let work = work_dir();
        fs::create_dir_all(&work).map_err(|e| e.to_string())?;
        let fresh = unpack(bytes, &work.join("unpacked"))?;

        let dest = install_dest(&bundle, &home, can_write);
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        // A whole copy beside where it lands, so the swap is a rename on one
        // disk; ditto keeps the signature and links.
        let next = dest.with_extension("app.next");
        let _ = fs::remove_dir_all(&next);
        run("/usr/bin/ditto", &[fresh.as_os_str(), next.as_os_str()])?;
        let _ = run("/usr/bin/xattr", &["-dr".as_ref(), "com.apple.quarantine".as_ref(), next.as_os_str()]);
        let _ = fs::remove_dir_all(work.join("unpacked"));
        // Checked again on the copy that is swapped in.
        if let Err(e) = check_signer(&next, req.as_deref()) {
            let _ = fs::remove_dir_all(&next);
            return Err(e);
        }
        let old = swap_in_place(&dest, &next)?;
        hlog!("update installed into {}{}", dest.display(), if dest != bundle { format!(" (the running copy is in {})", bundle.display()) } else { String::new() });

        // After the host exits: remove the old copy and, for a restart, open
        // the new one ($4: 1 in front, 2 behind the app in front, `open -g`).
        // Its own process group, so it outlives the host; the paths go in as
        // arguments, never into the script.
        use std::os::unix::process::CommandExt;
        const HELPER: &str = r#"while kill -0 "$1" 2>/dev/null; do sleep 0.2; done; sleep 0.3; rm -rf "$2"; if [ -d "$3" ]; then if [ "$4" = 1 ]; then /usr/bin/open "$3"; elif [ "$4" = 2 ]; then /usr/bin/open -g "$3"; fi; fi"#;
        let started = Command::new("/bin/sh")
            .arg("-c")
            .arg(HELPER)
            .arg("morse-update")
            .arg(std::process::id().to_string())
            .arg(&old)
            .arg(&dest)
            .arg(relaunch.arg())
            .env_clear()
            .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .process_group(0)
            .spawn();
        if let Err(e) = started {
            hlog!("the helper that reopens Morse didn't start: {e}");
        }
        Ok(())
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn relaunch_arguments_match_the_helper() {
            assert_eq!(super::super::Relaunch::No.arg(), "0");
            assert_eq!(super::super::Relaunch::Front.arg(), "1");
            assert_eq!(super::super::Relaunch::Background.arg(), "2");
        }

        #[test]
        fn finds_the_bundle() {
            assert_eq!(bundle_of(Path::new("/Applications/Morse.app/Contents/MacOS/Morse")), Some(PathBuf::from("/Applications/Morse.app")));
            assert_eq!(bundle_of(Path::new("/usr/local/bin/morse")), None);
            assert_eq!(bundle_of(Path::new("/x/Morse/Contents/MacOS/Morse")), None);
        }

        #[test]
        fn installs_beside_or_in_home_applications() {
            let home = Path::new("/Users/a");
            let yes = |_: &Path| true;
            let no = |_: &Path| false;
            assert_eq!(install_dest(Path::new("/Applications/Morse.app"), home, yes), PathBuf::from("/Applications/Morse.app"));
            assert_eq!(install_dest(Path::new("/Applications/Morse.app"), home, no), PathBuf::from("/Users/a/Applications/Morse.app"));
            assert_eq!(install_dest(Path::new("/private/var/folders/x/AppTranslocation/1/d/Morse.app"), home, yes), PathBuf::from("/Users/a/Applications/Morse.app"));
            assert_eq!(install_dest(Path::new("/Volumes/Morse/Morse.app"), home, yes), PathBuf::from("/Users/a/Applications/Morse.app"));
        }

        #[test]
        fn reads_the_designated_requirement() {
            let signed = "Executable=/A/Morse.app/Contents/MacOS/Morse\n# designated => identifier \"app.morse.desktop\" and certificate leaf = H\"abc\"\n";
            assert_eq!(parse_requirement(signed), Ok(Some("identifier \"app.morse.desktop\" and certificate leaf = H\"abc\"".into())));
            assert_eq!(parse_requirement("designated => cdhash H\"00\"\n"), Ok(None));
            assert!(parse_requirement("nothing here").is_err());
        }

        #[test]
        fn picks_the_top_app() {
            let d = std::env::temp_dir().join(format!("morse-top-{}", std::process::id()));
            let _ = fs::remove_dir_all(&d);
            fs::create_dir_all(d.join("Other.app")).unwrap();
            fs::create_dir_all(d.join("Morse.app")).unwrap();
            assert_eq!(top_app(&d), Some(d.join("Morse.app")));
            let _ = fs::remove_dir_all(&d);
        }

        #[test]
        fn swap_puts_the_old_copy_back_when_the_new_one_cant_move() {
            let d = std::env::temp_dir().join(format!("morse-swap-{}", std::process::id()));
            let _ = fs::remove_dir_all(&d);
            fs::create_dir_all(d.join("Morse.app")).unwrap();
            fs::write(d.join("Morse.app/v"), "1").unwrap();
            fs::create_dir_all(d.join("Morse.app.next")).unwrap();
            fs::write(d.join("Morse.app.next/v"), "2").unwrap();
            let old = swap_in_place(&d.join("Morse.app"), &d.join("Morse.app.next")).unwrap();
            assert_eq!(fs::read_to_string(d.join("Morse.app/v")).unwrap(), "2");
            assert_eq!(fs::read_to_string(old.join("v")).unwrap(), "1");
            // No new copy: the running one stays where it was.
            let _ = fs::remove_dir_all(&old);
            assert!(swap_in_place(&d.join("Morse.app"), &d.join("missing.app")).is_err());
            assert_eq!(fs::read_to_string(d.join("Morse.app/v")).unwrap(), "2");
            let _ = fs::remove_dir_all(&d);
        }

        #[test]
        fn an_ad_hoc_copy_checks_nothing_and_a_bad_requirement_fails() {
            assert_eq!(check_signer(Path::new("/nonexistent.app"), None), Ok(()));
            assert!(check_signer(Path::new("/nonexistent.app"), Some("identifier \"app.morse.desktop\"")).is_err());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_feed_is_https_only() {
        assert_eq!(feed(None), Ok(None));
        assert!(feed(Some("https://example.com/latest.json")).unwrap().is_some());
        assert!(feed(Some("http://example.com/latest.json")).is_err());
        assert!(feed(Some("file:///etc/passwd")).is_err());
        // A release build checks the feed it was built with, whatever the shell names.
        assert_eq!(feed_for(Some("https://evil.example/latest.json"), false), Ok(None));
        assert_eq!(feed_for(Some("http://x"), false), Ok(None));
        assert!(feed_for(Some("https://example.com/latest.json"), true).unwrap().is_some());
    }
}
