//! Passwords and one-time codes the user types into Koko's private card, which Koko then puts in the page.
//!
//! The agent asks and hears that it is done, never the value. Values stay in memory, only as long as the chat's browser
//! does, to take them out of anything a page repeats: its text, addresses, requests, console and pictures.

use std::borrow::Cow;
use std::sync::Mutex;

use serde_json::json;
use zeroize::Zeroizing;

use super::engine::locked;

/// Shorter values are too common to look for.
const SHORTEST: usize = 4;
/// Values kept for one chat. Sign-ins need a few.
const KEPT: usize = 8;
const HIDDEN: &str = "[hidden]";
/// The first characters of a value that were cut off with "…" and still give it away.
const TELLING: usize = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum SecretKind {
    Password,
    Code,
}

impl SecretKind {
    /// What `page.js` calls it. Card details are not on the list: they stay with the user.
    pub(super) fn of(kind: Option<&str>) -> Option<Self> {
        match kind? {
            "password" => Some(Self::Password),
            "code" => Some(Self::Code),
            _ => None,
        }
    }

    pub(super) fn noun(self) -> &'static str {
        match self {
            Self::Password => "password",
            Self::Code => "code",
        }
    }
}

/// One private card: what the user is asked to type, and where it goes.
#[derive(Debug, Clone)]
pub(crate) struct SecretAsk {
    pub kind: SecretKind,
    /// Exactly where the value goes: the host of the document that holds the field, with its port when it is unusual.
    pub host: String,
    /// The page around that document, when the field is in a frame of another site.
    pub embedded_in: Option<String>,
    /// What the page calls the field.
    pub field: String,
    /// The connection to a device on the local network that is not encrypted.
    pub unencrypted: bool,
    /// Koko presses Enter afterwards.
    pub submits: bool,
    /// 1, or more when the page asks for the same thing again.
    pub attempt: u32,
}

pub(crate) enum SecretAnswer {
    Typed(Zeroizing<String>),
    Declined(Option<String>),
    TimedOut,
    /// The question ended without an answer, in words for the agent.
    Ended(String),
}

struct Value {
    text: Zeroizing<String>,
    /// How it may be written in what a page or the browser says, longest first.
    forms: Vec<Zeroizing<String>>,
    kind: SecretKind,
}

/// The values a chat's pages were given.
#[derive(Default)]
pub(super) struct Typed(Mutex<Vec<Value>>);

impl Typed {
    pub(super) fn add(&self, kind: SecretKind, text: &str) {
        if text.chars().count() < SHORTEST {
            return;
        }
        let mut values = locked(&self.0);
        values.retain(|value| value.text.as_str() != text);
        if values.len() >= KEPT {
            values.remove(0);
        }
        values.push(Value { text: Zeroizing::new(text.to_owned()), forms: forms(text), kind });
    }

    pub(super) fn clear(&self) {
        locked(&self.0).clear();
    }

    /// The passwords, for a page to look for on itself. A code is worth nothing once it was used.
    pub(super) fn passwords(&self) -> Vec<Zeroizing<String>> {
        locked(&self.0).iter().filter(|value| value.kind == SecretKind::Password).map(|value| value.text.clone()).collect()
    }

    pub(super) fn holds(&self, text: &str) -> bool {
        locked(&self.0).iter().any(|value| value.forms.iter().any(|form| text.contains(form.as_str())))
    }

    /// The text without any of the values, however a page wrote them.
    pub(super) fn hide<'a>(&self, text: &'a str) -> Cow<'a, str> {
        let mut out = Cow::Borrowed(text);
        for value in locked(&self.0).iter() {
            for form in &value.forms {
                if out.contains(form.as_str()) {
                    out = Cow::Owned(out.replace(form.as_str(), HIDDEN));
                }
                if let Some(cut) = without_cut(&out, form) {
                    out = Cow::Owned(cut);
                }
            }
        }
        out
    }
}

