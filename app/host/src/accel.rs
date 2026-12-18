//! Electron accelerator strings (what app/shell.js `acceleratorFor` makes from
//! a settings hotkey, e.g. "Control+Shift+Space", "Alt+M", "Command+K") to a
//! global shortcut. Electron's names and the DOM key codes acceleratorFor
//! passes through ("Backquote", "Minus") are both understood; anything else is
//! refused, never guessed.

use tauri_plugin_global_shortcut::{Code, Modifiers, Shortcut};

pub fn parse(accel: &str) -> Result<Shortcut, String> {
    if accel.is_empty() || accel.len() > 64 {
        return Err("an accelerator is 1 to 64 characters".into());
    }
    let mut mods = Modifiers::empty();
    let mut key = None;
    for raw in accel.split('+') {
        let t = raw.trim();
        if t.is_empty() {
            return Err(format!("`{accel}` has an empty part"));
        }
        if let Some(m) = modifier(t) {
            mods |= m;
            continue;
        }
        if key.is_some() {
            return Err(format!("`{accel}` has more than one key"));
        }
        key = Some(code(t).ok_or_else(|| format!("`{t}` isn't a key Morse can use in a shortcut"))?);
    }
    let key = key.ok_or_else(|| format!("`{accel}` has no key"))?;
    Ok(Shortcut::new(Some(mods), key))
}

fn modifier(t: &str) -> Option<Modifiers> {
    Some(match t.to_ascii_lowercase().as_str() {
        "shift" => Modifiers::SHIFT,
        "control" | "ctrl" => Modifiers::CONTROL,
        "alt" | "option" => Modifiers::ALT,
        // ⌘ on macOS, the Windows key elsewhere.
        "command" | "cmd" | "super" | "meta" => Modifiers::SUPER,
        "commandorcontrol" | "cmdorctrl" | "commandorctrl" | "cmdorcontrol" => {
            if cfg!(target_os = "macos") { Modifiers::SUPER } else { Modifiers::CONTROL }
        }
        _ => return None,
    })
}

