//! Morse's native host (docs/dev/native-host.md): the windows, the tray and
//! everything else that needs the OS, driven by the shell (app/main.js on
//! Node.js) over its stdin/stdout.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod accel;
mod allow;
mod bridge;
mod dip;
mod forward;
mod host;
mod launch;
mod log;
mod paths;
mod platform;
#[cfg_attr(not(windows), allow(dead_code))] // Windows' file icons; tested everywhere
mod png;
mod protocol;
mod runtime;
mod scheme;
mod setup;
mod shell;
#[cfg(feature = "shots")]
mod shots;
mod single;
mod tray;
mod updates;
mod wins;

use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use tauri::{Manager, RunEvent};

/// Where the pages and the shell are: the app's resources (app/dist/stage in
/// a build), or the repository in a development build run from the source.
static RESOURCES: OnceLock<PathBuf> = OnceLock::new();

fn resources_of(app: &tauri::AppHandle) -> Result<(PathBuf, bool), String> {
    if let Ok(dir) = app.path().resource_dir() {
        if dir.join("app").join("main.js").is_file() {
            return Ok((dir, true));
        }
    }
    #[cfg(debug_assertions)]
    {
        let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("..");
        if let Ok(repo) = repo.canonicalize() {
            return Ok((repo, false));
        }
    }
    Err("Morse's files are missing. Install Morse again.".into())
}

/// The script the shell runs: app/main.js, or MORSE_SHELL in a development build.
fn shell_script(resources: &Path) -> PathBuf {
    #[cfg(debug_assertions)]
    if let Some(s) = std::env::var_os("MORSE_SHELL").map(PathBuf::from).filter(|p| p.is_absolute() && p.is_file()) {
        hlog!("running {} as the shell (development build)", s.display());
        return s;
    }
    resources.join("app").join("main.js")
}

/// host.hello's restartMark: when the host last restarted into an update.
fn take_restart_mark() -> Option<u64> {
    let p = paths::restart_mark();
    let s = std::fs::read_to_string(&p).ok()?;
    let _ = std::fs::remove_file(&p);
    s.trim().parse().ok()
}

/// SIGTERM, SIGINT, SIGHUP (logging out on Linux, `kill`): quit as from the
/// OS, giving the shell its 10 s.
#[cfg(unix)]
fn on_signals(h: &'static host::Host) {
    use tokio::signal::unix::{signal, SignalKind};
    tauri::async_runtime::spawn(async move {
        let (Ok(mut term), Ok(mut int), Ok(mut hup)) = (signal(SignalKind::terminate()), signal(SignalKind::interrupt()), signal(SignalKind::hangup())) else {
            hlog!("couldn't listen for signals");
            return;
        };
        tokio::select! {
            _ = term.recv() => {}
            _ = int.recv() => {}
            _ = hup.recv() => {}
        }
        hlog!("asked to quit by a signal");
        if !shell::os_quit(h) {
            platform::finish_quit(&h.app, 0);
        }
    });
}

