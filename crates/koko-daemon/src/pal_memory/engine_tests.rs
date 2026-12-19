use super::*;
use crate::network::testutil::TempDir;
use serde_json::json;

pub(super) fn engine(label: &str) -> (TempDir, MemoryEngine) {
    let dir = TempDir::new(label);
    let engine = MemoryEngine::open(dir.path()).unwrap_or_else(|error| panic!("{error}"));
    (dir, engine)
}

pub(super) fn pal() -> PalId {
    uuid::Uuid::now_v7()
}

/// Writes through the tool as the owner.
pub(super) fn write(engine: &MemoryEngine, pal_id: PalId, args: serde_json::Value) -> serde_json::Value {
    let ctx = MemoryToolContext::owner(pal_id, uuid::Uuid::now_v7());
    let mut args = args;
    args["action"] = json!("write");
    engine.execute_tool(&ctx, args).unwrap_or_else(|error| panic!("{error}"))
}

fn put_user(engine: &MemoryEngine, pal_id: PalId, slug: &str, title: &str, body: &str) {
    write(engine, pal_id, json!({"type": "user", "name": slug, "title": title, "description": format!("about {slug}"), "body": body}));
}

#[test]
fn reads_never_create_folders() {
    let (dir, engine) = engine("pal-memory-lazy");
    let pal_id = pal();
    assert!(engine.list(MemoryScope::User).unwrap_or_default().is_empty());
    assert!(engine.list(MemoryScope::Pal { pal_id }).unwrap_or_default().is_empty());
    assert!(engine.search(&[MemoryScope::User, MemoryScope::Pal { pal_id }], "tea", 10).unwrap_or_default().is_empty());
    assert!(engine.prompt_block(pal_id, true).is_ok());
    assert!(matches!(engine.read(MemoryScope::User, "user_x"), Err(MemoryError::NotFound(_))));
    assert_eq!(engine.index_bytes(MemoryScope::User).ok(), Some(prompt::render_index(&[]).len()));
    assert!(!dir.path().join("memory").exists(), "no memory folder or database before the first write");
    assert!(!dir.path().join("pals").exists());

    put_user(&engine, pal_id, "lang", "Language", "Replies in English.");
    assert!(dir.path().join("memory").join("user").join("user_lang.md").is_file());
    assert!(!dir.path().join("pals").exists(), "the Pal folder is untouched by an About you write");
}

#[test]
fn paths_follow_the_layout() {
    let (dir, engine) = engine("pal-memory-paths");
    let pal_id = pal();
    write(
        &engine,
        pal_id,
        json!({"type": "feedback", "name": "short", "title": "Short", "description": "short replies", "body": "Keep it short."}),
    );
    let file = dir.path().join("pals").join(pal_id.to_string()).join("memories").join("feedback_short.md");
    let text = std::fs::read_to_string(&file).unwrap_or_default();
    assert!(text.starts_with("---\ntitle: Short\ndescription: short replies\ntype: feedback\nupdatedAt: '"), "{text}");
    assert!(dir.path().join("memory").join("index.sqlite").is_file());
}

#[test]
fn other_files_in_the_pal_folder_are_left_alone() {
    let (dir, engine) = engine("pal-memory-other-files");
    let pal_id = pal();
    let folder = dir.path().join("pals").join(pal_id.to_string()).join("memories");
    std::fs::create_dir_all(&folder).unwrap_or_default();
    std::fs::write(folder.join("USER.md"), "---\ntitle: x\ndescription: y\n---\nWhat I know about you.").unwrap_or_default();
    std::fs::write(folder.join("README.md"), "readme").unwrap_or_default();
    write(&engine, pal_id, json!({"type": "project", "name": "launch", "title": "Launch", "description": "launch", "body": "March."}));
    let scope = MemoryScope::Pal { pal_id };
    assert_eq!(engine.list(scope).unwrap_or_default().len(), 1);
    assert!(engine.search(&[scope], "know", 10).unwrap_or_default().is_empty());
    assert_eq!(engine.clear(scope).ok(), Some(1));
    assert!(folder.join("USER.md").is_file() && folder.join("README.md").is_file());
    assert!(engine.list(scope).unwrap_or_default().is_empty());
}

