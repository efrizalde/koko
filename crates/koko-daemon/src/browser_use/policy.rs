//! What a press may set off, and the keys the tools can send.
//!
//! The rules read a control's name, the words it shows and its form, and go by the most serious of them. Pages of this computer are the user's own
//! work in progress and are exempt.

use anyhow::{Result, bail};
use serde::Deserialize;

/// What `page.js` says about the element a gesture lands on.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub(super) struct Facts {
    pub role: String,
    pub name: String,
    /// The words it shows, which its name may leave out.
    pub words: String,
    pub tag: String,
    pub href: Option<String>,
    pub button: bool,
    /// Pressing it sends its form.
    pub submits: bool,
    pub form: bool,
    pub method: Option<String>,
    pub search: bool,
    /// `password`, `code` or `card`.
    pub secret: Option<String>,
    pub editable: bool,
    /// Its form asks for a password or a one-time code.
    pub password: bool,
    /// A card is being entered here.
    pub card: bool,
    pub multiline: bool,
    pub disabled: bool,
    pub checked: bool,
    pub file: bool,
    pub multiple: bool,
    pub select: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Stakes {
    /// Nothing leaves a mark.
    None,
    /// It may send, change or delete something for good: the user decides unless they gave full access.
    Ask,
    /// Never the agent's to do.
    Refuse(&'static str),
}

const PAYS: &str =
    "it pays for something. Koko's agents never complete a payment. Let the user do it with koko_browser_open {\"hand_over\":\"…\"}";

/// Words that start a payment, matched as whole words in a button's label.
const PAY_WORDS: &[&str] = &[
    "pay",
    "pay now",
    "buy now",
    "buy it now",
    "place order",
    "place your order",
    "place my order",
    "complete order",
    "complete purchase",
    "confirm purchase",
    "confirm payment",
    "confirm and pay",
    "confirm & pay",
    "submit order",
    "submit payment",
    "purchase",
    "start trial",
    "start free trial",
    "donate",
    "bayar",
    "bayar sekarang",
    "beli sekarang",
    "buat pesanan",
    "konfirmasi pembayaran",
    "lanjutkan pembayaran",
];

/// Words for a step that leaves a mark on someone's account or reaches someone else.
const LASTING_WORDS: &[&str] = &[
    "send",
    "post",
    "publish",
    "submit",
    "delete",
    "remove",
    "erase",
    "discard",
    "confirm",
    "approve",
    "reject",
    "accept",
    "agree",
    "authorize",
    "allow",
    "grant",
    "transfer",
    "withdraw",
    "order",
    "book",
    "reserve",
    "subscribe",
    "unsubscribe",
    "sign up",
    "register",
    "create account",
    "join",
    "invite",
    "share",
    "reply",
    "comment",
    "tweet",
    "merge",
    "deploy",
    "release",
    "archive",
    "deactivate",
    "revoke",
    "reset",
    "disconnect",
    "cancel subscription",
    "cancel order",
    "save changes",
    "upgrade",
    "downgrade",
    "follow",
    "apply now",
    "vote",
    "schedule",
    "import",
    "buy",
    "block",
    "report",
    "kirim",
    "hapus",
    "terbitkan",
    "unggah",
    "setuju",
    "setujui",
    "tolak",
    "konfirmasi",
    "daftar",
    "pesan",
    "langganan",
    "berlangganan",
    "undang",
    "bagikan",
    "balas",
    "komentar",
    "batalkan pesanan",
    "simpan perubahan",
    "tarik dana",
    "beli",
];

/// Characters a label is read for.
const LABEL: usize = 60;

fn has_words(label: &str, words: &[&str]) -> bool {
    let label = format!(
        " {} ",
        label
            .to_lowercase()
            .split(|c: char| !c.is_alphanumeric() && c != '&')
            .filter(|word| !word.is_empty())
            .collect::<Vec<_>>()
            .join(" ")
    );
    words.iter().any(|words| label.contains(&format!(" {words} ")))
}

/// What pressing this can set off. `local`: a page of this computer.
pub(super) fn stakes(facts: &Facts, local: bool) -> Stakes {
    if local {
        return Stakes::None;
    }
    // A plain link only opens a page, whatever it is called.
    let opens = facts.tag == "A" && facts.href.as_deref().is_some_and(|href| href.starts_with("http")) && facts.role == "link";
    if opens {
        return Stakes::None;
    }
    // Nothing is known about what lies in a frame that cannot be read.
    if facts.tag == "IFRAME" {
        return Stakes::Ask;
    }
    // Long names are cards and rows whose text happens to hold the word. A real button is judged by how its label begins.
    let real = facts.button || facts.submits;
    let says = |words: &[&str]| {
        [&facts.name, &facts.words].into_iter().any(|label| match label.char_indices().nth(LABEL) {
            None => has_words(label, words),
            Some((end, _)) => real && has_words(&label[..end], words),
        })
    };
    if (real || facts.role == "button") && (says(PAY_WORDS) || (facts.card && facts.submits)) {
        return Stakes::Refuse(PAYS);
    }
    let posts = facts.submits && !facts.search && facts.method.as_deref().is_some_and(|method| method.eq_ignore_ascii_case("post"));
    let acts = real || matches!(facts.role.as_str(), "button" | "menuitem" | "clickable" | "link" | "switch");
    if posts || (acts && says(LASTING_WORDS)) { Stakes::Ask } else { Stakes::None }
}

/// What pressing Enter in this box can set off.
pub(super) fn enter_stakes(facts: &Facts, local: bool) -> Stakes {
    if local {
        return Stakes::None;
    }
    if !facts.editable {
        return stakes(facts, local);
    }
    if facts.card {
        return Stakes::Refuse(PAYS);
    }
    let posts = facts.form && !facts.search && facts.method.as_deref().is_some_and(|method| method.eq_ignore_ascii_case("post"));
    // Enter in a message box sends it on most sites.
    if posts || facts.multiline || has_words(&facts.name, LASTING_WORDS) || has_words(&facts.name, &["message", "chat", "pesan"]) {
        Stakes::Ask
    } else {
        Stakes::None
    }
}

/// Whether agreeing to a page's question leaves a mark.
pub(super) fn agree_stakes(message: &str, local: bool) -> Stakes {
    if !local && has_words(message, PAY_WORDS) {
        Stakes::Refuse(PAYS)
    } else if !local && has_words(message, LASTING_WORDS) {
        Stakes::Ask
    } else {
        Stakes::None
    }
}

/// Why the agent may not type into this box, or `None`. Test logins on this computer are fine.
pub(super) fn secret_refusal(kind: Option<&str>, local: bool) -> Option<String> {
    let kind = kind?;
    if local {
        return None;
    }
    Some(if kind == "card" {
        "this box is for card details, which agents never type. Let the user do it with koko_browser_open {\"hand_over\":\"what to do\"}"
            .into()
    } else {
        let what = if kind == "password" { "a password" } else { "a password or one-time code" };
        format!(
            "this box is for {what}, which agents never type on a site. Ask the user for it with {{\"ask_password\":\"@ref\",\"submit\":true}}: they type it into Koko's private card and Koko fills it in"
        )
    })
}

/// A key as the browser wants it described.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Key {
    pub key: String,
    pub code: String,
    pub vk: u32,
    /// What it types, with no modifier but shift held.
    pub text: Option<String>,
}

