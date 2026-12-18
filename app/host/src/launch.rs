//! Starting Node on a Mac (docs/dev/native-host.md, "Starting Node on a Mac").
//!
//! Node lives in `<data>/runtime`, a folder this user can write to, and what it
//! runs counts as Morse's for macOS's permissions (Accessibility, Screen
//! Recording, Apple Events, the microphone). So on a Mac, Node is never started
//! straight from that path:
//!
//! - The host starts the shell itself (shell.rs), and every other Node goes
//!   through the host binary as a launcher:
//!   `<host> --morse-node-launch [--disclaim] -- <node's arguments>`.
//!   The host tells the shell where it is (MORSE_NODE_LAUNCHER); the service
//!   and the backend inherit it.
//! - Node is started suspended (POSIX_SPAWN_START_SUSPENDED: none of its code
//!   has run), the running process is checked against the requirement pinned in
//!   runtime.json (Apple's Developer ID chain, the Node.js Foundation's team and
//!   the exact cdhash), and only then resumed. Anything else is killed.
//! - `--disclaim`: the child is responsible for itself
//!   (responsibility_spawnattrs_setdisclaim), so it doesn't get Morse's
//!   permissions. For npm, npx and REA, which don't need them. If this macOS
//!   can't do that, a disclaimed launch fails rather than run with them.
//! - The launcher passes signals on to the child and exits as it did.
//!
//! Windows and Linux have no such boundary between programs of one user; there
//! the install-time SHA-256 is the check, and the launcher isn't used.

use std::ffi::{OsStr, OsString};

/// The launcher's first argument.
pub const FLAG: &str = "--morse-node-launch";
/// The most arguments the launcher passes on.
const MAX_ARGS: usize = 4096;

#[derive(Debug, PartialEq, Eq)]
pub struct Launch {
    pub disclaim: bool,
    pub args: Vec<OsString>,
}

/// The host's arguments (without its own path). None: not a launcher run.
pub fn parse(args: &[OsString]) -> Option<Result<Launch, String>> {
    if args.first().map(OsString::as_os_str) != Some(OsStr::new(FLAG)) {
        return None;
    }
    let mut disclaim = false;
    let mut it = args[1..].iter();
    loop {
        match it.next() {
            None => return Some(Err("the launcher needs `--` before Node's arguments".into())),
            Some(a) if a == "--" => break,
            Some(a) if a == "--disclaim" && !disclaim => disclaim = true,
            Some(a) => return Some(Err(format!("the launcher doesn't know {}", a.to_string_lossy()))),
        }
    }
    let args: Vec<OsString> = it.cloned().collect();
    if args.len() > MAX_ARGS {
        return Some(Err("too many arguments".into()));
    }
    Some(Ok(Launch { disclaim, args }))
}

/// Run as the launcher. Returns the exit code (the child's, or the launcher's own).
pub fn run(r: Result<Launch, String>) -> i32 {
    let l = match r {
        Ok(l) => l,
        Err(e) => {
            eprintln!("Morse: {e}");
            return 2;
        }
    };
    #[cfg(target_os = "macos")]
    {
        mac::launch(l)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = l;
        eprintln!("Morse: the Node.js launcher is for macOS only");
        2
    }
}

/// MORSE_NODE: a Node to use instead of the pinned one (development builds only).
pub fn dev_node() -> Option<std::path::PathBuf> {
    if !cfg!(debug_assertions) {
        return None;
    }
    std::env::var_os("MORSE_NODE").filter(|v| !v.is_empty()).map(std::path::PathBuf::from).filter(|p| p.is_absolute())
}

#[cfg(target_os = "macos")]
pub mod mac {
    use super::Launch;
    use crate::runtime::{self, Manifest};
    use std::ffi::{c_char, c_int, c_void, CString, OsString};
    use std::fs::File;
    use std::io;
    use std::os::fd::FromRawFd;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::process::ExitStatusExt;
    use std::path::{Path, PathBuf};
    use std::process::ExitStatus;
    use std::ptr::{null, null_mut};

    /// The node Morse runs and the requirement it must meet (None: a
    /// development build's MORSE_NODE, which is run as it is).
    pub struct Target {
        pub node: PathBuf,
        pub dir: Option<PathBuf>,
        pub requirement: Option<String>,
    }

