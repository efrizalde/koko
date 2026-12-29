use koko_protocol::{MemoryScope, PalLifecycleAction, PalsCreateParams, PalsUpdateParams};

use super::*;

struct Setup {
    _dir: crate::network::testutil::TempDir,
    service: PalService,
}

fn setup() -> Setup {
    let dir = crate::network::testutil::TempDir::new("pals");
    let store = Store::open_in_memory().unwrap();
    let service = PalService::for_tests(store, dir.path());
    Setup { _dir: dir, service }
}

fn create(service: &PalService, name: &str) -> Pal {
    service.create(PalsCreateParams { name: name.into(), description: "Helps with research".into(), ..Default::default() }).unwrap()
}

#[test]
fn listing_creates_the_built_in_pal_once() {
    let s = setup();
    let first = s.service.list().unwrap();
    assert_eq!(first.pals.len(), 1);
    let built_in = &first.pals[0];
    assert!(built_in.built_in && built_in.profile.name == "Riri");
    assert!(built_in.profile.soul.contains("a bit cheeky"));
    // Her bundled portrait is her avatar.
    assert!(matches!(built_in.profile.avatar, PalAvatar::Image { revision: 1 }));
    assert_eq!(s.service.avatar(built_in.id).unwrap().mime, "image/webp");
    assert!(!first.presets.is_empty());
    assert_eq!(s.service.list().unwrap().pals.len(), 1, "not twice");
    // Deleting it is final.
    s.service.forget(built_in.id).unwrap();
    assert!(s.service.list().unwrap().pals.is_empty());
}

#[test]
fn creating_writes_the_folder_and_generates_a_soul() {
    let s = setup();
    let pal = create(&s.service, "Mira");
    let home = s.service.home(pal.id);
    let soul = std::fs::read_to_string(home.join("SOUL.md")).unwrap();
    assert!(soul.contains("You are Mira") && soul.contains("Helps with research"));
    assert!(home.join("memories/USER.md").is_file() && home.join("skills").is_dir() && home.join("config.json").is_file());
    assert_eq!(pal.profile.soul, soul);
    assert_eq!(pal.home_dir, home.to_string_lossy());
}

#[test]
fn names_are_required_bounded_and_unique() {
    let s = setup();
    assert!(matches!(s.service.create(PalsCreateParams { name: "  ".into(), ..Default::default() }), Err(PalError::Invalid(_))));
    let long = "x".repeat(koko_protocol::PAL_NAME_MAX_CHARS + 1);
    assert!(matches!(s.service.create(PalsCreateParams { name: long, ..Default::default() }), Err(PalError::Invalid(_))));
    create(&s.service, "Mira");
    assert!(matches!(s.service.create(PalsCreateParams { name: "mira".into(), ..Default::default() }), Err(PalError::Conflict(_))));
}

#[test]
fn edits_make_versions_and_stale_writes_conflict() {
    let s = setup();
    let pal = create(&s.service, "Mira");
    let edited = s
        .service
        .update(PalsUpdateParams { pal_id: pal.id, expected_version: 1, soul: Some("You are Mira, curious.".into()), ..Default::default() })
        .unwrap();
    assert_eq!(edited.version, 2);
    assert_eq!(std::fs::read_to_string(s.service.home(pal.id).join("SOUL.md")).unwrap(), "You are Mira, curious.");
    let stale = s.service.update(PalsUpdateParams { pal_id: pal.id, expected_version: 1, name: Some("Mia".into()), ..Default::default() });
    assert!(matches!(stale, Err(PalError::Conflict(_))));
    // No change, no new version.
    let same = s.service.update(PalsUpdateParams { pal_id: pal.id, expected_version: 2, ..Default::default() }).unwrap();
    assert_eq!(same.version, 2);
    let versions = s.service.versions(pal.id).unwrap();
    assert_eq!(versions.iter().map(|v| v.version).collect::<Vec<_>>(), vec![2, 1]);
    assert_eq!(versions[1].source, PalVersionSource::Create);
}

