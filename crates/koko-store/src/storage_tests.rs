use super::*;
use base64::Engine;
use koko_protocol::*;
use serde_json::{Value, json};
use uuid::Uuid;

const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;

fn png(size: usize, salt: u8) -> String {
    let mut bytes = b"\x89PNG\r\n\x1a\n".to_vec();
    bytes.extend((0..size).map(|i| (i as u8).wrapping_mul(31).wrapping_add(salt).wrapping_add((i >> 8) as u8)));
    B64.encode(bytes)
}

fn fixture(store: &Store) -> Thread {
    let now = Utc::now();
    let project = Project {
        repo: None,
        repos: Vec::new(),
        id: Uuid::now_v7(),
        name: "demo".into(),
        path: format!("/tmp/demo-{}", Uuid::now_v7()),
        is_git: false,
        worktrees_default: None,
        task_prefix: None,
        brief_in_all_threads: false,
        coordinator: None,
        space_id: None,
        created_at: now,
        updated_at: now,
        kind: Default::default(),
        members: Vec::new(),
        worktree_copy: Vec::new(),
        roots: Vec::new(),
        roots_revision: 0,
        worktree_seed: true,
        instructions_offer_dismissed: false,
    };
    store.project_insert(&project).unwrap();
    let thread = Thread {
        roots: Vec::new(),
        id: Uuid::now_v7(),
        project_id: project.id,
        title: "hello".into(),
        provider: ProviderInstance::default_for(ProviderKind::ClaudeCode),
        model: None,
        effort: None,
        permission_mode: PermissionMode::Supervised,
        status: ThreadStatus::Idle,
        worktree: None,
        cwd: project.path.clone(),
        provider_session_id: None,
        pinned: false,
        created_at: now,
        updated_at: now,
        last_seq: 0,
        parent_thread_id: None,
        coordinator_project_id: None,
        origin: None,
        inbound: None,
        moved: None,
        older_at: None,
        keep_out_of_older: false,
        snoozed_until: None,
        snoozed_indefinitely: false,
        snooze_woke_at: None,
        last_turn_attention: None,
        recap: None,
        problem: None,
        archived_with: None,
        diff_layout: None,
        interaction_mode: Default::default(),
        branch: None,
        tags: Vec::new(),
        latest_reply_preview: None,
        next_turn_target: None,
        quoted_from: None,
        comparison_group_id: None,
        read_only: false,
        subagent: None,
        delegation: None,
        members: Vec::new(),
        forked_from: None,
    };
    store.thread_upsert(&thread).unwrap();
    thread
}

fn on_disk() -> (tempfile::TempDir, Store) {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(&dir.path().join("state.sqlite")).unwrap();
    (dir, store)
}

fn image_result(data: &str) -> Value {
    json!([{ "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": data } }])
}

fn completed(id: &str, output: Value, is_error: bool) -> EventPayload {
    EventPayload::ToolCallCompleted {
        tool_call_id: id.into(),
        output,
        output_omitted: false,
        stream_recoverable: false,
        is_error,
        result_unknown: false,
    }
}

fn started(id: &str) -> EventPayload {
    EventPayload::ToolCallStarted {
        call: ToolCall { id: id.into(), name: "Read".into(), input: json!({}), parent_id: None },
        origin: EventOrigin::Root,
    }
}

fn call(store: &Store, thread: ThreadId, id: &str, output: Value) -> i64 {
    let turn = Some(Uuid::now_v7());
    let message =
        EventPayload::TurnStarted { message_id: Uuid::now_v7(), message: UserMessage::text("go"), interaction_mode: Default::default() };
    store.event_append(thread, turn, message).unwrap();
    store.event_append(thread, turn, started(id)).unwrap();
    store.event_append(thread, turn, completed(id, output, false)).unwrap().seq
}

fn stored_payload(store: &Store, seq: i64) -> String {
    store.with(|c| Ok(c.query_row("SELECT payload FROM events WHERE seq = ?1", [seq], |r| r.get(0))?)).unwrap()
}

fn count(store: &Store, sql: &str) -> i64 {
    store.with(|c| Ok(c.query_row(sql, [], |r| r.get(0))?)).unwrap()
}

fn files(dir: &tempfile::TempDir) -> usize {
    std::fs::read_dir(dir.path().join("assets")).map_or(0, |entries| entries.count())
}

/// Insert an event the way 0.23 did: media inline, no side rows.
fn legacy(store: &Store, thread: ThreadId, payload: &EventPayload) -> i64 {
    store
        .with(|c| {
            c.execute(
                "INSERT INTO events(thread_id, at, kind, payload) VALUES (?1, ?2, ?3, ?4)",
                params![thread.to_string(), Utc::now().to_rfc3339(), payload.kind(), serde_json::to_string(payload)?],
            )?;
            Ok(c.last_insert_rowid())
        })
        .unwrap()
}

#[test]
fn quoted_from_round_trips_and_never_changes() {
    let (_dir, store) = on_disk();
    let mut thread = fixture(&store);
    let source = QuotedFrom { thread_id: Uuid::now_v7(), seq: 42, role: QuotedRole::User };
    thread.quoted_from = Some(source.clone());
    store.thread_upsert(&thread).unwrap();
    assert_eq!(store.thread_get(thread.id).unwrap().unwrap().quoted_from, Some(source.clone()));
    // A later upsert without it (or with another) keeps the recorded source:
    // the linkage is written once at creation.
    thread.quoted_from = None;
    store.thread_upsert(&thread).unwrap();
    assert_eq!(store.thread_get(thread.id).unwrap().unwrap().quoted_from, Some(source));
}

#[test]
fn comparison_group_id_round_trips_and_never_changes() {
    let (_dir, store) = on_disk();
    let mut thread = fixture(&store);
    thread.comparison_group_id = Some("group-42".to_string());
    store.thread_upsert(&thread).unwrap();
    assert_eq!(store.thread_get(thread.id).unwrap().unwrap().comparison_group_id.as_deref(), Some("group-42"));
    // Written once at creation: a later upsert without it keeps the group, so
    // siblings stay cross-linked however the thread is updated afterwards.
    thread.comparison_group_id = None;
    store.thread_upsert(&thread).unwrap();
    assert_eq!(store.thread_get(thread.id).unwrap().unwrap().comparison_group_id.as_deref(), Some("group-42"));
}

#[test]
fn new_media_is_stored_once_outside_the_database_and_restores() {
    let (dir, store) = on_disk();
    let thread = fixture(&store);
    let data = png(400_000, 1);
    let first = call(&store, thread.id, "a", image_result(&data));
    let second = call(&store, thread.id, "b", image_result(&data));
    for seq in [first, second] {
        let payload = stored_payload(&store, seq);
        assert!(payload.len() < 1_000, "{} bytes stored", payload.len());
        assert!(payload.contains(MEDIA_REF_KEY));
    }
    assert_eq!(files(&dir), 1, "the same image is one file");
    let stats = store.storage_stats().unwrap();
    assert_eq!((stats.media_files, stats.media_bytes), (1, 400_008));
    // The full output comes back with the reference; inlining restores the original.
    let (mut output, _) = store.tool_call_output_through(thread.id, "a", None, i64::MAX).unwrap().unwrap();
    crate::inline_value(&mut output, store.media_dir().unwrap()).unwrap();
    assert_eq!(output, image_result(&data));
}