    pub fn target(data: &Path) -> Result<Target, String> {
        if let Some(node) = super::dev_node() {
            return Ok(Target { node, dir: None, requirement: None });
        }
        let m = Manifest::parse(runtime::MANIFEST)?;
        let pin = m.pin()?;
        let dir = runtime::install_dir(data, &m);
        if !runtime::installed(&dir, &pin.sha256) {
            return Err("Node.js isn't installed. Open Morse to set it up again.".into());
        }
        Ok(Target { node: runtime::node_in(&dir), requirement: Some(m.requirement()?), dir: Some(dir) })
    }

    pub enum Io {
        /// The launcher's own stdin, stdout and stderr (and any other open descriptor it was given).
        Inherit,
        /// Three new pipes (the host's shell); nothing else of the host's is passed on.
        Piped,
    }

    pub struct Spec<'a> {
        pub program: &'a Path,
        pub args: &'a [OsString],
        pub env: &'a [(OsString, OsString)],
        pub cwd: Option<&'a Path>,
        pub io: Io,
        pub disclaim: bool,
        pub requirement: Option<&'a str>,
    }

    pub enum Error {
        /// The running program isn't the one pinned: killed before it ran.
        Refused(String),
        Failed(String),
    }

    pub struct Spawned {
        pub proc: Proc,
        pub stdin: Option<File>,
        pub stdout: Option<File>,
        pub stderr: Option<File>,
    }

    /// A child started here: what shell.rs needs of std's Child.
    pub struct Proc {
        pid: libc::pid_t,
        status: Option<ExitStatus>,
    }

    impl Proc {
        pub fn id(&self) -> u32 {
            self.pid as u32
        }

        pub fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
            if let Some(s) = self.status {
                return Ok(Some(s));
            }
            let mut st: c_int = 0;
            let r = unsafe { libc::waitpid(self.pid, &mut st, libc::WNOHANG) };
            match r {
                -1 => Err(io::Error::last_os_error()),
                0 => Ok(None),
                _ => {
                    let s = ExitStatus::from_raw(st);
                    self.status = Some(s);
                    Ok(Some(s))
                }
            }
        }

        pub fn wait(&mut self) -> io::Result<ExitStatus> {
            if let Some(s) = self.status {
                return Ok(s);
            }
            loop {
                let mut st: c_int = 0;
                let r = unsafe { libc::waitpid(self.pid, &mut st, 0) };
                if r == -1 {
                    let e = io::Error::last_os_error();
                    if e.kind() == io::ErrorKind::Interrupted {
                        continue;
                    }
                    return Err(e);
                }
                let s = ExitStatus::from_raw(st);
                self.status = Some(s);
                return Ok(s);
            }
        }

        /// SIGKILL, unless it has been waited for already (its pid may be another's by now).
        pub fn kill(&mut self) -> io::Result<()> {
            if self.status.is_some() {
                return Ok(());
            }
            if unsafe { libc::kill(self.pid, libc::SIGKILL) } == -1 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        }
    }

    #[repr(C)]
    struct Opaque([u8; 0]);

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFTypeDictionaryKeyCallBacks: Opaque;
        static kCFTypeDictionaryValueCallBacks: Opaque;
        fn CFNumberCreate(alloc: *const c_void, kind: isize, value: *const c_void) -> *const c_void;
        fn CFDictionaryCreate(alloc: *const c_void, keys: *const *const c_void, values: *const *const c_void, n: isize, kc: *const Opaque, vc: *const Opaque) -> *const c_void;
        fn CFStringCreateWithBytes(alloc: *const c_void, bytes: *const u8, n: isize, encoding: u32, external: u8) -> *const c_void;
        fn CFRelease(p: *const c_void);
    }

    #[link(name = "Security", kind = "framework")]
    extern "C" {
        static kSecGuestAttributePid: *const c_void;
        fn SecCodeCopyGuestWithAttributes(host: *const c_void, attrs: *const c_void, flags: u32, guest: *mut *const c_void) -> i32;
        fn SecRequirementCreateWithString(text: *const c_void, flags: u32, req: *mut *const c_void) -> i32;
        fn SecCodeCheckValidity(code: *const c_void, flags: u32, req: *const c_void) -> i32;
    }

    const K_CF_NUMBER_SINT32: isize = 3;
    const K_CF_STRING_UTF8: u32 = 0x0800_0100;

    /// Released when dropped.
    struct Cf(*const c_void);
    impl Drop for Cf {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CFRelease(self.0) }
            }
        }
    }

    /// Does the running process `pid` (a child of this one, suspended, not
    /// waited for, so the pid can't be anyone else's) meet `requirement`?
    /// The kernel's view of what it runs is checked, not the file on disk, so
    /// swapping the file after the start changes nothing.
    pub fn verify(pid: libc::pid_t, requirement: &str) -> Result<(), String> {
        unsafe {
            let n = Cf(CFNumberCreate(null(), K_CF_NUMBER_SINT32, &pid as *const libc::pid_t as *const c_void));
            if n.0.is_null() {
                return Err("out of memory".into());
            }
            let keys = [kSecGuestAttributePid];
            let values = [n.0];
            let attrs = Cf(CFDictionaryCreate(null(), keys.as_ptr(), values.as_ptr(), 1, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks));
            if attrs.0.is_null() {
                return Err("out of memory".into());
            }
            let mut code: *const c_void = null();
            let s = SecCodeCopyGuestWithAttributes(null(), attrs.0, 0, &mut code);
            let code = Cf(code);
            if s != 0 || code.0.is_null() {
                return Err(format!("macOS couldn't read its signature (OSStatus {s})"));
            }
            let text = Cf(CFStringCreateWithBytes(null(), requirement.as_ptr(), requirement.len() as isize, K_CF_STRING_UTF8, 0));
            if text.0.is_null() {
                return Err("out of memory".into());
            }
            let mut req: *const c_void = null();
            let s = SecRequirementCreateWithString(text.0, 0, &mut req);
            let req = Cf(req);
            if s != 0 || req.0.is_null() {
                return Err(format!("a bad requirement (OSStatus {s})"));
            }
            let s = SecCodeCheckValidity(code.0, 0, req.0);
            if s != 0 {
                return Err(format!("its signature isn't the one Morse pinned (OSStatus {s})"));
            }
        }
        Ok(())
    }

    fn cstr(b: &[u8]) -> Result<CString, Error> {
        CString::new(b).map_err(|_| Error::Failed("an argument holds a NUL byte".into()))
    }

    fn os_err(what: &str, e: io::Error) -> Error {
        Error::Failed(format!("{what}: {e}"))
    }

    /// Descriptors closed when dropped.
    struct Fds(Vec<c_int>);
    impl Drop for Fds {
        fn drop(&mut self) {
            for fd in self.0.drain(..) {
                unsafe { libc::close(fd) };
            }
        }
    }

    fn pipe() -> io::Result<(c_int, c_int)> {
        let mut p = [0 as c_int; 2];
        if unsafe { libc::pipe(p.as_mut_ptr()) } == -1 {
            return Err(io::Error::last_os_error());
        }
        for fd in p {
            unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) };
        }
        Ok((p[0], p[1]))
    }

    type Disclaim = unsafe extern "C" fn(*mut libc::posix_spawnattr_t, c_int) -> c_int;

    fn disclaim_fn() -> Option<Disclaim> {
        let p = unsafe { libc::dlsym(libc::RTLD_DEFAULT, c"responsibility_spawnattrs_setdisclaim".as_ptr()) };
        (!p.is_null()).then(|| unsafe { std::mem::transmute::<*mut c_void, Disclaim>(p) })
    }

    /// Start `spec.program` suspended, check it against `spec.requirement`, and
    /// resume it; or kill it, unrun, and say why.
    pub fn spawn(spec: &Spec) -> Result<Spawned, Error> {
        let prog = cstr(spec.program.as_os_str().as_bytes())?;
        let mut argv_c = vec![prog.clone()];
        for a in spec.args {
            argv_c.push(cstr(a.as_bytes())?);
        }
        let mut argv: Vec<*mut c_char> = argv_c.iter().map(|c| c.as_ptr() as *mut c_char).collect();
        argv.push(null_mut());
        let mut env_c = Vec::with_capacity(spec.env.len());
        for (k, v) in spec.env {
            let mut b = k.as_bytes().to_vec();
            b.push(b'=');
            b.extend_from_slice(v.as_bytes());
            env_c.push(cstr(&b)?);
        }
        let mut envp: Vec<*mut c_char> = env_c.iter().map(|c| c.as_ptr() as *mut c_char).collect();
        envp.push(null_mut());
        let cwd = spec.cwd.map(|c| cstr(c.as_os_str().as_bytes())).transpose()?;

        // The child's ends (closed here once it has them) and ours.
        let mut theirs = Fds(Vec::new());
        let mut ours: Vec<File> = Vec::new();
        if matches!(spec.io, Io::Piped) {
            for i in 0..3 {
                let (r, w) = pipe().map_err(|e| os_err("pipe", e))?;
                let (child, parent) = if i == 0 { (r, w) } else { (w, r) };
                theirs.0.push(child);
                ours.push(unsafe { File::from_raw_fd(parent) });
            }
        }

        let mut pid: libc::pid_t = 0;
        unsafe {
            let mut fa: libc::posix_spawn_file_actions_t = std::mem::zeroed();
            let mut at: libc::posix_spawnattr_t = std::mem::zeroed();
            if libc::posix_spawn_file_actions_init(&mut fa) != 0 || libc::posix_spawnattr_init(&mut at) != 0 {
                return Err(Error::Failed("couldn't set up the start".into()));
            }
            struct Attrs(*mut libc::posix_spawn_file_actions_t, *mut libc::posix_spawnattr_t);
            impl Drop for Attrs {
                fn drop(&mut self) {
                    unsafe {
                        libc::posix_spawn_file_actions_destroy(self.0);
                        libc::posix_spawnattr_destroy(self.1);
                    }
                }
            }
            let _attrs = Attrs(&mut fa, &mut at);

            let mut flags = libc::POSIX_SPAWN_START_SUSPENDED | libc::POSIX_SPAWN_SETSIGMASK | libc::POSIX_SPAWN_SETSIGDEF;
            if matches!(spec.io, Io::Piped) {
                // Only the three pipes: none of the host's own descriptors.
                flags |= libc::POSIX_SPAWN_CLOEXEC_DEFAULT;
                for (i, fd) in theirs.0.iter().enumerate() {
                    if libc::posix_spawn_file_actions_adddup2(&mut fa, *fd, i as c_int) != 0 {
                        return Err(Error::Failed("couldn't set up the pipes".into()));
                    }
                }
            }
            if let Some(c) = &cwd {
                if libc::posix_spawn_file_actions_addchdir_np(&mut fa, c.as_ptr()) != 0 {
                    return Err(Error::Failed("couldn't set up the folder".into()));
                }
            }
            // As libuv starts a child: no signal blocked, every one at its default.
            let mut none: libc::sigset_t = std::mem::zeroed();
            let mut all: libc::sigset_t = std::mem::zeroed();
            libc::sigemptyset(&mut none);
            libc::sigfillset(&mut all);
            libc::posix_spawnattr_setsigmask(&mut at, &none);
            libc::posix_spawnattr_setsigdefault(&mut at, &all);
            if libc::posix_spawnattr_setflags(&mut at, flags as libc::c_short) != 0 {
                return Err(Error::Failed("couldn't set up the start".into()));
            }
            if spec.disclaim {
                let Some(f) = disclaim_fn() else {
                    return Err(Error::Failed("this version of macOS can't start a program without Morse's permissions".into()));
                };
                if f(&mut at, 1) != 0 {
                    return Err(Error::Failed("couldn't start it without Morse's permissions".into()));
                }
            }
            let rc = libc::posix_spawn(&mut pid, prog.as_ptr(), &fa, &at, argv.as_ptr(), envp.as_ptr());
            drop(theirs);
            if rc != 0 {
                return Err(os_err(&spec.program.display().to_string(), io::Error::from_raw_os_error(rc)));
            }
        }
        let mut proc = Proc { pid, status: None };
        if let Some(req) = spec.requirement {
            if let Err(why) = verify(pid, req) {
                let _ = proc.kill();
                let _ = proc.wait();
                return Err(Error::Refused(why));
            }
        }
        unsafe { libc::kill(pid, libc::SIGCONT) };
        let mut it = ours.into_iter();
        Ok(Spawned { proc, stdin: it.next(), stdout: it.next(), stderr: it.next() })
    }

    /// What the launcher passes on to the child.
    const FORWARDED: [c_int; 8] = [libc::SIGTERM, libc::SIGINT, libc::SIGHUP, libc::SIGQUIT, libc::SIGUSR1, libc::SIGUSR2, libc::SIGWINCH, libc::SIGALRM];

    fn forwarded_set() -> libc::sigset_t {
        unsafe {
            let mut set: libc::sigset_t = std::mem::zeroed();
            libc::sigemptyset(&mut set);
            for s in FORWARDED {
                libc::sigaddset(&mut set, s);
            }
            set
        }
    }

    /// The launcher's parent must be the pinned Node: Morse's shell, service or
    /// backend asking for another Node. Without this, any program of this user
    /// could run `open -a Morse --args --morse-node-launch -- -e <code>`: macOS
    /// starts that as Morse, so the code would run with Morse's permissions.
    /// Started that way (by launchd) or by any other program, the parent isn't
    /// the pinned Node and the launch is refused. A program that starts the
    /// pinned Node itself gains nothing: that Node, and anything it launches,
    /// counts as that program's for macOS's permissions, not Morse's. A parent
    /// that exits makes launchd (pid 1) the parent, which is refused too.
    pub fn check_parent(requirement: &str) -> Result<(), String> {
        let ppid = unsafe { libc::getppid() };
        if ppid <= 1 {
            return Err("nothing of Morse's started it".into());
        }
        verify(ppid, requirement).map_err(|e| format!("the program that started it isn't Morse's Node.js: {e}"))
    }

    /// `<host> --morse-node-launch [--disclaim] -- <args>`.
    pub fn launch(l: Launch) -> i32 {
        let t = match target(&crate::paths::data_dir()) {
            Ok(t) => t,
            Err(e) => {
                eprintln!("Morse: {e}");
                return 127;
            }
        };
        // Only Morse's own Node may use the launcher (see `check_parent`).
        if let Some(req) = t.requirement.as_deref() {
            if let Err(why) = check_parent(req) {
                eprintln!("Morse didn't start Node.js: the launcher only runs for Morse itself ({why}).");
                return 126;
            }
        }
        // From here a signal waits for the child (the child starts with none blocked).
        let set = forwarded_set();
        unsafe { libc::pthread_sigmask(libc::SIG_BLOCK, &set, null_mut()) };
        let env: Vec<(OsString, OsString)> = std::env::vars_os().collect();
        let spec = Spec { program: &t.node, args: &l.args, env: &env, cwd: None, io: Io::Inherit, disclaim: l.disclaim, requirement: t.requirement.as_deref() };
        let mut child = match spawn(&spec) {
            Ok(s) => s.proc,
            Err(Error::Refused(why)) => {
                eprintln!("Morse didn't start Node.js: {} isn't the copy Morse installed ({why}). Quit Morse and open it again to download it again.", t.node.display());
                return 126;
            }
            Err(Error::Failed(e)) => {
                eprintln!("Morse couldn't start Node.js: {e}");
                return 127;
            }
        };
        let pid = child.pid;
        let _ = std::thread::Builder::new().name("signals".into()).spawn(move || loop {
            let mut sig: c_int = 0;
            if unsafe { libc::sigwait(&set, &mut sig) } == 0 {
                unsafe { libc::kill(pid, sig) };
            }
        });
        match child.wait() {
            Ok(s) => match (s.code(), s.signal()) {
                (Some(code), _) => code,
                (None, Some(sig)) => die_by(sig),
                _ => 1,
            },
            Err(e) => {
                eprintln!("Morse: lost Node.js: {e}");
                1
            }
        }
    }

    /// End the way the child did: by the same signal.
    fn die_by(sig: c_int) -> i32 {
        unsafe {
            libc::signal(sig, libc::SIG_DFL);
            let mut set: libc::sigset_t = std::mem::zeroed();
            libc::sigemptyset(&mut set);
            libc::sigaddset(&mut set, sig);
            libc::pthread_sigmask(libc::SIG_UNBLOCK, &set, null_mut());
            libc::raise(sig);
        }
        128 + sig
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn os(a: &[&str]) -> Vec<OsString> {
        a.iter().map(OsString::from).collect()
    }

    #[test]
    fn launcher_arguments() {
        assert_eq!(parse(&os(&[])), None);
        assert_eq!(parse(&os(&["--login"])), None, "a normal start");
        assert_eq!(parse(&os(&["x", FLAG, "--"])), None, "only as the first argument");
        assert_eq!(parse(&os(&[FLAG, "--", "a.js", "--x"])), Some(Ok(Launch { disclaim: false, args: os(&["a.js", "--x"]) })));
        assert_eq!(parse(&os(&[FLAG, "--disclaim", "--", "npm-cli.js", "ci"])), Some(Ok(Launch { disclaim: true, args: os(&["npm-cli.js", "ci"]) })));
        // After `--`, everything is Node's, even what looks like the launcher's.
        assert_eq!(parse(&os(&[FLAG, "--", "--disclaim", "--"])), Some(Ok(Launch { disclaim: false, args: os(&["--disclaim", "--"]) })));
        assert_eq!(parse(&os(&[FLAG, "--"])), Some(Ok(Launch { disclaim: false, args: vec![] })));
        assert!(matches!(parse(&os(&[FLAG])), Some(Err(_))), "`--` is required");
        assert!(matches!(parse(&os(&[FLAG, "a.js"])), Some(Err(_))));
        assert!(matches!(parse(&os(&[FLAG, "--disclaim"])), Some(Err(_))));
        assert!(matches!(parse(&os(&[FLAG, "--disclaim", "--disclaim", "--"])), Some(Err(_))));
        assert!(matches!(parse(&os(&[FLAG, "--node", "/tmp/evil", "--"])), Some(Err(_))), "the launcher picks the node, never the caller");
        let many: Vec<OsString> = [FLAG, "--"].iter().map(OsString::from).chain(std::iter::repeat_n(OsString::from("a"), MAX_ARGS + 1)).collect();
        assert!(matches!(parse(&many), Some(Err(_))));
        assert!(matches!(run(Err("x".into())), 2));
    }

    #[cfg(target_os = "macos")]
    mod mac_tests {
        use super::super::mac::*;
        use std::ffi::OsString;
        use std::io::Read;
        use std::path::{Path, PathBuf};

        fn scratch(name: &str) -> PathBuf {
            let d = std::env::temp_dir().join(format!("morse-launch-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&d);
            std::fs::create_dir_all(&d).unwrap();
            d
        }

        fn run(program: &Path, args: &[&str], requirement: Option<&str>, disclaim: bool) -> Result<(String, i32), String> {
            let args: Vec<OsString> = args.iter().map(OsString::from).collect();
            let env = vec![(OsString::from("PATH"), OsString::from("/usr/bin:/bin"))];
            let spec = Spec { program, args: &args, env: &env, cwd: Some(Path::new("/")), io: Io::Piped, disclaim, requirement };
            match spawn(&spec) {
                Ok(mut s) => {
                    drop(s.stdin.take());
                    let mut out = String::new();
                    s.stdout.take().unwrap().read_to_string(&mut out).unwrap();
                    let st = s.proc.wait().unwrap();
                    Ok((out, st.code().unwrap_or(-1)))
                }
                Err(Error::Refused(w)) => Err(format!("refused: {w}")),
                Err(Error::Failed(w)) => Err(format!("failed: {w}")),
            }
        }

        #[test]
        fn starts_suspended_checks_and_resumes() {
            // /bin/sh is Apple's: it meets "anchor apple", and nothing else.
            let (out, code) = run(Path::new("/bin/sh"), &["-c", "echo ran; pwd; exit 3"], Some("anchor apple"), false).unwrap();
            assert_eq!((out.as_str(), code), ("ran\n/\n", 3));
            let r = run(Path::new("/bin/sh"), &["-c", "echo SHOULD-NOT-RUN"], Some("anchor apple generic and certificate leaf[subject.OU] = \"HX7739G8FX\""), false);
            assert!(r.as_ref().is_err_and(|e| e.starts_with("refused")), "{r:?}");
            // Without Morse's permissions, when asked.
            let (out, _) = run(Path::new("/bin/sh"), &["-c", "echo disclaimed"], Some("anchor apple"), true).unwrap();
            assert_eq!(out, "disclaimed\n");
        }

        #[test]
        fn an_ad_hoc_copy_is_refused_before_it_runs() {
            let d = scratch("adhoc");
            let copy = d.join("sh");
            std::fs::copy("/bin/sh", &copy).unwrap();
            let ok = std::process::Command::new("codesign").args(["-f", "-s", "-"]).arg(&copy).output().is_ok_and(|o| o.status.success());
            if ok {
                let marker = d.join("ran");
                let r = run(&copy, &["-c", &format!("touch {}", marker.display())], Some("anchor apple"), false);
                assert!(r.as_ref().is_err_and(|e| e.starts_with("refused")), "{r:?}");
                std::thread::sleep(std::time::Duration::from_millis(200));
                assert!(!marker.exists(), "it never ran");
            }
            let _ = std::fs::remove_dir_all(&d);
        }

        #[test]
        fn only_the_pinned_node_may_use_the_launcher() {
            // This test's parent is cargo, not the Node.js Foundation's node.
            let node = "anchor apple generic and certificate leaf[subject.OU] = \"HX7739G8FX\"";
            let r = check_parent(node);
            assert!(r.as_ref().is_err_and(|e| e.contains("isn't Morse's Node.js")), "{r:?}");
        }

        #[test]
        fn a_missing_program_fails() {
            assert!(run(Path::new("/nonexistent/node"), &[], Some("anchor apple"), false).is_err_and(|e| e.starts_with("failed")));
        }
    }
}