#[test]
fn hand_edited_files_are_reindexed() {
    let (dir, engine) = engine("pal-memory-hand-edit");
    let pal_id = pal();
    put_user(&engine, pal_id, "drink", "Drink", "Likes coffee.");
    assert_eq!(engine.search(&[MemoryScope::User], "coffee", 10).unwrap_or_default().len(), 1);

    let folder = dir.path().join("memory").join("user");
    std::fs::write(
        folder.join("user_drink.md"),
        "---\ntitle: Drink\ndescription: tea now\ntype: user\n---\nSwitched to oolong tea entirely.",
    )
    .unwrap_or_default();
    // A brand new hand-written file, with no frontmatter at all.
    std::fs::write(folder.join("user_city.md"), "# City\nLives in Bandung.").unwrap_or_default();

    assert!(engine.search(&[MemoryScope::User], "coffee", 10).unwrap_or_default().is_empty());
    let hits = engine.search(&[MemoryScope::User], "oolong", 10).unwrap_or_default();
    assert_eq!(hits.iter().map(|hit| hit.summary.name.as_str()).collect::<Vec<_>>(), ["user_drink"]);
    let hits = engine.search(&[MemoryScope::User], "bandung", 10).unwrap_or_default();
    assert_eq!(hits.first().map(|hit| hit.summary.title.as_str()), Some("City"));

    std::fs::remove_file(folder.join("user_city.md")).unwrap_or_default();
    assert!(engine.search(&[MemoryScope::User], "bandung", 10).unwrap_or_default().is_empty());
}

#[test]
fn search_merges_scopes_by_score() {
    let (_dir, engine) = engine("pal-memory-merge");
    let pal_id = pal();
    put_user(&engine, pal_id, "tea", "Tea", "Green tea always.");
    write(
        &engine,
        pal_id,
        json!({"type": "project", "name": "tea-shop", "title": "Tea shop", "description": "green tea shop", "body": "Green tea, green tea."}),
    );
    write(&engine, pal_id, json!({"type": "project", "name": "noodles", "title": "Noodles", "description": "food", "body": "Ramen."}));
    let scopes = [MemoryScope::Pal { pal_id }, MemoryScope::User];
    let hits = engine.search(&scopes, "green tea", 10).unwrap_or_default();
    assert_eq!(hits.len(), 2);
    assert!(hits[0].score <= hits[1].score);
    assert!(hits.iter().any(|hit| hit.scope == MemoryScope::User));
    assert!(hits.iter().any(|hit| hit.scope == MemoryScope::Pal { pal_id }));
    assert_eq!(engine.search(&scopes, "green tea", 1).unwrap_or_default().len(), 1);
    // Another Pal's memory is never searched.
    assert!(engine.search(&[MemoryScope::Pal { pal_id: pal() }], "ramen", 10).unwrap_or_default().is_empty());
}

#[test]
fn body_budgets() {
    let (_dir, engine) = engine("pal-memory-body");
    let pal_id = pal();
    let ctx = MemoryToolContext::owner(pal_id, uuid::Uuid::now_v7());
    let big = "a".repeat(MEMORY_BODY_SOFT_BYTES + 10);
    let result = write(&engine, pal_id, json!({"type": "project", "name": "big", "title": "Big", "description": "big", "body": big}));
    assert_eq!(result["warning"], json!("entry-size-exceeded"));
    assert_eq!(result["warningDetail"]["softLimitBytes"], json!(MEMORY_BODY_SOFT_BYTES));
    assert_eq!(result["warningDetail"]["hardLimitBytes"], json!(MEMORY_BODY_HARD_BYTES));
    let huge = "a".repeat(MEMORY_BODY_HARD_BYTES + 1);
    let refused = engine.execute_tool(
        &ctx,
        json!({"action": "write", "type": "project", "name": "huge", "title": "Huge", "description": "huge", "body": huge}),
    );
    assert!(matches!(refused, Err(MemoryError::Invalid(ref message)) if message.contains("8192 byte limit")), "{refused:?}");
    let long_title = engine.execute_tool(
        &ctx,
        json!({"action": "write", "type": "project", "name": "t", "title": "t".repeat(101), "description": "d", "body": "b"}),
    );
    assert!(matches!(long_title, Err(MemoryError::Invalid(_))));
    let long_description = engine.execute_tool(
        &ctx,
        json!({"action": "write", "type": "project", "name": "d", "title": "t", "description": "d".repeat(201), "body": "b"}),
    );
    assert!(matches!(long_description, Err(MemoryError::Invalid(_))));
    let multiline = engine.execute_tool(
        &ctx,
        json!({"action": "write", "type": "project", "name": "m", "title": "t", "description": "one\ntwo", "body": "b"}),
    );
    assert!(matches!(multiline, Err(MemoryError::Invalid(ref message)) if message.contains("single line")));
}

