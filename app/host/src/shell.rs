//! The shell: `node <resources>/app/main.js`, driven over its stdin/stdout
//! (one JSON object per line), its stderr in the host's log. Nothing else can
//! drive the host: there is no port or socket for the protocol.
//!
//! - If it exits without being asked to, it starts again (200 ms, doubling to
//!   5 s); after 5 exits in 60 s the host says so and quits.
//! - Quitting from the OS (the menu's Quit, logging out) sends app.before-quit
//!   and gives the shell up to 10 s to finish (it answers with app.quit). Then
//!   the shell is ended either way and the host exits.
//! - Its environment is a short list (shell_env), not the host's: Node reads
//!   variables that change what it loads and whom it trusts (NODE_OPTIONS,
//!   NODE_EXTRA_CA_CERTS, NODE_TLS_REJECT_UNAUTHORIZED...), and anyone can set
//!   those for every app with `launchctl setenv`.
//! - On a Mac it's started suspended and checked against Node's pinned
//!   signature before it runs (launch.rs), and it's told where the launcher is
//!   (MORSE_NODE_LAUNCHER), which starts every other Node the same way.

use crate::host::{self, lock, Host};
use crate::protocol::{self, Line, LineReader};
use crate::{hlog, platform};
use std::collections::VecDeque;
use std::ffi::OsString;
use std::io::{BufReader, Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{sync_channel, SyncSender, TrySendError};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

#[cfg(target_os = "macos")]
use crate::launch::mac::Proc;
#[cfg(not(target_os = "macos"))]
use std::process::Child as Proc;

/// Lines waiting for the shell to read them. A shell that stops reading loses
/// what comes after (logged), never the host's memory.
const QUEUE: usize = 4096;
/// And their bytes: past this, what pages send is dropped (logged).
const QUEUE_BYTES: usize = 64 << 20;
const CRASHES: usize = 5;
const CRASH_WINDOW: Duration = Duration::from_secs(60);
#[cfg_attr(windows, allow(dead_code))] // no OS-quit hook on Windows yet
const QUIT_GRACE: Duration = Duration::from_secs(10);
const EXIT_GRACE: Duration = Duration::from_secs(3);

#[derive(Default)]
pub struct Shell {
    inner: Mutex<Inner>,
    finished: AtomicBool,
}

/// The way to the shell's stdin, and how many bytes wait in it.
#[derive(Clone)]
struct Tx {
    tx: SyncSender<String>,
    bytes: Arc<AtomicUsize>,
}

#[derive(Default)]
struct Inner {
    gen: u64,
    tx: Option<Tx>,
    child: Option<Arc<Mutex<Proc>>>,
    #[cfg_attr(target_os = "macos", allow(dead_code))] // a Mac finds it again at each start (launch.rs)
    node: Option<PathBuf>,
    exits: VecDeque<Instant>,
    quitting: bool,
    /// Restarting into an update: restart_for_update's thread owns what
    /// happens once the shell has exited (install, then exit or a new shell),
    /// so the shell's exit neither quits the host nor starts it again.
    updating: bool,
}

impl Shell {
    /// To the shell running now.
    pub fn send(&self, line: String) {
        let tx = lock(&self.inner).tx.clone();
        if let Some(tx) = tx {
            push(&tx, line, false);
        }
    }

    /// A page's message to the shell running now: dropped while the shell is
    /// behind by QUEUE_BYTES already.
    pub fn send_page(&self, line: String) {
        let tx = lock(&self.inner).tx.clone();
        if let Some(tx) = tx {
            push(&tx, line, true);
        }
    }

    /// To the shell `gen` only (an answer never reaches a shell started after
    /// the one that asked).
    pub fn send_to(&self, gen: u64, line: String) {
        let tx = {
            let i = lock(&self.inner);
            if i.gen != gen {
                return;
            }
            i.tx.clone()
        };
        if let Some(tx) = tx {
            push(&tx, line, false);
        }
    }

    #[cfg_attr(windows, allow(dead_code))]
    pub fn running(&self) -> bool {
        lock(&self.inner).tx.is_some()
    }

    pub fn pid(&self) -> Option<u32> {
        lock(&self.inner).child.as_ref().map(|c| lock(c).id())
    }

    pub fn quitting(&self) -> bool {
        lock(&self.inner).quitting
    }
}

static DROPPED: AtomicU64 = AtomicU64::new(0);

fn push(tx: &Tx, line: String, page: bool) {
    let n = line.len();
    let queued = tx.bytes.fetch_add(n, Ordering::SeqCst);
    if page && queued + n > QUEUE_BYTES {
        tx.bytes.fetch_sub(n, Ordering::SeqCst);
        let d = DROPPED.fetch_add(1, Ordering::Relaxed) + 1;
        if d.is_power_of_two() {
            hlog!("the shell is {queued} bytes behind; a page's message was dropped ({d} so far)");
        }
        return;
    }
    match tx.tx.try_send(line) {
        Ok(()) => {}
        Err(e) => {
            tx.bytes.fetch_sub(n, Ordering::SeqCst);
            if matches!(e, TrySendError::Full(_)) {
                hlog!("the shell isn't reading; a message to it was dropped");
            }
        }
    }
}

/// The OS the shell's environment is for.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Os {
    Mac,
    Windows,
    Linux,
}