fn code(t: &str) -> Option<Code> {
    use Code::*;
    let l = t.to_ascii_lowercase();
    // One letter or digit.
    if l.len() == 1 {
        let c = l.as_bytes()[0];
        if c.is_ascii_lowercase() {
            const LETTERS: [Code; 26] = [KeyA, KeyB, KeyC, KeyD, KeyE, KeyF, KeyG, KeyH, KeyI, KeyJ, KeyK, KeyL, KeyM, KeyN, KeyO, KeyP, KeyQ, KeyR, KeyS, KeyT, KeyU, KeyV, KeyW, KeyX, KeyY, KeyZ];
            return Some(LETTERS[(c - b'a') as usize]);
        }
        if c.is_ascii_digit() {
            const DIGITS: [Code; 10] = [Digit0, Digit1, Digit2, Digit3, Digit4, Digit5, Digit6, Digit7, Digit8, Digit9];
            return Some(DIGITS[(c - b'0') as usize]);
        }
    }
    // "KeyM", "Digit5": DOM codes, in case one comes through unconverted.
    if let Some(rest) = l.strip_prefix("key").filter(|r| r.len() == 1 && r.as_bytes()[0].is_ascii_lowercase()) {
        return code(rest);
    }
    if let Some(rest) = l.strip_prefix("digit").filter(|r| r.len() == 1 && r.as_bytes()[0].is_ascii_digit()) {
        return code(rest);
    }
    if let Some(n) = l.strip_prefix('f').and_then(|n| n.parse::<u8>().ok()).filter(|n| (1..=24).contains(n) && !l[1..].starts_with('0')) {
        const F: [Code; 24] = [F1, F2, F3, F4, F5, F6, F7, F8, F9, F10, F11, F12, F13, F14, F15, F16, F17, F18, F19, F20, F21, F22, F23, F24];
        return Some(F[(n - 1) as usize]);
    }
    if let Some(n) = l.strip_prefix("num").and_then(|n| n.parse::<u8>().ok()).filter(|n| *n <= 9 && l.len() == 4) {
        const NUM: [Code; 10] = [Numpad0, Numpad1, Numpad2, Numpad3, Numpad4, Numpad5, Numpad6, Numpad7, Numpad8, Numpad9];
        return Some(NUM[n as usize]);
    }
    Some(match l.as_str() {
        "space" => Space,
        "tab" => Tab,
        "enter" | "return" => Enter,
        "escape" | "esc" => Escape,
        "backspace" => Backspace,
        "delete" => Delete,
        "insert" => Insert,
        "home" => Home,
        "end" => End,
        "pageup" => PageUp,
        "pagedown" => PageDown,
        "up" | "arrowup" => ArrowUp,
        "down" | "arrowdown" => ArrowDown,
        "left" | "arrowleft" => ArrowLeft,
        "right" | "arrowright" => ArrowRight,
        "capslock" => CapsLock,
        "numlock" => NumLock,
        "scrolllock" => ScrollLock,
        "printscreen" => PrintScreen,
        "volumeup" => AudioVolumeUp,
        "volumedown" => AudioVolumeDown,
        "volumemute" => AudioVolumeMute,
        "medianexttrack" => MediaTrackNext,
        "mediaprevioustrack" => MediaTrackPrevious,
        "mediastop" => MediaStop,
        "mediaplaypause" => MediaPlayPause,
        "numdec" => NumpadDecimal,
        "numadd" => NumpadAdd,
        "numsub" => NumpadSubtract,
        "nummult" => NumpadMultiply,
        "numdiv" => NumpadDivide,
        "backquote" | "`" => Backquote,
        "minus" | "-" => Minus,
        "equal" | "=" => Equal,
        "comma" | "," => Comma,
        "period" | "." => Period,
        "slash" | "/" => Slash,
        "semicolon" | ";" => Semicolon,
        "quote" | "'" => Quote,
        "bracketleft" | "[" => BracketLeft,
        "bracketright" | "]" => BracketRight,
        "backslash" | "\\" => Backslash,
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(m: Modifiers, c: Code) -> Shortcut {
        Shortcut::new(Some(m), c)
    }

    #[test]
    fn maps_what_accelerator_for_makes() {
        // app/shell.js acceleratorFor: Ctrl->Control, Alt->Alt, Shift->Shift, Meta->Command (mac) / Super.
        assert_eq!(parse("Control+Shift+Space").unwrap(), s(Modifiers::CONTROL | Modifiers::SHIFT, Code::Space));
        assert_eq!(parse("Alt+Space").unwrap(), s(Modifiers::ALT, Code::Space));
        assert_eq!(parse("Alt+M").unwrap(), s(Modifiers::ALT, Code::KeyM));
        assert_eq!(parse("Command+Shift+K").unwrap(), s(Modifiers::SUPER | Modifiers::SHIFT, Code::KeyK));
        assert_eq!(parse("Super+5").unwrap(), s(Modifiers::SUPER, Code::Digit5));
        assert_eq!(parse("Control+Backquote").unwrap(), s(Modifiers::CONTROL, Code::Backquote));
        assert_eq!(parse("Alt+F12").unwrap(), s(Modifiers::ALT, Code::F12));
        assert_eq!(parse("Control+Alt+Escape").unwrap(), s(Modifiers::CONTROL | Modifiers::ALT, Code::Escape));
        for k in ["Minus", "Equal", "Comma", "Period", "Slash", "Semicolon", "Quote", "BracketLeft", "BracketRight", "Backslash", "Enter", "Tab", "Backspace"] {
            assert!(parse(&format!("Control+{k}")).is_ok(), "{k}");
        }
    }

    #[test]
    fn electron_names_and_case() {
        assert_eq!(parse("CmdOrCtrl+Q").unwrap(), s(if cfg!(target_os = "macos") { Modifiers::SUPER } else { Modifiers::CONTROL }, Code::KeyQ));
        assert_eq!(parse("ctrl+shift+a").unwrap(), parse("Control+Shift+A").unwrap());
        assert_eq!(parse("Option+Return").unwrap(), s(Modifiers::ALT, Code::Enter));
        assert_eq!(parse("Cmd+Esc").unwrap(), s(Modifiers::SUPER, Code::Escape));
        assert_eq!(parse("Meta+Up").unwrap(), s(Modifiers::SUPER, Code::ArrowUp));
        assert_eq!(parse("Alt+num7").unwrap(), s(Modifiers::ALT, Code::Numpad7));
        assert_eq!(parse("Alt+KeyZ").unwrap(), s(Modifiers::ALT, Code::KeyZ));
        assert_eq!(parse("Alt+Digit0").unwrap(), s(Modifiers::ALT, Code::Digit0));
        assert_eq!(parse("F24").unwrap(), s(Modifiers::empty(), Code::F24));
    }

    #[test]
    fn the_same_accelerator_is_the_same_shortcut() {
        assert_eq!(parse("Shift+Control+Space").unwrap().id(), parse("Control+Shift+Space").unwrap().id());
    }

    #[test]
    fn refuses_what_it_cant_map() {
        for bad in [
            "", "+", "Control+", "+A", "Control++A", "Control+Shift", "Control+A+B", "Hyper+A", "AltGr+A", "Control+!", "Control+@",
            "Control+F0", "Control+F25", "Control+F01", "Control+num10", "Control+Key", "Control+KeyAB", "Control+é", "Control+Plus",
        ] {
            assert!(parse(bad).is_err(), "{bad}");
        }
        assert!(parse(&"A+".repeat(40)).is_err());
    }
}
