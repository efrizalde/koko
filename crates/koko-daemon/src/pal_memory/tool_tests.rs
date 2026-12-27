use super::super::tests::{engine, pal, write};
use super::*;
use serde_json::json;

fn call(engine: &MemoryEngine, ctx: &MemoryToolContext, args: Value) -> MemoryResult<Value> {
    engine.execute_tool(ctx, args)
}

fn ok(result: MemoryResult<Value>) -> Value {
    result.unwrap_or_else(|error| panic!("{error}"))
}

fn entry(kind: &str, name: &str, body: &str) -> Value {
    json!({"type": kind, "name": name, "title": name.to_uppercase(), "description": format!("about {name}"), "body": body})
}

#[test]
fn definition_is_one_typed_tool() {
    let definition = tool_definition();
    assert_eq!(definition.name, "koko_memory");
    assert_eq!(definition.input_schema["additionalProperties"], json!(false));
    assert_eq!(
        definition.input_schema["properties"]["action"]["enum"],
        json!(["list", "read", "search", "write", "delete", "consolidate"])
    );
    assert!(!definition.description.contains('\u{2014}'));
}

#[test]
fn scope_defaults_by_type_and_updates_follow_the_file() {
    let (_dir, engine) = engine("pal-memory-tool-scope");
    let pal_id = pal();
    let ctx = MemoryToolContext::owner(pal_id, uuid::Uuid::now_v7());
    let user = write(&engine, pal_id, entry("user", "lang", "English."));
    assert_eq!((user["scope"].clone(), user["action"].clone()), (json!("user"), json!("created")));
    let project = write(&engine, pal_id, entry("project", "launch", "March."));
    assert_eq!(project["scope"], json!("pal"));
    let explicit = write(
        &engine,
        pal_id,
        json!({"type": "reference", "name": "docs", "title": "Docs", "description": "docs", "body": "In Notion.", "scope": "user"}),
    );
    assert_eq!(explicit["scope"], json!("user"));

    // An update without scope finds the entry where it lives.
    let updated = ok(call(
        &engine,
        &ctx,
        json!({"action": "write", "type": "reference", "name": "reference_docs.md", "mode": "update", "body": "In the wiki."}),
    ));
    assert_eq!((updated["scope"].clone(), updated["action"].clone()), (json!("user"), json!("updated")));
    let read = ok(call(&engine, &ctx, json!({"action": "read", "name": "reference_docs"})));
    assert_eq!(read["body"], json!("In the wiki."));
    assert_eq!(read["title"], json!("Docs"), "an update without a title keeps it");

    let appended = ok(call(
        &engine,
        &ctx,
        json!({"action": "write", "type": "project", "name": "launch", "mode": "append", "body": "Beta in February."}),
    ));
    assert_eq!(appended["action"], json!("updated"));
    let read = ok(call(&engine, &ctx, json!({"action": "read", "name": "project_launch", "force": true})));
    assert_eq!(read["body"], json!("March.\n\nBeta in February."));

    let missing = call(&engine, &ctx, json!({"action": "write", "type": "project", "name": "nope", "mode": "update", "body": "x"}));
    assert!(matches!(missing, Err(MemoryError::NotFound(ref message)) if message.contains("mode \"create\"")), "{missing:?}");
}

#[test]
fn create_refuses_collisions_and_reports_recent_saves() {
    let (_dir, engine) = engine("pal-memory-tool-collide");
    let pal_id = pal();
    let ctx = MemoryToolContext::owner(pal_id, uuid::Uuid::now_v7());
    let first = write(&engine, pal_id, entry("feedback", "short", "Short."));
    assert!(first.get("savedRecently").is_none());
    let collision = call(
        &engine,
        &ctx,
        json!({"action": "write", "type": "feedback", "name": "feedback_short.md", "title": "x", "description": "x", "body": "x"}),
    );
    assert!(matches!(collision, Err(MemoryError::AlreadyExists(_))), "{collision:?}");
    for n in 0..6 {
        write(&engine, pal_id, entry("project", &format!("p{n}"), "x"));
    }
    let last = write(&engine, pal_id, entry("project", "p9", "x"));
    let recent = last["savedRecently"].as_array().cloned().unwrap_or_default();
    assert_eq!(recent.len(), 5);
    assert!(recent.iter().all(|entry| entry["name"] != json!("project_p9")));
    // "About you" saves are listed only for "About you".
    let user = write(&engine, pal_id, entry("user", "lang", "x"));
    assert!(user.get("savedRecently").is_none());
}

