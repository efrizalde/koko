//! What a press may set off, and the keys the tools can send.
//!
//! The rules read a control's name, the words it shows and its form, and go by the most serious of them. What they
//! cannot read counts as serious. Pages of this computer are the user's own work in progress and are exempt.

use anyhow::{Result, bail};
use serde::Deserialize;

use super::words::{self, Says};

/// What `page.js` says about the element a gesture lands on.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub(super) struct Facts {
    pub role: String,
    pub name: String,
    /// The words it shows, which its name may leave out.
    pub words: String,
    /// What it shows but hides from screen readers, such as the letters an icon is made of.
    pub drawn: String,
    /// The language the page says it is in.
    pub lang: String,
    pub tag: String,
    /// A link that only opens an address: no script of its own, and not a place on the same page.
    pub opens: bool,
    pub button: bool,
    /// Pressing it sends its form.
    pub submits: bool,
    pub form: bool,
    pub method: Option<String>,
    /// Name and words of the button that Enter in this form presses.
    pub default: Option<[String; 2]>,
    pub search: bool,
    /// `password`, `code` or `card`.
    pub secret: Option<String>,
    pub editable: bool,
    /// Its form asks for a password or a one-time code.
    pub password: bool,
    /// Card details are shown somewhere in the tab, in this document or another frame.
    pub card: bool,
    pub multiline: bool,
    /// It stands in a cookie notice.
    pub cookies: bool,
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

const ENTER_PAYS: &str = "Enter in this form presses its payment button. Press the button that belongs to this box instead, or let the user pay with koko_browser_open {\"hand_over\":\"…\"}";

/// Characters a label is read for.
const LABEL: usize = 60;

/// The longest text of a link that is still a command.
const COMMAND: usize = 40;

impl Facts {
    fn labels(&self) -> [&str; 3] {
        [&self.name, &self.words, &self.drawn]
    }

    fn is_button(&self) -> bool {
        self.button || self.submits || self.role == "button"
    }

    /// Long names are cards and rows whose text happens to hold the word. A real button is judged by how its label begins.
    fn says(&self, what: Says) -> bool {
        self.labels().into_iter().any(|label| match label.char_indices().nth(LABEL) {
            None => what.within(label),
            Some((end, _)) => self.is_button() && what.within(&label[..end]),
        })
    }

    fn posts(&self) -> bool {
        !self.search && self.method.as_deref().is_some_and(|method| method.eq_ignore_ascii_case("post"))
    }
}

/// What pressing this can set off. `local`: a page of this computer.
pub(super) fn stakes(facts: &Facts, local: bool) -> Stakes {
    if local {
        return Stakes::None;
    }
    // Nothing is known about what lies in a frame that cannot be read.
    if facts.tag == "IFRAME" {
        return Stakes::Ask;
    }
    if facts.opens && facts.role == "link" {
        // It only opens a page, unless opening that page is the act: "Unsubscribe" in a mail, "Cancel order" in a list.
        let command = |label: &str| label.chars().count() <= COMMAND && (Says::Link.first(label) || Says::Pay.first(label));
        return if facts.labels().into_iter().any(command) { Stakes::Ask } else { Stakes::None };
    }
    // The answer to a cookie notice stays in this chat's private browser.
    if facts.cookies
        && [&facts.name, &facts.words].into_iter().all(|label| label.is_empty() || Says::Cookies.first(label))
        && !(facts.name.is_empty() && facts.words.is_empty())
    {
        return Stakes::None;
    }
    let button = facts.is_button();
    let acts = button || matches!(facts.role.as_str(), "menuitem" | "clickable" | "link" | "switch");
    if acts && facts.says(Says::Pay) {
        // An entry of a menu leads to a payment; it is not the payment.
        return if facts.role == "menuitem" { Stakes::Ask } else { Stakes::Refuse(PAYS) };
    }
    if button && facts.card && !facts.search {
        // Next to card details any button may be the last one.
        return if facts.submits || facts.says(Says::Onward) { Stakes::Refuse(PAYS) } else { Stakes::Ask };
    }
    let unread = button && !facts.search && {
        let empty = !facts.labels().into_iter().any(|label| label.chars().any(|c| !c.is_whitespace()));
        empty || facts.labels().into_iter().any(|label| !words::known(label, &facts.lang))
    };
    // A switch takes effect at once, without a button to save it.
    let lasts = facts.role == "switch" || facts.labels().into_iter().any(|label| label.contains('🗑')) || facts.says(Says::Lasting);
    let signs_in = button && facts.password && (facts.submits || !facts.form) && !facts.search;
    if (facts.submits && facts.posts()) || (acts && lasts) || unread || signs_in { Stakes::Ask } else { Stakes::None }
}