#[test]
fn prompt_images_are_stored_as_references_and_the_queue_keeps_them() {
    let (_dir, store) = on_disk();
    let thread = fixture(&store);
    let data = png(50_000, 2);
    let message = UserMessage { parts: vec![ContentPart::Image { media_type: "image/png".into(), data: data.clone() }] };
    let id = Uuid::now_v7();
    let queued = methods::QueuedMessage { id, thread_id: thread.id, message: message.clone(), paused: false };
    store.event_append(thread.id, None, EventPayload::MessageQueued { message: queued }).unwrap();
    let queued = store.queue_list(Some(thread.id)).unwrap();
    let mut stored = queued[0].message.clone();
    assert!(matches!(stored.parts[0], ContentPart::Media { .. }));
    store.inline_message(&mut stored).unwrap();
    assert_eq!(stored, message);
    // A retried request compares equal once stored the same way.
    let mut retried = message.clone();
    store.externalize_message(&mut retried).unwrap();
    assert_eq!(retried, queued[0].message);
}

#[test]
fn queue_move_swaps_positions_and_keeps_payloads() {
    let (_dir, store) = on_disk();
    let thread = fixture(&store);
    let with_image = UserMessage { parts: vec![ContentPart::Image { media_type: "image/png".into(), data: png(1_000, 3) }] };
    let first = methods::QueuedMessage { id: Uuid::now_v7(), thread_id: thread.id, message: UserMessage::text("first"), paused: false };
    let second = methods::QueuedMessage { id: Uuid::now_v7(), thread_id: thread.id, message: with_image, paused: false };
    let third = methods::QueuedMessage { id: Uuid::now_v7(), thread_id: thread.id, message: UserMessage::text("third"), paused: false };
    for item in [&first, &second, &third] {
        store.event_append(thread.id, None, EventPayload::MessageQueued { message: item.clone() }).unwrap();
    }
    let before = store.queue_list(Some(thread.id)).unwrap();
    assert_eq!(before.iter().map(|item| item.id).collect::<Vec<_>>(), vec![first.id, second.id, third.id]);
    // Third crosses second, then first: two one-position moves.
    store.event_append(thread.id, None, EventPayload::MessageQueueMoved { message_id: third.id, anchor_id: second.id }).unwrap();
    store.event_append(thread.id, None, EventPayload::MessageQueueMoved { message_id: third.id, anchor_id: first.id }).unwrap();
    let after = store.queue_list(Some(thread.id)).unwrap();
    assert_eq!(after.iter().map(|item| item.id).collect::<Vec<_>>(), vec![third.id, first.id, second.id]);
    // Payloads ride along byte for byte: each row still carries its own message.
    for item in &after {
        let original = before.iter().find(|b| b.id == item.id).unwrap();
        assert_eq!(item.message, original.message);
    }
    // A move naming a row that is no longer pending leaves the order alone.
    store.event_append(thread.id, None, EventPayload::MessageRemoved { message_id: third.id }).unwrap();
    store.event_append(thread.id, None, EventPayload::MessageQueueMoved { message_id: first.id, anchor_id: third.id }).unwrap();
    let settled = store.queue_list(Some(thread.id)).unwrap();
    assert_eq!(settled.iter().map(|item| item.id).collect::<Vec<_>>(), vec![first.id, second.id]);
}

#[test]
fn queue_merge_keeps_the_first_position_and_absorbs_the_second() {
    let (_dir, store) = on_disk();
    let thread = fixture(&store);
    let first = methods::QueuedMessage { id: Uuid::now_v7(), thread_id: thread.id, message: UserMessage::text("first"), paused: false };
    let second = methods::QueuedMessage { id: Uuid::now_v7(), thread_id: thread.id, message: UserMessage::text("second"), paused: false };
    let third = methods::QueuedMessage { id: Uuid::now_v7(), thread_id: thread.id, message: UserMessage::text("third"), paused: false };
    for item in [&first, &second, &third] {
        store.event_append(thread.id, None, EventPayload::MessageQueued { message: item.clone() }).unwrap();
    }
    let merged =
        methods::QueuedMessage { id: first.id, thread_id: thread.id, message: UserMessage::text("first\n\nsecond"), paused: false };
    store.event_append(thread.id, None, EventPayload::MessageQueueMerged { message: merged, merged_id: second.id }).unwrap();
    let queue = store.queue_list(Some(thread.id)).unwrap();
    assert_eq!(queue.iter().map(|item| item.id).collect::<Vec<_>>(), vec![first.id, third.id]);
    assert_eq!(queue[0].message.plain_text(), "first\n\nsecond");
    assert!(!store.queue_is_pending(second.id).unwrap());
}

#[test]
fn history_pages_read_large_results_as_stubs_and_tool_output_reads_them_whole() {
    let (_dir, store) = on_disk();
    let thread = fixture(&store);
    let text = json!({ "content": "y".repeat(3_000_000) });
    let small = json!("ok");
    call(&store, thread.id, "big", text.clone());
    call(&store, thread.id, "small", small.clone());
    assert_eq!(count(&store, "SELECT COUNT(*) FROM event_output_stubs"), 1);
    let mut entries = store.project_transcript_through(thread.id, i64::MAX).unwrap();
    let outputs: Vec<_> = entries
        .iter()
        .filter_map(|entry| match entry {
            TranscriptEntry::ToolCall { call, output, output_omitted, .. } => Some((call.id.clone(), output.clone(), *output_omitted)),
            _ => None,
        })
        .collect();
    assert_eq!(outputs, vec![("big".to_string(), None, true), ("small".to_string(), Some(small), false)]);
    // The compact replay a client subscribes with leaves it out the same way.
    let replay = store.events_after_bounded_compact(Some(thread.id), 0, 100, 1 << 20).unwrap();
    assert!(replay.iter().any(
        |event| matches!(&event.payload, EventPayload::ToolCallCompleted { tool_call_id, output_omitted: true, .. } if tool_call_id == "big")
    ));
    store.hydrate_tool_outputs_through(thread.id, &mut entries, i64::MAX).unwrap();
    assert!(entries.iter().any(|entry| matches!(entry, TranscriptEntry::ToolCall { output: Some(value), .. } if *value == text)));
}

#[test]
fn projections_read_inline_and_referenced_shapes_alike() {
    let (_dir, store) = on_disk();
    let thread = fixture(&store);
    let data = png(30_000, 3);
    let turn = Uuid::now_v7();
    let inline = UserMessage { parts: vec![ContentPart::Image { media_type: "image/png".into(), data: data.clone() }] };
    let old = EventPayload::TurnStarted { message_id: Uuid::now_v7(), message: inline.clone(), interaction_mode: Default::default() };
    store
        .with(|c| {
            c.execute(
                "INSERT INTO events(thread_id, turn_id, at, kind, payload) VALUES (?1, ?2, ?3, 'turn_started', ?4)",
                params![thread.id.to_string(), turn.to_string(), Utc::now().to_rfc3339(), serde_json::to_string(&old)?],
            )?;
            Ok(())
        })
        .unwrap();
    let image = |id: &str, source: String| EventPayload::ImageReceived { id: id.into(), origin: EventOrigin::Root, source, media: None };
    store.event_append(thread.id, Some(turn), image("old", "https://example.com/a.png".into())).unwrap();
    store.event_append(thread.id, Some(turn), image("new", format!("data:image/png;base64,{data}"))).unwrap();
    store
        .event_append(
            thread.id,
            Some(turn),
            EventPayload::TurnStarted { message_id: Uuid::now_v7(), message: inline, interaction_mode: Default::default() },
        )
        .unwrap();
    let entries = store.project_transcript_through(thread.id, i64::MAX).unwrap();
    let users: Vec<_> = entries
        .iter()
        .filter_map(|entry| match entry {
            TranscriptEntry::User { message, .. } => Some(message.parts[0].clone()),
            _ => None,
        })
        .collect();
    assert!(matches!(users[0], ContentPart::Image { .. }));
    assert!(matches!(users[1], ContentPart::Media { .. }));
    let images: Vec<_> = entries
        .iter()
        .filter_map(|entry| match entry {
            TranscriptEntry::Image { source, media, .. } => Some((source.clone(), media.is_some())),
            _ => None,
        })
        .collect();
    assert_eq!(images, vec![("https://example.com/a.png".to_string(), false), (String::new(), true)]);
}