#[test]
fn a_generated_soul_follows_name_changes_until_edited() {
    let s = setup();
    let pal = create(&s.service, "Mira");
    let renamed = s
        .service
        .update(PalsUpdateParams { pal_id: pal.id, expected_version: 1, name: Some("Nova".into()), ..Default::default() })
        .unwrap();
    assert!(renamed.profile.soul.contains("You are Nova"));
    let custom = s
        .service
        .update(PalsUpdateParams { pal_id: pal.id, expected_version: 2, soul: Some("Custom soul".into()), ..Default::default() })
        .unwrap();
    let again = s
        .service
        .update(PalsUpdateParams { pal_id: pal.id, expected_version: custom.version, name: Some("Orla".into()), ..Default::default() })
        .unwrap();
    assert_eq!(again.profile.soul, "Custom soul");
}

#[test]
fn over_limit_text_is_refused_with_the_field_and_lengths() {
    let s = setup();
    let pal = create(&s.service, "Mira");
    let soul = "a".repeat(koko_protocol::PAL_SOUL_MAX_CHARS + 1);
    let error =
        s.service.update(PalsUpdateParams { pal_id: pal.id, expected_version: 1, soul: Some(soul), ..Default::default() }).unwrap_err();
    assert!(error.to_string().contains("The soul is 12001 characters; the limit is 12000."), "{error}");
}

#[test]
fn hand_edits_to_the_folder_become_a_new_version_at_session_start() {
    let s = setup();
    let pal = create(&s.service, "Mira");
    let thread = uuid::Uuid::now_v7();
    s.service.link(pal.id, thread, LinkRole::Canonical).unwrap();
    let home = s.service.home(pal.id);
    std::fs::write(home.join("SOUL.md"), "You are Mira, edited by hand.").unwrap();
    std::fs::write(home.join("memories/USER.md"), "Lives in BSD City.").unwrap();
    let prompt = s.service.session_prompt(thread, true).unwrap();
    assert!(prompt.text.starts_with("You are Mira, edited by hand."));
    assert!(prompt.text.contains("## User Profile\nLives in BSD City."));
    let pal = s.service.get(pal.id).unwrap();
    assert_eq!(pal.version, 2);
    assert_eq!(s.service.versions(pal.id).unwrap()[0].source, PalVersionSource::Folder);
    // A snapshot records each start with the applied version.
    let snapshots = s.service.with_db(|db| db.snapshots(thread)).unwrap();
    assert_eq!(snapshots.len(), 1);
    assert_eq!(snapshots[0].0, 2);
    // An over-limit hand edit keeps the stored profile.
    std::fs::write(home.join("SOUL.md"), "b".repeat(koko_protocol::PAL_SOUL_MAX_CHARS + 5)).unwrap();
    let kept = s.service.session_prompt(thread, true).unwrap();
    assert!(kept.text.starts_with("You are Mira, edited by hand."));
}

#[test]
fn only_linked_threads_get_a_pal_prompt() {
    let s = setup();
    assert!(s.service.session_prompt(uuid::Uuid::now_v7(), true).is_none());
    let pal = create(&s.service, "Mira");
    let canonical = uuid::Uuid::now_v7();
    s.service.link(pal.id, canonical, LinkRole::Canonical).unwrap();
    let next = uuid::Uuid::now_v7();
    s.service.link(pal.id, next, LinkRole::Canonical).unwrap();
    let threads = s.service.threads(pal.id).unwrap();
    assert!(threads.contains(&(canonical, LinkRole::History)) && threads.contains(&(next, LinkRole::Canonical)));
    assert_eq!(s.service.get(pal.id).unwrap().canonical_thread_id, Some(next));
    s.service.unlink(next).unwrap();
    assert_eq!(s.service.get(pal.id).unwrap().canonical_thread_id, None);
}

#[test]
fn the_memory_tool_works_only_in_pal_threads_with_memory_on() {
    let s = setup();
    let pal = create(&s.service, "Mira");
    let thread = uuid::Uuid::now_v7();
    assert!(s.service.memory_tool(thread, serde_json::json!({"action": "list"})).is_err());
    s.service.link(pal.id, thread, LinkRole::Canonical).unwrap();
    let saved = s
        .service
        .memory_tool(
            thread,
            serde_json::json!({"action": "write", "type": "feedback", "name": "short", "title": "Short answers", "description": "Keep replies short", "body": "They like short replies."}),
        )
        .unwrap();
    assert_eq!(saved["title"], "Short answers");
    assert_eq!(s.service.memory().list(MemoryScope::Pal { pal_id: pal.id }).unwrap().len(), 1);
    let prompt = s.service.session_prompt(thread, true).unwrap();
    assert!(prompt.text.contains("Short answers"), "the index reaches the next session");
    let mut caps = pal.profile.capabilities.clone();
    caps.memory = false;
    let off = s
        .service
        .update(PalsUpdateParams { pal_id: pal.id, expected_version: pal.version, capabilities: Some(caps), ..Default::default() })
        .unwrap();
    assert!(!s.service.memory_enabled(off.id));
    assert!(s.service.memory_tool(thread, serde_json::json!({"action": "list"})).is_err());
    assert!(!s.service.session_prompt(thread, true).unwrap().text.contains("Short answers"));
}

