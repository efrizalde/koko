//! Grapheme-safe text truncation for user-visible limits (titles, previews,
//! labels, snippets). A cut never lands inside a grapheme cluster: flags,
//! ZWJ emoji, keycaps, and combining sequences stay whole. Byte budgets are
//! a different concern and stay byte-based; [`truncate_bytes`] only moves a
//! byte cut back to the nearest cluster boundary so the budget never splits
//! a cluster either.
//!
//! Segmentation follows UAX #29 extended grapheme clusters via
//! `unicode-segmentation`. Every helper segments lazily and stops at the
//! limit plus one cluster of lookahead, so hot paths never segment
//! unbounded text in full.

use unicode_segmentation::UnicodeSegmentation;

/// The first `limit` grapheme clusters of `text`, or all of `text` when it
/// holds fewer. Segments only up to the limit plus one cluster.
pub fn grapheme_prefix(text: &str, limit: usize) -> &str {
    match text.grapheme_indices(true).nth(limit) {
        Some((end, _)) => &text[..end],
        None => text,
    }
}

/// Whether `text` holds more than `limit` grapheme clusters. Segments only
/// up to the limit plus one cluster.
pub fn exceeds_graphemes(text: &str, limit: usize) -> bool {
    text.grapheme_indices(true).nth(limit).is_some()
}

/// The grapheme count of `text`, stopping early at `cap` (returns `cap`
/// once reached). For "at least N clusters" checks on long text.
pub fn grapheme_count_up_to(text: &str, cap: usize) -> usize {
    text.graphemes(true).take(cap).count()
}

/// `text` cut to at most `limit` grapheme clusters, with "…" appended when
/// anything was cut. The ellipsis sits outside the limit, matching the
/// existing preview style.
pub fn clip_graphemes(text: &str, limit: usize) -> String {
    if exceeds_graphemes(text, limit) { format!("{}…", grapheme_prefix(text, limit)) } else { text.to_string() }
}

/// The byte offset where grapheme cluster `index` starts (`text.len()` past
/// the end). Segments only up to `index`.
pub fn grapheme_byte(text: &str, index: usize) -> usize {
    text.grapheme_indices(true).nth(index).map_or(text.len(), |(at, _)| at)
}

/// The byte index where the grapheme cluster containing byte `at` starts.
/// `at` must be a char boundary inside `text` (or `text.len()`).
pub fn grapheme_floor(text: &str, at: usize) -> usize {
    if at >= text.len() {
        return text.len();
    }
    text.grapheme_indices(true).map(|(index, _)| index).take_while(|&index| index <= at).last().unwrap_or(0)
}

/// The byte index where the grapheme cluster containing byte `at` ends:
/// the smallest cluster boundary at or after `at`.
pub fn grapheme_ceil(text: &str, at: usize) -> usize {
    if at == 0 {
        return 0;
    }
    if at >= text.len() {
        return text.len();
    }
    text.grapheme_indices(true).map(|(index, cluster)| index + cluster.len()).find(|&end| end >= at).unwrap_or(text.len())
}

/// Cut `text` to at most `max_bytes` bytes, backing up to the nearest
/// grapheme boundary so no cluster is split. Returns whether anything was
/// cut. The byte budget itself is unchanged.
pub fn truncate_bytes(text: &mut String, max_bytes: usize) -> bool {
    if text.len() <= max_bytes {
        return false;
    }
    let end = grapheme_floor(text, max_bytes);
    text.truncate(end);
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Clusters that must never be split: flag, ZWJ family, ZWJ profession,
    /// skin tone, keycap, decomposed accent, Indic conjunct, Thai vowel
    /// signs, and a lone Tibetan stack.
    const CLUSTERS: &[&str] = &[
        "\u{1F1EF}\u{1F1F5}",                                           // flag: JP
        "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}", // ZWJ family
        "\u{1F469}\u{200D}\u{1F4BB}",                                   // ZWJ profession
        "\u{1F44D}\u{1F3FD}",                                           // skin tone
        "1\u{FE0F}\u{20E3}",                                            // keycap
        "e\u{0301}",                                                    // decomposed accent
        "\u{0915}\u{094D}\u{0937}",                                     // Indic conjunct (kssa)
        "\u{0E01}\u{0E34}",                                             // Thai: ko + sara i (above vowel sign)
        "\u{0F40}\u{0F90}",                                             // Tibetan: ka + subjoined ka
    ];

    #[test]
    fn each_cluster_counts_as_one_grapheme() {
        for cluster in CLUSTERS {
            assert_eq!(grapheme_count_up_to(cluster, 10), 1, "cluster {cluster:?} must segment as one");
            assert_eq!(grapheme_prefix(cluster, 1), *cluster);
            assert!(!exceeds_graphemes(cluster, 1));
        }
    }

    #[test]
    fn a_cut_never_lands_inside_a_cluster() {
        for cluster in CLUSTERS {
            let text = format!("ab{cluster}cd");
            assert_eq!(grapheme_prefix(&text, 2), "ab");
            assert_eq!(grapheme_prefix(&text, 3), format!("ab{cluster}"));
            assert_eq!(clip_graphemes(&text, 3), format!("ab{cluster}…"));
            assert_eq!(clip_graphemes(&text, 5), text);
        }
    }

    #[test]
    fn byte_cuts_back_up_to_a_cluster_boundary() {
        for cluster in CLUSTERS {
            let mut text = format!("ab{cluster}cd");
            // A budget landing one byte into the cluster keeps only "ab".
            assert!(truncate_bytes(&mut text, 3));
            assert_eq!(text, "ab", "cluster {cluster:?} must not be split by a byte cut");
        }
        let mut text = "abcdef".to_string();
        assert!(!truncate_bytes(&mut text, 6));
        assert_eq!(text, "abcdef");
    }

    #[test]
    fn floor_and_ceil_bracket_a_cluster() {
        let text = "a\u{1F1EF}\u{1F1F5}b";
        let inside = 1 + 4; // one byte into the flag's second indicator
        assert_eq!(grapheme_floor(text, inside), 1);
        assert_eq!(grapheme_ceil(text, inside), 1 + 8);
        assert_eq!(grapheme_floor(text, 0), 0);
        assert_eq!(grapheme_ceil(text, 0), 0, "the start is already a boundary");
        assert_eq!(grapheme_ceil(text, text.len()), text.len());
    }

    #[test]
    fn counting_stops_at_the_cap() {
        assert_eq!(grapheme_count_up_to(&"x".repeat(1000), 5), 5);
        assert!(exceeds_graphemes("abc", 2));
        assert!(!exceeds_graphemes("abc", 3));
    }
}
