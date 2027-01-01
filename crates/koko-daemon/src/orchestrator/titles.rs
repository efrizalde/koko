//! Thread title text: cleaning a model suggested title and deriving the
//! fallback title from the first user message. Pure text rules, kept out of
//! the orchestration core so they can be read and tested on their own.

use koko_protocol::UserMessage;

use super::DEFAULT_TITLE;

pub(super) fn clean_title(text: &str) -> String {
    let trim = |s: &str| {
        let wrapper = |c: char| c == '"' || c == '\'' || c == '*' || c == '#' || c == '`';
        let mut s = s.trim();
        // A period after the closing quote or emphasis (`"Fix login".`) blocks
        // the wrapper trim at the end, leaving the closing mark in the title,
        // so drop the period and trim wrapper marks only as a pair around
        // the whole title. A quoted word at the end of an unwrapped title is
        // not a pair, so its closing quote stays. Loop because a heading
        // mark can hide a quoted title behind a space (`# "Fix login".`), and
        // a period can sit inside the quotes (`"Fix login."`).
        loop {
            let before = s;
            s = s.trim().trim_end_matches('.').trim_end();
            if s.starts_with('#') {
                s = s.trim_start_matches('#').trim_start();
            } else if s.starts_with(wrapper) && s.ends_with(wrapper) {
                s = s.trim_matches(wrapper).trim();
            } else if s.starts_with(wrapper) {
                s = s.trim_start_matches(wrapper).trim_start();
            }
            if s == before {
                break;
            }
        }
        s.to_string()
    };
    let line = text.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("");
    let line = trim(&strip_title_preamble(&trim(line)));
    // Cut on a grapheme boundary, as `title_from_message` does: a char cut
    // can split a flag, a ZWJ emoji, or a combining sequence in half.
    let title = koko_store::text::grapheme_prefix(&sentence_case(&line), 80).to_string();
    if title.split_whitespace().count() > 12 { String::new() } else { title }
}

/// A model that answers "Title: fix login" or "Titles the session: fix login" instead of the bare
/// title: the words before the first colon are talk about the title, not part of it.
fn strip_title_preamble(line: &str) -> String {
    let Some((head, rest)) = line.split_once(':') else { return line.to_string() };
    let words: Vec<String> = head.split_whitespace().map(|w| w.trim_matches(|c: char| !c.is_alphanumeric()).to_lowercase()).collect();
    let about_the_title = words.len() <= 5
        && (words.iter().any(|w| matches!(w.as_str(), "title" | "titles" | "titled" | "heading"))
            || words.first().is_some_and(|w| matches!(w.as_str(), "here" | "suggested")));
    if about_the_title && !rest.trim().is_empty() { rest.trim().to_string() } else { line.to_string() }
}

/// The title starts with a capital. The rest stays as the model wrote it: lowercasing a Title Case
/// reply would also lowercase names (`Windows`, `Linux`), and the prompt already asks for sentence case.
fn sentence_case(title: &str) -> String {
    let mut chars = title.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
        None => String::new(),
    }
}

pub fn title_from_message(message: &UserMessage) -> String {
    let text = message.plain_text();
    let line = text.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("");
    if line.is_empty() {
        return DEFAULT_TITLE.to_string();
    }
    koko_store::text::clip_graphemes(line, 60)
}

#[cfg(test)]
mod tests {
    use super::clean_title;

    #[test]
    fn a_period_after_the_closing_quote_does_not_keep_the_quote() {
        assert_eq!(clean_title("\"Fix the login\"."), "Fix the login");
        assert_eq!(clean_title("'Fix the login'."), "Fix the login");
        assert_eq!(clean_title("**Fix the login**."), "Fix the login");
        assert_eq!(clean_title("# \"Fix the login\"."), "Fix the login");
        // A period inside the quotes already trimmed, and a quoted word at
        // the end of an unwrapped title keeps its closing quote.
        assert_eq!(clean_title("\"Fix the login.\""), "Fix the login");
        assert_eq!(clean_title("Fix the \"login\"."), "Fix the \"login\"");
        assert_eq!(clean_title("# Fix the \"login\"."), "Fix the \"login\"");
    }

    #[test]
    fn a_shortened_title_keeps_a_character_whole() {
        // 79 letters, then a ZWJ family (one grapheme, seven chars) at the
        // 80 limit: the whole family stays, the letter after it is cut.
        let family = "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}";
        let title = clean_title(&format!("{}{family}x", "a".repeat(79)));
        assert_eq!(title, format!("{}{family}", "A".to_string() + &"a".repeat(78)));
        // A decomposed accent at the limit keeps its combining mark.
        let title = clean_title(&format!("{}e\u{0301}x", "a".repeat(79)));
        assert!(title.ends_with("e\u{0301}"), "{title:?}");
    }
}