#[test]
fn duplicate_copies_the_profile_but_never_the_built_in() {
    let s = setup();
    let built_in = s.service.list().unwrap().pals[0].clone();
    assert!(matches!(s.service.duplicate(built_in.id), Err(PalError::Invalid(_))));
    let pal = create(&s.service, "Mira");
    let copy = s.service.duplicate(pal.id).unwrap();
    assert_eq!(copy.profile.name, "Mira copy");
    assert_eq!(copy.profile.soul, pal.profile.soul);
    assert_eq!(s.service.duplicate(pal.id).unwrap().profile.name, "Mira copy 2");
    assert_eq!(s.service.versions(copy.id).unwrap()[0].source, PalVersionSource::Duplicate);
}

#[test]
fn avatars_are_checked_stored_and_versioned() {
    let s = setup();
    let pal = create(&s.service, "Mira");
    use base64::Engine as _;
    let png = base64::engine::general_purpose::STANDARD.encode(b"\x89PNG\r\n\x1a\nrest-of-image");
    let not_png = base64::engine::general_purpose::STANDARD.encode(b"GIF89a");
    assert!(matches!(s.service.set_avatar(pal.id, 1, "image/png", &not_png), Err(PalError::Invalid(_))));
    assert!(matches!(s.service.set_avatar(pal.id, 1, "image/gif", &png), Err(PalError::Invalid(_))));
    let with_image = s.service.set_avatar(pal.id, 1, "image/png", &png).unwrap();
    assert_eq!(with_image.profile.avatar, PalAvatar::Image { revision: 1 });
    let image = s.service.avatar(pal.id).unwrap();
    assert_eq!((image.mime.as_str(), image.data_base64.as_str(), image.revision), ("image/png", png.as_str(), 1));
    let copy = s.service.duplicate(pal.id).unwrap();
    assert!(matches!(copy.profile.avatar, PalAvatar::Image { .. }));
    assert_eq!(s.service.avatar(copy.id).unwrap().data_base64, png);
}

#[test]
fn flags_and_status_do_not_make_versions() {
    let s = setup();
    let pal = create(&s.service, "Mira");
    let pinned = s.service.set_flags(pal.id, None, Some(true)).unwrap();
    assert!(pinned.pinned && pinned.version == 1);
    let paused = s.service.set_status(pal.id, PalStatus::Paused).unwrap();
    assert_eq!(paused.status, PalStatus::Paused);
    let listed = s.service.list().unwrap();
    assert_eq!(listed.pals[0].id, pal.id, "pinned first");
    let _ = PalLifecycleAction::Pause;
}

#[test]
fn forgetting_removes_folder_and_memory() {
    let s = setup();
    let pal = create(&s.service, "Mira");
    let home = s.service.home(pal.id);
    assert!(home.exists());
    s.service.forget(pal.id).unwrap();
    assert!(!home.exists());
    assert!(matches!(s.service.get(pal.id), Err(PalError::NotFound(_))));
}

#[test]
fn attention_is_raised_only_for_blockers_the_user_can_fix() {
    assert_eq!(attention_reason("You hit your usage limit"), Some(koko_protocol::PalAttentionReason::Quota));
    assert_eq!(attention_reason("Please sign in to Claude"), Some(koko_protocol::PalAttentionReason::Auth));
    assert_eq!(attention_reason("provider codex is not available in this build"), Some(koko_protocol::PalAttentionReason::MissingConfig));
    assert_eq!(attention_reason("a transient network hiccup"), None);
    let s = setup();
    let pal = create(&s.service, "Mira");
    s.service.set_attention(pal.id, Some("Please sign in to Claude"));
    assert_eq!(s.service.get(pal.id).unwrap().attention.map(|a| a.reason), Some(koko_protocol::PalAttentionReason::Auth));
    s.service.set_attention(pal.id, None);
    assert!(s.service.get(pal.id).unwrap().attention.is_none());
}