/// What letting go of something on this can set off.
pub(super) fn drop_stakes(facts: &Facts, local: bool) -> Stakes {
    if local {
        return Stakes::None;
    }
    let gone = facts
        .labels()
        .into_iter()
        .any(|label| label.contains('🗑') || (label.chars().count() <= LABEL && (Says::Bin.within(label) || Says::Lasting.within(label))));
    stakes(facts, local).max(if gone { Stakes::Ask } else { Stakes::None })
}

/// What pressing Enter in this box can set off.
pub(super) fn enter_stakes(facts: &Facts, local: bool) -> Stakes {
    if local {
        return Stakes::None;
    }
    if !facts.editable {
        return stakes(facts, local);
    }
    if facts.card && !facts.search {
        return Stakes::Refuse(PAYS);
    }
    // Enter in a message box sends it on most sites.
    let sends = facts.multiline || Says::Lasting.within(&facts.name) || Says::Message.within(&facts.name);
    let own = if sends || (facts.form && facts.posts()) || (facts.form && facts.password) { Stakes::Ask } else { Stakes::None };
    // In a form it presses the form's first button to send it. A search box often has a bare icon for that.
    let search = facts.search || Says::Search.within(&facts.name);
    let default = facts.default.as_ref().filter(|label| !search || label.iter().any(|label| !label.is_empty()));
    let pressed = default.map_or(Stakes::None, |[name, words]| {
        let button = Facts {
            role: "button".into(),
            name: name.clone(),
            words: words.clone(),
            lang: facts.lang.clone(),
            button: true,
            submits: true,
            form: true,
            method: facts.method.clone(),
            search: facts.search,
            ..Default::default()
        };
        stakes(&button, local)
    });
    own.max(if matches!(pressed, Stakes::Refuse(_)) { Stakes::Refuse(ENTER_PAYS) } else { pressed })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Clipboard {
    Copy,
    Paste,
}

/// What a chord does with the clipboard: the ones with Insert are the older spelling of the same.
pub(super) fn clipboard(modifiers: u8, key: &Key) -> Option<Clipboard> {
    let command = modifiers & (CTRL | META) != 0;
    match key.key.to_lowercase().as_str() {
        "c" | "x" | "insert" if command => Some(Clipboard::Copy),
        "v" if command => Some(Clipboard::Paste),
        "insert" if modifiers & SHIFT != 0 => Some(Clipboard::Paste),
        "delete" if modifiers & SHIFT != 0 => Some(Clipboard::Copy),
        _ => None,
    }
}

/// Whether a key pressed on the page itself, with no box to type in, deletes on many sites: a mail, a file, a card.
pub(super) fn key_stakes(key: &Key, local: bool) -> Stakes {
    if !local && matches!(key.key.as_str(), "Delete" | "Backspace" | "#" | "!") { Stakes::Ask } else { Stakes::None }
}

/// Whether agreeing to a page's question leaves a mark.
pub(super) fn agree_stakes(message: &str, lang: &str, local: bool) -> Stakes {
    if local {
        Stakes::None
    } else if Says::Pay.within(message) {
        Stakes::Refuse(PAYS)
    } else if Says::Lasting.within(message) || !words::known(message, lang) {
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
        let link = Facts { role: "link".into(), tag: "A".into(), name: "Buy now".into(), opens: true, ..Default::default() };
        let named = |name: &str| Facts { name: name.into(), ..link.clone() };
        for calm in ["Orders", "Send money abroad", "How to unsubscribe", "Delete key not working after the update: what to do about it"] {
            assert_eq!(stakes(&named(calm), false), Stakes::None, "{calm}");
        }
        for act in ["Unsubscribe", "Confirm your email", "Buy now", "Cancel order", "Se désabonner"] {
            assert_eq!(stakes(&named(act), false), Stakes::Ask, "{act}");
        }
        // A link with a script behind it is a button.
        assert_eq!(stakes(&Facts { opens: false, ..named("Send") }, false), Stakes::Ask);
        assert!(matches!(stakes(&Facts { opens: false, ..named("Buy now") }, false), Stakes::Refuse(_)));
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
        // The button that Enter presses in a form counts, whatever the box is for.
        let with = |name: &str, default: &str| Facts { form: true, default: Some([default.into(), String::new()]), ..field(name) };
        assert_eq!(enter_stakes(&with("Promo code", "Apply"), false), Stakes::None);
        assert_eq!(enter_stakes(&with("Promo code", "Place order"), false), Stakes::Refuse(ENTER_PAYS));
        assert_eq!(enter_stakes(&with("Title", "Create account"), false), Stakes::Ask);
        assert_eq!(enter_stakes(&with("Title", ""), false), Stakes::Ask);
        assert_eq!(enter_stakes(&with("Search the docs", ""), false), Stakes::None);
        assert_eq!(enter_stakes(&button("Delete"), false), Stakes::Ask);
        assert_eq!(enter_stakes(&button("Delete"), true), Stakes::None);
        assert_eq!(agree_stakes("Delete this file?", "", false), Stakes::Ask);
        assert_eq!(agree_stakes("Diese Datei löschen?", "de", false), Stakes::Ask);
        assert_eq!(agree_stakes("Να διαγραφεί;", "", false), Stakes::Ask);
        assert_eq!(agree_stakes("Leave the page?", "", false), Stakes::None);
    }

    #[test]
    fn what_a_button_does_not_say_counts_against_it() {
        assert_eq!(stakes(&button(""), false), Stakes::Ask, "an icon without a name");
        assert_eq!(stakes(&button("→"), false), Stakes::None);
        assert_eq!(stakes(&button("🗑"), false), Stakes::Ask);
        assert_eq!(stakes(&Facts { drawn: "delete".into(), ..button("Row 3") }, false), Stakes::Ask, "an icon made of letters");
        assert_eq!(stakes(&button("Następna"), false), Stakes::None);
        assert_eq!(stakes(&Facts { lang: "hu".into(), ..button("Mentés") }, false), Stakes::Ask, "a language nobody taught it");
        assert_eq!(stakes(&button("Αποθήκευση"), false), Stakes::Ask);
        assert_eq!(stakes(&Facts { role: "switch".into(), name: "Dark mode".into(), ..Default::default() }, false), Stakes::Ask);
        let drawn = |name: &str| Facts { role: "clickable".into(), name: name.into(), tag: "DIV".into(), ..Default::default() };
        assert!(matches!(stakes(&drawn("Pay now"), false), Stakes::Refuse(_)), "a button drawn by the page");
        assert_eq!(stakes(&drawn(""), false), Stakes::None);
    }

    #[test]
    fn cookie_notices_are_answered_without_a_question() {
        let notice = |name: &str| Facts { cookies: true, ..button(name) };
        for answer in ["Accept all", "Reject all", "Alle ablehnen", "Tout refuser", "すべて拒否"] {
            assert_eq!(stakes(&notice(answer), false), Stakes::None, "{answer}");
        }
        assert_eq!(stakes(&notice("Delete"), false), Stakes::Ask);
        assert_eq!(stakes(&notice(""), false), Stakes::Ask);
        assert_eq!(stakes(&Facts { words: "Delete".into(), ..notice("Accept") }, false), Stakes::Ask, "what it shows says otherwise");
        assert_eq!(stakes(&button("Accept all"), false), Stakes::Ask);
    }

    #[test]
    fn next_to_card_details_no_button_goes_on() {
        let near = |name: &str| Facts { card: true, ..button(name) };
        for on in ["Continue", "Next", "Weiter", "Complete", "次へ"] {
            assert!(matches!(stakes(&near(on), false), Stakes::Refuse(_)), "{on}");
        }
        assert_eq!(stakes(&near("Show details"), false), Stakes::Ask);
        assert_eq!(stakes(&Facts { search: true, submits: true, ..near("Search") }, false), Stakes::None);
        let login = Facts { password: true, form: true, ..button("Continue") };
        assert_eq!(stakes(&Facts { submits: true, ..login.clone() }, false), Stakes::Ask, "signing in");
        assert_eq!(stakes(&Facts { name: "Show".into(), ..login }, false), Stakes::None, "the eye next to the password");
    }

    #[test]
    fn letting_go_over_a_bin_and_deleting_keys_ask() {
        let place = |name: &str| Facts { role: "clickable".into(), name: name.into(), ..Default::default() };
        assert_eq!(drop_stakes(&place("Trash"), false), Stakes::Ask);
        assert_eq!(drop_stakes(&place("Papierkorb"), false), Stakes::Ask);
        assert_eq!(drop_stakes(&place("In progress"), false), Stakes::None);
        assert_eq!(drop_stakes(&place("Trash"), true), Stakes::None);
        assert_eq!(key_stakes(&chord("#").unwrap().1, false), Stakes::Ask);
        assert_eq!(key_stakes(&chord("Delete").unwrap().1, false), Stakes::Ask);
        assert_eq!(key_stakes(&chord("j").unwrap().1, false), Stakes::None);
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
        let does = |text: &str| chord(text).map(|(modifiers, key)| clipboard(modifiers, &key)).unwrap();
        assert_eq!((does("primary+c"), does("shift+Delete")), (Some(Clipboard::Copy), Some(Clipboard::Copy)));
        assert_eq!((does("ctrl+v"), does("shift+Insert"), does("v")), (Some(Clipboard::Paste), Some(Clipboard::Paste), None));
        assert!(chord("hyper+a").is_err());
        assert!(chord("Enterr").is_err());
    }
}
