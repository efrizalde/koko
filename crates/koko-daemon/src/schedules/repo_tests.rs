use super::*;
use crate::network::testutil::TempDir;
use chrono::Utc;
use koko_protocol::ScheduleRepoSource;

fn entries(read: ReadFile) -> BTreeMap<String, ReadEntry> {
    match read {
        ReadFile::Read(entries) => entries,
        other => panic!("expected a readable file, got {other:?}"),
    }
}

fn valid(read: &ReadEntry) -> (&RepoEntry, &str) {
    match read {
        ReadEntry::Valid { entry, hash } => (entry, hash),
        ReadEntry::Invalid(message) => panic!("expected a valid entry, got {message}"),
    }
}

const NIGHTLY: &str = r#"{
  "schedules": {
    "nightly": {
      "name": "Nightly checks",
      "prompt": "Run the tests",
      "provider": "claude-code",
      "timing": { "kind": "daily", "time": "02:00" },
      "time_zone": "UTC"
    }
  }
}"#;

#[test]
fn an_entry_reads_as_a_schedule_held_until_approved() {
    let read = entries(parse(NIGHTLY.as_bytes()));
    let (entry, hash) = valid(&read["nightly"]);
    assert_eq!(hash.len(), 64);
    let project = uuid::Uuid::now_v7();
    let draft = draft("nightly", entry, project);
    assert_eq!(draft.name, "Nightly checks");
    assert_eq!(draft.provider, ProviderInstance::default_for(ProviderKind::ClaudeCode));
    assert_eq!(draft.machine, ScheduleMachine::Home);
    assert_eq!(draft.project_id, project);
    assert!(!draft.enabled);
}

#[test]
fn reformatting_keeps_the_hash_and_any_change_to_what_runs_moves_it() {
    let hash = |text: &str| valid(&entries(parse(text.as_bytes()))["nightly"]).1.to_string();
    let original = hash(NIGHTLY);
    let compact: serde_json::Value = serde_json::from_str(NIGHTLY).unwrap();
    assert_eq!(hash(&compact.to_string()), original, "whitespace and order are not content");
    assert_eq!(hash(&NIGHTLY.replace("Run the tests", "  Run the tests\\n")), original, "nor is surrounding whitespace");
    for changed in [
        NIGHTLY.replace("Run the tests", "Run the tests and push"),
        NIGHTLY.replace("claude-code", "codex"),
        NIGHTLY.replace("02:00", "03:00"),
        NIGHTLY.replace("\"UTC\"", "\"Europe/Berlin\""),
        NIGHTLY.replace("\"time_zone\": \"UTC\"", "\"time_zone\": \"UTC\", \"permission_mode\": \"full-access\""),
        NIGHTLY.replace("\"time_zone\": \"UTC\"", "\"time_zone\": \"UTC\", \"runs_on\": \"any_machine\""),
    ] {
        assert_ne!(hash(&changed), original, "{changed}");
    }
    // The same entry under another key is another schedule.
    let renamed = entries(parse(NIGHTLY.replace("\"nightly\": {", "\"other\": {").as_bytes()));
    assert_ne!(valid(&renamed["other"]).1, original);
}

#[test]
fn what_cannot_be_shared_is_refused_per_entry() {
    let file = r#"{
      "schedules": {
        "ok": { "prompt": "p", "provider": "codex", "timing": { "kind": "cron", "expr": "0 * * * *" } },
        "typo": { "prompt": "p", "provider": "codex", "timing": { "kind": "daily", "time": "02:00" }, "permision_mode": "auto" },
        "acp": { "prompt": "p", "provider": "acp", "timing": { "kind": "daily", "time": "02:00" } },
        "once": { "prompt": "p", "provider": "codex", "timing": { "kind": "once", "at": "2030-01-01T00:00:00Z" } },
        "named": { "prompt": "p", "provider": "codex", "runs_on": "my-laptop", "timing": { "kind": "daily", "time": "02:00" } },
        "empty": { "prompt": "   ", "provider": "codex", "timing": { "kind": "daily", "time": "02:00" } },
        "Bad Key": { "prompt": "p", "provider": "codex", "timing": { "kind": "daily", "time": "02:00" } }
      }
    }"#;
    let read = entries(parse(file.as_bytes()));
    valid(&read["ok"]);
    for key in ["typo", "acp", "once", "named", "empty", "Bad Key"] {
        assert!(matches!(read[key], ReadEntry::Invalid(_)), "{key}: {:?}", read[key]);
    }
}