#[test]
fn the_rewrite_moves_old_rows_in_resumable_idempotent_steps() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("state.sqlite");
    let (thread, seqs, big_text) = {
        let store = Store::open(&path).unwrap();
        let thread = fixture(&store);
        let mut seqs = Vec::new();
        for i in 0..6u8 {
            legacy(&store, thread.id, &started(&format!("c{i}")));
            seqs.push(legacy(&store, thread.id, &completed(&format!("c{i}"), image_result(&png(60_000, i % 3)), false)));
        }
        let big_text = json!("z".repeat(10_000));
        legacy(&store, thread.id, &started("text"));
        seqs.push(legacy(&store, thread.id, &completed("text", big_text.clone(), true)));
        legacy(
            &store,
            thread.id,
            &EventPayload::ProviderNotice { level: NoticeLevel::Info, text: "x".repeat(40_000), data: None, problem: None },
        );
        // Counting, then two rows per step; stop part way, as a quit would.
        let mut progress = store.media_rewrite_step(2, 1 << 30).unwrap();
        while progress.counting {
            progress = store.media_rewrite_step(2, 1 << 30).unwrap();
        }
        assert_eq!(progress.total, 6);
        let progress = store.media_rewrite_step(2, 1 << 30).unwrap();
        assert_eq!((progress.processed, progress.done), (2, false));
        // A crash after a step wrote its files but before it changed its rows:
        // the files are there, the rows still inline. The next run reuses them.
        let mut payload: EventPayload = serde_json::from_str(&stored_payload(&store, seqs[2])).unwrap();
        crate::media::Externalizer::new(store.media_dir().unwrap()).payload(&mut payload).unwrap();
        (thread, seqs, big_text)
    };
    let store = Store::open(&path).unwrap();
    let mut progress = store.media_rewrite_progress().unwrap();
    while !progress.done {
        progress = store.media_rewrite_step(2, 1 << 30).unwrap();
    }
    assert_eq!(progress.processed, 6);
    for (i, seq) in seqs.iter().take(6).enumerate() {
        let payload = stored_payload(&store, *seq);
        assert!(payload.len() < 1_000 && payload.contains(MEDIA_REF_KEY), "row {i} stays at seq {seq}");
    }
    assert_eq!(files(&dir), 3, "three distinct images");
    assert_eq!(count(&store, "SELECT COUNT(*) FROM media_refs"), 6);
    // The large text result got a stub; it is still read whole on demand.
    let stub: bool =
        store.with(|c| Ok(c.query_row("SELECT is_error FROM event_output_stubs WHERE seq = ?1", [seqs[6]], |r| r.get(0))?)).unwrap();
    assert!(stub);
    assert_eq!(store.tool_call_output_through(thread.id, "text", None, i64::MAX).unwrap().unwrap().0, big_text);
    // Running it again changes nothing.
    let before: Vec<_> = seqs.iter().map(|seq| stored_payload(&store, *seq)).collect();
    assert!(store.media_rewrite_step(10, 1 << 30).unwrap().done);
    assert_eq!(before, seqs.iter().map(|seq| stored_payload(&store, *seq)).collect::<Vec<_>>());
    // Images of old threads still come back.
    let (mut output, _) = store.tool_call_output_through(thread.id, "c0", None, i64::MAX).unwrap().unwrap();
    crate::inline_value(&mut output, store.media_dir().unwrap()).unwrap();
    assert_eq!(output, image_result(&png(60_000, 0)));
}

#[test]
fn the_sweep_removes_files_of_deleted_threads_and_keeps_archived_ones() {
    let (dir, store) = on_disk();
    let kept = fixture(&store);
    let deleted = fixture(&store);
    call(&store, kept.id, "a", image_result(&png(30_000, 7)));
    call(&store, deleted.id, "b", image_result(&png(30_000, 8)));
    call(&store, deleted.id, "c", image_result(&png(30_000, 7)));
    // A file written by a step that never finished.
    let orphan = store.media_dir().unwrap().write(b"%PDF-1.4 orphan").unwrap();
    store.event_append(kept.id, None, EventPayload::ThreadArchived).unwrap();
    assert_eq!(files(&dir), 3);
    // Young files are left alone.
    assert_eq!(store.media_sweep(MEDIA_SWEEP_GRACE).unwrap().removed_files, 0);
    store.project_delete(deleted.project_id).unwrap();
    let report = store.media_sweep(std::time::Duration::ZERO).unwrap();
    assert_eq!(report.removed_files, 2, "the deleted thread's own image and the orphan");
    let left: Vec<_> =
        std::fs::read_dir(dir.path().join("assets")).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    assert_eq!(left.len(), 1);
    assert!(!left.contains(&orphan));
    let (mut output, _) = store.tool_call_output_through(kept.id, "a", None, i64::MAX).unwrap().unwrap();
    crate::inline_value(&mut output, store.media_dir().unwrap()).unwrap();
}

#[test]
fn provider_commands_are_written_only_when_they_change_within_a_session() {
    let store = Store::open_in_memory().unwrap();
    let thread = fixture(&store);
    let list = |names: &[&str]| -> Vec<ProviderCommand> {
        names.iter().map(|name| serde_json::from_value(json!({ "name": name, "description": "d" })).unwrap()).collect()
    };
    assert!(store.provider_commands_changed(thread.id, &list(&["a"])).unwrap());
    store.event_append(thread.id, None, EventPayload::ProviderCommandsUpdated { commands: list(&["a"]) }).unwrap();
    assert!(!store.provider_commands_changed(thread.id, &list(&["a"])).unwrap());
    assert!(store.provider_commands_changed(thread.id, &list(&["a", "b"])).unwrap());
    let instance = ProviderInstance::default_for(ProviderKind::ClaudeCode);
    let transition = EventPayload::SessionTransitioned {
        from: instance.clone(),
        to: instance,
        native_resume: false,
        text: "switched".into(),
        handoff_summary: None,
        handoff_source: None,
        carried_facts: None,
    };
    store.event_append(thread.id, None, transition).unwrap();
    assert!(store.provider_commands_changed(thread.id, &list(&["a"])).unwrap(), "a transition cleared the list");
}