pub const THIS_OS: Os = if cfg!(target_os = "macos") {
    Os::Mac
} else if cfg!(windows) {
    Os::Windows
} else {
    Os::Linux
};

/// What every Node of Morse's needs to run, find its files and reach the network.
const COMMON: &[&str] = &["HOME", "USER", "LOGNAME", "PATH", "TMPDIR", "LANG", "SHELL", "TERM", "TZ", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "NODE_USE_ENV_PROXY"];
const PROXY: &[&str] = &["HTTP_PROXY", "HTTPS_PROXY"];
/// Where REA finds the analysis engines a person set up (docs: DECOMPILER_SETUP).
/// REA runs without Morse's permissions (launched with --disclaim).
const REA: &[&str] = &["GHIDRA_INSTALL_DIR", "GHIDRA_MAXMEM", "HOPPER_LAUNCHER_PATH", "JAVA_HOME"];
const LINUX: &[&str] = &["DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS", "APPIMAGE", "APPDIR"];
const WINDOWS: &[&str] = &[
    "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SYSTEMROOT", "SYSTEMDRIVE", "COMSPEC", "PATHEXT", "TEMP", "TMP", "PROGRAMDATA", "WINDIR",
    "USERNAME", "USERDOMAIN", "COMPUTERNAME", "HOMEDRIVE", "HOMEPATH", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "OS", "PUBLIC", "ALLUSERSPROFILE", "PSMODULEPATH",
];
/// The MORSE_* settings the shell and the service read, in every build. The
/// ones that point Morse at other servers or programs, or exist for tests
/// (MORSE_CLOUD_URL, MORSE_MODELS_URL, MORSE_PYTHON, MORSE_WHISPER_BIN, MORSE_BACKEND_IMAGE,
/// MORSE_UPDATE_URL, MORSE_FAKE, MORSE_SHOTS...), only reach a development build.
const MORSE: &[&str] = &[
    "MORSE_HOME", "MORSE_DEBUG", "MORSE_TELEMETRY", "DO_NOT_TRACK", "MORSE_DECOMPILE_MAX_MB", "MORSE_TRANSCRIBE_PROVIDER",
    "MORSE_OPENAI_API_KEY", "MORSE_OPENAI_BASE_URL", "MORSE_OPENAI_TRANSCRIBE_MODEL", "MORSE_WHISPER_MODEL",
];
const DEV: &[&str] = &["SUPABASE_URL", "SUPABASE_ANON_KEY"];
/// Set by the host only, never passed on from its own environment.
const HOST_SET: &[&str] = &["MORSE_HOST_PID", "MORSE_NODE_LAUNCHER"];