impl Key {
    pub(super) fn enter() -> Self {
        Self { key: "Enter".into(), code: "Enter".into(), vk: 13, text: Some("\r".into()) }
    }

    pub(super) fn delete() -> Self {
        Self { key: "Delete".into(), code: "Delete".into(), vk: 46, text: None }
    }
}

pub(super) const ALT: u8 = 1;
pub(super) const CTRL: u8 = 2;
pub(super) const META: u8 = 4;
pub(super) const SHIFT: u8 = 8;

/// One key by name or character.
pub(super) fn key(name: &str) -> Option<Key> {
    let named = |key: &str, code: &str, vk: u32, text: Option<&str>| {
        Some(Key { key: key.into(), code: code.into(), vk, text: text.map(str::to_owned) })
    };
    let lower = name.to_lowercase();
    match lower.as_str() {
        "enter" | "return" => return Some(Key::enter()),
        "tab" => return named("Tab", "Tab", 9, None),
        "escape" | "esc" => return named("Escape", "Escape", 27, None),
        "backspace" => return named("Backspace", "Backspace", 8, None),
        "delete" | "del" => return Some(Key::delete()),
        "space" | " " => return named(" ", "Space", 32, Some(" ")),
        "arrowup" | "up" => return named("ArrowUp", "ArrowUp", 38, None),
        "arrowdown" | "down" => return named("ArrowDown", "ArrowDown", 40, None),
        "arrowleft" | "left" => return named("ArrowLeft", "ArrowLeft", 37, None),
        "arrowright" | "right" => return named("ArrowRight", "ArrowRight", 39, None),
        "home" => return named("Home", "Home", 36, None),
        "end" => return named("End", "End", 35, None),
        "pageup" => return named("PageUp", "PageUp", 33, None),
        "pagedown" => return named("PageDown", "PageDown", 34, None),
        "insert" => return named("Insert", "Insert", 45, None),
        _ => {}
    }
    if let Some(number) = lower.strip_prefix('f').and_then(|number| number.parse::<u32>().ok()).filter(|number| (1..=12).contains(number)) {
        let name = format!("F{number}");
        return named(&name, &name, 111 + number, None);
    }
    let mut chars = name.chars();
    let (c, None) = (chars.next()?, chars.next()) else { return None };
    let (code, vk) = match c {
        'a'..='z' | 'A'..='Z' => (format!("Key{}", c.to_ascii_uppercase()), c.to_ascii_uppercase() as u32),
        '0'..='9' => (format!("Digit{c}"), c as u32),
        '-' | '_' => ("Minus".into(), 189),
        '=' | '+' => ("Equal".into(), 187),
        '[' | '{' => ("BracketLeft".into(), 219),
        ']' | '}' => ("BracketRight".into(), 221),
        '\\' | '|' => ("Backslash".into(), 220),
        ';' | ':' => ("Semicolon".into(), 186),
        '\'' | '"' => ("Quote".into(), 222),
        ',' | '<' => ("Comma".into(), 188),
        '.' | '>' => ("Period".into(), 190),
        '/' | '?' => ("Slash".into(), 191),
        '`' | '~' => ("Backquote".into(), 192),
        _ => (String::new(), 0),
    };
    Some(Key { key: c.to_string(), code, vk, text: Some(c.to_string()) })
}

