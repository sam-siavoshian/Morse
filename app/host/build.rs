// tauri-build: the app's own commands get an ACL manifest, so a page reaches a
// command only through a capability in capabilities/ (Morse's pages:
// morse_ipc only; the first-run window:
// setup_state and setup_retry).
fn main() {
    for f in ["inject.js", "runtime.json", "setup/setup.html", "setup/setup.js", "setup/setup.css", "Info.plist", "entitlements.plist"] {
        println!("cargo:rerun-if-changed={f}");
    }
    let app = tauri_build::AppManifest::new().commands(&["morse_ipc", "setup_state", "setup_retry"]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(app)).expect("tauri-build failed");
}
