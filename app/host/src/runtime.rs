//! Node.js, downloaded once on first launch (docs/dev/native-host.md, "Node
//! on first launch").
//!
//! - The archive for this platform is pinned in app/host/runtime.json (URL and
//!   SHA-256), compiled in. HTTPS only, redirects only to HTTPS.
//! - It downloads to `<data>/runtime/` (resumed after a break), is hashed whole
//!   and refused on a mismatch, before anything in it is opened.
//! - Only what Morse runs is unpacked: node, and npm with its launchers. Every
//!   entry is checked: no absolute paths, no `..`, links only to places inside
//!   the folder, nothing written through a link.
//! - It's unpacked into a temporary folder, renamed into place, and marked
//!   with `.ok` (holding the hash) last. A folder without a matching `.ok` is
//!   not trusted and is done again. Other versions are removed afterwards.
//! - On a Mac, `.ok` isn't enough: `<data>` is this user's to change, and what
//!   Node runs counts as Morse's for macOS's permissions. runtime.json also pins
//!   each Mac node's code signature (`team`, and `cdhash` per archive), and
//!   every start of Node checks the running process against it (launch.rs).

use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

pub const MANIFEST: &str = include_str!("../runtime.json");

/// The biggest archive the host takes, and the most it unpacks.
const MAX_ARCHIVE: u64 = 256 * 1024 * 1024;
const MAX_UNPACKED: u64 = 1024 * 1024 * 1024;
const MAX_ENTRIES: usize = 50_000;

#[derive(Deserialize, Debug, Clone)]
pub struct Manifest {
    pub version: String,
    /// The Developer ID team that signs Node.js for macOS (the Node.js Foundation's).
    #[serde(default)]
    pub team: Option<String>,
    pub files: HashMap<String, Pin>,
}

#[derive(Deserialize, Debug, Clone, PartialEq)]
pub struct Pin {
    pub url: String,
    pub sha256: String,
    /// macOS only: the cdhash of the archive's bin/node (40 lowercase hex digits).
    #[serde(default)]
    pub cdhash: Option<String>,
}

fn team_ok(t: &str) -> bool {
    t.len() == 10 && t.bytes().all(|b| b.is_ascii_digit() || b.is_ascii_uppercase())
}

fn cdhash_ok(c: &str) -> bool {
    c.len() == 40 && c.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

/// The code requirement a running node must meet on a Mac: Apple's Developer
/// ID chain, the Node.js Foundation's team, and exactly the binary pinned.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn requirement(team: &str, cdhash: &str) -> Result<String, String> {
    if !team_ok(team) {
        return Err("runtime.json: a bad team".into());
    }
    if !cdhash_ok(cdhash) {
        return Err("runtime.json: a bad cdhash".into());
    }
    Ok(format!("anchor apple generic and certificate leaf[subject.OU] = \"{team}\" and cdhash H\"{cdhash}\""))
}

impl Manifest {
    pub fn parse(s: &str) -> Result<Manifest, String> {
        let m: Manifest = serde_json::from_str(s).map_err(|e| format!("runtime.json: {e}"))?;
        let version_ok = !m.version.is_empty() && m.version.len() <= 32 && m.version.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-');
        if !version_ok {
            return Err("runtime.json: a bad version".into());
        }
        for (k, p) in &m.files {
            let u = url::Url::parse(&p.url).map_err(|_| format!("runtime.json: {k}: a bad URL"))?;
            if u.scheme() != "https" {
                return Err(format!("runtime.json: {k}: not an https URL"));
            }
            if p.sha256.len() != 64 || !p.sha256.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()) {
                return Err(format!("runtime.json: {k}: sha256 isn't 64 lowercase hex digits"));
            }
            if k.starts_with("darwin-") {
                // A Mac's node is checked against its signature at every start.
                if !p.cdhash.as_deref().is_some_and(cdhash_ok) {
                    return Err(format!("runtime.json: {k}: cdhash isn't 40 lowercase hex digits"));
                }
                if !m.team.as_deref().is_some_and(team_ok) {
                    return Err("runtime.json: a Mac's node needs the team that signs it".into());
                }
            } else if p.cdhash.is_some() {
                return Err(format!("runtime.json: {k}: a cdhash is for a Mac's node only"));
            }
        }
        Ok(m)
    }

    /// This platform's node's code requirement (macOS).
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub fn requirement(&self) -> Result<String, String> {
        let pin = self.pin()?;
        requirement(self.team.as_deref().unwrap_or(""), pin.cdhash.as_deref().unwrap_or(""))
    }

    pub fn pin(&self) -> Result<&Pin, String> {
        self.files.get(platform_key()).ok_or_else(|| format!("runtime.json has no Node.js for {}", platform_key()))
    }
}