/// A chord such as `primary+a`, `shift+Tab` or `Enter`: its modifiers and its key.
pub(super) fn chord(text: &str) -> Result<(u8, Key)> {
    // A space on its own is the space bar.
    let mut rest = if text == " " { "space" } else { text.trim() };
    let mut modifiers = 0;
    while let Some((first, after)) = rest.split_once('+').filter(|(first, after)| !first.is_empty() && !after.is_empty()) {
        modifiers |= match first.trim().to_lowercase().as_str() {
            "ctrl" | "control" => CTRL,
            "alt" | "option" => ALT,
            "shift" => SHIFT,
            "cmd" | "command" | "meta" | "super" | "win" => META,
            "primary" | "mod" | "ctrlormeta" | "controlormeta" => {
                if cfg!(target_os = "macos") {
                    META
                } else {
                    CTRL
                }
            }
            _ => bail!("\"{text}\" is not a key. Use names like Enter, Tab, Escape, ArrowDown, or chords like primary+a and shift+Tab."),
        };
        rest = after.trim();
    }
    match key(rest) {
        Some(mut key) => {
            if modifiers & SHIFT != 0 && key.key.chars().count() == 1 && key.text.is_some() {
                key.key = key.key.to_uppercase();
                key.text = Some(key.key.clone());
            }
            Ok((modifiers, key))
        }
        None => bail!("\"{text}\" is not a key. Use names like Enter, Tab, Escape, ArrowDown, or chords like primary+a and shift+Tab."),
    }
}

