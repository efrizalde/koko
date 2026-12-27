//! Refuses memory writes that look like credentials. Memory is injected into
//! every later Pal session's prompt, so a key saved there would travel to the
//! model provider again and again.

/// Prefixes of well-known API keys and tokens, each followed by at least
/// `min` key characters.
const KEY_PREFIXES: &[(&str, usize)] = &[
    ("sk-ant-", 20),
    ("sk-proj-", 20),
    ("sk-", 24),
    ("ghp_", 20),
    ("gho_", 20),
    ("ghu_", 20),
    ("ghs_", 20),
    ("ghr_", 20),
    ("github_pat_", 20),
    ("glpat-", 20),
    ("xoxb-", 10),
    ("xoxp-", 10),
    ("xoxa-", 10),
    ("xoxr-", 10),
    ("xoxs-", 10),
    ("AKIA", 16),
    ("ASIA", 16),
    ("AIza", 30),
    ("npm_", 30),
    ("pypi-", 30),
    ("hf_", 30),
    ("rk_live_", 16),
    ("sk_live_", 16),
    ("pk_live_", 16),
];

/// Words that introduce a credential in `word: value` or `word=value` form.
const ASSIGNMENT_WORDS: &[&str] = &[
    "password",
    "passwd",
    "passphrase",
    "api_key",
    "api-key",
    "apikey",
    "api key",
    "secret",
    "client_secret",
    "access_token",
    "auth_token",
    "refresh_token",
    "token",
    "private_key",
    "pin code",
];

/// What kind of secret `text` seems to hold, or `None`.
pub(crate) fn find_secret(text: &str) -> Option<&'static str> {
    if text.contains("-----BEGIN") && text.contains("PRIVATE KEY") {
        return Some("a private key");
    }
    if has_key_prefix(text) {
        return Some("an API key or token");
    }
    if has_jwt(text) {
        return Some("a token");
    }
    if has_assignment(text) {
        return Some("a password or secret");
    }
    None
}

fn is_key_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || ch == '_' || ch == '-'
}

fn has_key_prefix(text: &str) -> bool {
    for (prefix, min) in KEY_PREFIXES {
        let mut from = 0;
        while let Some(found) = text[from..].find(prefix) {
            let start = from + found;
            from = start + prefix.len();
            // The prefix must begin a word, so "task-..." does not match "sk-".
            if text[..start].chars().next_back().is_some_and(is_key_char) {
                continue;
            }
            let tail = text[from..].chars().take_while(|ch| is_key_char(*ch)).count();
            // A long run of letters only is a word, not a key: keys mix in digits.
            let run: String = text[from..].chars().take_while(|ch| is_key_char(*ch)).collect();
            if tail >= *min && run.chars().any(|ch| ch.is_ascii_digit()) {
                return true;
            }
        }
    }
    false
}

fn has_jwt(text: &str) -> bool {
    text.split(|ch: char| !(is_key_char(ch) || ch == '.')).any(|word| {
        let parts: Vec<&str> = word.split('.').collect();
        parts.len() == 3 && parts[0].starts_with("eyJ") && parts[1].starts_with("eyJ") && parts.iter().all(|part| part.len() >= 8)
    })
}

fn has_assignment(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    for word in ASSIGNMENT_WORDS {
        let mut from = 0;
        while let Some(found) = lower[from..].find(word) {
            let start = from + found;
            from = start + word.len();
            if lower[..start].chars().next_back().is_some_and(|ch| ch.is_ascii_alphanumeric()) {
                continue;
            }
            let rest = lower[from..].trim_start_matches([' ', '\t']);
            let Some(rest) = rest.strip_prefix([':', '=']) else { continue };
            let value = text[text.len() - rest.len()..].trim_start_matches([' ', '\t']).trim_start_matches(['"', '\'', '`']);
            let value: String = value.chars().take_while(|ch| !ch.is_whitespace() && !matches!(ch, '"' | '\'' | '`')).collect();
            if looks_like_credential(&value) {
                return true;
            }
        }
    }
    false
}

/// A value after `password:` is a credential when it is one dense token: at
/// least 6 characters with a digit or symbol, so prose like "password: use the
/// manager" stays allowed.
fn looks_like_credential(value: &str) -> bool {
    value.chars().count() >= 6 && value.chars().any(|ch| ch.is_ascii_digit() || (ch.is_ascii_punctuation() && ch != '.' && ch != ','))
}

#[cfg(test)]
#[path = "secrets_tests.rs"]
mod tests;