/// runtime.json's key for this build (Node's process.platform-process.arch).
pub fn platform_key() -> &'static str {
    if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        "darwin-arm64"
    } else if cfg!(all(target_os = "macos", target_arch = "x86_64")) {
        "darwin-x64"
    } else if cfg!(all(windows, target_arch = "x86_64")) {
        "win32-x64"
    } else if cfg!(all(windows, target_arch = "aarch64")) {
        "win32-arm64"
    } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        "linux-x64"
    } else {
        "linux-arm64"
    }
}

/// `<data>/runtime/node-v<version>`.
pub fn install_dir(data: &Path, m: &Manifest) -> PathBuf {
    data.join("runtime").join(format!("node-v{}", m.version))
}

/// The node executable inside an install (the archive's own layout).
pub fn node_in(dir: &Path) -> PathBuf {
    if cfg!(windows) { dir.join("node.exe") } else { dir.join("bin").join("node") }
}

/// The install is there and whole: its `.ok` holds the pinned hash.
pub fn installed(dir: &Path, sha256: &str) -> bool {
    fs::read_to_string(dir.join(".ok")).is_ok_and(|s| s.trim() == sha256) && node_in(dir).is_file()
}

/// The install isn't to be trusted any more (its node failed its signature
/// check): the next start downloads it again.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn untrust(dir: &Path) {
    let _ = fs::remove_file(dir.join(".ok"));
}

/// Why an install failed, in words for the first-run window.
#[derive(Debug, PartialEq)]
pub enum Fail {
    Offline,
    Server(String),
    Checksum,
    Disk(String),
    Archive(String),
}

impl Fail {
    pub fn message(&self) -> String {
        match self {
            Fail::Offline => "Morse couldn't reach nodejs.org. Check that you're online, then try again.".into(),
            Fail::Server(s) => format!("The download didn't finish ({s}). Try again in a moment."),
            Fail::Checksum => "The download didn't match what Morse expects, so it wasn't used. Try again.".into(),
            Fail::Disk(s) => format!("Morse couldn't save Node.js on this computer ({s}). Check there's free space, then try again."),
            Fail::Archive(s) => format!("The download couldn't be opened ({s}). Try again."),
        }
    }
    pub fn offline(&self) -> bool {
        matches!(self, Fail::Offline)
    }
}

fn disk(e: io::Error) -> Fail {
    Fail::Disk(e.kind().to_string())
}

/// What the first-run window shows while it works.
#[derive(Clone, Copy, Debug)]
pub enum Progress {
    Downloading { done: u64, total: Option<u64> },
    Unpacking,
}

/// Download, check and unpack the pinned Node.js into `dir`. Returns the node
/// executable.
pub async fn install(data: &Path, m: &Manifest, progress: &(dyn Fn(Progress) + Send + Sync)) -> Result<PathBuf, Fail> {
    let pin = m.pin().map_err(Fail::Archive)?;
    let root = data.join("runtime");
    make_private_dir(&root).map_err(disk)?;
    let dir = install_dir(data, m);
    let kind = Kind::of(&pin.url).ok_or_else(|| Fail::Archive("an archive type Morse can't open".into()))?;
    let part = root.join(format!("node-v{}-{}.{}.part", m.version, platform_key(), kind.ext()));

    download(&pin.url, &part, progress).await?;
    verify(&part, &pin.sha256)?;

    progress(Progress::Unpacking);
    let tmp = root.join(format!(".tmp-{}-{}", std::process::id(), nanos()));
    let unpacked = {
        let (part, tmp) = (part.clone(), tmp.clone());
        tauri::async_runtime::spawn_blocking(move || unpack(&part, kind, &tmp)).await.map_err(|e| Fail::Archive(e.to_string()))?
    };
    if let Err(e) = unpacked {
        let _ = fs::remove_dir_all(&tmp);
        return Err(e);
    }
    if !node_in(&tmp).is_file() {
        let _ = fs::remove_dir_all(&tmp);
        return Err(Fail::Archive("there's no node in it".into()));
    }
    // A folder there without a matching .ok is a broken earlier try.
    if dir.exists() {
        fs::remove_dir_all(&dir).map_err(disk)?;
    }
    fs::rename(&tmp, &dir).map_err(disk)?;
    let ok_tmp = dir.join(".ok.tmp");
    fs::write(&ok_tmp, &pin.sha256).map_err(disk)?;
    fs::rename(&ok_tmp, dir.join(".ok")).map_err(disk)?;
    let _ = fs::remove_file(&part);
    Ok(node_in(&dir))
}