#[test]
fn index_budget_refuses_only_growing_writes_to_about_you() {
    let (_dir, engine) = engine("pal-memory-index");
    let pal_id = pal();
    let ctx = MemoryToolContext::owner(pal_id, uuid::Uuid::now_v7());
    let description = "d".repeat(190);
    let mut warned = false;
    let mut refused = None;
    for n in 0..200 {
        let result = engine.execute_tool(
            &ctx,
            json!({"action": "write", "type": "user", "name": format!("e{n:03}"), "title": "T".repeat(50), "description": description, "body": "b"}),
        );
        match result {
            Ok(value) => warned |= value["warning"] == json!("index-size-exceeded"),
            Err(error) => {
                refused = Some(error);
                break;
            }
        }
    }
    assert!(warned, "a soft warning comes before the hard limit");
    assert!(matches!(refused, Some(MemoryError::Invalid(ref message)) if message.contains("consolidate")), "{refused:?}");
    let bytes = engine.index_bytes(MemoryScope::User).unwrap_or_default();
    assert!(bytes <= MEMORY_INDEX_HARD_BYTES, "{bytes}");
    // A write that does not grow the index is still allowed.
    let same = engine.execute_tool(&ctx, json!({"action": "write", "type": "user", "name": "e000", "mode": "update", "body": "new body"}));
    assert!(same.is_ok(), "{same:?}");
    // The Pal's own scope has no hard cap.
    for n in 0..80 {
        let result = engine.execute_tool(
            &ctx,
            json!({"action": "write", "type": "project", "name": format!("p{n:03}"), "title": "T".repeat(50), "description": description, "body": "b"}),
        );
        assert!(result.is_ok(), "{result:?}");
    }
    assert!(engine.index_bytes(MemoryScope::Pal { pal_id }).unwrap_or_default() > MEMORY_INDEX_HARD_BYTES);
}

#[test]
fn user_updates_detect_conflicts() {
    let (_dir, engine) = engine("pal-memory-conflict");
    let pal_id = pal();
    put_user(&engine, pal_id, "lang", "Language", "Replies in English.");
    let opened = engine.read(MemoryScope::User, "user_lang").unwrap_or_else(|error| panic!("{error}"));

    // A session changes the entry while the editor is open.
    let ctx = MemoryToolContext::owner(pal_id, uuid::Uuid::now_v7());
    engine
        .execute_tool(&ctx, json!({"action": "write", "type": "user", "name": "lang", "mode": "append", "body": "Also Indonesian."}))
        .unwrap_or_else(|error| panic!("{error}"));

    let edit = MemoryUpdateParams {
        scope: MemoryScope::User,
        name: "user_lang".into(),
        title: "  Language   and tone ".into(),
        body: "Writes casually. Short sentences.".into(),
        expected_updated_at: Some(opened.summary.updated_at),
        force: false,
    };
    let conflict = engine.update_from_user(edit.clone());
    assert!(matches!(conflict, Err(MemoryError::Conflict(_))), "{conflict:?}");
    assert!(conflict.err().map(|error| error.to_string()).unwrap_or_default().starts_with("conflict: "));

    let saved = engine.update_from_user(MemoryUpdateParams { force: true, ..edit }).unwrap_or_else(|error| panic!("{error}"));
    assert_eq!(saved.summary.title, "Language and tone");
    assert_eq!(saved.summary.description, "Writes casually.");
    assert_eq!(saved.body, "Writes casually. Short sentences.");
    assert!(saved.summary.updated_at > opened.summary.updated_at);

    // An unchanged body keeps the description.
    let again = engine
        .update_from_user(MemoryUpdateParams {
            scope: MemoryScope::User,
            name: "user_lang".into(),
            title: "Tone".into(),
            body: saved.body.clone(),
            expected_updated_at: Some(saved.summary.updated_at),
            force: false,
        })
        .unwrap_or_else(|error| panic!("{error}"));
    assert_eq!(again.summary.description, "Writes casually.");
    assert!(again.summary.updated_at > saved.summary.updated_at, "updatedAt moves forward on every write");

    let missing = engine.update_from_user(MemoryUpdateParams {
        scope: MemoryScope::User,
        name: "user_nope".into(),
        title: "x".into(),
        body: "x".into(),
        expected_updated_at: None,
        force: false,
    });
    assert!(matches!(missing, Err(MemoryError::NotFound(_))));
}