#[test]
fn reclaim_compacts_the_database_and_keeps_writes_made_meanwhile() {
    let (dir, store) = on_disk();
    let thread = fixture(&store);
    for i in 0..100u8 {
        legacy(&store, thread.id, &completed(&format!("c{i}"), image_result(&png(300_000, i)), false));
    }
    assert!(matches!(store.reclaim(u64::MAX, &|_| {}), Err(ReclaimError::MediaMoving)));
    while !store.media_rewrite_step(8, 1 << 30).unwrap().done {}
    let before = store.storage_stats().unwrap();
    assert!(before.reclaimable_bytes > NOTHING_TO_RECLAIM_BYTES, "{before:?}");
    let low = store.reclaim(1024, &|_| {});
    assert!(matches!(low, Err(ReclaimError::LowDisk { need, free: 1024 }) if need >= before.compacted_bytes), "{low:?}");
    let message = |text| EventPayload::TurnStarted {
        message_id: uuid::Uuid::now_v7(),
        message: UserMessage::text(text),
        interaction_mode: Default::default(),
    };
    store.event_append(thread.id, Some(uuid::Uuid::now_v7()), message("before-copy")).unwrap();
    while store.index_history_step().unwrap() {}
    // A write while the copy is being written is carried over.
    let wrote = AtomicBool::new(false);
    let writer = store.clone();
    let freed = store
        .reclaim(u64::MAX, &|phase| {
            if matches!(phase, ReclaimPhase::Writing { .. }) && !wrote.swap(true, Ordering::AcqRel) {
                let notice = EventPayload::ProviderNotice { level: NoticeLevel::Info, text: "during".into(), data: None, problem: None };
                writer.event_append(thread.id, None, notice).unwrap();
                writer.event_append(thread.id, Some(uuid::Uuid::now_v7()), message("during-copy")).unwrap();
            }
        })
        .unwrap();
    assert!(freed > NOTHING_TO_RECLAIM_BYTES, "freed {freed}");
    let after = store.storage_stats().unwrap();
    assert!(after.database_bytes < before.database_bytes / 4, "{before:?} → {after:?}");
    let events = store.events_for_thread(thread.id).unwrap();
    assert!(events.iter().any(|event| matches!(&event.payload, EventPayload::ProviderNotice { text, .. } if text == "during")));
    assert_eq!(events.iter().filter(|event| matches!(event.payload, EventPayload::ToolCallCompleted { .. })).count(), 100);
    while store.index_history_step().unwrap() {}
    for q in ["before-copy", "during-copy"] {
        let hits = store.search_thread_history(None, None, Some(q), &crate::ThreadSearchFilters::default(), None, 1).unwrap();
        assert_eq!(hits.threads.len(), 1);
    }
    // The store keeps working on the new file.
    store.event_append(thread.id, None, EventPayload::ThreadArchived).unwrap();
    assert!(!dir.path().join("state.sqlite.compact").exists());
    assert!(!dir.path().join("state.sqlite.before-reclaim").exists());
    assert!(matches!(store.reclaim(u64::MAX, &|_| {}), Err(ReclaimError::NothingToReclaim)));
    drop(store);
    drop(writer);
    let reopened = Store::open(&dir.path().join("state.sqlite")).unwrap();
    assert_eq!(reopened.events_for_thread(thread.id).unwrap().len(), events.len() + 1);
}

fn file_bytes(path: &std::path::Path) -> u64 {
    let wal = std::path::PathBuf::from(format!("{}-wal", path.display()));
    std::fs::metadata(path).map_or(0, |m| m.len()) + std::fs::metadata(wal).map_or(0, |m| m.len())
}

fn random_bytes(len: usize, seed: u64, header: &[u8]) -> Vec<u8> {
    let mut state = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
    let mut out = header.to_vec();
    while out.len() < len {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        out.extend_from_slice(&state.to_le_bytes());
    }
    out.truncate(len);
    out
}

/// Measurement for the PR: how much `state.sqlite` grows for N image and PDF tool results, inline (0.23) and stored
/// outside (0.24). `cargo test -p koko-store --lib measure_db_growth -- --ignored --nocapture`
#[test]
#[ignore]
fn measure_db_growth() {
    for outside in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.sqlite");
        let mut store = Store::open(&path).unwrap();
        if !outside {
            store.media = None;
        }
        let thread = fixture(&store);
        store.with(|c| Ok(c.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))?)).unwrap();
        let before = file_bytes(&path);
        for i in 0..40u64 {
            let png = B64.encode(random_bytes(500_000, i, b"\x89PNG\r\n\x1a\n"));
            call(&store, thread.id, &format!("img{i}"), image_result(&png));
        }
        for i in 0..10u64 {
            let pdf = B64.encode(random_bytes(2_000_000, 1000 + i, b"%PDF-1.7\n"));
            let output = json!([{ "type": "document", "source": { "type": "base64", "media_type": "application/pdf", "data": pdf } }]);
            call(&store, thread.id, &format!("pdf{i}"), output);
        }
        store.with(|c| Ok(c.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))?)).unwrap();
        let after = file_bytes(&path);
        let assets: u64 =
            std::fs::read_dir(dir.path().join("assets")).map_or(0, |e| e.flatten().map(|f| f.metadata().unwrap().len()).sum());
        println!(
            "{}: 40 × 500 KB PNG + 10 × 2 MB PDF results → state.sqlite +{:.1} MB, assets/ {:.1} MB",
            if outside { "0.24 (outside)" } else { "0.23 (inline)" },
            (after - before) as f64 / 1e6,
            assets as f64 / 1e6
        );
    }
}

/// Writes a database the way 0.23 left it (media inline, schema before #298) at `KOKO_LEGACY_DB`, for measuring the
/// daemon: `KOKO_LEGACY_THREADS` threads × `KOKO_LEGACY_IMAGES` image results of `KOKO_LEGACY_IMAGE_KB` KB each,
/// plus one thread ("heavy") with 8 results of 6 MB. Prints the heavy thread's id.
#[test]
#[ignore]
fn generate_legacy_database() {
    let path = std::path::PathBuf::from(std::env::var("KOKO_LEGACY_DB").expect("KOKO_LEGACY_DB"));
    let var = |name: &str, default: u64| std::env::var(name).ok().and_then(|v| v.parse().ok()).unwrap_or(default);
    let (threads, images, kb) = (var("KOKO_LEGACY_THREADS", 20), var("KOKO_LEGACY_IMAGES", 50), var("KOKO_LEGACY_IMAGE_KB", 600));
    let mut store = Store::open(&path).unwrap();
    store.media = None;
    let commands: Vec<ProviderCommand> = (0..400)
        .map(|i| serde_json::from_value(json!({ "name": format!("command-{i}"), "description": "x".repeat(300) })).unwrap())
        .collect();
    let insert = |store: &Store, thread: ThreadId, turn: Uuid, payload: &EventPayload| {
        store
            .with(|c| {
                c.execute(
                    "INSERT INTO events(thread_id, turn_id, at, kind, payload) VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![thread.to_string(), turn.to_string(), Utc::now().to_rfc3339(), payload.kind(), serde_json::to_string(payload)?],
                )?;
                Ok(())
            })
            .unwrap()
    };
    let heavy = fixture(&store);
    let turn = Uuid::now_v7();
    insert(
        &store,
        heavy.id,
        turn,
        &EventPayload::TurnStarted {
            message_id: Uuid::now_v7(),
            message: UserMessage::text("read the scans"),
            interaction_mode: Default::default(),
        },
    );
    for i in 0..8u64 {
        insert(&store, heavy.id, turn, &started(&format!("h{i}")));
        let png = B64.encode(random_bytes(6_000_000, 90_000 + i, b"\x89PNG\r\n\x1a\n"));
        insert(&store, heavy.id, turn, &completed(&format!("h{i}"), image_result(&png), false));
        let text = EventPayload::AssistantMessageCompleted {
            message_id: Uuid::now_v7(),
            origin: Default::default(),
            text: format!("Page {i} read."),
            thinking: None,
        };
        insert(&store, heavy.id, turn, &text);
    }
    for t in 0..threads {
        let thread = fixture(&store);
        let turn = Uuid::now_v7();
        insert(
            &store,
            thread.id,
            turn,
            &EventPayload::TurnStarted {
                message_id: Uuid::now_v7(),
                message: UserMessage::text("go"),
                interaction_mode: Default::default(),
            },
        );
        insert(&store, thread.id, turn, &EventPayload::ProviderCommandsUpdated { commands: commands.clone() });
        for i in 0..images {
            let id = format!("t{t}i{i}");
            insert(&store, thread.id, turn, &started(&id));
            let png = B64.encode(random_bytes((kb * 1000) as usize, t * 100_000 + i, b"\x89PNG\r\n\x1a\n"));
            insert(&store, thread.id, turn, &completed(&id, image_result(&png), false));
        }
    }
    let version: i64 = store.with(|c| Ok(c.query_row("PRAGMA user_version", [], |r| r.get(0))?)).unwrap();
    store
        .with(|c| {
            c.execute_batch("DROP TABLE event_output_stubs; DROP TABLE media_refs; DROP TABLE media;")?;
            c.pragma_update(None, "user_version", version - 1)?;
            c.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))?;
            Ok(())
        })
        .unwrap();
    println!("heavy thread {}; {} threads; {:.2} GB", heavy.id, threads + 1, file_bytes(&path) as f64 / 1e9);
}

