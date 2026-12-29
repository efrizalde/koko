//! Accent-insensitive text folding for thread search, mirroring the client
//! matcher in `packages/koko-client/src/searchText.ts`. Folding lowercases,
//! decomposes, and strips diacritics for Latin, Greek, and Cyrillic letters
//! (with the usual letter expansions); other scripts keep their vowel signs
//! and marks, so only normalization differences fold away there. The exact
//! form keeps accents but is normalization-insensitive, so search can rank
//! exact-accent matches above folded-only ones.

use rusqlite::{Connection, Result as SqlResult, functions::FunctionFlags};
use unicode_normalization::UnicodeNormalization;

fn is_stripped_script(character: char) -> bool {
    matches!(character,
        '\u{0041}'..='\u{024F}'
        | '\u{0370}'..='\u{03FF}'
        | '\u{0400}'..='\u{04FF}'
        | '\u{1E00}'..='\u{1FFF}'
        | '\u{2C60}'..='\u{2C7F}'
        | '\u{A720}'..='\u{A7FF}'
        | '\u{AB30}'..='\u{AB6F}'
        | '\u{FF21}'..='\u{FF3A}'
        | '\u{FF41}'..='\u{FF5A}')
}

fn is_diacritic(character: char) -> bool {
    matches!(character,
        '\u{0300}'..='\u{036F}'
        | '\u{0483}'..='\u{0489}'
        | '\u{1AB0}'..='\u{1AFF}'
        | '\u{1DC0}'..='\u{1DFF}'
        | '\u{20D0}'..='\u{20FF}'
        | '\u{2DE0}'..='\u{2DFF}'
        | '\u{A66F}'..='\u{A672}'
        | '\u{A69E}'..='\u{A69F}'
        | '\u{FE20}'..='\u{FE2F}')
}

fn expansion(character: char) -> Option<&'static str> {
    Some(match character {
        'ß' => "ss",
        'æ' => "ae",
        'œ' => "oe",
        'ø' => "o",
        'đ' | 'ð' => "d",
        'þ' => "th",
        'ł' => "l",
        'ħ' => "h",
        'ŋ' => "n",
        'ı' => "i",
        // Final sigma is the word-final form of sigma; case folding maps
        // both to sigma, so a typed final sigma finds a capital sigma.
        'ς' => "σ",
        _ => return None,
    })
}

/// Fold `text` for accent-insensitive substring matching.
pub fn fold_search_text(text: &str) -> String {
    if text.is_ascii() {
        return text.to_ascii_lowercase();
    }
    let mut folded = String::with_capacity(text.len());
    // A combining mark folds with the base letter before it, so decomposed
    // spellings strip exactly like precomposed ones.
    let mut strip_marks = false;
    for character in text.chars() {
        // Mixed prose and code still contains long ASCII runs. Keep the base
        // character state for a following decomposed accent.
        if character.is_ascii() {
            strip_marks = is_stripped_script(character);
            folded.push(character.to_ascii_lowercase());
            continue;
        }
        if is_diacritic(character) {
            if !strip_marks {
                folded.extend(character.to_lowercase().flat_map(|lower| lower.nfd()));
            }
            continue;
        }
        if is_stripped_script(character) {
            strip_marks = true;
            for part in character.to_lowercase().flat_map(|lower| lower.nfkd()) {
                if is_diacritic(part) {
                    continue;
                }
                match expansion(part) {
                    Some(expanded) => folded.push_str(expanded),
                    None => folded.push(part),
                }
            }
        } else {
            strip_marks = false;
            folded.extend(character.to_lowercase().flat_map(|lower| lower.nfd()));
        }
    }
    folded
}

/// The accent-sensitive form: NFC plus lowercase, so composed and decomposed
/// spellings compare equal while accents still count.
pub fn exact_search_text(text: &str) -> String {
    if text.is_ascii() {
        return text.to_ascii_lowercase();
    }
    // Per-character lowercasing never yields a final sigma, so fold the
    // typed final form to sigma here too, as case folding does.
    text.nfc().flat_map(char::to_lowercase).map(|c| if c == 'ς' { 'σ' } else { c }).collect()
}

/// Register `search_fold` and `search_exact` for the search queries.
pub fn register_search_functions(conn: &Connection) -> SqlResult<()> {
    conn.create_scalar_function("search_fold", 1, FunctionFlags::SQLITE_DETERMINISTIC, |ctx| {
        let text: Option<String> = ctx.get(0)?;
        Ok(text.map(|value| fold_search_text(&value)))
    })?;
    conn.create_scalar_function("search_exact", 1, FunctionFlags::SQLITE_DETERMINISTIC, |ctx| {
        let text: Option<String> = ctx.get(0)?;
        Ok(text.map(|value| exact_search_text(&value)))
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_and_accented_spellings_fold_together() {
        assert_eq!(fold_search_text("Café notes"), "cafe notes");
        assert_eq!(fold_search_text("Cafe\u{301}"), "cafe");
        assert_eq!(fold_search_text("CAFÉ"), "cafe");
        assert_eq!(fold_search_text("Straße"), "strasse");
        assert_eq!(fold_search_text("Æsop Œuvre"), "aesop oeuvre");
    }

    #[test]
    fn indic_and_thai_marks_survive_folding() {
        assert_eq!(fold_search_text("किताब"), "किताब".nfd().collect::<String>());
        assert!(fold_search_text("किताब").contains("किता".nfd().collect::<String>().as_str()));
        assert!(!fold_search_text("किताब").contains("कताब"));
        assert!(fold_search_text("ก๋วยเตี๋ยว").contains("เตี๋ยว"));
        assert!(!fold_search_text("ก๋วยเตี๋ยว").contains("กวย"));
    }

    #[test]
    fn exact_form_keeps_accents_but_not_normalization() {
        assert_eq!(exact_search_text("Cafe\u{301}"), exact_search_text("Café"));
        assert_ne!(exact_search_text("Café"), exact_search_text("Cafe"));
        assert_eq!(exact_search_text("CAFÉ"), "café");
    }

    #[test]
    fn greek_and_cyrillic_diacritics_fold() {
        assert_eq!(fold_search_text("Αθήνα"), "αθηνα");
        assert_eq!(fold_search_text("йога"), "иога");
        // A typed final sigma matches a capital sigma, and the reverse.
        assert_eq!(fold_search_text("ΟΔΟΣ"), fold_search_text("οδος"));
        assert_eq!(exact_search_text("ΟΔΟΣ"), exact_search_text("οδος"));
    }
}