#[test]
fn reads_repeat_as_unchanged_in_one_thread() {
    let (_dir, engine) = engine("pal-memory-tool-unchanged");
    let pal_id = pal();
    let thread = uuid::Uuid::now_v7();
    let ctx = MemoryToolContext::owner(pal_id, thread);
    write(&engine, pal_id, entry("feedback", "short_answers", "Short."));
    let first = ok(call(&engine, &ctx, json!({"action": "read", "name": "feedback_short-answers"})));
    assert_eq!(first["body"], json!("Short."), "separator tolerance on read");
    let second = ok(call(&engine, &ctx, json!({"action": "read", "name": "feedback_short_answers"})));
    assert_eq!(second["unchanged"], json!(true));
    assert!(second.get("body").is_none());
    let forced = ok(call(&engine, &ctx, json!({"action": "read", "name": "feedback_short_answers", "force": true})));
    assert_eq!(forced["body"], json!("Short."));
    let other_thread = MemoryToolContext::owner(pal_id, uuid::Uuid::now_v7());
    assert_eq!(ok(call(&engine, &other_thread, json!({"action": "read", "name": "feedback_short_answers"})))["body"], json!("Short."));
    ok(call(&engine, &ctx, json!({"action": "write", "type": "feedback", "name": "short_answers", "mode": "append", "body": "More."})));
    let changed = ok(call(&engine, &ctx, json!({"action": "read", "name": "feedback_short_answers"})));
    assert_eq!(changed["body"], json!("Short.\n\nMore."));
    // Delete is exact: no separator tolerance.
    let loose_delete = call(&engine, &ctx, json!({"action": "delete", "name": "feedback_short-answers"}));
    assert!(matches!(loose_delete, Err(MemoryError::NotFound(_))));
}

#[test]
fn workers_and_guests_are_refused() {
    let (_dir, engine) = engine("pal-memory-tool-gates");
    let pal_id = pal();
    write(&engine, pal_id, entry("project", "launch", "March."));
    let worker = MemoryToolContext { read_only: true, ..MemoryToolContext::owner(pal_id, uuid::Uuid::now_v7()) };
    assert_eq!(ok(call(&engine, &worker, json!({"action": "list"})))["count"], json!(1));
    assert_eq!(ok(call(&engine, &worker, json!({"action": "search", "query": "march"})))["count"], json!(1));
    assert!(call(&engine, &worker, json!({"action": "read", "name": "project_launch"})).is_ok());
    for args in [
        json!({"action": "write", "type": "project", "name": "x", "title": "x", "description": "x", "body": "x"}),
        json!({"action": "delete", "name": "project_launch"}),
        json!({"action": "consolidate", "type": "project", "name": "x", "title": "x", "description": "x", "body": "x", "sources": ["project_launch"]}),
    ] {
        let refused = call(&engine, &worker, args);
        assert!(matches!(refused, Err(MemoryError::Refused(ref message)) if message.contains("read-only")), "{refused:?}");
    }
    let guest = MemoryToolContext { guest: true, ..MemoryToolContext::owner(pal_id, uuid::Uuid::now_v7()) };
    for args in [json!({"action": "list"}), json!({"action": "read", "name": "project_launch"}), json!({"action": "search", "query": "x"})]
    {
        let refused = call(&engine, &guest, args);
        assert!(matches!(refused, Err(MemoryError::Refused(ref message)) if message.contains("owner")), "{refused:?}");
    }
    assert_eq!(engine.list(MemoryScope::Pal { pal_id }).unwrap_or_default().len(), 1);
}

