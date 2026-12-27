// Included into the parent fixture module: archiving with finished children (#457).

fn cascade_child(fixture: &Fixture, parent: ThreadId, status: DelegationStatus) -> Thread {
    let mut child = fixture.thread(ThreadStatus::Idle);
    child.parent_thread_id = Some(parent);
    child.delegation = Some(DelegationInfo {
        task_id: Uuid::now_v7(),
        operation_id: Uuid::now_v7(),
        parent_thread_id: parent,
        depth: 1,
        role: DelegationRole::General,
        workspace: DelegationWorkspace::Shared,
        default_override: None,
        owns: Vec::new(),
        status,
        result: None,
        error: None,
        files_touched: Vec::new(),
        conflicts: Vec::new(),
        base_commit: None,
        branch: None,
        head_commit: None,
        diffstat: None,
        worktree_state: None,
        started_at: chrono::Utc::now(),
        completed_at: (status != DelegationStatus::Running).then(chrono::Utc::now),
        parent_notified: true,
        terminal_reason: None,
    });
    fixture.store.thread_upsert(&child).unwrap();
    child
}

fn cascade_side_chat(fixture: &Fixture, parent: ThreadId, side_chat: bool, status: ThreadStatus) -> Thread {
    let mut child = fixture.thread(status);
    child.forked_from = Some(ForkLineage {
        thread_id: parent,
        turn_id: Uuid::now_v7(),
        title: "parent".into(),
        conversation: ForkConversation::Reconstructed,
        environment: ForkEnvironment::Local,
        side_chat: Some(side_chat),
    });
    fixture.store.thread_upsert(&child).unwrap();
    child
}

fn cascade_status(fixture: &Fixture, id: ThreadId) -> ThreadStatus {
    fixture.store.thread_get(id).unwrap().unwrap().status
}

#[tokio::test]
async fn archiving_a_parent_archives_finished_children_and_restore_returns_exactly_that_set() {
    let fixture = Fixture::new();
    let o = &fixture.orchestrator;
    let parent = fixture.thread(ThreadStatus::Idle);
    fixture.store.thread_upsert(&parent).unwrap();
    let finished = cascade_child(&fixture, parent.id, DelegationStatus::Completed);
    let grandchild = cascade_child(&fixture, finished.id, DelegationStatus::Failed);
    let separate = cascade_child(&fixture, parent.id, DelegationStatus::Completed);
    // Archived on its own before the parent: not part of the batch.
    o.archive_thread(separate.id).await.unwrap();

    let archived = o.archive_thread(parent.id).await.unwrap();
    assert_eq!(archived.len(), 2, "the finished child and its finished child go with the parent");
    assert!(archived.contains(&finished.id) && archived.contains(&grandchild.id));
    for id in [parent.id, finished.id, grandchild.id, separate.id] {
        assert_eq!(cascade_status(&fixture, id), ThreadStatus::Archived);
    }
    assert_eq!(fixture.store.thread_get(finished.id).unwrap().unwrap().archived_with, Some(parent.id));
    assert_eq!(fixture.store.thread_get(separate.id).unwrap().unwrap().archived_with, None);
    // Counts include the cascaded children, not the separately archived one.
    assert_eq!(fixture.store.archived_thread_counts(Some(fixture.project.id)).unwrap(), vec![(fixture.project.id, 3)]);

    // A bulk archive naming the child again does not error or lose the marker.
    assert!(o.archive_thread(finished.id).await.unwrap().is_empty());
    assert_eq!(fixture.store.thread_get(finished.id).unwrap().unwrap().archived_with, Some(parent.id));

    o.unarchive_thread(parent.id).unwrap();
    for id in [parent.id, finished.id, grandchild.id] {
        assert_eq!(cascade_status(&fixture, id), ThreadStatus::Idle, "exactly the batch comes back");
    }
    assert_eq!(cascade_status(&fixture, separate.id), ThreadStatus::Archived, "archived separately stays archived");
    assert_eq!(fixture.store.thread_get(finished.id).unwrap().unwrap().archived_with, None);
}