#[test]
fn a_reused_file_is_not_swept_before_its_event_is_written() {
    let (dir, store) = on_disk();
    let thread = fixture(&store);
    let bytes = B64.decode(png(30_000, 3)).unwrap();
    let media = store.media_dir().unwrap().clone();
    let hash = media.write(&bytes).unwrap();
    let file = dir.path().join("assets").join(&hash);
    let aged = |path: &std::path::Path| {
        let old = std::time::SystemTime::now() - std::time::Duration::from_secs(2 * 60 * 60);
        std::fs::OpenOptions::new().write(true).open(path).unwrap().set_modified(old).unwrap();
    };
    // No event refers to the file and it is old: the sweep takes it.
    aged(&file);
    assert_eq!(store.media_sweep(MEDIA_SWEEP_GRACE).unwrap().removed_files, 1);
    assert!(!file.exists());
    // The same bytes again, from a write whose event is not stored yet: the reused file is touched,
    // so a sweep in between leaves it for the event about to refer to it.
    media.write(&bytes).unwrap();
    aged(&file);
    assert_eq!(media.write(&bytes).unwrap(), hash);
    assert_eq!(store.media_sweep(MEDIA_SWEEP_GRACE).unwrap().removed_files, 0);
    call(&store, thread.id, "a", image_result(&B64.encode(&bytes)));
    let (mut output, _) = store.tool_call_output_through(thread.id, "a", None, i64::MAX).unwrap().unwrap();
    crate::inline_value(&mut output, &media).unwrap();
    assert_eq!(output, image_result(&B64.encode(&bytes)));
}

#[test]
fn a_compaction_stopped_at_any_point_leaves_a_whole_database() {
    let (dir, store) = on_disk();
    let thread = fixture(&store);
    for i in 0..3u8 {
        call(&store, thread.id, &format!("c{i}"), json!({ "text": i }));
    }
    let events = store.events_for_thread(thread.id).unwrap().len();
    drop(store);
    let path = dir.path().join("state.sqlite");
    let side = |suffix: &str| std::path::PathBuf::from(format!("{}{suffix}", path.display()));
    // Stopped while the copy was written: the partial copy goes.
    std::fs::write(side(".compact"), b"partial").unwrap();
    // Stopped after the copy moved in, before the old file was removed.
    std::fs::hard_link(&path, side(".before-reclaim")).unwrap();
    let store = Store::open(&path).unwrap();
    assert_eq!(store.events_for_thread(thread.id).unwrap().len(), events);
    assert!(!side(".compact").exists() && !side(".before-reclaim").exists());
    drop(store);
    // The old file moved aside and the new one not yet in: the old one comes back, not an empty database.
    std::fs::rename(&path, side(".before-reclaim")).unwrap();
    let store = Store::open(&path).unwrap();
    assert_eq!(store.events_for_thread(thread.id).unwrap().len(), events);
}

#[test]
fn a_compacted_copy_that_went_missing_never_replaces_the_database() {
    let (dir, store) = on_disk();
    let thread = fixture(&store);
    for i in 0..100u8 {
        legacy(&store, thread.id, &completed(&format!("c{i}"), image_result(&png(300_000, i)), false));
    }
    while !store.media_rewrite_step(8, 1 << 30).unwrap().done {}
    let compact = dir.path().join("state.sqlite.compact");
    let result = store.reclaim(u64::MAX, &|phase| {
        if matches!(phase, ReclaimPhase::Finishing) {
            std::fs::remove_file(&compact).unwrap();
        }
    });
    assert!(matches!(result, Err(ReclaimError::Failed(_))), "{result:?}");
    assert!(!compact.exists());
    assert_eq!(store.events_for_thread(thread.id).unwrap().len(), 100);
    store.event_append(thread.id, None, EventPayload::ThreadArchived).unwrap();
    // A later run still works.
    store.reclaim(u64::MAX, &|_| {}).unwrap();
    assert_eq!(store.events_for_thread(thread.id).unwrap().len(), 101);
}

/// An upload as the daemon records it: bytes in `assets/<id>`, a row in
/// `assets`, both `age` old.
fn upload(dir: &tempfile::TempDir, store: &Store, bytes: &[u8], age: std::time::Duration) -> Uuid {
    let id = Uuid::now_v7();
    let assets = dir.path().join("assets");
    std::fs::create_dir_all(&assets).unwrap();
    let path = assets.join(id.to_string());
    std::fs::write(&path, bytes).unwrap();
    age_file(&path, age);
    let info = methods::AssetInfo {
        id,
        name: "photo.png".into(),
        media_type: "image/png".into(),
        size: bytes.len() as u64,
        created_at: Utc::now() - chrono::Duration::from_std(age).unwrap(),
    };
    store.asset_insert(&info).unwrap();
    id
}

fn age_file(path: &std::path::Path, age: std::time::Duration) {
    let old = std::time::SystemTime::now() - age;
    std::fs::OpenOptions::new().write(true).open(path).unwrap().set_modified(old).unwrap();
}

fn attachment(id: Uuid) -> UserMessage {
    UserMessage {
        parts: vec![ContentPart::Attachment {
            asset_id: id,
            name: "photo.png".into(),
            media_type: "image/png".into(),
            size: 4,
            duration_ms: None,
        }],
    }
}

const DAY: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);

#[test]
fn an_orphan_upload_is_reclaimed_after_the_grace_with_its_derived_files() {
    let (dir, store) = on_disk();
    let id = upload(&dir, &store, b"12345678", DAY * 2);
    let assets = dir.path().join("assets");
    let thumb = assets.join(format!("{id}.thumb.png"));
    std::fs::write(&thumb, b"thumb").unwrap();
    age_file(&thumb, DAY * 2);
    // The hard link agents read by: same bytes, counted once.
    std::fs::hard_link(assets.join(id.to_string()), assets.join(format!("{id}.png"))).unwrap();

    let stats = store.storage_stats().unwrap();
    assert_eq!(stats.reclaimable_files_bytes, 8 + 5, "the upload and its thumbnail, not the link twice");

    let report = store.asset_sweep(ASSET_SWEEP_GRACE).unwrap();
    assert_eq!(report.removed_files, 1);
    assert_eq!(report.removed_bytes, 8 + 5);
    assert!(!assets.join(id.to_string()).exists() && !thumb.exists() && !assets.join(format!("{id}.png")).exists());
    assert!(store.asset_get(id).unwrap().is_none(), "file and record go together");
    assert_eq!(store.storage_stats().unwrap().reclaimable_files_bytes, 0);
}