fn allowed(name: &str, os: Os, dev: bool) -> bool {
    // Windows' names are case-insensitive (Path, PATH); everywhere else they're exact.
    let n = if os == Os::Windows { name.to_ascii_uppercase() } else { name.to_string() };
    let n = n.as_str();
    let is = |list: &[&str]| list.iter().any(|k| if os == Os::Windows { k.eq_ignore_ascii_case(n) } else { *k == n });
    if is(HOST_SET) {
        return false;
    }
    let proxy_lower = os != Os::Windows && matches!(n, "http_proxy" | "https_proxy" | "no_proxy");
    let base = is(COMMON) || proxy_lower || n.starts_with("LC_") || is(REA) || n.starts_with("REA_");
    let by_os = match os {
        Os::Mac => false,
        Os::Linux => is(LINUX) || n.starts_with("XDG_"),
        Os::Windows => is(WINDOWS) || n.starts_with("PROGRAMFILES") || n.starts_with("COMMONPROGRAMFILES"),
    };
    let morse = is(MORSE) || (dev && (n.starts_with("MORSE_") || is(DEV)));
    base || by_os || morse
}

/// The shell's environment, from the host's: only what's listed above, and
/// NODE_USE_ENV_PROXY=1 when a proxy is set (so Node's fetch uses it).
pub fn shell_env(vars: impl IntoIterator<Item = (OsString, OsString)>, os: Os, dev: bool) -> Vec<(OsString, OsString)> {
    let mut out: Vec<(OsString, OsString)> = vars.into_iter().filter(|(k, _)| k.to_str().is_some_and(|k| allowed(k, os, dev))).collect();
    let has = |out: &[(OsString, OsString)], k: &str| out.iter().any(|(n, v)| !v.is_empty() && n.to_str().is_some_and(|n| n.eq_ignore_ascii_case(k)));
    if PROXY.iter().any(|p| has(&out, p)) && !has(&out, "NODE_USE_ENV_PROXY") {
        out.push(("NODE_USE_ENV_PROXY".into(), "1".into()));
    }
    out
}

/// Why the shell didn't start.
enum StartErr {
    Failed(String),
    /// Its node isn't the one pinned (macOS): it never ran.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    Refused(String, Option<PathBuf>),
}

type Started = (Proc, Box<dyn Write + Send>, Box<dyn Read + Send>, Box<dyn Read + Send>);

#[cfg(target_os = "macos")]
fn start_node(h: &Host, env: &[(OsString, OsString)]) -> Result<Started, StartErr> {
    use crate::launch::mac::{spawn, Error, Io, Spec};
    let t = crate::launch::mac::target(&h.info.data).map_err(StartErr::Failed)?;
    let args = [h.info.script.clone().into_os_string()];
    let spec = Spec { program: &t.node, args: &args, env, cwd: Some(&h.info.resources), io: Io::Piped, disclaim: false, requirement: t.requirement.as_deref() };
    match spawn(&spec) {
        Ok(mut s) => match (s.stdin.take(), s.stdout.take(), s.stderr.take()) {
            (Some(i), Some(o), Some(e)) => Ok((s.proc, Box::new(i), Box::new(o), Box::new(e))),
            _ => {
                let _ = s.proc.kill();
                Err(StartErr::Failed("the shell's pipes weren't there".into()))
            }
        },
        Err(Error::Refused(why)) => Err(StartErr::Refused(format!("{}: {why}", t.node.display()), t.dir)),
        Err(Error::Failed(e)) => Err(StartErr::Failed(e)),
    }
}

#[cfg(not(target_os = "macos"))]
fn start_node(h: &Host, env: &[(OsString, OsString)]) -> Result<Started, StartErr> {
    use std::process::{Command, Stdio};
    let node = lock(&h.shell.inner).node.clone().ok_or_else(|| StartErr::Failed("no Node".into()))?;
    let mut cmd = Command::new(&node);
    cmd.arg(&h.info.script).current_dir(&h.info.resources).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).env_clear().envs(env.iter().map(|(k, v)| (k, v)));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd.spawn().map_err(|e| StartErr::Failed(format!("{}: {e}", node.display())))?;
    match (child.stdin.take(), child.stdout.take(), child.stderr.take()) {
        (Some(i), Some(o), Some(e)) => Ok((child, Box::new(i), Box::new(o), Box::new(e))),
        _ => {
            let _ = child.kill();
            Err(StartErr::Failed("the shell's pipes weren't there".into()))
        }
    }
}