#[tokio::test]
async fn pinned_snoozed_running_waiting_and_other_project_children_stay_active() {
    let fixture = Fixture::new();
    let o = &fixture.orchestrator;
    let parent = fixture.thread(ThreadStatus::Idle);
    fixture.store.thread_upsert(&parent).unwrap();

    let mut pinned = cascade_child(&fixture, parent.id, DelegationStatus::Completed);
    pinned.pinned = true;
    fixture.store.thread_upsert(&pinned).unwrap();
    let pinned_grandchild = cascade_child(&fixture, pinned.id, DelegationStatus::Completed);

    // Snoozed children stay, subtree included, timed or indefinite; a snooze
    // whose deadline already passed does not hold its child back.
    let snoozed = cascade_child(&fixture, parent.id, DelegationStatus::Completed);
    fixture.store.thread_set_snooze(snoozed.id, Some(chrono::Utc::now() + chrono::Duration::hours(2)), false).unwrap();
    let snoozed_grandchild = cascade_child(&fixture, snoozed.id, DelegationStatus::Completed);
    let snoozed_forever = cascade_child(&fixture, parent.id, DelegationStatus::Completed);
    fixture.store.thread_set_snooze(snoozed_forever.id, None, true).unwrap();
    let snooze_expired = cascade_child(&fixture, parent.id, DelegationStatus::Completed);
    fixture.store.thread_set_snooze(snooze_expired.id, Some(chrono::Utc::now() - chrono::Duration::hours(1)), false).unwrap();

    let running = cascade_child(&fixture, parent.id, DelegationStatus::Running);
    let mut awaiting = cascade_child(&fixture, parent.id, DelegationStatus::Completed);
    awaiting.status = ThreadStatus::AwaitingApproval;
    fixture.store.thread_upsert(&awaiting).unwrap();

    let mut other_project = cascade_child(&fixture, parent.id, DelegationStatus::Completed);
    let other_project_original = other_project.id;
    let mut elsewhere = fixture.project.clone();
    elsewhere.id = Uuid::now_v7();
    elsewhere.name = "elsewhere".into();
    elsewhere.path = format!("{}/elsewhere", fixture.project.path);
    fixture.store.project_insert(&elsewhere).unwrap();
    other_project.project_id = elsewhere.id;
    // A new row, so the project change lands (an upsert keeps project_id);
    // a fresh delegation identity too, or the task index rejects the copy.
    other_project.id = Uuid::now_v7();
    if let Some(delegation) = other_project.delegation.as_mut() {
        delegation.task_id = Uuid::now_v7();
        delegation.operation_id = Uuid::now_v7();
    }
    fixture.store.thread_upsert(&other_project).unwrap();
    // Drop the same-project original cascade_child inserted; only the
    // other-project copy should exist.
    fixture.store.thread_delete(other_project_original).unwrap();
    let queued = cascade_child(&fixture, parent.id, DelegationStatus::Completed);
    o.enqueue(methods::QueuedMessage { id: Uuid::now_v7(), thread_id: queued.id, message: UserMessage::text("later"), paused: false }).unwrap();

    let waiting_limit = cascade_child(&fixture, parent.id, DelegationStatus::Completed);
    let wait = serde_json::json!({
        "until": (chrono::Utc::now() + chrono::Duration::hours(1)).to_rfc3339(),
        "account": { "kind": "claude-code", "instance": "default" },
        "message_id": Uuid::now_v7(),
    });
    fixture.store.meta_set(&format!("account_wait:{}", waiting_limit.id), &wait.to_string()).unwrap();

    let asking = cascade_child(&fixture, parent.id, DelegationStatus::Completed);
    fixture
        .store
        .approval_insert(&ApprovalRequest {
            id: Uuid::now_v7(),
            thread_id: asking.id,
            turn_id: Uuid::now_v7(),
            tool_call_id: None,
            tool_name: "AskUserQuestion".into(),
            input: serde_json::json!({}),
            summary: "a question".into(),
            suggestions: Vec::new(),
            created_at: chrono::Utc::now(),
            questions: Vec::new(),
        })
        .unwrap();

    let finished = cascade_child(&fixture, parent.id, DelegationStatus::Cancelled);

    // The preview a confirmation counts from names the same set.
    let preview = o.archive_preview(parent.id).unwrap();
    assert_eq!(preview.len(), 2, "the finished child and the expired-snooze child");
    assert!(preview.contains(&finished.id) && preview.contains(&snooze_expired.id));

    let archived = o.archive_thread(parent.id).await.unwrap();
    assert_eq!(archived.len(), 2, "only the finished children go");
    assert!(archived.contains(&finished.id) && archived.contains(&snooze_expired.id));
    for (id, why) in [
        (pinned.id, "pinned"),
        (pinned_grandchild.id, "a pinned child's subtree"),
        (snoozed.id, "snoozed"),
        (snoozed_grandchild.id, "a snoozed child's subtree"),
        (snoozed_forever.id, "snoozed indefinitely"),
        (running.id, "running or never started"),
        (awaiting.id, "awaiting approval"),
        (other_project.id, "another project"),
        (queued.id, "queued"),
        (waiting_limit.id, "waiting on a usage limit"),
        (asking.id, "waiting on user input"),
    ] {
        assert_ne!(cascade_status(&fixture, id), ThreadStatus::Archived, "{why} stays active");
    }
    assert_eq!(cascade_status(&fixture, parent.id), ThreadStatus::Archived);
}

