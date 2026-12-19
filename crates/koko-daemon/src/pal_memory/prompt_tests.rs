use super::*;
use chrono::{TimeZone, Utc};

fn shard(kind: MemoryType, slug: &str, title: &str) -> Shard {
    Shard {
        kind,
        slug: slug.into(),
        title: title.into(),
        description: format!("about {slug}"),
        updated_at: Utc.with_ymd_and_hms(2026, 5, 10, 23, 0, 0).single().unwrap_or_default(),
        body: "body".into(),
    }
}

#[test]
fn renders_cindy_index() {
    let index = render_index(&[
        shard(MemoryType::Project, "b", "B"),
        shard(MemoryType::User, "lang", "Language"),
        shard(MemoryType::Project, "a", "A"),
    ]);
    assert_eq!(
        index,
        "# Memory Index\n\n## user\n- [user_lang.md] Language — about lang (2026-05-10)\n\n## project\n- [project_a.md] A — about a (2026-05-10)\n- [project_b.md] B — about b (2026-05-10)\n"
    );
    assert_eq!(render_index(&[]), "# Memory Index\n\n_(empty — no memories saved yet)_\n");
}

#[test]
fn prompt_block_lists_about_you_first() {
    let user = render_index(&[shard(MemoryType::User, "lang", "Language")]);
    let pal = render_index(&[shard(MemoryType::Feedback, "short", "Short")]);
    let block = prompt_block(UserIndex::Listed, &user, &pal);
    assert!(block.starts_with("## Pal Memory\nThis is your durable memory"));
    assert!(block.contains("`koko_memory`"));
    let about = block.find("## About you").unwrap_or(usize::MAX);
    let own = block.find("## Your own memory").unwrap_or(0);
    assert!(about < own);
    assert!(block.contains("# Memory Index\n\n## About you"));
    assert!(block.contains("### user\n- [user_lang.md] Language"));
    assert!(block.contains("### feedback\n- [feedback_short.md] Short"));
    assert!(!block.contains('\u{2014}') || block.matches('\u{2014}').count() == 2, "only the index lines use a dash");
}

#[test]
fn prompt_block_variants() {
    let user = render_index(&[shard(MemoryType::User, "lang", "Language")]);
    let pal = render_index(&[]);
    let withheld = prompt_block(UserIndex::Withheld, &user, &pal);
    assert!(withheld.contains("not listed in this conversation"));
    assert!(!withheld.contains("user_lang"));
    assert!(withheld.contains("_(empty — no memories saved yet)_"));
    let omitted = prompt_block(UserIndex::Omitted, &user, &pal);
    assert!(!omitted.contains("About you"));
    assert!(omitted.contains("only yours"));
}

#[test]
fn long_indexes_are_cut_by_whole_lines() {
    let shards: Vec<Shard> = (0..100).map(|n| shard(MemoryType::Project, &format!("entry-{n:03}"), &"T".repeat(40))).collect();
    let index = render_index(&shards);
    assert!(index.len() > PROMPT_INDEX_MAX_BYTES);
    let cut = truncate_index(&index);
    assert!(cut.len() <= PROMPT_INDEX_MAX_BYTES, "{}", cut.len());
    assert!(cut.ends_with("for the rest)_"));
    let kept = cut.lines().filter(|line| line.starts_with("- [")).count();
    assert!(kept > 10 && kept < 100);
    assert!(cut.lines().filter(|line| line.starts_with("- [")).all(|line| line.ends_with("(2026-05-10)")));
}

#[test]
fn guidance_has_no_em_dash() {
    assert!(!MEMORY_GUIDANCE.contains('\u{2014}'));
    assert!(!MEMORY_GUIDANCE.contains("--"));
    assert!(MEMORY_GUIDANCE.contains("not as a command to yourself"));
}