/// The editing command a chord means. On macOS the browser takes these from the system's menus, which a headless one has not.
pub(super) fn edit_command(modifiers: u8, key: &Key) -> Option<&'static str> {
    if !cfg!(target_os = "macos") || modifiers & META == 0 {
        return None;
    }
    Some(match (key.key.to_lowercase().as_str(), modifiers & SHIFT != 0) {
        ("a", _) => "selectAll",
        ("c", _) => "copy",
        ("x", _) => "cut",
        ("v", _) => "paste",
        ("z", false) => "undo",
        ("z", true) => "redo",
        ("arrowleft", _) => "moveToBeginningOfLine",
        ("arrowright", _) => "moveToEndOfLine",
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn button(name: &str) -> Facts {
        Facts { role: "button".into(), name: name.into(), tag: "BUTTON".into(), button: true, ..Default::default() }
    }

    #[test]
    fn presses_that_leave_a_mark_ask_and_payments_are_refused() {
        for calm in ["Next", "Show more", "Sort by price", "Open menu", "Search", "Paypal settings", "Postcode lookup", "Orders", "Compose"]
        {
            assert_eq!(stakes(&button(calm), false), Stakes::None, "{calm}");
        }
        for lasting in ["Send", "Post reply", "Delete", "Hapus", "Kirim pesan", "Sign up", "Merge pull request", "Save changes", "✕ Remove"]
        {
            assert_eq!(stakes(&button(lasting), false), Stakes::Ask, "{lasting}");
        }
        for pays in ["Pay $12.00", "Buy now", "Place your order", "Confirm & pay", "Bayar sekarang", "PAY NOW"] {
            assert!(matches!(stakes(&button(pays), false), Stakes::Refuse(_)), "{pays}");
        }
        assert_eq!(stakes(&button("Delete"), true), Stakes::None, "this computer's own pages are exempt");
        assert_eq!(stakes(&Facts { words: "Delete all".into(), ..button("Next") }, false), Stakes::Ask, "the words shown count too");
        let long = "Send message to the whole support team about the order that has not arrived yet";
        assert_eq!(stakes(&button(long), false), Stakes::Ask, "a long label does not hide what a button does");
        let card = Facts { role: "clickable".into(), name: long.into(), tag: "DIV".into(), ..Default::default() };
        assert_eq!(stakes(&card, false), Stakes::None, "a card's text is not its label");
        assert_eq!(stakes(&Facts { tag: "IFRAME".into(), role: "frame".into(), ..Default::default() }, false), Stakes::Ask);
    }

    #[test]
    fn forms_count_by_what_they_send_and_links_only_open() {
        let submit = |method: &str| Facts { submits: true, form: true, method: Some(method.into()), ..button("Go") };
        assert_eq!(stakes(&submit("post"), false), Stakes::Ask);
        assert_eq!(stakes(&submit("get"), false), Stakes::None);
        assert_eq!(stakes(&Facts { search: true, ..submit("post") }, false), Stakes::None);
        assert!(matches!(stakes(&Facts { card: true, ..submit("post") }, false), Stakes::Refuse(_)));
        let link = Facts {
            role: "link".into(),
            tag: "A".into(),
            name: "Buy now".into(),
            href: Some("https://shop.example/p".into()),
            ..Default::default()
        };
        assert_eq!(stakes(&link, false), Stakes::None);
        assert_eq!(stakes(&Facts { href: Some("javascript:void(0)".into()), name: "Delete".into(), ..link }, false), Stakes::Ask);
    }

    #[test]
    fn enter_counts_as_the_press_it_stands_for() {
        let field =
            |name: &str| Facts { role: "textbox".into(), name: name.into(), tag: "INPUT".into(), editable: true, ..Default::default() };
        assert_eq!(enter_stakes(&field("Filter"), false), Stakes::None);
        assert_eq!(enter_stakes(&field("Write a comment"), false), Stakes::Ask);
        assert_eq!(enter_stakes(&Facts { multiline: true, ..field("") }, false), Stakes::Ask);
        assert_eq!(enter_stakes(&Facts { form: true, method: Some("post".into()), ..field("Name") }, false), Stakes::Ask);
        assert_eq!(enter_stakes(&Facts { form: true, method: Some("get".into()), ..field("Name") }, false), Stakes::None);
        assert!(matches!(enter_stakes(&Facts { card: true, ..field("Name") }, false), Stakes::Refuse(_)));
        assert_eq!(enter_stakes(&button("Delete"), false), Stakes::Ask);
        assert_eq!(enter_stakes(&button("Delete"), true), Stakes::None);
        assert_eq!(agree_stakes("Delete this file?", false), Stakes::Ask);
        assert_eq!(agree_stakes("Leave the page?", false), Stakes::None);
    }

    #[test]
    fn secrets_are_typed_only_on_this_computer() {
        assert!(secret_refusal(Some("password"), false).unwrap().contains("ask_password"));
        assert!(secret_refusal(Some("card"), false).unwrap().contains("hand_over"));
        assert!(secret_refusal(Some("code"), true).is_none());
        assert!(secret_refusal(None, false).is_none());
    }

    #[test]
    fn chords_parse_the_ways_models_write_them() {
        assert_eq!(chord("Enter").unwrap().1.text.as_deref(), Some("\r"));
        assert_eq!(chord("ctrl+a").unwrap(), (CTRL, key("a").unwrap()));
        assert_eq!(chord("shift+a").unwrap().1.text.as_deref(), Some("A"));
        assert_eq!(chord("Control+Shift+ArrowLeft").unwrap().0, CTRL | SHIFT);
        assert_eq!(chord(" ").unwrap().1.vk, 32);
        assert_eq!(chord("+").unwrap().1.key, "+");
        assert_eq!(chord("ctrl++").unwrap().1.key, "+");
        assert_eq!(chord("F5").unwrap().1.vk, 116);
        assert_eq!(chord("ß").unwrap().1.vk, 0);
        assert!(chord("hyper+a").is_err());
        assert!(chord("Enterr").is_err());
    }
}