#[test]
fn heartbeat_is_opt_in_and_stale_reflections_cannot_revive_it() {
    use koko_protocol::{HeartbeatAction, PalsHeartbeatParams};
    let s = setup();
    let pal = create(&s.service, "Mira");
    assert!(pal.heartbeat.is_none());
    let configure = |enabled, revision| {
        s.service.heartbeat_action(PalsHeartbeatParams {
            pal_id: pal.id,
            revision,
            action: HeartbeatAction::Configure { enabled, interval_minutes: 60, quiet_start: 22, quiet_end: 8 },
        })
    };
    let h = configure(true, 0).unwrap().heartbeat.unwrap();
    assert!(heartbeat::quiet(&h, 23) && heartbeat::quiet(&h, 7));
    assert!(!heartbeat::quiet(&h, 8));
    let mut row = s.service.heartbeat_candidates().unwrap().pop().unwrap().1;
    assert!(configure(false, 0).is_err());
    configure(false, h.revision).unwrap();
    assert!(!s.service.heartbeat_save(pal.id, &mut row).unwrap());
    assert!(s.service.heartbeat_candidates().unwrap().is_empty());
}

#[test]
fn heartbeat_usage_survives_pal_deletion_and_caps_spontaneous_calls() {
    let s = setup();
    let pal = create(&s.service, "Mira");
    let now = Utc::now();
    for _ in 0..2 {
        let key = s.service.heartbeat_reserve(now, true).unwrap().unwrap();
        s.service.heartbeat_settle(&key, 400, false).unwrap();
    }
    s.service.forget(pal.id).unwrap();
    assert!(s.service.heartbeat_reserve(now, true).unwrap().is_none());
    for _ in 0..3 {
        let key = s.service.heartbeat_reserve(now, false).unwrap().unwrap();
        s.service.heartbeat_settle(&key, 400, true).unwrap();
    }
    assert!(s.service.heartbeat_reserve(now, false).unwrap().is_none());
}

#[test]
fn heartbeat_reservations_count_before_completion() {
    let s = setup();
    let now = Utc::now();
    for _ in 0..2 {
        assert!(s.service.heartbeat_reserve(now, false).unwrap().is_some());
    }
    assert!(s.service.heartbeat_reserve(now, false).unwrap().is_none());
}

#[test]
fn heartbeat_restart_and_chat_replacement_keep_ideas_but_retire_old_delivery() {
    use koko_protocol::{HeartbeatAction, HeartbeatMessage, PalsHeartbeatParams};
    let dir = crate::network::testutil::TempDir::new("heartbeat");
    let open = || PalService::new(Store::open_in_memory().unwrap(), dir.path());
    let service = open();
    let pal = create(&service, "Mira");
    let thread_id = uuid::Uuid::now_v7();
    service.link(pal.id, thread_id, LinkRole::Canonical).unwrap();
    service
        .heartbeat_action(PalsHeartbeatParams {
            pal_id: pal.id,
            revision: 0,
            action: HeartbeatAction::Configure { enabled: true, interval_minutes: 60, quiet_start: 0, quiet_end: 0 },
        })
        .unwrap();
    let now = Utc::now();
    let mut row = service.heartbeat_candidates().unwrap().pop().unwrap().1;
    row.add("Offline mode", now).unwrap();
    let id = uuid::Uuid::now_v7();
    row.view.message = Some(HeartbeatMessage { id, thread_id, at: now, text: "Try airplane mode".into(), reason: "Test".into() });
    assert!(service.heartbeat_save(pal.id, &mut row).unwrap());
    let key = service.heartbeat_reserve(now, false).unwrap().unwrap();
    service.heartbeat_settle(&key, 543, true).unwrap();
    drop(service);
    let service = open();
    let h = service.get(pal.id).unwrap().heartbeat.unwrap();
    assert_eq!(h.message.unwrap().id, id);
    assert_eq!(h.month_tokens, 543);
    service.link(pal.id, uuid::Uuid::now_v7(), LinkRole::Canonical).unwrap();
    assert!(!service.heartbeat_save(pal.id, &mut row).unwrap());
    let h = service.get(pal.id).unwrap().heartbeat.unwrap();
    assert!(h.message.is_none());
    assert_eq!(h.intentions[0].text, "Offline mode");
}