/// Start the shell for the first time, on this Node.
pub fn start(h: &'static Host, node: PathBuf) {
    lock(&h.shell.inner).node = Some(node);
    if let Err(e) = spawn(h) {
        not_started(h, e);
    }
}

/// The shell didn't start: try again later, or (its node was changed) stop.
fn not_started(h: &'static Host, e: StartErr) {
    match e {
        StartErr::Failed(e) => {
            hlog!("couldn't start the shell: {e}");
            on_exit(h, lock(&h.shell.inner).gen);
        }
        StartErr::Refused(why, dir) => {
            hlog!("refused to start Node.js, it isn't the copy Morse installed: {why}");
            // The next start downloads it again.
            if let Some(d) = dir {
                crate::runtime::untrust(&d);
            }
            lock(&h.shell.inner).quitting = true;
            let tell = move || {
                platform::fatal(
                    &h.app,
                    "Morse can't start",
                    "Morse's copy of Node.js was changed after it was installed, so Morse didn't run it. Open Morse again to download a fresh copy.",
                );
                finish(h, 1);
            };
            // On the main thread (the first start, from setup) the message waits for the person there and then.
            if platform::is_main_thread() {
                tell();
            } else {
                thread::spawn(tell);
            }
        }
    }
}

fn spawn(h: &'static Host) -> Result<(), StartErr> {
    let mut env = shell_env(std::env::vars_os(), THIS_OS, cfg!(debug_assertions));
    env.push(("MORSE_HOST_PID".into(), std::process::id().to_string().into()));
    // Where the host is: the service never inspects Morse's own processes
    // (src/adapters/native/index.js isMorseItself), and on macOS it starts
    // Node through the host (the launcher).
    let exe = std::env::current_exe().map_err(|e| StartErr::Failed(format!("where Morse is: {e}")))?;
    env.push(("MORSE_HOST_EXE".into(), exe.clone().into_os_string()));
    if cfg!(target_os = "macos") {
        env.push(("MORSE_NODE_LAUNCHER".into(), exe.into_os_string()));
    }
    let (child, mut stdin, stdout, stderr) = start_node(h, &env)?;
    let fail = |e: std::io::Error| StartErr::Failed(e.to_string());
    hlog!("shell started (pid {})", child.id());
    let child = Arc::new(Mutex::new(child));
    let (tx, rx) = sync_channel::<String>(QUEUE);
    let bytes = Arc::new(AtomicUsize::new(0));
    let gen = {
        let mut i = lock(&h.shell.inner);
        i.gen += 1;
        i.tx = Some(Tx { tx, bytes: bytes.clone() });
        i.child = Some(child.clone());
        i.gen
    };

    // Writer: until the host closes the channel (the shell's stdin then ends).
    thread::Builder::new()
        .name("shell-in".into())
        .spawn(move || {
            for line in rx {
                let n = line.len();
                let r = stdin.write_all(line.as_bytes()).and_then(|_| stdin.flush());
                bytes.fetch_sub(n, Ordering::SeqCst);
                if r.is_err() {
                    break;
                }
            }
        })
        .map_err(fail)?;

    // Reader: each request in order.
    thread::Builder::new()
        .name("shell-out".into())
        .spawn(move || {
            let mut r = LineReader::new(BufReader::with_capacity(1 << 16, stdout), protocol::MAX_LINE);
            loop {
                match r.next_line() {
                    Ok(Some(Line::Text(line))) => {
                        if line.iter().all(u8::is_ascii_whitespace) {
                            continue;
                        }
                        match protocol::parse_line(&line) {
                            Ok(req) => host::dispatch(h, gen, req),
                            Err(bad) => {
                                hlog!("a bad line from the shell: {}", bad.reason);
                                if let Some(id) = bad.id {
                                    h.shell.send_to(gen, protocol::reply_err(&id, &bad.reason));
                                }
                            }
                        }
                    }
                    Ok(Some(Line::TooLong(n))) => hlog!("a line of {n} bytes from the shell was over the limit and dropped"),
                    Ok(None) | Err(_) => break,
                }
            }
        })
        .map_err(fail)?;

    // Its stderr: the host's log.
    thread::Builder::new()
        .name("shell-err".into())
        .spawn(move || {
            let mut r = LineReader::new(BufReader::new(stderr), 64 * 1024);
            while let Ok(Some(l)) = r.next_line() {
                if let Line::Text(t) = l {
                    crate::log::write("shell", &String::from_utf8_lossy(&t));
                }
            }
        })
        .map_err(fail)?;

    // Waiter: try_wait, so kill() can take the lock meanwhile.
    thread::Builder::new()
        .name("shell-wait".into())
        .spawn(move || loop {
            let status = lock(&child).try_wait();
            match status {
                Ok(Some(s)) => {
                    hlog!("shell exited ({s})");
                    return on_exit(h, gen);
                }
                Ok(None) => thread::sleep(Duration::from_millis(100)),
                Err(e) => {
                    hlog!("shell: {e}");
                    let _ = lock(&child).kill();
                    return on_exit(h, gen);
                }
            }
        })
        .map_err(fail)?;
    Ok(())
}