#[test]
fn secrets_are_refused() {
    let (dir, engine) = engine("pal-memory-tool-secret");
    let pal_id = pal();
    let ctx = MemoryToolContext::owner(pal_id, uuid::Uuid::now_v7());
    // Low-entropy and assembled at run time so secret scanners do not flag the synthetic values.
    let key = format!("My key is sk-proj-{}", "a1".repeat(12));
    let pem = ["-----BEGIN RSA ", "PRIVATE KEY-----\nMIIE"].concat();
    for body in [key.as_str(), "password: Hunter2!", pem.as_str()] {
        let refused = call(
            &engine,
            &ctx,
            json!({"action": "write", "type": "reference", "name": "creds", "title": "Creds", "description": "creds", "body": body}),
        );
        assert!(matches!(refused, Err(MemoryError::Refused(_))), "{body}: {refused:?}");
    }
    assert!(!dir.path().join("pals").exists(), "nothing was written");
    let fine = call(
        &engine,
        &ctx,
        json!({"action": "write", "type": "reference", "name": "creds", "title": "Creds", "description": "where keys live", "body": "API keys are in 1Password, vault Dev."}),
    );
    assert!(fine.is_ok(), "{fine:?}");
}

#[test]
fn consolidate_merges_atomically() {
    let (dir, engine) = engine("pal-memory-tool-consolidate");
    let pal_id = pal();
    let ctx = MemoryToolContext::owner(pal_id, uuid::Uuid::now_v7());
    write(&engine, pal_id, entry("feedback", "short", "Short replies."));
    write(&engine, pal_id, entry("feedback", "no-filler", "No filler."));
    write(&engine, pal_id, entry("project", "launch", "March."));

    // Different types: refused, nothing changes.
    let mixed = call(
        &engine,
        &ctx,
        json!({"action": "consolidate", "type": "feedback", "name": "style", "title": "Style", "description": "reply style", "body": "Short, no filler.", "sources": ["feedback_short", "project_launch"]}),
    );
    assert!(matches!(mixed, Err(MemoryError::Invalid(ref message)) if message.contains("one type")), "{mixed:?}");
    // A missing source: refused, nothing changes.
    let missing = call(
        &engine,
        &ctx,
        json!({"action": "consolidate", "type": "feedback", "name": "style", "title": "Style", "description": "reply style", "body": "x", "sources": ["feedback_short", "feedback_gone"]}),
    );
    assert!(matches!(missing, Err(MemoryError::NotFound(_))), "{missing:?}");
    // An invalid target: refused before any source is deleted.
    let secret = call(
        &engine,
        &ctx,
        json!({"action": "consolidate", "type": "feedback", "name": "style", "title": "Style", "description": "reply style", "body": format!("token={}", "x1".repeat(6)), "sources": ["feedback_short"]}),
    );
    assert!(matches!(secret, Err(MemoryError::Refused(_))));
    let scope = MemoryScope::Pal { pal_id };
    assert_eq!(engine.list(scope).unwrap_or_default().len(), 3);

    let mut changes = engine.subscribe();
    let merged = ok(call(
        &engine,
        &ctx,
        json!({"action": "consolidate", "type": "feedback", "name": "style", "title": "Style", "description": "reply style", "body": "Short replies, no filler.", "sources": ["feedback_short", "feedback_no-filler.md", "feedback_style"]}),
    ));
    assert_eq!(merged["name"], json!("feedback_style"));
    assert_eq!(merged["deletedSources"], json!(["feedback_short", "feedback_no-filler"]));
    let names: Vec<String> = engine.list(scope).unwrap_or_default().into_iter().map(|entry| entry.name).collect();
    assert_eq!(names, ["feedback_style", "project_launch"]);
    assert!(engine.search(&[scope], "filler", 10).unwrap_or_default().iter().all(|hit| hit.summary.name == "feedback_style"));
    let mut published = Vec::new();
    while let Ok(change) = changes.try_recv() {
        published.extend(change.name);
    }
    assert_eq!(published, ["feedback_style", "feedback_short", "feedback_no-filler"]);

    // Cross-scope promotion: a Pal entry merged into "About you".
    write(&engine, pal_id, entry("user", "tz", "Lives in UTC+7."));
    write(&engine, pal_id, json!({"type": "user", "name": "tz-pal", "title": "TZ", "description": "tz", "body": "UTC+7", "scope": "pal"}));
    let promoted = ok(call(
        &engine,
        &ctx,
        json!({"action": "consolidate", "type": "user", "name": "tz", "title": "Time zone", "description": "UTC+7", "body": "Lives in UTC+7 (Jakarta).", "sources": ["user_tz-pal"]}),
    ));
    assert_eq!((promoted["scope"].clone(), promoted["action"].clone()), (json!("user"), json!("updated")));
    assert!(engine.list(scope).unwrap_or_default().iter().all(|entry| entry.name != "user_tz-pal"));
    assert!(dir.path().join("memory").join("user").join("user_tz.md").is_file());
}

