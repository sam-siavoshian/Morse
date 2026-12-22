//! What a Morse page may send and receive: the same three lists as the page
//! bridge (app/host/inject.js, formerly app/preload.cjs). The page checks them
//! too; the host checks again, so a page whose script was changed still can't
//! send the shell anything else.

/// Channels the shell may send to a page (window.morse.on).
pub const FROM_MAIN: &[&str] = &[
    "morse:open", "morse:session", "session.event", "morse:mods", "morse:credits", "morse:show-mods", "morse:shown", "morse:hide", "morse:parts",
    "morse:render", "morse:state", "settings:state", "parts:result", "settings:page", "account:state",
    "update:state", "keys:changed", "morse:accessibility", "perms:state",
    "morse:self", "morse:run", "parts:pulse", "morse:mini", "morse:replay",
];

/// Channels a page may send to the shell (window.morse.send).
pub const TO_MAIN: &[&str] = &[
    "morse:submit", "morse:cancel", "morse:answer", "morse:keep", "morse:undo",
    "morse:close", "morse:settings", "morse:interactive", "morse:mod", "morse:ready", "morse:size", "morse:drag",
    "features:action", "settings:set", "settings:ready", "parts:click", "parts:ready", "parts:shape", "parts:drag", "parts:set",
    "parts:focus", "parts:bridge", "account:action", "update:restart", "update:check", "keys:list", "keys:set", "keys:remove",
    "morse:apps", "morse:switch", "morse:accessibility", "perms:allow", "morse:show",
    "self:bridge", "morse:minimize", "morse:end", "morse:ideas", "morse:replay", "morse:page", "recordings:seen",
];

/// Channels a page may invoke and await an answer on (window.morse.invoke).
pub const INVOKE: &[&str] = &["settings:set", "account:action", "keys:list", "keys:set", "keys:remove", "parts:bridge", "morse:apps", "self:bridge", "morse:end", "morse:ideas"];

pub fn from_main(channel: &str) -> bool {
    FROM_MAIN.contains(&channel)
}

/// A page's message on `channel`: allowed as a send, or (invoke) as an invoke.
pub fn to_main(channel: &str, invoke: bool) -> bool {
    if invoke { INVOKE.contains(&channel) } else { TO_MAIN.contains(&channel) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    #[test]
    fn sends_and_invokes_are_checked_separately() {
        assert!(to_main("morse:submit", false));
        assert!(!to_main("morse:submit", true));
        assert!(to_main("keys:list", true));
        assert!(to_main("settings:set", false) && to_main("settings:set", true));
        for c in ["", "morse:open", "__proto__", "MORSE:SUBMIT", "morse:submit ", "update:install", "app.quit"] {
            assert!(!to_main(c, false) && !to_main(c, true), "{c}");
        }
    }

    #[test]
    fn from_main_is_its_own_list() {
        assert!(from_main("morse:open") && from_main("keys:changed"));
        assert!(!from_main("morse:submit") && !from_main(""));
    }

    #[test]
    fn every_invoke_channel_is_also_a_send_channel() {
        for c in INVOKE {
            assert!(TO_MAIN.contains(c), "{c}");
        }
    }

    /// The lists match the page bridge's, whichever file holds it now.
    #[test]
    fn match_the_page_bridge() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let Some(src) = [dir.join("inject.js"), dir.join("../preload.cjs")]
            .iter()
            .filter_map(|f| std::fs::read_to_string(f).ok())
            .find(|s| s.contains("const TO_MAIN"))
        else {
            panic!("neither app/host/inject.js nor app/preload.cjs defines the lists");
        };
        let set_of = |name: &str| -> BTreeSet<String> {
            let start = src.find(&format!("const {name} = new Set([")).unwrap_or_else(|| panic!("{name} not found"));
            let body = &src[start..];
            let body = &body[body.find('[').unwrap() + 1..body.find("])").unwrap()];
            body.split(',').map(|s| s.trim().trim_matches('"').to_string()).filter(|s| !s.is_empty()).collect()
        };
        let ours = |l: &[&str]| l.iter().map(|s| s.to_string()).collect::<BTreeSet<_>>();
        assert_eq!(set_of("FROM_MAIN"), ours(FROM_MAIN));
        assert_eq!(set_of("TO_MAIN"), ours(TO_MAIN));
        assert_eq!(set_of("INVOKE"), ours(INVOKE));
    }
}
