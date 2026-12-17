//! One Morse per person (macOS and Linux). Opening Morse again hands this
//! launch's arguments to the one running (`app.second-instance`) and exits.
//!
//! In Morse's own data folder (0700), not /tmp: tauri-plugin-single-instance
//! uses a fixed socket in /tmp on macOS, which another account on the same
//! Mac could create first to stop Morse from starting. Here a lock file says
//! who runs; the one that holds it listens on a socket (0600) beside it.
//! Windows uses the plugin (a named mutex and pipe per user session).

#[cfg(unix)]
mod imp {
    use crate::hlog;
    use std::fs::{self, File};
    use std::io::{Read, Write};
    use std::os::unix::net::{UnixListener, UnixStream};
    use std::path::PathBuf;
    use std::sync::Mutex;
    use std::time::{Duration, Instant};

    const MAX_MSG: u64 = 64 * 1024;

    static LOCK: Mutex<Option<File>> = Mutex::new(None);

    fn sock() -> PathBuf {
        crate::paths::data_dir().join("instance.sock")
    }

    /// The arguments another launch passed, as a list of strings.
    pub fn parse(msg: &[u8]) -> Option<Vec<String>> {
        let v: Vec<String> = serde_json::from_slice(msg).ok()?;
        (v.len() <= 64 && v.iter().all(|s| s.len() <= 4096)).then_some(v)
    }

    /// True: this is the only Morse (go on). False: another one has the
    /// arguments now (exit).
    /// `wait`: the one running is about to quit (an update): wait up to a
    /// minute for it, then hand over as usual.
    pub fn claim(argv: &[String], wait: bool) -> bool {
        let dir = crate::paths::data_dir();
        if let Err(e) = crate::runtime::make_private_dir(&dir) {
            hlog!("single instance: {e}; carrying on");
            return true;
        }
        let lock = match fs::OpenOptions::new().create(true).truncate(false).write(true).open(dir.join("instance.lock")) {
            Ok(f) => f,
            Err(e) => {
                hlog!("single instance: {e}; carrying on");
                return true;
            }
        };
        let mut got = lock.try_lock().is_ok();
        if !got && wait {
            let until = Instant::now() + Duration::from_secs(60);
            while !got && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(200));
                got = lock.try_lock().is_ok();
            }
        }
        if got {
            *LOCK.lock().unwrap_or_else(|e| e.into_inner()) = Some(lock);
            listen();
            return true;
        }
        // The running one may still be setting up its socket.
        let until = Instant::now() + Duration::from_secs(3);
        let msg = serde_json::to_vec(argv).unwrap_or_default();
        while Instant::now() < until {
            if let Ok(mut s) = UnixStream::connect(sock()) {
                let _ = s.set_write_timeout(Some(Duration::from_secs(2)));
                let _ = s.write_all(&msg);
                return false;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        hlog!("Morse is already running but didn't answer; exiting");
        false
    }

    fn listen() {
        let path = sock();
        let _ = fs::remove_file(&path);
        let listener = match UnixListener::bind(&path) {
            Ok(l) => l,
            Err(e) => {
                hlog!("single instance: {e}");
                return;
            }
        };
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
        }
        std::thread::Builder::new()
            .name("instance".into())
            .spawn(move || {
                for conn in listener.incoming() {
                    let Ok(s) = conn else { continue };
                    let _ = s.set_read_timeout(Some(Duration::from_secs(2)));
                    let mut buf = Vec::new();
                    if s.take(MAX_MSG).read_to_end(&mut buf).is_err() {
                        continue;
                    }
                    let Some(argv) = parse(&buf) else { continue };
                    if let Some(h) = crate::host::get() {
                        h.emit("app.second-instance", serde_json::json!({ "argv": argv }));
                    }
                }
            })
            .ok();
    }

    /// Before starting the new Morse after an update: let it be the one.
    pub fn release() {
        let _ = fs::remove_file(sock());
        if let Some(f) = LOCK.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = f.unlock();
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn takes_only_a_bounded_list_of_strings() {
            assert_eq!(parse(br#"["/Applications/Morse.app/Contents/MacOS/Morse","--x"]"#), Some(vec!["/Applications/Morse.app/Contents/MacOS/Morse".into(), "--x".into()]));
            assert_eq!(parse(b"{}"), None);
            assert_eq!(parse(b"[1]"), None);
            assert_eq!(parse(b"not json"), None);
            let many = serde_json::to_vec(&vec!["a"; 65]).unwrap();
            assert_eq!(parse(&many), None);
            let long = serde_json::to_vec(&vec!["a".repeat(4097)]).unwrap();
            assert_eq!(parse(&long), None);
        }
    }
}

#[cfg(unix)]
pub use imp::*;

#[cfg(windows)]
pub fn release() {}
