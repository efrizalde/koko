use super::*;
use chrono::TimeZone;

fn sample() -> Shard {
    Shard {
        kind: MemoryType::Feedback,
        slug: "short-answers".into(),
        title: "Short answers: please".into(),
        description: "Prefers short replies, no filler".into(),
        updated_at: Utc.with_ymd_and_hms(2026, 5, 10, 8, 30, 0).single().unwrap_or_default(),
        body: "Keep replies short.\n\n**Why:** reads on a phone.\n**How to apply:** every reply.".into(),
    }
}

#[test]
fn renders_and_parses_back() {
    let shard = sample();
    let text = shard.render();
    assert!(text.starts_with("---\ntitle: 'Short answers: please'\ndescription: Prefers short replies, no filler\ntype: feedback\n"));
    assert!(text.contains("updatedAt: '2026-05-10T08:30:00.000Z'\n---\nKeep replies short."));
    let parsed = parse("feedback_short-answers.md", &text, Utc::now());
    assert_eq!(parsed, Some(shard));
}

#[test]
fn quotes_values_that_would_not_read_back() {
    for value in ["it's", "true", "123", "- dash", "#tag", "a: b", "2026 plan", "x #y"] {
        let mut shard = sample();
        shard.title = value.to_string();
        let parsed = parse("feedback_short-answers.md", &shard.render(), Utc::now());
        assert_eq!(parsed.map(|shard| shard.title), Some(value.to_string()), "{value}");
    }
}

#[test]
fn only_entry_files_parse() {
    assert_eq!(parse_file_name("user_lang.md"), Some((MemoryType::User, "lang".into())));
    assert_eq!(parse_file_name("reference_a-b_c.md"), Some((MemoryType::Reference, "a-b_c".into())));
    for name in ["USER.md", "README.md", "MEMORY.md", "digest_x.md", "user_.md", "user_Upper.md", "user_x.txt", ".user_x.md.tmp-1"] {
        assert_eq!(parse_file_name(name), None, "{name}");
    }
    assert!(parse("USER.md", "---\ntitle: x\n---\nbody", Utc::now()).is_none());
}

#[test]
fn hand_written_files_parse_leniently() {
    let modified = Utc.with_ymd_and_hms(2026, 1, 2, 3, 4, 5).single().unwrap_or_default();
    let shard = parse("project_launch.md", "# Launch plan\n\nShips in March. Then more.", modified);
    let shard = shard.unwrap_or_else(|| panic!("parses"));
    assert_eq!(shard.title, "Launch plan");
    assert_eq!(shard.description, "Launch plan Ships in March.");
    assert_eq!(shard.updated_at, modified);
    // The file name decides the type even when the frontmatter disagrees.
    let shard = parse("user_x.md", "---\ntitle: \"Quoted \\\"t\\\"\"\ntype: feedback\n---\nBody", modified);
    let shard = shard.unwrap_or_else(|| panic!("parses"));
    assert_eq!(shard.kind, MemoryType::User);
    assert_eq!(shard.title, "Quoted \"t\"");
    assert_eq!(shard.description, "Body");
}

#[test]
fn addresses_normalize_like_upstream() {
    let kind = MemoryType::Project;
    for raw in ["foo", "project_foo", "project_foo.md", " foo "] {
        assert_eq!(address(kind, raw).as_deref(), Ok("project_foo"), "{raw}");
    }
    assert!(matches!(address(kind, "feedback_foo.md"), Err(MemoryError::Invalid(_))));
    assert!(matches!(address(kind, "project"), Err(MemoryError::Invalid(_))));
    assert!(matches!(address(kind, "project_project-foo"), Err(MemoryError::Invalid(_))));
    assert!(matches!(address(kind, "../etc/passwd"), Err(MemoryError::Invalid(_))));
    assert!(matches!(address(kind, "a/b"), Err(MemoryError::Invalid(_))));
    assert!(matches!(address(kind, "Foo"), Err(MemoryError::Invalid(_))));
    assert!(matches!(address(kind, &"x".repeat(65)), Err(MemoryError::Invalid(_))));
    assert_eq!(address(kind, &"x".repeat(64)).map(|name| name.len()), Ok(64 + "project_".len()));
    assert_eq!(full_name("user_lang.md").as_deref(), Some("user_lang"));
    assert_eq!(full_name("lang"), None);
    assert_eq!(loose_key("feedback_short-answers.md"), loose_key("feedback_short__answers"));
}

#[test]
fn describe_takes_the_first_sentence() {
    assert_eq!(describe("Likes tea. Hates coffee."), "Likes tea.");
    assert_eq!(describe("- **Prefers** v1.2 builds\n- second"), "Prefers v1.2 builds second");
    assert_eq!(describe("喜欢茶。不喝咖啡。"), "喜欢茶。");
    let long = "word ".repeat(80);
    let described = describe(&long);
    assert_eq!(described.chars().count(), 200);
    assert!(described.ends_with('…'));
}

#[test]
fn atomic_write_replaces_whole_files() {
    let dir = crate::network::testutil::TempDir::new("pal-memory-shard");
    let target = dir.path().join("nested").join("user_x.md");
    write_atomic(&target, "one").unwrap_or_else(|error| panic!("{error}"));
    write_atomic(&target, "two").unwrap_or_else(|error| panic!("{error}"));
    assert_eq!(std::fs::read_to_string(&target).ok().as_deref(), Some("two"));
    let leftovers = std::fs::read_dir(target.parent().unwrap_or(dir.path())).map(|entries| entries.count()).unwrap_or(0);
    assert_eq!(leftovers, 1);
}