fn main() {
    // `--morse-node-launch`: this run only starts Node, checked (launch.rs),
    // before anything else of the host's starts.
    let args: Vec<std::ffi::OsString> = std::env::args_os().skip(1).collect();
    if let Some(l) = launch::parse(&args) {
        std::process::exit(launch::run(l));
    }
    drop(args);
    // Electron's AppImage updater runs the new AppImage once with this, only to
    // finish installing it: nothing to start.
    #[cfg(target_os = "linux")]
    if std::env::var("APPIMAGE_EXIT_AFTER_INSTALL").as_deref() == Ok("true") {
        std::process::exit(0);
    }
    platform::mark_main_thread();
    log::init();
    // The Node download's TLS on Linux (rustls; the updater installs the same).
    #[cfg(target_os = "linux")]
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
    let argv: Vec<String> = std::env::args().take(64).map(|a| a.chars().take(4096).collect()).collect();
    hlog!("Morse host {} starting", env!("CARGO_PKG_VERSION"));

    // An AppImage update's "Restart to update" starts the new copy before the
    // old one has quit: it waits for the old one to go instead of handing over.
    #[cfg(unix)]
    let updating = cfg!(target_os = "linux") && std::env::var("APPIMAGE_SILENT_INSTALL").as_deref() == Ok("true");
    #[cfg(unix)]
    if !single::claim(&argv, updating) {
        hlog!("Morse is already running; handed it this launch");
        return;
    }
    let restart_mark = take_restart_mark();

    let builder = tauri::Builder::default();
    #[cfg(windows)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|_app, argv, _cwd| {
        if let Some(h) = host::get() {
            let argv: Vec<String> = argv.into_iter().take(64).collect();
            h.emit("app.second-instance", serde_json::json!({ "argv": argv }));
        }
    }));
    let argv_setup = argv.clone();
    let app = builder
        .plugin(tauri_plugin_global_shortcut::Builder::new().with_handler(|_app, sc, ev| host::on_shortcut(sc, ev.state())).build())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .register_uri_scheme_protocol(scheme::SCHEME, |ctx, req| {
            let label = ctx.webview_label();
            let who = if label == setup::LABEL {
                Some(scheme::Who::Setup)
            } else if label.starts_with("m-") {
                Some(scheme::Who::Page)
            } else {
                None
            };
            let res = RESOURCES.get().map(PathBuf::as_path).unwrap_or(Path::new("/nonexistent"));
            scheme::respond(&req, who, res)
        })
        .invoke_handler(tauri::generate_handler![bridge::morse_ipc, setup::setup_state, setup::setup_retry])
        .on_window_event(|w, ev| {
            if w.label() == setup::LABEL {
                if matches!(ev, tauri::WindowEvent::Destroyed) {
                    setup::closed(w.app_handle());
                }
            } else {
                wins::on_window_event(w.label(), ev);
            }
            // Last: its events are done, so its NSWindow may go (platform::keep_window).
            if matches!(ev, tauri::WindowEvent::Destroyed) {
                platform::window_gone(w.label());
            }
        })
        .setup(move |app| {
            let handle = app.handle().clone();
            let fail = |msg: &str| {
                hlog!("can't start: {msg}");
                platform::fatal(&handle, "Morse can't start", msg);
                handle.exit(1);
            };
            let (resources, packaged) = match resources_of(&handle) {
                Ok(r) => r,
                Err(e) => {
                    fail(&e);
                    return Ok(());
                }
            };
            let _ = RESOURCES.set(resources.clone());
            #[cfg(target_os = "macos")]
            let at_login = platform::opened_at_login();
            #[cfg(not(target_os = "macos"))]
            let at_login = false;
            let opened_at_login = at_login || argv_setup.iter().any(|a| a == "--login");
            let script = shell_script(&resources);
            host::init(
                &handle,
                host::Info { resources, script, data: paths::data_dir(), user_data: paths::user_data_dir(), argv: argv_setup.clone(), opened_at_login, restart_mark, packaged },
            );
            platform::init(&handle);
            let Some(h) = host::get() else { return Ok(()) };
            #[cfg(unix)]
            on_signals(h);
            if let Err(e) = setup::ensure_node(&handle, h.info.data.clone(), move |node| shell::start(h, node)) {
                fail(&e);
            }
            Ok(())
        })
        .build(tauri::generate_context!());
    let app = match app {
        Ok(a) => a,
        Err(e) => {
            hlog!("couldn't start: {e}");
            std::process::exit(1);
        }
    };
    app.run(|_app, ev| match ev {
        // Closing the last window doesn't quit Morse; app.exit (code set) does.
        RunEvent::ExitRequested { code: None, api, .. } => api.prevent_exit(),
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => {
            if let Some(h) = host::get() {
                h.emit("app.activate", serde_json::json!({}));
            }
        }
        RunEvent::Exit => {
            if let Some(h) = host::get() {
                shell::kill_now(h);
            }
        }
        _ => {}
    });
}
