//! The host's log: `<data>/logs/host.log` (kept under 5 MB, the one before in
//! host.log.1), and stderr. The shell's stderr goes here too, line by line,
//! so a problem can be read without a debugger.

use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;

const MAX: u64 = 5 * 1024 * 1024;
const MAX_LINE: usize = 16 * 1024;

struct Sink {
    path: PathBuf,
    file: Option<File>,
    size: u64,
}

static SINK: Mutex<Option<Sink>> = Mutex::new(None);

pub fn init() {
    let path = crate::paths::log_file();
    if let Some(dir) = path.parent() {
        let _ = crate::runtime::make_private_dir(dir.parent().unwrap_or(dir));
        let _ = fs::create_dir_all(dir);
    }
    let file = OpenOptions::new().create(true).append(true).open(&path).ok();
    let size = file.as_ref().and_then(|f| f.metadata().ok()).map(|m| m.len()).unwrap_or(0);
    if let Ok(mut s) = SINK.lock() {
        *s = Some(Sink { path, file, size });
    }
}

fn stamp() -> String {
    let d = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    format!("{}.{:03}", d.as_secs(), d.subsec_millis())
}

pub fn write(src: &str, msg: &str) {
    let mut msg = msg.trim_end();
    if msg.len() > MAX_LINE {
        let mut cut = MAX_LINE;
        while !msg.is_char_boundary(cut) {
            cut -= 1;
        }
        msg = &msg[..cut];
    }
    let line = format!("{} [{src}] {msg}\n", stamp());
    let _ = std::io::stderr().write_all(line.as_bytes());
    let Ok(mut guard) = SINK.lock() else { return };
    let Some(s) = guard.as_mut() else { return };
    if s.size + line.len() as u64 > MAX {
        let old = s.path.with_extension("log.1");
        let _ = fs::rename(&s.path, old);
        s.file = OpenOptions::new().create(true).write(true).truncate(true).open(&s.path).ok();
        s.size = 0;
    }
    if let Some(f) = s.file.as_mut() {
        if f.write_all(line.as_bytes()).is_ok() {
            s.size += line.len() as u64;
        }
    }
}

#[macro_export]
macro_rules! hlog {
    ($($t:tt)*) => { $crate::log::write("host", &format!($($t)*)) };
}