#[test]
fn a_pending_upload_within_the_grace_is_kept() {
    let (dir, store) = on_disk();
    // A draft's upload: attached, not sent yet, still inside its grace.
    let id = upload(&dir, &store, b"draft bytes", std::time::Duration::from_secs(60));
    assert_eq!(store.storage_stats().unwrap().reclaimable_files_bytes, 0);
    assert_eq!(store.asset_sweep(ASSET_SWEEP_GRACE).unwrap().removed_files, 0);
    assert!(dir.path().join("assets").join(id.to_string()).exists());
    assert!(store.asset_get(id).unwrap().is_some());
}

#[test]
fn uploads_referenced_by_messages_queues_and_logos_survive() {
    let (dir, store) = on_disk();
    let thread = fixture(&store);
    let sent = upload(&dir, &store, b"sent", DAY * 3);
    store
        .event_append(
            thread.id,
            Some(Uuid::now_v7()),
            EventPayload::TurnStarted { message_id: Uuid::now_v7(), message: attachment(sent), interaction_mode: Default::default() },
        )
        .unwrap();
    store.event_append(thread.id, None, EventPayload::ThreadArchived).unwrap();

    let queued = upload(&dir, &store, b"queued", DAY * 3);
    let queued_message = methods::QueuedMessage { id: Uuid::now_v7(), thread_id: thread.id, message: attachment(queued), paused: false };
    store
        .with(|c| {
            c.execute(
                "INSERT INTO queued_messages(id, thread_id, payload, seq, pending) VALUES (?1, ?2, ?3, 1, 1)",
                params![queued_message.id.to_string(), thread.id.to_string(), serde_json::to_string(&queued_message)?],
            )?;
            Ok(())
        })
        .unwrap();

    let logo = upload(&dir, &store, b"logo", DAY * 3);
    store
        .with(|c| {
            c.execute("UPDATE spaces SET logo = ?1", [json!({ "kind": "image", "asset_id": logo }).to_string()])?;
            Ok(())
        })
        .unwrap();

    assert_eq!(store.storage_stats().unwrap().reclaimable_files_bytes, 0);
    assert_eq!(store.asset_sweep(ASSET_SWEEP_GRACE).unwrap().removed_files, 0);
    for id in [sent, queued, logo] {
        assert!(dir.path().join("assets").join(id.to_string()).exists(), "{id} survives");
        assert!(store.asset_get(id).unwrap().is_some());
    }
}

#[test]
fn a_shared_upload_stays_until_the_last_thread_that_uses_it_is_deleted() {
    let (dir, store) = on_disk();
    let first = fixture(&store);
    let second = fixture(&store);
    let id = upload(&dir, &store, b"shared", DAY * 3);
    for thread in [&first, &second] {
        store
            .event_append(
                thread.id,
                Some(Uuid::now_v7()),
                EventPayload::TurnStarted { message_id: Uuid::now_v7(), message: attachment(id), interaction_mode: Default::default() },
            )
            .unwrap();
    }
    store.project_delete(first.project_id).unwrap();
    assert_eq!(store.asset_sweep(ASSET_SWEEP_GRACE).unwrap().removed_files, 0, "the second thread still uses it");
    assert!(dir.path().join("assets").join(id.to_string()).exists());

    store.project_delete(second.project_id).unwrap();
    let report = store.asset_sweep(ASSET_SWEEP_GRACE).unwrap();
    assert_eq!(report.removed_files, 1, "deleting the last thread makes it reclaimable");
    assert!(!dir.path().join("assets").join(id.to_string()).exists());
    assert!(store.asset_get(id).unwrap().is_none());
}

#[test]
fn a_pinned_borrowed_upload_survives_until_its_lease_ends() {
    let (dir, store) = on_disk();
    let thread = fixture(&store);
    let id = upload(&dir, &store, b"borrowed", DAY * 3);
    store
        .event_append(
            thread.id,
            Some(Uuid::now_v7()),
            EventPayload::TurnStarted { message_id: Uuid::now_v7(), message: attachment(id), interaction_mode: Default::default() },
        )
        .unwrap();
    // A fork or edit draft borrowed the attachment and pinned it. Removing
    // it from that draft, or deleting the original thread, must not lose
    // the file while the draft still holds the pin.
    assert_eq!(store.asset_pin(&[id]).unwrap(), 1);
    assert_eq!(store.asset_pin(&[Uuid::now_v7()]).unwrap(), 0, "an unknown upload pins nothing");
    store.project_delete(thread.project_id).unwrap();
    assert_eq!(store.storage_stats().unwrap().reclaimable_files_bytes, 0);
    assert_eq!(store.asset_sweep(ASSET_SWEEP_GRACE).unwrap().removed_files, 0, "the borrowed draft still holds it");
    assert!(dir.path().join("assets").join(id.to_string()).exists());

    // Once the lease ends with no thread and no draft left, reclaim
    // collects it as before: the pin must not leak the file forever.
    store
        .with(|c| {
            c.execute("UPDATE asset_pins SET expires_at = ?1", [(Utc::now() - chrono::Duration::days(1)).to_rfc3339()])?;
            Ok(())
        })
        .unwrap();
    assert_eq!(store.asset_sweep(ASSET_SWEEP_GRACE).unwrap().removed_files, 1);
    assert!(!dir.path().join("assets").join(id.to_string()).exists());
    assert!(store.asset_get(id).unwrap().is_none());
}

#[test]
fn rowless_uploads_follow_the_same_rules_and_staged_files_are_left_alone() {
    let (dir, store) = on_disk();
    let assets = dir.path().join("assets");
    std::fs::create_dir_all(&assets).unwrap();
    // A file whose record never landed, old enough to reclaim.
    let rowless = Uuid::now_v7();
    std::fs::write(assets.join(rowless.to_string()), b"rowless").unwrap();
    age_file(&assets.join(rowless.to_string()), DAY * 2);
    // A young rowless file: an upload still landing.
    let landing = Uuid::now_v7();
    std::fs::write(assets.join(landing.to_string()), b"landing").unwrap();
    // A staged peer transfer and a hash-named media file: not uploads.
    let staged = Uuid::now_v7();
    std::fs::create_dir_all(assets.join(".staging")).unwrap();
    std::fs::write(assets.join(".staging").join(staged.to_string()), b"staged").unwrap();
    age_file(&assets.join(".staging").join(staged.to_string()), DAY * 2);
    let hash = store.media_dir().unwrap().write(b"media bytes").unwrap();
    age_file(&assets.join(&hash), DAY * 2);

    let report = store.asset_sweep(ASSET_SWEEP_GRACE).unwrap();
    assert_eq!(report.removed_files, 1);
    assert!(!assets.join(rowless.to_string()).exists());
    assert!(assets.join(landing.to_string()).exists(), "in-flight uploads survive");
    assert!(assets.join(".staging").join(staged.to_string()).exists(), "staged transfers survive");
    assert!(assets.join(&hash).exists(), "media files belong to the media sweep");
}