#[test]
fn a_file_that_is_not_a_schedule_file_is_unreadable_as_a_whole() {
    assert!(matches!(parse(b"{ not json"), ReadFile::Unreadable(_)));
    assert!(matches!(parse(br#"{"schedules": {}, "extra": 1}"#), ReadFile::Unreadable(_)));
    let many: BTreeMap<String, serde_json::Value> = (0..=ENTRIES_MAX)
        .map(|i| {
            (format!("s{i}"), serde_json::json!({ "prompt": "p", "provider": "codex", "timing": { "kind": "daily", "time": "02:00" } }))
        })
        .collect();
    let text = serde_json::to_string(&serde_json::json!({ "schedules": many })).unwrap();
    assert!(matches!(parse(text.as_bytes()), ReadFile::Unreadable(_)));
}

#[test]
fn reading_needs_a_real_file_in_the_checkout() {
    let dir = TempDir::new("repo-schedules");
    assert_eq!(read(dir.path()), ReadFile::Missing);
    std::fs::create_dir_all(dir.path().join(".koko")).unwrap();
    assert_eq!(read(dir.path()), ReadFile::Missing);
    std::fs::write(file_path(dir.path()), NIGHTLY).unwrap();
    entries(read(dir.path()));
    std::fs::write(file_path(dir.path()), vec![b' '; FILE_MAX_BYTES as usize + 1]).unwrap();
    assert!(matches!(read(dir.path()), ReadFile::Unreadable(_)));
    #[cfg(unix)]
    {
        let outside = TempDir::new("repo-schedules-outside");
        std::fs::write(outside.path().join("schedules.json"), NIGHTLY).unwrap();
        std::fs::remove_file(file_path(dir.path())).unwrap();
        std::os::unix::fs::symlink(outside.path().join("schedules.json"), file_path(dir.path())).unwrap();
        assert!(matches!(read(dir.path()), ReadFile::Unreadable(_)), "a linked file");
        std::fs::remove_file(file_path(dir.path())).unwrap();
        std::fs::remove_dir(dir.path().join(".koko")).unwrap();
        std::os::unix::fs::symlink(outside.path(), dir.path().join(".koko")).unwrap();
        assert!(matches!(read(dir.path()), ReadFile::Unreadable(_)), "a linked folder");
        assert!(write_entry(dir.path(), "x", valid(&entries(parse(NIGHTLY.as_bytes()))["nightly"]).0).is_err());
    }
}

#[test]
fn sharing_writes_an_entry_that_reads_back_with_the_same_hash() {
    let dir = TempDir::new("repo-schedules");
    std::fs::create_dir_all(dir.path().join(".koko")).unwrap();
    std::fs::write(file_path(dir.path()), NIGHTLY).unwrap();
    let now = Utc::now();
    let schedule = Schedule {
        id: uuid::Uuid::now_v7(),
        name: "Weekly deps".into(),
        prompt: "Update dependencies".into(),
        pre_run_check: None,
        script: None,
        project_id: uuid::Uuid::now_v7(),
        provider: ProviderInstance::default_for(ProviderKind::Codex),
        model: Some("gpt-5".into()),
        effort: None,
        permission_mode: Some(PermissionMode::AcceptEdits),
        machine: ScheduleMachine::Any,
        timing: ScheduleTiming::Weekly { days: vec![1], time: "07:30".into() },
        time_zone: "Asia/Jakarta".into(),
        thread_policy: ScheduleThreadPolicy::Continue,
        delivery: ScheduleDelivery::Queue,
        missed: ScheduleMissed::Skip,
        enabled: true,
        next_run_at: None,
        thread_id: None,
        thread_machine_id: String::new(),
        last_run: None,
        created_at: now,
        updated_at: now,
        home_machine_id: String::new(),
        paused_reason: None,
        waiting_reason: None,
        cleanup_at: None,
        proposal: None,
        unseen_failed_runs: 0,
        moved_thread: None,
        repo: None::<ScheduleRepoSource>,
    };
    let entry = entry_for(&schedule).unwrap();
    let key = key_for(&schedule.name, &|key| key == "weekly-deps");
    assert_eq!(key, "weekly-deps-2");
    write_entry(dir.path(), &key, &entry).unwrap();
    assert!(write_entry(dir.path(), &key, &entry).is_err(), "a key is taken once");
    let read = entries(read(dir.path()));
    assert_eq!(read.len(), 2, "the other entry stays");
    let (back, hash) = valid(&read[&key]);
    assert_eq!(back, &entry);
    assert_eq!(hash, content_hash(&key, &entry));
    let draft = draft(&key, back, schedule.project_id);
    assert_eq!(
        (draft.machine, draft.timing, draft.thread_policy),
        (schedule.machine.clone(), schedule.timing.clone(), schedule.thread_policy)
    );
    // A named computer or an account of this machine can't be shared.
    let fixed = Schedule { machine: ScheduleMachine::Fixed { machine_id: "m".into(), name: "laptop".into() }, ..schedule.clone() };
    assert!(entry_for(&fixed).is_err());
    let account = Schedule { provider: ProviderInstance { kind: ProviderKind::Codex, instance: "work".into() }, ..schedule };
    assert!(entry_for(&account).is_err());
}

#[test]
fn keys_come_from_names() {
    let free = |_: &str| false;
    assert_eq!(key_for("Morning CI check!", &free), "morning-ci-check");
    assert_eq!(key_for("   ", &free), "schedule");
    assert_eq!(key_for("Überprüfung", &free), "berpr-fung");
}