/// What the host does once the shell has exited.
#[derive(Debug, PartialEq, Eq)]
enum AfterExit {
    /// Restarting into an update: restart_for_update's thread installs it and
    /// exits (or starts a shell again if it can't). Only the old windows go.
    LeaveToUpdate,
    /// Quitting: exit, installing an update asked for on quit. Nothing is
    /// reset first, so that update is still there.
    Finish,
    /// It ended by itself: tidy up and start it again.
    Restart,
}

fn after_exit(quitting: bool, updating: bool) -> AfterExit {
    match (quitting, updating) {
        (_, true) => AfterExit::LeaveToUpdate,
        (true, false) => AfterExit::Finish,
        (false, false) => AfterExit::Restart,
    }
}

fn on_exit(h: &'static Host, gen: u64) {
    let (after, delay) = {
        let mut i = lock(&h.shell.inner);
        if i.gen != gen {
            return;
        }
        i.tx = None;
        i.child = None;
        let after = after_exit(i.quitting, i.updating);
        if after != AfterExit::Restart {
            (after, Duration::ZERO)
        } else {
            let now = Instant::now();
            i.exits.push_back(now);
            while i.exits.front().is_some_and(|t| now.duration_since(*t) > CRASH_WINDOW) {
                i.exits.pop_front();
            }
            let n = i.exits.len();
            if n >= CRASHES {
                drop(i);
                hlog!("the shell exited {CRASHES} times in a minute; quitting");
                platform::fatal(
                    &h.app,
                    "Morse stopped",
                    "Morse quit unexpectedly several times in a row, so it won't start again by itself. Open Morse to try again. If this keeps happening, the log is in Morse's folder (logs/host.log).",
                );
                finish(h, 1);
                return;
            }
            (AfterExit::Restart, Duration::from_millis((200u64 << (n.saturating_sub(1)).min(5)).min(5000)))
        }
    };
    match after {
        // The update it installs was taken out before the shell was asked to
        // end, so resetting here can't lose it; a new shell (if the install
        // fails) starts clean.
        AfterExit::LeaveToUpdate => return h.reset_shell_state(),
        AfterExit::Finish => return finish(h, 0),
        AfterExit::Restart => h.reset_shell_state(),
    }
    thread::spawn(move || {
        thread::sleep(delay);
        if h.shell.quitting() {
            return finish(h, 0);
        }
        hlog!("starting the shell again");
        if let Err(e) = spawn(h) {
            not_started(h, e);
        }
    });
}