#[test]
fn upload_scan_reads_history_while_the_writer_is_in_use() {
    let (dir, store) = on_disk();
    let kept = upload(&dir, &store, b"kept", DAY * 2);
    let orphan = upload(&dir, &store, b"orphan", DAY * 2);
    store
        .with(|c| {
            c.execute_batch("CREATE TABLE extras (key TEXT PRIMARY KEY, payload BLOB) WITHOUT ROWID")?;
            let mut blob = vec![0xff, 0];
            blob.extend_from_slice(kept.to_string().to_uppercase().as_bytes());
            c.execute("INSERT INTO extras VALUES ('k', ?1)", [blob])?;
            Ok(())
        })
        .unwrap();
    let mut candidates = store.asset_candidates(store.media_dir().unwrap(), DAY).unwrap();
    let (done, result) = std::sync::mpsc::channel();
    std::thread::scope(|scope| {
        let writer = store.conn.lock().unwrap();
        let tx = writer.unchecked_transaction().unwrap();
        tx.execute("INSERT INTO extras VALUES ('pending', NULL)", []).unwrap();
        scope.spawn(|| {
            done.send(store.exclude_referenced(&mut candidates)).unwrap();
        });
        // Bound a regression without deadlocking the worker on the writer.
        let scanned = result.recv_timeout(std::time::Duration::from_secs(5));
        drop(tx);
        drop(writer);
        scanned.expect("history scan waited for the live connection").unwrap();
    });
    assert_eq!(candidates.into_keys().collect::<Vec<_>>(), [orphan]);
    assert_eq!(store.asset_sweep(DAY).unwrap().removed_files, 1);
    assert!(store.asset_get(kept).unwrap().is_some());
}

#[test]
fn upload_watch_protects_late_sends_and_updates_without_blocking_other_cleanup() {
    let (dir, store) = on_disk();
    let thread = fixture(&store);
    let sent = upload(&dir, &store, b"sent", DAY * 2);
    let updated = upload(&dir, &store, b"updated", DAY * 2);
    let orphan = upload(&dir, &store, b"unused", DAY * 2);
    store
        .with(|c| {
            c.execute_batch(
                "CREATE TABLE extras (key TEXT PRIMARY KEY, payload BLOB) WITHOUT ROWID;
                         INSERT INTO extras VALUES ('k', NULL)",
            )?;
            Ok(())
        })
        .unwrap();
    let mut candidates = store.asset_candidates(store.media_dir().unwrap(), DAY).unwrap();
    let watch = AssetWatch::start(&store, candidates.keys().copied().collect()).unwrap();
    store.exclude_referenced(&mut candidates).unwrap();
    store
        .event_append(
            thread.id,
            Some(Uuid::now_v7()),
            EventPayload::TurnStarted { message_id: Uuid::now_v7(), message: attachment(sent), interaction_mode: Default::default() },
        )
        .unwrap();
    store
        .with(|c| {
            c.execute("UPDATE extras SET payload = ?1", [updated.to_string().to_uppercase().into_bytes()])?;
            Ok(())
        })
        .unwrap();
    for id in [sent, updated] {
        assert_eq!(watch.remove(id, &candidates[&id], DAY).unwrap(), None);
        assert!(candidates[&id][0].exists());
    }
    assert_eq!(watch.remove(orphan, &candidates[&orphan], DAY).unwrap(), Some(6));
    drop(watch);
    assert_eq!(store.asset_sweep(DAY).unwrap().removed_files, 0);
}

#[test]
fn upload_watch_defers_on_external_writes_and_schema_changes() {
    let (dir, store) = on_disk();
    let id = upload(&dir, &store, b"uncertain", DAY * 2);
    let files = [dir.path().join("assets").join(id.to_string())];
    let watch = AssetWatch::start(&store, HashSet::from([id])).unwrap();
    let other = Connection::open(dir.path().join("state.sqlite")).unwrap();
    other.execute("INSERT INTO meta VALUES ('other', ?1)", [id.to_string()]).unwrap();
    assert_eq!(watch.remove(id, &files, DAY).unwrap(), None);
    drop(watch);
    other.execute("DELETE FROM meta WHERE key = 'other'", []).unwrap();
    let watch = AssetWatch::start(&store, HashSet::from([id])).unwrap();
    store
        .with(|c| {
            c.execute_batch("CREATE TABLE future (value TEXT)")?;
            c.execute("INSERT INTO future VALUES (?1)", [id.to_string()])?;
            Ok(())
        })
        .unwrap();
    assert_eq!(watch.remove(id, &files, DAY).unwrap(), None);
    assert!(files[0].exists());
}

#[test]
fn upload_scan_failure_leaves_no_triggers_and_no_partial_deletions() {
    let (dir, mut store) = on_disk();
    let id = upload(&dir, &store, b"safe", DAY * 2);
    let original = store.path.replace(dir.path().join("missing.sqlite"));
    assert!(store.asset_sweep(DAY).is_err());
    assert!(!dir.path().join("missing.sqlite").exists());
    store.path = original;
    // A read error after the watch was installed must also unwind it.
    store
        .with(|c| {
            c.execute_batch(
                "CREATE TABLE broken (raw TEXT);
                         INSERT INTO broken VALUES ('bad json');
                         ALTER TABLE broken ADD COLUMN parsed TEXT AS (json(raw)) VIRTUAL;",
            )?;
            Ok(())
        })
        .unwrap();
    assert!(store.asset_sweep(DAY).unwrap_err().to_string().contains("malformed JSON"));
    assert!(store.asset_get(id).unwrap().is_some());
    assert!(dir.path().join("assets").join(id.to_string()).exists());
    store
        .with(|c| {
            assert_eq!(c.query_row("SELECT COUNT(*) FROM sqlite_temp_master WHERE type='trigger'", [], |r| r.get::<_, i64>(0))?, 0);
            c.execute_batch("DROP TABLE broken")?;
            Ok(())
        })
        .unwrap();
    assert_eq!(store.asset_sweep(DAY).unwrap().removed_files, 1);
}

#[test]
fn oversized_concurrent_writes_defer_upload_cleanup() {
    let (dir, store) = on_disk();
    let id = upload(&dir, &store, b"keep", DAY * 2);
    let watch = AssetWatch::start(&store, HashSet::from([id])).unwrap();
    store
        .with(|c| {
            c.execute("INSERT INTO meta VALUES ('large', zeroblob(2000000))", [])?;
            Ok(())
        })
        .unwrap();
    let path = dir.path().join("assets").join(id.to_string());
    assert_eq!(watch.remove(id, &[path], DAY).unwrap(), None);
    drop(watch);
    assert_eq!(store.asset_sweep(DAY).unwrap().removed_files, 1);
}

/// Exercise a 1.5 GB scan without requiring that much disk space.
/// cargo test -p koko-store --lib measure_upload_sweep -- --ignored --nocapture
#[test]
#[ignore]
fn measure_upload_sweep() {
    use std::time::{Duration, Instant};
    let (dir, store) = on_disk();
    for _ in 0..16 {
        upload(&dir, &store, b"discarded", DAY * 2);
    }
    let kept = upload(&dir, &store, b"keep", DAY * 2);
    store
        .with(|c| {
            c.execute_batch(
                "CREATE TABLE history (id INTEGER PRIMARY KEY, payload BLOB AS (zeroblob(1000000)) VIRTUAL);
                         WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x < 1500)
                         INSERT INTO history(id) SELECT x FROM n",
            )?;
            Ok(())
        })
        .unwrap();
    let start = Instant::now();
    let (done, result) = std::sync::mpsc::channel();
    let mut slowest = Duration::ZERO;
    let mut samples = 0;
    std::thread::scope(|scope| {
        let worker = store.clone();
        scope.spawn(move || done.send(worker.asset_sweep(DAY)).unwrap());
        loop {
            let requested = Instant::now();
            assert!(store.asset_get(kept).unwrap().is_some());
            store
                .with(|c| {
                    c.execute("INSERT OR REPLACE INTO meta VALUES ('probe', ?1)", [kept.to_string()])?;
                    Ok(())
                })
                .unwrap();
            slowest = slowest.max(requested.elapsed());
            samples += 1;
            match result.recv_timeout(Duration::from_millis(20)) {
                Ok(report) => {
                    assert_eq!(report.unwrap().removed_files, 16);
                    break;
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(error) => panic!("{error}"),
            }
        }
    });
    eprintln!("sweep {:?}, {samples} read/write pairs, slowest {slowest:?}", start.elapsed());
}