fn asking_card(fixture: &Fixture, thread_id: ThreadId) -> ApprovalId {
    let card = ApprovalRequest {
        id: Uuid::now_v7(),
        thread_id,
        turn_id: Uuid::now_v7(),
        tool_call_id: None,
        tool_name: "AskUserQuestion".into(),
        input: serde_json::json!({}),
        summary: "a question".into(),
        suggestions: Vec::new(),
        created_at: chrono::Utc::now(),
        questions: Vec::new(),
    };
    fixture.store.approval_insert(&card).unwrap();
    card.id
}

#[tokio::test]
async fn archiving_releases_a_waiting_request_and_stopping_without_a_session_does_too() {
    let fixture = Fixture::new();
    let o = &fixture.orchestrator;

    // Archived with a question still waiting and no live session: the card
    // is released, announced, and no longer counts as needing attention.
    let archived = fixture.thread(ThreadStatus::AwaitingApproval);
    fixture.store.thread_upsert(&archived).unwrap();
    let card = asking_card(&fixture, archived.id);
    o.archive_thread(archived.id).await.unwrap();
    assert_eq!(cascade_status(&fixture, archived.id), ThreadStatus::Archived);
    assert!(fixture.store.approvals_pending(Some(archived.id)).unwrap().is_empty(), "the archived thread waits on nothing");
    assert!(fixture.store.approval_get(card).unwrap().unwrap().1, "the card is recorded resolved");
    assert!(
        fixture.store.events_for_thread(archived.id).unwrap().iter().any(|event| matches!(
            &event.payload,
            EventPayload::ApprovalResolved { approval_id, .. } if *approval_id == card
        )),
        "watchers are told the request was released"
    );

    // Stopped after its session already closed or was killed: Stop releases
    // the orphaned request instead of failing and leaving it waiting.
    let stopped = fixture.thread(ThreadStatus::AwaitingApproval);
    fixture.store.thread_upsert(&stopped).unwrap();
    let card = asking_card(&fixture, stopped.id);
    o.stop_thread(stopped.id, "test").await.unwrap();
    assert!(fixture.store.approvals_pending(Some(stopped.id)).unwrap().is_empty(), "the stopped thread waits on nothing");
    assert!(fixture.store.approval_get(card).unwrap().unwrap().1, "the card is recorded resolved");
    assert_eq!(cascade_status(&fixture, stopped.id), ThreadStatus::Idle, "the thread rests idle, not awaiting approval");
}

fn cascade_append(fixture: &Fixture, thread_id: ThreadId, payload: EventPayload) -> EventSeq {
    fixture.store.event_append(thread_id, None, payload).unwrap().seq
}

fn cascade_turn_started() -> EventPayload {
    EventPayload::TurnStarted {
        message_id: Uuid::now_v7(),
        message: UserMessage::text("hello"),
        interaction_mode: InteractionMode::default(),
    }
}

fn cascade_turn_completed(quiet: bool) -> EventPayload {
    EventPayload::TurnCompleted {
        stop_reason: StopReason::Completed,
        usage: Usage::default(),
        cost_usd: None,
        duration_ms: 0,
        terminal_message_id: None,
        quiet,
    }
}