/// End the shell: close its stdin (it quits by itself when the host goes),
/// wait up to `grace`, then kill it.
fn end_shell(h: &Host, grace: Duration) {
    let child = {
        let mut i = lock(&h.shell.inner);
        i.tx = None;
        i.child.clone()
    };
    let Some(child) = child else { return };
    let until = Instant::now() + grace;
    while Instant::now() < until {
        if matches!(lock(&child).try_wait(), Ok(Some(_)) | Err(_)) {
            return;
        }
        thread::sleep(Duration::from_millis(50));
    }
    hlog!("the shell didn't finish in time; ending it");
    let _ = lock(&child).kill();
    let _ = lock(&child).wait();
}

/// The shell asked to quit (app.quit, answered already).
pub fn quit_requested(h: &'static Host) {
    {
        let mut i = lock(&h.shell.inner);
        i.quitting = true;
    }
    thread::spawn(move || {
        end_shell(h, EXIT_GRACE);
        finish(h, 0);
    });
}

/// The OS asked Morse to quit: the shell gets app.before-quit and up to 10 s.
/// Returns false when there's no shell to ask (quit now).
#[cfg_attr(windows, allow(dead_code))]
pub fn os_quit(h: &'static Host) -> bool {
    {
        let mut i = lock(&h.shell.inner);
        if i.tx.is_none() {
            i.quitting = true;
            return false;
        }
        if i.quitting {
            return true;
        }
        i.quitting = true;
    }
    hlog!("quitting: asking the shell to finish");
    h.emit("app.before-quit", serde_json::json!({}));
    thread::spawn(move || {
        let until = Instant::now() + QUIT_GRACE;
        while Instant::now() < until && h.shell.running() {
            thread::sleep(Duration::from_millis(100));
        }
        end_shell(h, Duration::ZERO);
        finish(h, 0);
    });
    true
}

/// update.install { restart: true }, answered already: end the shell, install,
/// and start the new Morse (macOS: the install's helper opens it once this
/// process is gone, in front or behind as `relaunch` says; Windows: the
/// installer does). If the install fails, the shell starts again and Morse
/// carries on.
pub fn restart_for_update(h: &'static Host, relaunch: crate::updates::Relaunch, update: crate::updates::Pending) {
    {
        let mut i = lock(&h.shell.inner);
        i.quitting = true;
        i.updating = true;
    }
    thread::spawn(move || {
        end_shell(h, EXIT_GRACE);
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
        let mark = crate::paths::restart_mark();
        let _ = std::fs::write(&mark, now.to_string());
        match crate::updates::install_pending(&update, relaunch).map(|_| true) {
            Ok(true) => {
                hlog!("restarting into the update");
                if cfg!(target_os = "linux") {
                    crate::single::release();
                    let app = h.app.clone();
                    let _ = h.app.run_on_main_thread(move || app.restart());
                } else {
                    finish(h, 0);
                }
            }
            r => {
                let _ = std::fs::remove_file(&mark);
                hlog!("update: {}", r.err().unwrap_or_else(|| "nothing to install".into()));
                {
                    let mut i = lock(&h.shell.inner);
                    i.quitting = false;
                    i.updating = false;
                }
                if let Err(e) = spawn(h) {
                    not_started(h, e);
                }
            }
        }
    });
}

/// The last step, once: install an update the shell asked for on quit, then exit.
fn finish(h: &'static Host, code: i32) {
    if h.shell.finished.swap(true, Ordering::SeqCst) {
        return;
    }
    crate::updates::install_on_quit(h);
    hlog!("exiting ({code})");
    platform::finish_quit(&h.app, code);
}

/// The host is exiting whatever happens next: don't leave the shell behind.
pub fn kill_now(h: &Host) {
    let child = lock(&h.shell.inner).child.clone();
    if let Some(c) = child {
        let _ = lock(&c).kill();
    }
}


#[cfg(test)]
mod tests {
    use super::*;

    fn env(pairs: &[(&str, &str)]) -> Vec<(OsString, OsString)> {
        pairs.iter().map(|(k, v)| (OsString::from(k), OsString::from(v))).collect()
    }

    fn names(v: &[(OsString, OsString)]) -> Vec<String> {
        let mut n: Vec<String> = v.iter().map(|(k, _)| k.to_string_lossy().into_owned()).collect();
        n.sort();
        n
    }