#[test]
fn upload_watch_rechecks_age_and_handles_private_memory_databases() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open_in_memory().unwrap().with_media_dir(dir.path().join("assets"));
    let id = upload(&dir, &store, b"renewed", DAY * 2);
    let files = [dir.path().join("assets").join(id.to_string())];
    let watch = AssetWatch::start(&store, HashSet::from([id])).unwrap();
    age_file(&files[0], std::time::Duration::ZERO);
    assert_eq!(watch.remove(id, &files, DAY).unwrap(), None);
    age_file(&files[0], DAY * 2);
    store
        .with(|c| {
            c.execute("UPDATE assets SET created_at = 'unknown'", [])?;
            Ok(())
        })
        .unwrap();
    assert_eq!(watch.remove(id, &files, DAY).unwrap(), None);
    drop(watch);
    assert_eq!(store.asset_sweep(DAY).unwrap().removed_files, 0);
    upload(&dir, &store, b"orphan", DAY * 2);
    assert_eq!(store.asset_sweep(DAY).unwrap().removed_files, 1);
    assert!(files[0].exists());
}

#[test]
fn usage_detail_keeps_the_hour_and_project_and_counts_turns_without_telemetry() {
    let store = Store::open_in_memory().unwrap();
    let thread = fixture(&store);
    let at = |hour: u32| chrono::NaiveDate::from_ymd_opt(2026, 12, 12).unwrap().and_hms_opt(hour, 30, 0).unwrap().and_utc();
    let turn = |hour: u32, usage: Usage, cost_usd: Option<f64>| {
        store
            .usage_insert(&crate::TurnUsageRow {
                turn_id: Uuid::now_v7(),
                thread_id: thread.id,
                provider: ProviderKind::ClaudeCode,
                model: None,
                usage,
                cost_usd,
                duration_ms: 1,
                at: at(hour),
                partial: false,
            })
            .unwrap();
    };
    let some = Usage { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0, ..Usage::default() };
    turn(9, some.clone(), Some(0.1));
    turn(9, Usage::default(), None);
    turn(21, Usage::default(), None);
    // A reported cost of zero is a measurement, not missing telemetry.
    turn(21, Usage::default(), Some(0.0));

    let detail = store.usage_detail(None).unwrap();
    assert!(detail.iter().all(|row| row.project.as_deref() == Some("demo")));
    let at_nine: Vec<_> = detail.iter().filter(|row| row.hour == Some(9)).collect();
    assert_eq!(at_nine.iter().map(|row| row.turns).sum::<u64>(), 2);
    assert_eq!(at_nine.iter().map(|row| row.unmeasured_turns).sum::<u64>(), 1);
    let at_night: Vec<_> = detail.iter().filter(|row| row.hour == Some(21)).collect();
    assert_eq!(at_night.iter().map(|row| (row.turns, row.unmeasured_turns)).fold((0, 0), |a, b| (a.0 + b.0, a.1 + b.1)), (2, 1));

    let projects = store.usage_summary(None, methods::UsageGroup::Project).unwrap();
    assert_eq!(projects.len(), 1);
    assert_eq!((projects[0].key.as_str(), projects[0].turns, projects[0].unmeasured_turns), ("demo", 4, 2));
    let hours = store.usage_summary(None, methods::UsageGroup::Hour).unwrap();
    assert_eq!(hours.iter().map(|row| row.key.as_str()).collect::<Vec<_>>(), ["09", "21"]);
}

#[test]
fn unreadable_turns_are_counted_apart_and_never_credited_to_another_agent() {
    let store = Store::open_in_memory().unwrap();
    let thread = fixture(&store);
    let at = chrono::NaiveDate::from_ymd_opt(2026, 12, 12).unwrap().and_hms_opt(9, 30, 0).unwrap().and_utc();
    store
        .usage_insert(&crate::TurnUsageRow {
            turn_id: Uuid::now_v7(),
            thread_id: thread.id,
            provider: ProviderKind::ClaudeCode,
            model: None,
            usage: Usage { input_tokens: 10, output_tokens: 5, ..Usage::default() },
            cost_usd: Some(0.1),
            duration_ms: 1,
            at,
            partial: false,
        })
        .unwrap();
    // Rows this build cannot read: a newer version's agent kind, a damaged
    // timestamp, and a malformed thread id. Each carries tokens that must
    // not land under Claude Code or anywhere else.
    let raw = |turn_id: String, thread_id: String, kind: &str, at: &str| {
        store
            .with(|c| {
                Ok(c.execute(
                    "INSERT INTO turn_usage(turn_id, thread_id, provider_kind, input_tokens, output_tokens, \
                     cache_read_tokens, cache_write_tokens, cost_usd, duration_ms, at) \
                     VALUES (?1, ?2, ?3, 1000, 1000, 0, 0, 9.0, 1, ?4)",
                    rusqlite::params![turn_id, thread_id, kind, at],
                )?)
            })
            .unwrap();
    };
    raw(Uuid::now_v7().to_string(), thread.id.to_string(), "a-future-agent", &at.to_rfc3339());
    raw(Uuid::now_v7().to_string(), thread.id.to_string(), "codex", "not-a-timestamp");
    raw(Uuid::now_v7().to_string(), "not-an-id".into(), "codex", &at.to_rfc3339());

    let (detail, unreadable) = store.usage_detail_counted(None).unwrap();
    assert_eq!(unreadable, 3);
    assert_eq!(detail.len(), 1);
    assert_eq!(detail[0].provider, ProviderKind::ClaudeCode);
    assert_eq!((detail[0].turns, detail[0].usage.input_tokens), (1, 10));

    let rows = store.usage_summary(None, methods::UsageGroup::Provider).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!((rows[0].key.as_str(), rows[0].turns, rows[0].usage.input_tokens), ("claude-code", 1, 10));
}

#[test]
fn late_usage_adds_onto_the_settled_turn_row_and_keeps_the_partial_marker() {
    let store = Store::open_in_memory().unwrap();
    let thread = fixture(&store);
    let turn_id = Uuid::now_v7();
    let row = |usage: Usage, partial: bool| crate::TurnUsageRow {
        turn_id,
        thread_id: thread.id,
        provider: ProviderKind::ClaudeCode,
        model: None,
        usage,
        cost_usd: Some(0.1),
        duration_ms: 5,
        at: chrono::Utc::now(),
        partial,
    };
    // The settled turn, then a late subagent report for that same turn.
    store.usage_add(&row(Usage { input_tokens: 100, output_tokens: 50, ..Usage::default() }, false)).unwrap();
    store
        .usage_add(&row(
            Usage {
                input_tokens: 900,
                output_tokens: 400,
                other_input_tokens: 900,
                other_output_tokens: 400,
                reasoning_tokens: 30,
                ..Usage::default()
            },
            true,
        ))
        .unwrap();
    let rows = store.usage_summary(None, methods::UsageGroup::Provider).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!((rows[0].turns, rows[0].partial_turns), (1, 1));
    assert_eq!((rows[0].usage.input_tokens, rows[0].usage.other_input_tokens), (1000, 900));
    assert_eq!((rows[0].usage.output_tokens, rows[0].usage.reasoning_tokens), (450, 30));
}
