//! The tray (menu bar) icon. A left click is `tray.click` (Morse opens the bar
//! over the app in front); a right-click shows the menu by itself (tray-icon's
//! default), and tray.popUp shows it on request; a menu item is `tray.item`
//! with the id the shell gave it. Linux shows the menu on any click by itself
//! and reports no clicks (AppIndicator).

use crate::host::{lock, Host, Reply};
use crate::hlog;
use crate::protocol::Params;
use base64::Engine;
use serde_json::{json, Map, Value};
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, IsMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Wry};

/// Ids the host gives items the shell didn't name: never reported.
const INTERNAL: &str = "~";
const MAX_ITEMS: usize = 200;
const MAX_DEPTH: usize = 4;

pub fn create(h: &'static Host, p: &Map<String, Value>) -> Reply {
    let (w, ht) = (p.f64_of("width")? as u32, p.f64_of("height")? as u32);
    if !(1..=256).contains(&w) || !(1..=256).contains(&ht) {
        return Err("the icon must be 1 to 256 px".into());
    }
    let rgba = base64::engine::general_purpose::STANDARD.decode(p.str_of("rgba")?).map_err(|_| "`rgba` isn't base64")?;
    if rgba.len() != (w * ht * 4) as usize {
        return Err("`rgba` doesn't match width x height".into());
    }
    let tooltip: String = p.opt_str("tooltip").unwrap_or("Morse").chars().take(128).collect();
    if let Some(old) = lock(&h.tray).take() {
        let _ = h.app.remove_tray_by_id(old.id());
    }
    let image = Image::new_owned(rgba, w, ht);
    let b = TrayIconBuilder::with_id("morse");
    let b = if p.bool_or("template", false) { b.icon_templated(image) } else { b.icon(image) };
    let tray = b
        .tooltip(&tooltip)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|_, ev| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = ev {
                if let Some(h) = crate::host::get() {
                    h.emit("tray.click", json!({}));
                }
            }
        })
        .on_menu_event(|_, ev| {
            let id = ev.id().0.as_str();
            if id.starts_with(INTERNAL) {
                return;
            }
            if let Some(h) = crate::host::get() {
                h.emit("tray.item", json!({ "id": id }));
            }
        })
        .build(&h.app)
        .map_err(|e| e.to_string())?;
    *lock(&h.tray) = Some(tray);
    Ok(Value::Null)
}

pub fn set_menu(h: &Host, p: &Map<String, Value>) -> Reply {
    let items = p.get("items").and_then(Value::as_array).ok_or("`items` must be a list")?;
    let menu = Menu::new(&h.app).map_err(|e| e.to_string())?;
    let mut count = 0;
    let mut next = 0;
    for it in items {
        let item = build(&h.app, it, 0, &mut count, &mut next)?;
        menu.append(item.as_ref()).map_err(|e| e.to_string())?;
    }
    let tray = lock(&h.tray).clone().ok_or("there's no tray icon")?;
    tray.set_menu(Some(menu)).map_err(|e| e.to_string())?;
    Ok(Value::Null)
}

/// Open the menu where the icon is. On its own thread: the menu holds it until it closes.
pub fn pop_up(h: &Host) -> Reply {
    let tray = lock(&h.tray).clone();
    if let Some(t) = tray {
        std::thread::spawn(move || {
            if let Err(e) = t.show_menu() {
                hlog!("tray menu: {e}");
            }
        });
    }
    Ok(Value::Null)
}

fn build(app: &AppHandle, it: &Value, depth: usize, count: &mut usize, next: &mut u32) -> Result<Box<dyn IsMenuItem<Wry>>, String> {
    *count += 1;
    if *count > MAX_ITEMS || depth > MAX_DEPTH {
        return Err("the menu is too big".into());
    }
    let o = it.as_object().ok_or("a menu item isn't an object")?;
    let err = |e: tauri::Error| e.to_string();
    let kind = o.opt_str("type").unwrap_or("normal");
    if kind == "separator" {
        return Ok(Box::new(PredefinedMenuItem::separator(app).map_err(err)?));
    }
    let label: String = o.opt_str("label").unwrap_or("").chars().take(200).collect();
    let id = match o.opt_str("id") {
        Some(id) if !id.is_empty() && id.len() <= 128 && !id.starts_with(INTERNAL) => id.to_string(),
        _ => {
            *next += 1;
            format!("{INTERNAL}{next}")
        }
    };
    let enabled = o.bool_or("enabled", true);
    // Shown beside the item only; an accelerator the menu can't show is left off.
    let accel = o.opt_str("accelerator").filter(|a| a.len() <= 64 && crate::accel::parse(a).is_ok());
    if let Some(sub) = o.get("submenu").and_then(Value::as_array) {
        let s = Submenu::with_id(app, id, &label, enabled).map_err(err)?;
        for c in sub {
            let item = build(app, c, depth + 1, count, next)?;
            s.append(item.as_ref()).map_err(err)?;
        }
        return Ok(Box::new(s));
    }
    if kind == "checkbox" {
        let checked = o.bool_or("checked", false);
        return Ok(Box::new(CheckMenuItem::with_id(app, id, &label, enabled, checked, accel).map_err(err)?));
    }
    Ok(Box::new(MenuItem::with_id(app, id, &label, enabled, accel).map_err(err)?))
}