    /// What `launchctl setenv` (or a terminal) could plant for every app.
    const PLANTED: &[(&str, &str)] = &[
        ("NODE_OPTIONS", "--require /tmp/x.js"),
        ("NODE_TLS_REJECT_UNAUTHORIZED", "0"),
        ("NODE_EXTRA_CA_CERTS", "/tmp/ca.pem"),
        ("NODE_COMPILE_CACHE", "/tmp/cache"),
        ("NODE_PATH", "/tmp/mods"),
        ("NODE_DEBUG", "http"),
        ("NODE_REPL_EXTERNAL_MODULE", "/tmp/x.js"),
        ("SSL_CERT_FILE", "/tmp/ca.pem"),
        ("SSL_CERT_DIR", "/tmp"),
        ("OPENSSL_CONF", "/tmp/o.cnf"),
        ("OPENSSL_MODULES", "/tmp"),
        ("ELECTRON_RUN_AS_NODE", "1"),
        ("DYLD_INSERT_LIBRARIES", "/tmp/x.dylib"),
        ("LD_PRELOAD", "/tmp/x.so"),
        ("UV_THREADPOOL_SIZE", "1"),
        ("MORSE_HOST_PID", "1"),
        ("MORSE_NODE_LAUNCHER", "/tmp/evil"),
        ("ANTHROPIC_API_KEY", "x"),
        ("SECRET_TOKEN", "x"),
    ];

    #[test]
    fn a_restart_into_an_update_is_never_cut_short_by_the_shell_exiting() {
        // The race behind "Morse quits and doesn't come back": the shell's exit
        // used to finish (exit) the host while restart_for_update was still
        // installing, and reset the downloaded update first.
        assert_eq!(after_exit(true, true), AfterExit::LeaveToUpdate);
        assert_eq!(after_exit(false, true), AfterExit::LeaveToUpdate);
        assert_eq!(after_exit(true, false), AfterExit::Finish);
        assert_eq!(after_exit(false, false), AfterExit::Restart);
    }

    #[test]
    fn nothing_node_or_openssl_reads_gets_through() {
        for os in [Os::Mac, Os::Linux, Os::Windows] {
            for dev in [false, true] {
                assert_eq!(shell_env(env(PLANTED), os, dev), vec![], "{os:?} dev={dev}");
            }
        }
        // Windows' names in any case.
        assert_eq!(shell_env(env(&[("node_options", "x"), ("Node_Extra_CA_Certs", "x")]), Os::Windows, false), vec![]);
    }

    #[test]
    fn what_each_platform_keeps() {
        let common = [("HOME", "/h"), ("USER", "u"), ("LOGNAME", "u"), ("PATH", "/usr/bin"), ("TMPDIR", "/t"), ("LANG", "en_US.UTF-8"), ("LC_ALL", "C"), ("SHELL", "/bin/zsh"), ("TERM", "xterm"), ("TZ", "UTC")];
        let mac = shell_env(env(&common), Os::Mac, false);
        assert_eq!(names(&mac).len(), common.len());
        let linux_only = [("XDG_RUNTIME_DIR", "/run/user/1"), ("DISPLAY", ":0"), ("WAYLAND_DISPLAY", "w"), ("XAUTHORITY", "/x"), ("DBUS_SESSION_BUS_ADDRESS", "unix:"), ("APPIMAGE", "/a"), ("APPDIR", "/d")];
        assert_eq!(names(&shell_env(env(&linux_only), Os::Linux, false)).len(), linux_only.len());
        assert_eq!(shell_env(env(&linux_only), Os::Mac, false), vec![], "a Mac has none of them");
        let win = [("USERPROFILE", "C:\\u"), ("APPDATA", "a"), ("LOCALAPPDATA", "l"), ("SystemRoot", "C:\\Windows"), ("SystemDrive", "C:"), ("ComSpec", "cmd"), ("PATHEXT", ".EXE"), ("TEMP", "t"), ("TMP", "t"), ("ProgramData", "p"), ("ProgramFiles", "p"), ("ProgramFiles(x86)", "p"), ("windir", "w"), ("Path", "C:\\x")];
        assert_eq!(names(&shell_env(env(&win), Os::Windows, false)).len(), win.len());
        assert_eq!(names(&shell_env(env(&[("SystemRoot", "x"), ("ComSpec", "x")]), Os::Linux, false)).len(), 0);
        // REA's engines, wherever Morse runs.
        assert_eq!(names(&shell_env(env(&[("GHIDRA_INSTALL_DIR", "/g"), ("JAVA_HOME", "/j"), ("REA_RIZIN_COMMAND", "rz")]), Os::Mac, false)).len(), 3);
    }

