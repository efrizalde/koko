// Edit-from-here rewinds (conversation-only vs file restore) and regenerate
// (issue #252). Included into `orchestrator::tests`; uses the scripted Claude
// driver and the git fixture from `session_clear_tests.rs`.

async fn settled_turn_without_checkpoint(fixture: &Fixture, thread: &Thread, message: UserMessage) -> TurnId {
    let (turn, _) = fixture.orchestrator.send(thread.id, message).await.unwrap();
    settled(fixture, thread).await;
    turn
}

fn reverted_events(fixture: &Fixture, thread: &Thread) -> Vec<(bool, RewindConversation)> {
    fixture
        .store
        .events_for_thread(thread.id)
        .unwrap()
        .into_iter()
        .filter_map(|event| match event.payload {
            EventPayload::WorkspaceReverted { files_restored, conversation, .. } => Some((files_restored, conversation)),
            _ => None,
        })
        .collect()
}

#[tokio::test]
async fn conversation_only_rewind_keeps_files_and_returns_the_message() {
    let (fixture, _launches) = scripted_claude(None, false);
    git_fixture(&fixture);
    let thread = fixture.thread(ThreadStatus::Idle);
    let _t1 = settled_turn(&fixture, &thread, "first prompt").await;
    std::fs::write(fixture.root.join("a.txt"), "one\n").unwrap();
    let t2 = settled_turn(&fixture, &thread, "second prompt").await;
    std::fs::write(fixture.root.join("a.txt"), "two\n").unwrap();
    std::fs::write(fixture.root.join("b.txt"), "new\n").unwrap();

    let result = fixture.orchestrator.revert(thread.id, t2, false).await.unwrap();
    assert!(!result.files_restored);
    assert_eq!(result.commit, "");
    assert_eq!(result.message.unwrap().plain_text(), "second prompt", "the message comes back for editing");
    assert_eq!(std::fs::read_to_string(fixture.root.join("a.txt")).unwrap(), "two\n", "files stay byte-identical");
    assert!(fixture.root.join("b.txt").exists());
    assert_eq!(reverted_events(&fixture, &thread), [(false, result.conversation)]);
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::Idle);
}

#[tokio::test]
async fn file_restore_rewind_restores_the_tree() {
    let (fixture, _launches) = scripted_claude(None, false);
    git_fixture(&fixture);
    let thread = fixture.thread(ThreadStatus::Idle);
    let _t1 = settled_turn(&fixture, &thread, "first prompt").await;
    std::fs::write(fixture.root.join("a.txt"), "one\n").unwrap();
    let t2 = settled_turn(&fixture, &thread, "second prompt").await;
    std::fs::write(fixture.root.join("a.txt"), "two\n").unwrap();
    std::fs::write(fixture.root.join("b.txt"), "new\n").unwrap();

    let result = fixture.orchestrator.revert(thread.id, t2, true).await.unwrap();
    assert!(result.files_restored);
    assert!(!result.commit.is_empty());
    assert_eq!(std::fs::read_to_string(fixture.root.join("a.txt")).unwrap(), "one\n", "the tree returns to the pre-message checkpoint");
    assert!(!fixture.root.join("b.txt").exists(), "later edits are restored away too");
    assert_eq!(reverted_events(&fixture, &thread), [(true, result.conversation)]);
}

#[tokio::test]
async fn rewind_refuses_while_the_thread_is_running() {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Idle);
    let (live, _) = fixture.park(&thread, Instant::now()).await;
    let (turn_id, _) = fixture.orchestrator.send(thread.id, UserMessage::text("working")).await.unwrap();
    live.turn_ready.notified().await;
    let error = fixture.orchestrator.revert(thread.id, turn_id, false).await.unwrap_err().to_string();
    assert!(error.contains("busy"), "{error}");
    fixture.orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Completed)).await.unwrap();
}

#[tokio::test]
async fn file_restore_refuses_while_another_thread_shares_the_folder() {
    let (fixture, _launches) = scripted_claude(None, false);
    git_fixture(&fixture);
    let thread = fixture.thread(ThreadStatus::Idle);
    let t1 = settled_turn(&fixture, &thread, "first prompt").await;
    // A second thread working in the same folder (no worktree of its own).
    let _other = fixture.thread(ThreadStatus::Running);

    let error = fixture.orchestrator.revert(thread.id, t1, true).await.unwrap_err().to_string();
    assert!(error.contains("Another thread is using this folder"), "{error}");
    // The conversation-only rewind is still available.
    let result = fixture.orchestrator.revert(thread.id, t1, false).await.unwrap();
    assert!(!result.files_restored);
}