#[tokio::test]
async fn archiving_from_a_stale_row_refuses_an_unseen_reply_and_archives_once_seen() {
    let fixture = Fixture::new();
    let o = &fixture.orchestrator;
    let parent = fixture.thread(ThreadStatus::Idle);
    fixture.store.thread_upsert(&parent).unwrap();
    let child = cascade_child(&fixture, parent.id, DelegationStatus::Completed);
    // The phone drew its list here; the reply lands on the machine after.
    let seen = fixture.store.thread_head_seq(parent.id).unwrap();
    cascade_append(&fixture, parent.id, cascade_turn_started());
    cascade_append(
        &fixture,
        parent.id,
        EventPayload::AssistantMessageCompleted {
            message_id: Uuid::now_v7(),
            origin: EventOrigin::Root,
            text: "the unseen reply".into(),
            thinking: None,
        },
    );
    cascade_append(&fixture, parent.id, cascade_turn_completed(false));

    let error = o.archive_thread_seen(parent.id, Some(seen)).await.unwrap_err();
    assert!(error.downcast_ref::<crate::orchestrator::ArchiveNewActivity>().is_some(), "{error:#}");
    assert_eq!(cascade_status(&fixture, parent.id), ThreadStatus::Idle, "the thread stays visible");
    assert_eq!(cascade_status(&fixture, child.id), ThreadStatus::Idle, "its children stay too");

    // After viewing the reply the row names the current sequence and the
    // archive, children included, behaves exactly as before.
    let current = fixture.store.thread_head_seq(parent.id).unwrap();
    let archived = o.archive_thread_seen(parent.id, Some(current)).await.unwrap();
    assert_eq!(archived, vec![child.id]);
    assert_eq!(cascade_status(&fixture, parent.id), ThreadStatus::Archived);
    assert_eq!(cascade_status(&fixture, child.id), ThreadStatus::Archived);

    // A bulk archive naming it again with the stale row does not error.
    assert!(o.archive_thread_seen(parent.id, Some(seen)).await.unwrap().is_empty());
}

#[tokio::test]
async fn metadata_and_streaming_progress_do_not_refuse_a_stale_archive() {
    let fixture = Fixture::new();
    let o = &fixture.orchestrator;

    // Pin, rename and tags after the row was drawn are not new activity.
    let mut pinned = fixture.thread(ThreadStatus::Idle);
    pinned.pinned = true;
    fixture.store.thread_upsert(&pinned).unwrap();
    let seen = fixture.store.thread_head_seq(pinned.id).unwrap();
    let mut renamed = pinned.clone();
    renamed.title = "Renamed elsewhere".into();
    renamed.tags = vec!["urgent".into()];
    cascade_append(&fixture, pinned.id, EventPayload::ThreadUpdated { thread: renamed });
    o.archive_thread_seen(pinned.id, Some(seen)).await.unwrap();
    assert_eq!(cascade_status(&fixture, pinned.id), ThreadStatus::Archived);

    // A snoozed thread whose activity matches archives as before.
    let snoozed = fixture.thread(ThreadStatus::Idle);
    fixture.store.thread_upsert(&snoozed).unwrap();
    fixture.store.thread_set_snooze(snoozed.id, None, true).unwrap();
    let seen = fixture.store.thread_head_seq(snoozed.id).unwrap();
    o.archive_thread_seen(snoozed.id, Some(seen)).await.unwrap();
    assert_eq!(cascade_status(&fixture, snoozed.id), ThreadStatus::Archived);

    // The row showed this turn working; its streaming progress since is not
    // a reason to refuse archiving it on purpose.
    let working = fixture.thread(ThreadStatus::Running);
    fixture.store.thread_upsert(&working).unwrap();
    cascade_append(&fixture, working.id, cascade_turn_started());
    let seen = fixture.store.thread_head_seq(working.id).unwrap();
    cascade_append(
        &fixture,
        working.id,
        EventPayload::AssistantTextDelta { message_id: Uuid::now_v7(), origin: EventOrigin::Root, delta: "still working".into() },
    );
    o.archive_thread_seen(working.id, Some(seen)).await.unwrap();
    assert_eq!(cascade_status(&fixture, working.id), ThreadStatus::Archived);

    // A quiet scheduled check completing after the row was drawn left no
    // reply to bury, so it does not refuse either.
    let quiet = fixture.thread(ThreadStatus::Idle);
    fixture.store.thread_upsert(&quiet).unwrap();
    cascade_append(&fixture, quiet.id, cascade_turn_started());
    let seen = fixture.store.thread_head_seq(quiet.id).unwrap();
    cascade_append(&fixture, quiet.id, cascade_turn_completed(true));
    o.archive_thread_seen(quiet.id, Some(seen)).await.unwrap();
    assert_eq!(cascade_status(&fixture, quiet.id), ThreadStatus::Archived);
}