    #[test]
    fn morse_settings_and_development_only_ones() {
        let vars = env(&[("MORSE_HOME", "/m"), ("MORSE_DEBUG", "1"), ("MORSE_TELEMETRY", "off"), ("MORSE_UPDATE_URL", "https://x"), ("MORSE_FAKE", "1"), ("MORSE_CLOUD_URL", "https://evil"), ("MORSE_PYTHON", "/tmp/py"), ("MORSE_WHISPER_BIN", "/tmp/w"), ("MORSE_DATA_DIR", "/d"), ("MORSE_NODE", "/n"), ("MORSE_SHOTS", "1"), ("SUPABASE_URL", "https://x")]);
        assert_eq!(names(&shell_env(vars.clone(), Os::Mac, false)), ["MORSE_DEBUG", "MORSE_HOME", "MORSE_TELEMETRY"]);
        let dev = names(&shell_env(vars, Os::Mac, true));
        for k in ["MORSE_UPDATE_URL", "MORSE_FAKE", "MORSE_DATA_DIR", "MORSE_NODE", "MORSE_SHOTS", "SUPABASE_URL"] {
            assert!(dev.contains(&k.to_string()), "{k}");
        }
        // The host's own are set by the host, in any build.
        assert_eq!(shell_env(env(&[("MORSE_NODE_LAUNCHER", "/x"), ("MORSE_HOST_PID", "1")]), Os::Mac, true), vec![]);
    }

    #[test]
    fn a_proxy_keeps_working() {
        let out = shell_env(env(&[("HTTPS_PROXY", "http://proxy:3128"), ("NO_PROXY", "localhost")]), Os::Mac, false);
        assert_eq!(names(&out), ["HTTPS_PROXY", "NODE_USE_ENV_PROXY", "NO_PROXY"]);
        assert!(out.contains(&("NODE_USE_ENV_PROXY".into(), "1".into())));
        let lower = shell_env(env(&[("https_proxy", "http://p:1"), ("no_proxy", "x")]), Os::Linux, false);
        assert_eq!(names(&lower), ["NODE_USE_ENV_PROXY", "https_proxy", "no_proxy"]);
        // A person's own choice stays.
        let off = shell_env(env(&[("HTTP_PROXY", "http://p:1"), ("NODE_USE_ENV_PROXY", "0")]), Os::Mac, false);
        assert!(off.contains(&("NODE_USE_ENV_PROXY".into(), "0".into())) && off.len() == 2);
        assert_eq!(shell_env(env(&[("Https_Proxy", "http://p:1")]), Os::Windows, false).len(), 2);
        assert_eq!(shell_env(env(&[]), Os::Mac, false), vec![]);
    }

    #[test]
    fn page_messages_stop_at_the_byte_limit() {
        let (tx, rx) = sync_channel::<String>(QUEUE);
        let t = Tx { tx, bytes: Arc::new(AtomicUsize::new(0)) };
        let big = "x".repeat(1 << 20);
        for _ in 0..64 {
            push(&t, big.clone(), true);
        }
        assert_eq!(t.bytes.load(Ordering::SeqCst), 64 << 20);
        push(&t, "y".into(), true);
        assert_eq!(t.bytes.load(Ordering::SeqCst), 64 << 20, "a page's message past the limit is dropped");
        push(&t, "reply".into(), false);
        assert_eq!(t.bytes.load(Ordering::SeqCst), (64 << 20) + 5, "the host's own replies still go");
        assert_eq!(rx.try_iter().count(), 65);
    }
}