#[tokio::test]
async fn conversation_only_rewind_works_without_a_checkpoint() {
    let (fixture, _launches) = scripted_claude(None, false);
    // No git fixture: turns take no checkpoints.
    let thread = fixture.thread(ThreadStatus::Idle);
    let _t1 = settled_turn_without_checkpoint(&fixture, &thread, UserMessage::text("first prompt")).await;
    let t2 = settled_turn_without_checkpoint(&fixture, &thread, UserMessage::text("second prompt")).await;
    assert!(fixture.store.checkpoint_get(thread.id, t2).unwrap().is_none());
    // Let the turn-end snapshot task finish (it finds no git repo and records
    // nothing) so the rewind is not refused for a checkpoint in flight.
    drop(fixture.orchestrator.checkpoint_lock(thread.id).lock_owned().await);

    let error = fixture.orchestrator.revert(thread.id, t2, true).await.unwrap_err().to_string();
    assert!(error.contains("no checkpoint"), "{error}");

    let result = fixture.orchestrator.revert(thread.id, t2, false).await.unwrap();
    assert_eq!(result.conversation, RewindConversation::FreshSession, "no anchors to fork from: fresh session, labeled");
    assert_eq!(result.message.unwrap().plain_text(), "second prompt");
    assert!(
        fixture.store.meta_get(&format!("handoff:{}", thread.id)).unwrap().is_some_and(|v| !v.is_empty()),
        "the fresh session carries the kept history"
    );
}

#[tokio::test]
async fn a_fork_capable_rewind_is_labeled_forked() {
    let (fixture, _launches) = scripted_claude(None, false);
    git_fixture(&fixture);
    let thread = fixture.thread(ThreadStatus::Idle);
    let t1 = settled_turn(&fixture, &thread, "first prompt").await;
    let t2 = settled_turn(&fixture, &thread, "second prompt").await;
    // The anchors a real driver records at each turn's end.
    let mut first = fixture.store.checkpoint_get(thread.id, t1).unwrap().unwrap();
    first.provider_turn_end = Some("end-1".into());
    fixture.store.checkpoint_upsert(&first).unwrap();
    let mut second = fixture.store.checkpoint_get(thread.id, t2).unwrap().unwrap();
    second.provider_turn_id = Some("turn-2".into());
    fixture.store.checkpoint_upsert(&second).unwrap();
    let mut bound = fixture.store.thread_get(thread.id).unwrap().unwrap();
    bound.provider_session_id = Some("session-a".into());
    fixture.store.thread_upsert(&bound).unwrap();

    let result = fixture.orchestrator.revert(thread.id, t2, false).await.unwrap();
    assert_eq!(result.conversation, RewindConversation::Forked);
    let pending = fixture.orchestrator.inner.pending_rewinds.lock().await;
    let point = pending.get(&thread.id).expect("the next session forks at the rewind point");
    assert_eq!(point.drop_from.turn_id.as_deref(), Some("turn-2"));
    assert_eq!(point.keep_through.as_ref().unwrap().previous_end.as_deref(), Some("end-1"));
}

#[tokio::test]
async fn regenerate_resends_the_latest_turn_and_restarts_a_dead_session() {
    let (fixture, _launches) = scripted_claude(None, false);
    let thread = fixture.thread(ThreadStatus::Idle);
    let message = UserMessage {
        parts: vec![
            ContentPart::Text { text: "look at ".into() },
            ContentPart::FileMention { path: "src/lib.rs".into() },
            ContentPart::Text { text: " again".into() },
        ],
    };
    let _t1 = settled_turn_without_checkpoint(&fixture, &thread, message.clone()).await;
    // The session process is gone (closed, crashed, or released).
    fixture.orchestrator.inner.sessions.lock().await.remove(&thread.id);

    let result = fixture.orchestrator.regenerate(thread.id).await.unwrap();
    assert!(result.session_restarted);
    // A second click while the regeneration runs sends nothing new.
    let again = fixture.orchestrator.regenerate(thread.id).await.unwrap();
    assert_eq!(again.turn_id, result.turn_id);
    settled(&fixture, &thread).await;

    let events = fixture.store.events_for_thread(thread.id).unwrap();
    let starts: Vec<_> = events
        .iter()
        .filter_map(|event| match &event.payload {
            EventPayload::TurnStarted { message, .. } => Some((event.seq, event.turn_id, message.clone())),
            _ => None,
        })
        .collect();
    assert_eq!(starts.len(), 2, "exactly one regenerated turn");
    assert_eq!(
        serde_json::to_value(&starts[1].2).unwrap(),
        serde_json::to_value(&message).unwrap(),
        "the original parts are re-sent exactly, chips intact"
    );
    let notice = events
        .iter()
        .find(|event| matches!(&event.payload, EventPayload::ProviderNotice { text, .. } if text.contains("restarted the session")))
        .expect("the restart is surfaced");
    assert!(notice.seq < starts[1].0, "the restart notice precedes the new turn");
}

#[tokio::test]
async fn regenerate_refuses_while_running_and_without_a_message() {
    let fixture = Fixture::new();
    let empty = fixture.thread(ThreadStatus::Idle);
    let error = fixture.orchestrator.regenerate(empty.id).await.unwrap_err().to_string();
    assert!(error.contains("no message to regenerate"), "{error}");

    let thread = fixture.thread(ThreadStatus::Idle);
    let (live, _) = fixture.park(&thread, Instant::now()).await;
    fixture.orchestrator.send(thread.id, UserMessage::text("working")).await.unwrap();
    live.turn_ready.notified().await;
    let error = fixture.orchestrator.regenerate(thread.id).await.unwrap_err().to_string();
    assert!(error.contains("still working"), "{error}");
    fixture.orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Completed)).await.unwrap();
}