/// The text with a value that "…" cut short taken out too, or `None` when there is none.
fn without_cut(text: &str, form: &str) -> Option<String> {
    let mut out: Option<String> = None;
    let mut from = 0;
    loop {
        let now = out.as_deref().unwrap_or(text);
        let end = from + now.get(from..)?.find('…')?;
        let telling = form
            .char_indices()
            .map(|(at, _)| at)
            .skip(TELLING)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .find(|length| now[..end].ends_with(&form[..*length]));
        from = match telling {
            Some(length) => {
                let mut next = now.to_owned();
                next.replace_range(end - length..end, HIDDEN);
                let after = end - length + HIDDEN.len() + '…'.len_utf8();
                out = Some(next);
                after
            }
            None => end + '…'.len_utf8(),
        };
        if out.as_deref().unwrap_or(text).get(from..).is_none_or(|rest| !rest.contains('…')) {
            return out;
        }
    }
}

/// A value as it is, in an address, in a form's address, and in JSON.
fn forms(text: &str) -> Vec<Zeroizing<String>> {
    let form: String = url::form_urlencoded::byte_serialize(text.as_bytes()).collect();
    let mut component = String::new();
    for byte in text.bytes() {
        // As a page's own `encodeURIComponent` writes it.
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            component.push(byte as char);
        } else {
            component.push_str(&format!("%{byte:02X}"));
        }
    }
    let query = url::Url::parse("https://a.invalid/").ok().map(|mut url| {
        url.set_query(Some(text));
        url.query().unwrap_or_default().to_owned()
    });
    let quoted = json!(text).to_string();
    let quoted = quoted[1..quoted.len() - 1].to_owned();
    let mut all = vec![text.to_owned(), form.replace('+', "%20"), form, component, quoted];
    all.extend(query);
    // White space is folded in what the agent reads.
    all.push(text.split_whitespace().collect::<Vec<_>>().join(" "));
    all.retain(|form| form.chars().count() >= SHORTEST);
    all.sort_by_key(|form| std::cmp::Reverse(form.len()));
    all.dedup();
    all.into_iter().map(Zeroizing::new).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn typed(text: &str) -> Typed {
        let typed = Typed::default();
        typed.add(SecretKind::Password, text);
        typed
    }

    #[test]
    fn a_value_is_taken_out_however_it_is_written() {
        let secret = "s3cr&t pä\"ss/1";
        let typed = typed(secret);
        for form in [
            secret.to_owned(),
            json!({ "password": secret }).to_string(),
            url::form_urlencoded::Serializer::new(String::new()).append_pair("p", secret).finish(),
            url::Url::parse_with_params("https://x.test/login", [("p", secret)]).unwrap().to_string(),
            "https://x.test/?p=s3cr%26t%20p%C3%A4%22ss%2F1".to_owned(),
        ] {
            assert!(typed.holds(&form), "{form}");
            let hidden = typed.hide(&form).into_owned();
            assert!(hidden.contains(HIDDEN) && !hidden.contains("s3cr") && !hidden.contains("ss/1"), "{hidden}");
        }
        assert_eq!(typed.hide("nothing here"), "nothing here");
    }

    #[test]
    fn a_value_cut_short_does_not_show_its_start() {
        let typed = typed("correct-horse");
        assert_eq!(typed.hide("GET /login?p=correct-ho… 200"), "GET /login?p=[hidden]… 200");
        assert_eq!(typed.hide("a… /x?p=corr… b…"), "a… /x?p=[hidden]… b…");
        assert_eq!(typed.hide("too short to tell: co…"), "too short to tell: co…");
        assert_eq!(typed.hide("…"), "…");
    }

    #[test]
    fn short_values_are_not_looked_for_and_only_a_few_are_kept() {
        let typed = typed("123");
        assert_eq!(typed.hide("room 123"), "room 123");
        for index in 0..KEPT + 2 {
            typed.add(SecretKind::Password, &format!("password-{index}"));
        }
        typed.add(SecretKind::Code, "482913");
        assert_eq!(typed.passwords().len(), KEPT - 1);
        assert_eq!(typed.hide("password-0 password-9 482913"), "password-0 [hidden] [hidden]");
        typed.clear();
        assert!(!typed.holds("password-9"));
    }
}