#[tokio::test]
async fn a_turn_finishing_or_waiting_after_the_row_was_drawn_refuses_the_archive() {
    let fixture = Fixture::new();
    let o = &fixture.orchestrator;

    // The row showed the turn working, then it finished unseen: the reply
    // that landed is exactly what the guard keeps visible.
    let finished = fixture.thread(ThreadStatus::Running);
    fixture.store.thread_upsert(&finished).unwrap();
    cascade_append(&fixture, finished.id, cascade_turn_started());
    let seen = fixture.store.thread_head_seq(finished.id).unwrap();
    cascade_append(&fixture, finished.id, cascade_turn_completed(false));
    let error = o.archive_thread_seen(finished.id, Some(seen)).await.unwrap_err();
    assert!(error.downcast_ref::<crate::orchestrator::ArchiveNewActivity>().is_some(), "{error:#}");
    assert_eq!(cascade_status(&fixture, finished.id), ThreadStatus::Running);

    // No seen sequence (an older client, the CLI) archives as it always has.
    o.archive_thread_seen(finished.id, None).await.unwrap();
    assert_eq!(cascade_status(&fixture, finished.id), ThreadStatus::Archived);

    // A request that starts waiting on the person after the row was drawn
    // refuses too: archiving would bury the question.
    let waiting = fixture.thread(ThreadStatus::Idle);
    fixture.store.thread_upsert(&waiting).unwrap();
    let seen = fixture.store.thread_head_seq(waiting.id).unwrap();
    cascade_append(
        &fixture,
        waiting.id,
        EventPayload::ApprovalRequested {
            approval: ApprovalRequest {
                id: Uuid::now_v7(),
                thread_id: waiting.id,
                turn_id: Uuid::now_v7(),
                tool_call_id: None,
                tool_name: "AskUserQuestion".into(),
                input: serde_json::json!({}),
                summary: "a question".into(),
                suggestions: Vec::new(),
                created_at: chrono::Utc::now(),
                questions: Vec::new(),
            },
        },
    );
    let error = o.archive_thread_seen(waiting.id, Some(seen)).await.unwrap_err();
    assert!(error.downcast_ref::<crate::orchestrator::ArchiveNewActivity>().is_some(), "{error:#}");
    assert_eq!(cascade_status(&fixture, waiting.id), ThreadStatus::Idle);
}

#[tokio::test]
async fn archiving_a_parent_cascades_to_finished_side_chats_only() {
    let fixture = Fixture::new();
    let o = &fixture.orchestrator;
    let parent = fixture.thread(ThreadStatus::Idle);
    fixture.store.thread_upsert(&parent).unwrap();
    let finished = cascade_side_chat(&fixture, parent.id, true, ThreadStatus::Idle);
    let running = cascade_side_chat(&fixture, parent.id, true, ThreadStatus::Running);
    // Promoted (marker cleared) and ordinary forks are normal threads.
    let promoted = cascade_side_chat(&fixture, parent.id, false, ThreadStatus::Idle);
    // A finished delegated child of the side chat goes with it.
    let nested = cascade_child(&fixture, finished.id, DelegationStatus::Completed);
    // Archived on its own before the parent: not part of the batch.
    let separate = cascade_side_chat(&fixture, parent.id, true, ThreadStatus::Idle);
    o.archive_thread(separate.id).await.unwrap();

    let preview = o.archive_preview(parent.id).unwrap();
    assert_eq!(preview.len(), 2, "the finished side chat and its finished child");
    assert!(preview.contains(&finished.id) && preview.contains(&nested.id));

    let archived = o.archive_thread(parent.id).await.unwrap();
    assert_eq!(archived.len(), 2);
    for id in [parent.id, finished.id, nested.id, separate.id] {
        assert_eq!(cascade_status(&fixture, id), ThreadStatus::Archived);
    }
    assert_eq!(fixture.store.thread_get(finished.id).unwrap().unwrap().archived_with, Some(parent.id));
    assert_eq!(fixture.store.thread_get(separate.id).unwrap().unwrap().archived_with, None);
    for (id, why) in [(running.id, "a running side chat"), (promoted.id, "a promoted side chat")] {
        assert_ne!(cascade_status(&fixture, id), ThreadStatus::Archived, "{why} stays active");
    }

    o.unarchive_thread(parent.id).unwrap();
    for id in [parent.id, finished.id, nested.id] {
        assert_eq!(cascade_status(&fixture, id), ThreadStatus::Idle, "exactly the batch comes back");
    }
    assert_eq!(cascade_status(&fixture, separate.id), ThreadStatus::Archived, "archived separately stays archived");
}