/// Remove other versions and anything a stopped install left behind.
pub fn clean_up(data: &Path, m: &Manifest) {
    let root = data.join("runtime");
    let keep = install_dir(data, m);
    let Ok(rd) = fs::read_dir(&root) else { return };
    for e in rd.flatten() {
        let p = e.path();
        let name = e.file_name().to_string_lossy().into_owned();
        let stale_version = name.starts_with("node-v") && p != keep && !name.ends_with(".part");
        let stale_part = name.ends_with(".part") && !name.starts_with(&format!("node-v{}-", m.version));
        let stale_tmp = name.starts_with(".tmp-");
        if stale_version || stale_tmp {
            let _ = if p.is_dir() { fs::remove_dir_all(&p) } else { fs::remove_file(&p) };
        } else if stale_part {
            let _ = fs::remove_file(&p);
        }
    }
}

fn nanos() -> u128 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0)
}

pub fn make_private_dir(p: &Path) -> io::Result<()> {
    fs::create_dir_all(p)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(p, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

/// The whole archive against its pin. A mismatch is never kept: the next try
/// starts over.
pub fn verify(part: &Path, sha256: &str) -> Result<(), Fail> {
    let got = sha256_file(part).map_err(disk)?;
    if got != sha256 {
        let _ = fs::remove_file(part);
        return Err(Fail::Checksum);
    }
    Ok(())
}

pub fn sha256_file(p: &Path) -> io::Result<String> {
    let mut f = fs::File::open(p)?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1 << 16];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(h.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

// ---- download -------------------------------------------------------------

async fn download(url: &str, part: &Path, progress: &(dyn Fn(Progress) + Send + Sync)) -> Result<(), Fail> {
    let client = reqwest::Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::custom(|a| {
            if a.previous().len() >= 5 {
                a.error("too many redirects")
            } else if a.url().scheme() != "https" {
                a.error("a redirect away from https")
            } else {
                a.follow()
            }
        }))
        .connect_timeout(Duration::from_secs(20))
        .read_timeout(Duration::from_secs(60))
        .user_agent(concat!("Morse/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| Fail::Server(e.to_string()))?;
    let net = |e: reqwest::Error| if e.is_connect() || e.is_timeout() { Fail::Offline } else { Fail::Server(e.without_url().to_string()) };

    let have = fs::metadata(part).map(|m| m.len()).unwrap_or(0);
    let mut req = client.get(url);
    if have > 0 {
        req = req.header(reqwest::header::RANGE, format!("bytes={have}-"));
    }
    let mut res = req.send().await.map_err(net)?;
    let status = res.status().as_u16();
    let mut file = match status {
        206 if have > 0 => fs::OpenOptions::new().append(true).open(part).map_err(disk)?,
        200 => fs::File::create(part).map_err(disk)?,
        // The part is already whole (or the server won't resume): the hash decides.
        416 if have > 0 => return Ok(()),
        s => return Err(Fail::Server(format!("HTTP {s}"))),
    };
    let start = if status == 206 { have } else { 0 };
    let total = res.content_length().map(|n| n + start);
    if total.is_some_and(|t| t > MAX_ARCHIVE) {
        return Err(Fail::Server("the file is bigger than expected".into()));
    }
    let mut done = start;
    let mut last = Instant::now() - Duration::from_secs(1);
    progress(Progress::Downloading { done, total });
    while let Some(chunk) = res.chunk().await.map_err(net)? {
        done += chunk.len() as u64;
        if done > MAX_ARCHIVE {
            drop(file);
            let _ = fs::remove_file(part);
            return Err(Fail::Server("the file is bigger than expected".into()));
        }
        file.write_all(&chunk).map_err(disk)?;
        if last.elapsed() >= Duration::from_millis(100) {
            last = Instant::now();
            progress(Progress::Downloading { done, total });
        }
    }
    file.sync_all().map_err(disk)?;
    progress(Progress::Downloading { done, total: Some(done) });
    Ok(())
}

// ---- unpacking ---------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Kind {
    TarXz,
    TarGz,
    Zip,
}

impl Kind {
    pub fn of(url: &str) -> Option<Kind> {
        let path = url::Url::parse(url).ok()?.path().to_ascii_lowercase();
        if path.ends_with(".tar.xz") {
            Some(Kind::TarXz)
        } else if path.ends_with(".tar.gz") || path.ends_with(".tgz") {
            Some(Kind::TarGz)
        } else if path.ends_with(".zip") {
            Some(Kind::Zip)
        } else {
            None
        }
    }
    fn ext(self) -> &'static str {
        match self {
            Kind::TarXz => "tar.xz",
            Kind::TarGz => "tar.gz",
            Kind::Zip => "zip",
        }
    }
}

/// An archive entry's path inside the install: the archive's top folder
/// (`node-v24.x.y-<platform>/`) removed. None for anything that isn't a plain
/// relative path (absolute, a drive, `..`), and for the top folder itself.
pub fn entry_path(name: &Path) -> Option<PathBuf> {
    let mut out = PathBuf::new();
    for (i, c) in name.components().enumerate() {
        match c {
            Component::Normal(s) => {
                let s = s.to_str()?;
                // A backslash or a colon in a name is a Windows path in disguise.
                if s.contains('\\') || s.contains(':') || s.contains('\0') {
                    return None;
                }
                if i > 0 {
                    out.push(s);
                }
            }
            Component::CurDir if i == 0 => return None,
            Component::CurDir => {}
            _ => return None,
        }
    }
    (!out.as_os_str().is_empty()).then_some(out)
}

/// What Morse keeps from the archive: node, and npm with its launchers (the
/// on-demand installs and REA's npx fallback use them).
pub fn wanted(rel: &Path) -> bool {
    let s = rel.to_string_lossy().replace('\\', "/");
    if cfg!(windows) {
        matches!(s.as_str(), "node.exe" | "npm" | "npm.cmd" | "npx" | "npx.cmd" | "node_modules" | "node_modules/npm") || s.starts_with("node_modules/npm/")
    } else {
        matches!(s.as_str(), "bin" | "bin/node" | "bin/npm" | "bin/npx" | "lib" | "lib/node_modules" | "lib/node_modules/npm") || s.starts_with("lib/node_modules/npm/")
    }
}

/// A link at `at` (inside the install) to `target` stays inside the install.
#[cfg_attr(windows, allow(dead_code))] // tar archives only
pub fn link_ok(at: &Path, target: &Path) -> bool {
    let mut depth: Vec<String> = Vec::new();
    for c in at.parent().unwrap_or(Path::new("")).components() {
        match c {
            Component::Normal(s) => depth.push(s.to_string_lossy().into_owned()),
            _ => return false,
        }
    }
    let mut steps = 0;
    for c in target.components() {
        match c {
            Component::Normal(s) => {
                if s.to_string_lossy().contains('\\') {
                    return false;
                }
                depth.push(s.to_string_lossy().into_owned());
                steps += 1;
            }
            Component::CurDir => {}
            Component::ParentDir => {
                if depth.pop().is_none() {
                    return false;
                }
            }
            _ => return false,
        }
    }
    steps > 0 && !depth.is_empty()
}

/// Nothing between `root` and the entry is a link (so a write can't go
/// through one to somewhere else).
fn no_link_on_the_way(root: &Path, rel: &Path) -> Result<(), Fail> {
    let mut p = root.to_path_buf();
    let comps: Vec<_> = rel.components().collect();
    for c in &comps[..comps.len().saturating_sub(1)] {
        p.push(c);
        if fs::symlink_metadata(&p).is_ok_and(|m| m.file_type().is_symlink()) {
            return Err(Fail::Archive("an entry goes through a link".into()));
        }
    }
    if fs::symlink_metadata(root.join(rel)).is_ok() {
        return Err(Fail::Archive("an entry is there twice".into()));
    }
    Ok(())
}

struct Budget {
    bytes: u64,
    entries: usize,
}

impl Budget {
    fn entry(&mut self, size: u64) -> Result<(), Fail> {
        self.entries += 1;
        self.bytes = self.bytes.saturating_add(size);
        if self.entries > MAX_ENTRIES || self.bytes > MAX_UNPACKED {
            return Err(Fail::Archive("it's bigger than expected".into()));
        }
        Ok(())
    }
}

fn write_file(root: &Path, rel: &Path, mut from: impl Read, exec: bool) -> Result<(), Fail> {
    no_link_on_the_way(root, rel)?;
    let dest = root.join(rel);
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(disk)?;
    }
    let mut f = fs::OpenOptions::new().write(true).create_new(true).open(&dest).map_err(disk)?;
    io::copy(&mut from, &mut f).map_err(|e| Fail::Archive(e.kind().to_string()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&dest, fs::Permissions::from_mode(if exec { 0o755 } else { 0o644 })).map_err(disk)?;
    }
    let _ = exec;
    Ok(())
}

pub fn unpack(archive: &Path, kind: Kind, into: &Path) -> Result<(), Fail> {
    fs::create_dir_all(into).map_err(disk)?;
    match kind {
        Kind::Zip => unpack_zip(archive, into),
        Kind::TarGz | Kind::TarXz => unpack_tar(archive, kind, into),
    }
}

#[cfg(not(windows))]
fn unpack_tar(archive: &Path, kind: Kind, into: &Path) -> Result<(), Fail> {
    let file = fs::File::open(archive).map_err(disk)?;
    match kind {
        Kind::TarXz => {
            // lzma-rs decompresses into a writer: a thread feeds the tar reader through a pipe.
            let (reader, mut writer) = io::pipe().map_err(disk)?;
            let feeder = std::thread::spawn(move || {
                let mut input = io::BufReader::new(file);
                let r = lzma_rs::xz_decompress(&mut input, &mut writer).map_err(|e| e.to_string());
                drop(writer);
                r
            });
            let result = read_tar(reader, into);
            let fed = feeder.join().unwrap_or_else(|_| Err("the decompressor stopped".into()));
            result?;
            fed.map_err(Fail::Archive)
        }
        _ => read_tar(flate2::read::GzDecoder::new(io::BufReader::new(file)), into),
    }
}

#[cfg(not(windows))]
fn read_tar(r: impl Read, into: &Path) -> Result<(), Fail> {
    let mut ar = tar::Archive::new(r);
    let mut budget = Budget { bytes: 0, entries: 0 };
    let bad = |e: io::Error| Fail::Archive(e.kind().to_string());
    for entry in ar.entries().map_err(bad)? {
        let entry = entry.map_err(bad)?;
        let name = entry.path().map_err(bad)?.into_owned();
        let Some(rel) = entry_path(&name) else {
            // The top folder itself is fine; anything else unusable fails the install.
            if name.components().count() <= 1 && matches!(name.components().next(), Some(Component::Normal(_))) {
                continue;
            }
            return Err(Fail::Archive(format!("an entry with a bad path ({})", name.display())));
        };
        if !wanted(&rel) {
            continue;
        }
        budget.entry(entry.size())?;
        let t = entry.header().entry_type();
        if t.is_dir() {
            no_link_on_the_way(into, &rel).or_else(|e| if into.join(&rel).is_dir() { Ok(()) } else { Err(e) })?;
            fs::create_dir_all(into.join(&rel)).map_err(disk)?;
        } else if t.is_file() {
            let exec = entry.header().mode().is_ok_and(|m| m & 0o111 != 0);
            write_file(into, &rel, entry, exec)?;
        } else if t.is_symlink() {
            let target = entry.link_name().map_err(bad)?.ok_or_else(|| Fail::Archive("a link without a target".into()))?.into_owned();
            if !link_ok(&rel, &target) {
                return Err(Fail::Archive(format!("a link out of the folder ({})", rel.display())));
            }
            no_link_on_the_way(into, &rel)?;
            if let Some(parent) = into.join(&rel).parent() {
                fs::create_dir_all(parent).map_err(disk)?;
            }
            #[cfg(unix)]
            std::os::unix::fs::symlink(&target, into.join(&rel)).map_err(disk)?;
        }
        // Hard links, devices, fifos: never part of what Morse keeps.
    }
    Ok(())
}

#[cfg(windows)]
fn unpack_tar(_archive: &Path, _kind: Kind, _into: &Path) -> Result<(), Fail> {
    Err(Fail::Archive("a tar archive on Windows (runtime.json pins a .zip)".into()))
}

#[cfg(windows)]
fn unpack_zip(archive: &Path, into: &Path) -> Result<(), Fail> {
    let file = fs::File::open(archive).map_err(disk)?;
    let mut zip = zip::ZipArchive::new(file).map_err(|e| Fail::Archive(e.to_string()))?;
    let mut budget = Budget { bytes: 0, entries: 0 };
    for i in 0..zip.len() {
        let f = zip.by_index(i).map_err(|e| Fail::Archive(e.to_string()))?;
        let Some(name) = f.enclosed_name() else { return Err(Fail::Archive("an entry with a bad path".into())) };
        let Some(rel) = entry_path(&name) else { continue };
        if !wanted(&rel) {
            continue;
        }
        budget.entry(f.size())?;
        if f.is_dir() {
            fs::create_dir_all(into.join(&rel)).map_err(disk)?;
        } else if f.is_file() {
            write_file(into, &rel, f, false)?;
        }
    }
    Ok(())
}

#[cfg(not(windows))]
fn unpack_zip(_archive: &Path, _into: &Path) -> Result<(), Fail> {
    Err(Fail::Archive("a .zip archive here (runtime.json pins .tar.xz)".into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("morse-host-test-{name}-{}-{}", std::process::id(), nanos()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn the_compiled_in_manifest_is_valid_and_has_this_platform() {
        let m = Manifest::parse(MANIFEST).unwrap();
        let pin = m.pin().unwrap();
        assert!(pin.url.starts_with("https://nodejs.org/dist/v"));
        assert!(Kind::of(&pin.url).is_some());
        // Both Macs' nodes: the Node.js Foundation's team, and a cdhash each.
        assert_eq!(m.team.as_deref(), Some("HX7739G8FX"));
        for k in ["darwin-arm64", "darwin-x64"] {
            assert!(m.files[k].cdhash.as_deref().is_some_and(cdhash_ok), "{k}");
        }
        if cfg!(target_os = "macos") {
            let r = m.requirement().unwrap();
            assert!(r.starts_with("anchor apple generic and certificate leaf[subject.OU] = \"HX7739G8FX\" and cdhash H\""), "{r}");
        }
    }

    #[test]
    fn requirement_strings() {
        let cd = "45134319e050f231c1a1f616bb713b5febd65e70";
        assert_eq!(
            requirement("HX7739G8FX", cd).unwrap(),
            "anchor apple generic and certificate leaf[subject.OU] = \"HX7739G8FX\" and cdhash H\"45134319e050f231c1a1f616bb713b5febd65e70\""
        );
        // Nothing else gets into the requirement's text.
        for bad in ["", "HX7739G8F", "HX7739G8FXX", "hx7739g8fx", "HX7739G8F\"", "HX77 39G8F"] {
            assert!(requirement(bad, cd).is_err(), "{bad}");
        }
        for bad in ["", &cd[..39], &format!("{cd}0"), &cd.to_uppercase(), "45134319e050f231c1a1f616bb713b5febd65e7\"", "g5134319e050f231c1a1f616bb713b5febd65e70"] {
            assert!(requirement("HX7739G8FX", bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn manifest_checks() {
        let mac = format!(r#"{{"version":"24.1.0","team":"HX7739G8FX","files":{{"darwin-arm64":{{"url":"https://nodejs.org/x.tar.xz","sha256":"{}","cdhash":"{}"}}}}}}"#, "0".repeat(64), "a".repeat(40));
        assert!(Manifest::parse(&mac).is_ok());
        assert!(Manifest::parse(&mac.replace(r#""team":"HX7739G8FX","#, "")).is_err(), "a Mac's node needs its team");
        assert!(Manifest::parse(&mac.replace(&format!(r#","cdhash":"{}""#, "a".repeat(40)), "")).is_err(), "and its cdhash");
        assert!(Manifest::parse(&mac.replace(&"a".repeat(40), &"A".repeat(40))).is_err());
        assert!(Manifest::parse(&mac.replace("HX7739G8FX", "hx7739g8fx")).is_err());
        let ok = r#"{"version":"24.1.0","files":{"linux-x64":{"url":"https://nodejs.org/x.tar.xz","sha256":"0000000000000000000000000000000000000000000000000000000000000000"}}}"#;
        assert!(Manifest::parse(ok).is_ok());
        assert!(Manifest::parse(&ok.replace(r#""}}}"#, &format!(r#"","cdhash":"{}"}}}}}}"#, "a".repeat(40)))).is_err(), "a cdhash is for a Mac only");
        assert!(Manifest::parse(&ok.replace("https://", "http://")).is_err());
        assert!(Manifest::parse(&ok.replace("24.1.0", "../../x")).is_err());
        assert!(Manifest::parse(&ok.replace("00000000", "0000000G")).is_err());
        assert!(Manifest::parse(&ok.replace("00000000", "AAAAAAAA")).is_err());
        assert!(Manifest::parse(&ok.replace("0000000000000000000000000000000000000000000000000000000000000000", "00")).is_err());
        assert!(Manifest::parse("{}").is_err());
    }

    #[test]
    fn archive_kinds() {
        assert_eq!(Kind::of("https://x/node-v1-darwin-arm64.tar.xz"), Some(Kind::TarXz));
        assert_eq!(Kind::of("https://x/node-v1-win-x64.zip?x=1"), Some(Kind::Zip));
        assert_eq!(Kind::of("https://x/node-v1.tar.gz"), Some(Kind::TarGz));
        assert_eq!(Kind::of("https://x/node.7z"), None);
    }

    #[test]
    fn entry_paths_drop_the_top_folder_and_refuse_escapes() {
        let e = |s: &str| entry_path(Path::new(s));
        assert_eq!(e("node-v24.1.0-darwin-arm64/bin/node"), Some(PathBuf::from("bin/node")));
        assert_eq!(e("node-v24.1.0-darwin-arm64/lib/./node_modules"), Some(PathBuf::from("lib/node_modules")));
        assert_eq!(e("node-v24.1.0-darwin-arm64/"), None);
        assert_eq!(e("node-v24.1.0-darwin-arm64"), None);
        for bad in ["/etc/passwd", "node/../../etc/passwd", "node/bin/../../../x", "../x", "./x/y", "node/a\\..\\b", "node/C:x", "/"] {
            assert_eq!(e(bad), None, "{bad}");
        }
    }

    #[test]
    fn keeps_only_node_and_npm() {
        if cfg!(windows) {
            for k in ["node.exe", "npm.cmd", "npx", "node_modules/npm/bin/npm-cli.js"] {
                assert!(wanted(Path::new(k)), "{k}");
            }
            for k in ["install_tools.bat", "node_modules/corepack/x.js", "nodevars.bat"] {
                assert!(!wanted(Path::new(k)), "{k}");
            }
        } else {
            for k in ["bin/node", "bin/npm", "bin/npx", "lib/node_modules/npm/package.json", "lib/node_modules/npm"] {
                assert!(wanted(Path::new(k)), "{k}");
            }
            for k in ["include/node/v8.h", "share/man/man1/node.1", "bin/corepack", "lib/node_modules/corepack/x", "README.md", "lib/node_modules/npmx/a"] {
                assert!(!wanted(Path::new(k)), "{k}");
            }
        }
    }

    #[test]
    fn links_must_stay_inside() {
        assert!(link_ok(Path::new("bin/npm"), Path::new("../lib/node_modules/npm/bin/npm-cli.js")));
        assert!(link_ok(Path::new("lib/node_modules/npm/x"), Path::new("y")));
        assert!(!link_ok(Path::new("bin/npm"), Path::new("../../outside")));
        assert!(!link_ok(Path::new("bin/npm"), Path::new("/etc/passwd")));
        assert!(!link_ok(Path::new("bin/npm"), Path::new("..")));
        assert!(!link_ok(Path::new("npm"), Path::new("..")));
        assert!(!link_ok(Path::new("bin/npm"), Path::new("")));
        assert!(!link_ok(Path::new("bin/npm"), Path::new("..\\..\\x")));
    }

    #[test]
    fn a_hash_mismatch_is_refused_and_the_file_removed() {
        let d = scratch("sha");
        let part = d.join("a.part");
        fs::write(&part, b"tampered").unwrap();
        assert_eq!(verify(&part, &"0".repeat(64)), Err(Fail::Checksum));
        assert!(!part.exists(), "a mismatch is never kept");
        fs::write(&part, b"abc").unwrap();
        assert_eq!(verify(&part, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"), Ok(()));
        assert!(part.exists());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn known_sha256() {
        let d = scratch("known");
        let f = d.join("abc");
        fs::write(&f, b"abc").unwrap();
        assert_eq!(sha256_file(&f).unwrap(), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn installed_needs_a_matching_ok_and_node() {
        let d = scratch("ok");
        let sha = "a".repeat(64);
        assert!(!installed(&d, &sha));
        fs::create_dir_all(node_in(&d).parent().unwrap()).unwrap();
        fs::write(node_in(&d), b"x").unwrap();
        assert!(!installed(&d, &sha), "no .ok yet");
        fs::write(d.join(".ok"), "b".repeat(64)).unwrap();
        assert!(!installed(&d, &sha), "another hash");
        fs::write(d.join(".ok"), &sha).unwrap();
        assert!(installed(&d, &sha));
        let _ = fs::remove_dir_all(&d);
    }

    #[cfg(unix)]
    type Entry<'a> = (&'a str, tar::EntryType, &'a [u8], Option<&'a str>);

    #[cfg(unix)]
    fn tar_xz(entries: &[Entry]) -> PathBuf {
        let d = scratch("tar");
        let tar_path = d.join("a.tar");
        {
            let mut b = tar::Builder::new(fs::File::create(&tar_path).unwrap());
            for (name, t, data, link) in entries {
                let mut h = tar::Header::new_gnu();
                h.set_entry_type(*t);
                h.set_size(data.len() as u64);
                h.set_mode(0o755);
                // Raw names, so a test can put `..` or `/` in them.
                let raw = h.as_old_mut();
                raw.name[..name.len()].copy_from_slice(name.as_bytes());
                if let Some(l) = link {
                    raw.linkname[..l.len()].copy_from_slice(l.as_bytes());
                }
                h.set_cksum();
                b.append(&h, *data).unwrap();
            }
            b.finish().unwrap();
        }
        let mut out = Vec::new();
        lzma_rs::xz_compress(&mut io::BufReader::new(fs::File::open(&tar_path).unwrap()), &mut out).unwrap();
        let xz = d.join("a.tar.xz");
        fs::write(&xz, out).unwrap();
        xz
    }

    #[cfg(unix)]
    #[test]
    fn unpacks_node_and_npm_only() {
        use tar::EntryType::*;
        let xz = tar_xz(&[
            ("node-v1/", Directory, b"", None),
            ("node-v1/bin/node", Regular, b"#!node", None),
            ("node-v1/bin/npm", Symlink, b"", Some("../lib/node_modules/npm/bin/npm-cli.js")),
            ("node-v1/include/node/v8.h", Regular, b"x", None),
            ("node-v1/lib/node_modules/npm/bin/npm-cli.js", Regular, b"cli", None),
        ]);
        let into = xz.parent().unwrap().join("out");
        unpack(&xz, Kind::TarXz, &into).unwrap();
        assert_eq!(fs::read(into.join("bin/node")).unwrap(), b"#!node");
        assert_eq!(fs::read(into.join("bin/npm")).unwrap(), b"cli", "the link resolves inside");
        assert!(!into.join("include").exists());
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(fs::metadata(into.join("bin/node")).unwrap().permissions().mode() & 0o777, 0o755);
        let _ = fs::remove_dir_all(xz.parent().unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn refuses_escaping_archives() {
        use tar::EntryType::*;
        let cases: Vec<Vec<Entry>> = vec![
            vec![("node-v1/bin/../../../../tmp/evil", Regular, b"x", None)],
            vec![("/bin/node", Regular, b"x", None)],
            vec![("node-v1/bin/npm", Symlink, b"", Some("/etc/passwd"))],
            vec![("node-v1/bin/npm", Symlink, b"", Some("../../../outside"))],
            // A link to a folder inside, then a file written through it.
            vec![("node-v1/lib/node_modules/npm/l", Symlink, b"", Some("..")), ("node-v1/lib/node_modules/npm/l/npm/x", Regular, b"x", None)],
            // The same file twice.
            vec![("node-v1/bin/node", Regular, b"a", None), ("node-v1/bin/node", Regular, b"b", None)],
        ];
        for (i, c) in cases.into_iter().enumerate() {
            let xz = tar_xz(&c);
            let into = xz.parent().unwrap().join("out");
            assert!(matches!(unpack(&xz, Kind::TarXz, &into), Err(Fail::Archive(_))), "case {i}");
            assert!(!Path::new("/tmp/evil").exists());
            let _ = fs::remove_dir_all(xz.parent().unwrap());
        }
    }

    #[test]
    fn clean_up_removes_other_versions_and_leftovers() {
        let d = scratch("clean");
        let cd = if cfg!(target_os = "macos") { format!(r#","cdhash":"{}""#, "a".repeat(40)) } else { String::new() };
        let m = Manifest::parse(&format!(r#"{{"version":"2.0.0","team":"HX7739G8FX","files":{{"{}":{{"url":"https://x/a.tar.xz","sha256":"{}"{cd}}}}}}}"#, platform_key(), "0".repeat(64))).unwrap();
        let rt = d.join("runtime");
        for p in ["node-v1.0.0", "node-v2.0.0", ".tmp-1-2"] {
            fs::create_dir_all(rt.join(p)).unwrap();
        }
        fs::write(rt.join("node-v1.0.0-x.tar.xz.part"), b"").unwrap();
        fs::write(rt.join("node-v2.0.0-x.tar.xz.part"), b"").unwrap();
        clean_up(&d, &m);
        assert!(rt.join("node-v2.0.0").exists());
        assert!(rt.join("node-v2.0.0-x.tar.xz.part").exists(), "this version's download resumes");
        assert!(!rt.join("node-v1.0.0").exists());
        assert!(!rt.join(".tmp-1-2").exists());
        assert!(!rt.join("node-v1.0.0-x.tar.xz.part").exists());
        let _ = fs::remove_dir_all(&d);
    }
}
