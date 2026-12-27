use super::*;
use chrono::Utc;

fn shard(kind: MemoryType, slug: &str, title: &str, description: &str, body: &str) -> Shard {
    Shard { kind, slug: slug.into(), title: title.into(), description: description.into(), updated_at: Utc::now(), body: body.into() }
}

fn index_with(shards: &[Shard]) -> (crate::network::testutil::TempDir, Index) {
    let dir = crate::network::testutil::TempDir::new("pal-memory-fts");
    let mut index = Index::open(&dir.path().join("memory").join("index.sqlite")).unwrap_or_else(|error| panic!("{error}"));
    index.replace_scope("user", shards, "fp").unwrap_or_else(|error| panic!("{error}"));
    (dir, index)
}

fn names(hits: &[RawHit]) -> Vec<&str> {
    hits.iter().map(|hit| hit.name.as_str()).collect()
}

#[test]
fn phrase_match_ranks_and_marks() {
    let (_dir, index) = index_with(&[
        shard(MemoryType::User, "tea", "Drinks", "Morning drink", "Likes green tea in the morning."),
        shard(MemoryType::User, "coffee", "Green tea", "Green tea every day", "Green tea, green tea, always green tea."),
        shard(MemoryType::User, "other", "Other", "Unrelated", "Nothing here."),
    ]);
    let hits = index.search("user", "green tea", None, 10).unwrap_or_default();
    assert_eq!(names(&hits), ["user_coffee", "user_tea"]);
    assert!(hits[0].score < hits[1].score, "bm25: lower is better");
    assert!(hits[1].snippet.contains("**green tea**"), "{}", hits[1].snippet);
    assert!(index.fingerprint("user").ok().flatten().is_some());
    assert!(index.search("pal:x", "green tea", None, 10).unwrap_or_default().is_empty());
}

#[test]
fn porter_stemming_matches_word_forms() {
    let (_dir, index) = index_with(&[shard(MemoryType::Feedback, "run", "Running", "x", "She is running tests daily.")]);
    assert_eq!(names(&index.search("user", "runs", None, 10).unwrap_or_default()), ["feedback_run"]);
}

#[test]
fn substring_pass_finds_cjk() {
    let (_dir, index) = index_with(&[
        shard(MemoryType::User, "lang", "语言偏好", "回复用中文", "用户喜欢简短的中文回复。"),
        shard(MemoryType::User, "food", "Food", "Likes noodles", "Eats noodles."),
    ]);
    let hits = index.search("user", "中文", None, 10).unwrap_or_default();
    assert_eq!(names(&hits), ["user_lang"]);
    assert!(hits[0].score >= LIKE_SCORE_BASE - 1_000_000.0, "substring hits rank after phrase hits");
    assert!(hits[0].snippet.contains("**中文**"), "{}", hits[0].snippet);
}

#[test]
fn per_term_fallback_keeps_hits_covering_half_the_terms() {
    let (_dir, index) = index_with(&[
        shard(MemoryType::Project, "a", "Deploy checklist", "release steps", "Run the deploy script, then tag the release."),
        shard(MemoryType::Project, "b", "Deploy keys", "where keys live", "The deploy keys are in the vault."),
        shard(MemoryType::Project, "c", "Lunch", "food", "Tacos on friday."),
    ]);
    // No document holds the exact phrase, so terms are matched one by one.
    let hits = index.search("user", "release deploy tag zebra", None, 10).unwrap_or_default();
    assert_eq!(names(&hits), ["project_a"], "b covers 1 of 4 terms, under the required 2");
    let hits = index.search("user", "deploy vault", None, 10).unwrap_or_default();
    assert_eq!(names(&hits)[0], "project_b");
}

#[test]
fn single_term_without_hit_returns_nothing() {
    let (_dir, index) = index_with(&[shard(MemoryType::User, "a", "A", "a", "alpha")]);
    assert!(index.search("user", "zzz", None, 10).unwrap_or_default().is_empty());
    assert!(index.search("user", "   ", None, 10).unwrap_or_default().is_empty());
    assert!(index.search("user", "\"unbalanced", None, 10).is_ok());
}

#[test]
fn type_filter_and_limit() {
    let (_dir, index) = index_with(&[
        shard(MemoryType::User, "a", "Tea", "tea", "tea"),
        shard(MemoryType::Feedback, "b", "Tea", "tea", "tea"),
        shard(MemoryType::Project, "c", "Tea", "tea", "tea"),
    ]);
    assert_eq!(names(&index.search("user", "tea", Some(MemoryType::Feedback), 10).unwrap_or_default()), ["feedback_b"]);
    assert_eq!(index.search("user", "tea", None, 2).unwrap_or_default().len(), 2);
}

#[test]
fn like_rescoring_weighs_title_description_and_density() {
    let rows = vec![
        LikeRow { name: "body".into(), title: "x".into(), description: "x".into(), body: "kiwi kiwi kiwi".into() },
        LikeRow { name: "title".into(), title: "Kiwi".into(), description: "kiwi".into(), body: "x".into() },
        LikeRow { name: "desc".into(), title: "x".into(), description: "kiwi".into(), body: "x".into() },
    ];
    let hits = rank_like_rows(rows, &["kiwi".to_string()], 10);
    assert_eq!(names(&hits), ["title", "body", "desc"]);
    assert_eq!(hits[0].snippet, "**kiwi**");
}

#[test]
fn multi_term_snippets_show_each_window() {
    let filler = "lorem ipsum dolor sit amet ".repeat(20);
    let body = format!("apple {filler} banana {filler} cherry");
    let rows = vec![LikeRow { name: "n".into(), title: "t".into(), description: "d".into(), body }];
    let terms: Vec<String> = ["apple", "banana", "cherry"].iter().map(|term| term.to_string()).collect();
    let hits = rank_like_rows(rows, &terms, 10);
    let snippet = &hits[0].snippet;
    assert!(snippet.contains("**apple**") && snippet.contains("**banana**") && snippet.contains("**cherry**"), "{snippet}");
    assert!(snippet.chars().count() <= SNIPPET_MARKED_MAX_LEN + 2, "{snippet}");
}

#[test]
fn marks_terms_case_insensitively_longest_first() {
    let terms = vec!["tea".to_string(), "green tea".to_string()];
    assert_eq!(mark_terms("Green Tea and TEA", &terms), "**Green Tea** and **TEA**");
}