#[test]
fn deletes_check_the_version() {
    let (_dir, engine) = engine("pal-memory-delete");
    let pal_id = pal();
    put_user(&engine, pal_id, "lang", "Language", "English.");
    let opened = engine.read(MemoryScope::User, "user_lang.md").unwrap_or_else(|error| panic!("{error}"));
    let stale = opened.summary.updated_at - Duration::seconds(5);
    assert!(matches!(engine.delete(MemoryScope::User, "user_lang", Some(stale), false), Err(MemoryError::Conflict(_))));
    assert!(engine.delete(MemoryScope::User, "user_lang", Some(opened.summary.updated_at), false).is_ok());
    assert!(matches!(engine.delete(MemoryScope::User, "user_lang", None, false), Err(MemoryError::NotFound(_))));
}

#[test]
fn every_change_is_published() {
    let (_dir, engine) = engine("pal-memory-notify");
    let pal_id = pal();
    let mut changes = engine.subscribe();
    put_user(&engine, pal_id, "lang", "Language", "English.");
    assert_eq!(changes.try_recv().ok(), Some(MemoryChangedNotification { scope: MemoryScope::User, name: Some("user_lang".into()) }));
    engine.delete(MemoryScope::User, "user_lang", None, false).unwrap_or_else(|error| panic!("{error}"));
    assert_eq!(changes.try_recv().ok().and_then(|change| change.name), Some("user_lang".into()));
    engine.clear(MemoryScope::Pal { pal_id }).unwrap_or_else(|error| panic!("{error}"));
    assert_eq!(changes.try_recv().ok(), Some(MemoryChangedNotification { scope: MemoryScope::Pal { pal_id }, name: None }));
}

#[test]
fn scopes_lists_about_you_first() {
    let (_dir, engine) = engine("pal-memory-scopes");
    let (first, second) = (pal(), pal());
    put_user(&engine, first, "lang", "Language", "English.");
    write(&engine, second, json!({"type": "project", "name": "x", "title": "X", "description": "x", "body": "x"}));
    let scopes = engine.scopes(&[(first, "Mochi".into(), true), (second, "Bean".into(), false)]).unwrap_or_else(|error| panic!("{error}"));
    let summary: Vec<(MemoryScope, &str, u32, bool)> =
        scopes.iter().map(|info| (info.scope, info.label.as_str(), info.entries, info.enabled)).collect();
    assert_eq!(
        summary,
        [
            (MemoryScope::User, "About you", 1, true),
            (MemoryScope::Pal { pal_id: first }, "Mochi", 0, true),
            (MemoryScope::Pal { pal_id: second }, "Bean", 1, false),
        ]
    );
    assert_eq!(scopes[0].index_bytes as usize, engine.index_bytes(MemoryScope::User).unwrap_or_default());
}

#[test]
fn prompt_block_reads_both_scopes() {
    let (_dir, engine) = engine("pal-memory-prompt");
    let pal_id = pal();
    put_user(&engine, pal_id, "lang", "Language", "English.");
    write(&engine, pal_id, json!({"type": "feedback", "name": "short", "title": "Short", "description": "short", "body": "Short."}));
    let block = engine.prompt_block(pal_id, true).unwrap_or_default();
    assert!(block.contains("[user_lang.md] Language") && block.contains("[feedback_short.md] Short"));
    let own_only = engine.prompt_block(pal_id, false).unwrap_or_default();
    assert!(!own_only.contains("user_lang") && own_only.contains("feedback_short"));
    let shared = engine.shared_prompt_block(pal_id).unwrap_or_default();
    assert!(!shared.contains("user_lang") && shared.contains("not listed in this conversation"));
    // Another Pal sees "About you" but not this Pal's entries.
    let other = engine.prompt_block(pal(), true).unwrap_or_default();
    assert!(other.contains("user_lang") && !other.contains("feedback_short"));
}

#[test]
fn errors_carry_stable_codes() {
    assert_eq!(MemoryError::Conflict("x".into()).code(), "conflict");
    assert_eq!(MemoryError::NotFound("x".into()).to_string(), "not_found: x");
    assert_eq!(MemoryError::Refused("y".into()).detail(), "y");
}
