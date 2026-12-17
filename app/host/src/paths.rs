//! Where the host keeps things.
//!
//! - data: the Node runtime, the host's log, the instance socket.
//!   macOS ~/Library/Application Support/Morse, Windows
//!   %LOCALAPPDATA%\app.morse.desktop (%LOCALAPPDATA%\Morse is where the
//!   installer puts Morse itself),
//!   Linux $XDG_DATA_HOME/morse or ~/.local/share/morse.
//! - userData: the shell's own folder, the same as Electron's was for Morse
//!   (so the restart mark and anything else the shell keeps carry over):
//!   macOS ~/Library/Application Support/Morse, Windows %APPDATA%\Morse,
//!   Linux $XDG_CONFIG_HOME/Morse or ~/.config/Morse.

use std::path::PathBuf;

fn env_dir(k: &str) -> Option<PathBuf> {
    std::env::var_os(k).filter(|v| !v.is_empty()).map(PathBuf::from).filter(|p| p.is_absolute())
}

fn home() -> PathBuf {
    #[cfg(windows)]
    let h = env_dir("USERPROFILE");
    #[cfg(not(windows))]
    let h = env_dir("HOME");
    h.unwrap_or_else(std::env::temp_dir)
}

/// A development build can keep everything in another folder (MORSE_DATA_DIR),
/// away from a Morse that's installed.
fn dev_dir() -> Option<PathBuf> {
    if cfg!(debug_assertions) {
        env_dir("MORSE_DATA_DIR")
    } else {
        None
    }
}

pub fn data_dir() -> PathBuf {
    if let Some(d) = dev_dir() {
        return d;
    }
    if cfg!(target_os = "macos") {
        home().join("Library").join("Application Support").join("Morse")
    } else if cfg!(windows) {
        env_dir("LOCALAPPDATA").unwrap_or_else(|| home().join("AppData").join("Local")).join("app.morse.desktop")
    } else {
        env_dir("XDG_DATA_HOME").unwrap_or_else(|| home().join(".local").join("share")).join("morse")
    }
}

pub fn user_data_dir() -> PathBuf {
    if let Some(d) = dev_dir() {
        return d.join("userData");
    }
    if cfg!(target_os = "macos") {
        home().join("Library").join("Application Support").join("Morse")
    } else if cfg!(windows) {
        env_dir("APPDATA").unwrap_or_else(|| home().join("AppData").join("Roaming")).join("Morse")
    } else {
        env_dir("XDG_CONFIG_HOME").unwrap_or_else(|| home().join(".config")).join("Morse")
    }
}

pub fn log_file() -> PathBuf {
    data_dir().join("logs").join("host.log")
}

/// Written just before the host restarts into an update; read (and removed)
/// at the next start, which reports it as host.hello's restartMark.
pub fn restart_mark() -> PathBuf {
    data_dir().join("restarted-for-update")
}