#[test]
fn list_search_and_delete() {
    let (_dir, engine) = engine("pal-memory-tool-basics");
    let pal_id = pal();
    let ctx = MemoryToolContext::owner(pal_id, uuid::Uuid::now_v7());
    write(&engine, pal_id, entry("user", "lang", "Prefers English."));
    write(&engine, pal_id, entry("project", "launch", "English launch copy in March."));
    let list = ok(call(&engine, &ctx, json!({"action": "list"})));
    assert_eq!(list["entries"][0]["scope"], json!("user"), "About you first");
    assert_eq!(list["entries"][1]["name"], json!("project_launch"));
    assert!(list["entries"][1]["sizeBytes"].as_u64().unwrap_or_default() > 0);
    assert_eq!(ok(call(&engine, &ctx, json!({"action": "list", "scope": "pal"})))["count"], json!(1));

    let search = ok(call(&engine, &ctx, json!({"action": "search", "query": "english"})));
    assert_eq!(search["count"], json!(2));
    let only_user = ok(call(&engine, &ctx, json!({"action": "search", "query": "english", "scope": "user"})));
    assert_eq!(only_user["hits"][0]["name"], json!("user_lang"));
    let typed = ok(call(&engine, &ctx, json!({"action": "search", "query": "english", "type": "project"})));
    assert_eq!(typed["hits"][0]["name"], json!("project_launch"));
    assert_eq!(typed["count"], json!(1));

    let deleted = ok(call(&engine, &ctx, json!({"action": "delete", "name": "user_lang.md"})));
    assert_eq!((deleted["deleted"].clone(), deleted["scope"].clone()), (json!("user_lang"), json!("user")));
    assert!(matches!(call(&engine, &ctx, json!({"action": "delete", "name": "user_lang"})), Err(MemoryError::NotFound(_))));
}

#[test]
fn bad_arguments_and_unavailable_scopes() {
    let (_dir, engine) = engine("pal-memory-tool-args");
    let pal_id = pal();
    let ctx = MemoryToolContext::owner(pal_id, uuid::Uuid::now_v7());
    assert!(matches!(call(&engine, &ctx, json!({"action": "explode"})), Err(MemoryError::Invalid(_))));
    assert!(matches!(call(&engine, &ctx, json!({"action": "list", "extra": 1})), Err(MemoryError::Invalid(_))));
    assert!(matches!(call(&engine, &ctx, json!({"action": "read"})), Err(MemoryError::Invalid(_))));
    assert!(matches!(call(&engine, &ctx, json!({"action": "read", "name": "lang"})), Err(MemoryError::Invalid(_))));
    assert!(matches!(call(&engine, &ctx, json!({"action": "search", "query": " "})), Err(MemoryError::Invalid(_))));
    let traversal = call(
        &engine,
        &ctx,
        json!({"action": "write", "type": "project", "name": "../../x", "title": "x", "description": "x", "body": "x"}),
    );
    assert!(matches!(traversal, Err(MemoryError::Invalid(_))));

    let no_user = MemoryToolContext { user_scope: false, ..ctx.clone() };
    assert!(matches!(call(&engine, &no_user, json!({"action": "list", "scope": "user"})), Err(MemoryError::Invalid(_))));
    // A user-type entry falls back to the Pal's own memory.
    let saved = ok(call(
        &engine,
        &no_user,
        json!({"action": "write", "type": "user", "name": "lang", "title": "Lang", "description": "lang", "body": "English."}),
    ));
    assert_eq!(saved["scope"], json!("pal"));
    assert!(engine.list(MemoryScope::User).unwrap_or_default().is_empty());
}
