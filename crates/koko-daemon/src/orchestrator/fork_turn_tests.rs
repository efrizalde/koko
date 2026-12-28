// Fork from a settled turn (`threads.fork`, issue #277). Included into
// `orchestrator::tests`; uses the scripted Claude driver and the git
// fixture from `session_clear_tests.rs`.

fn fork_params(thread_id: ThreadId, turn_id: Option<TurnId>, environment: ForkEnvironment) -> ThreadsForkParams {
    ThreadsForkParams { thread_id, turn_id, environment, side_chat: None, title: None, permission_mode: None, operation_id: None }
}

fn user_texts(fixture: &Fixture, thread_id: ThreadId) -> Vec<String> {
    fixture
        .store
        .events_for_thread(thread_id)
        .unwrap()
        .into_iter()
        .filter_map(|event| match event.payload {
            EventPayload::TurnStarted { message, .. } => Some(message.plain_text()),
            _ => None,
        })
        .collect()
}

fn forked_events(fixture: &Fixture, thread_id: ThreadId) -> Vec<(ThreadId, TurnId, ForkConversation)> {
    fixture
        .store
        .events_for_thread(thread_id)
        .unwrap()
        .into_iter()
        .filter_map(|event| match event.payload {
            EventPayload::ThreadForked { source_thread_id, source_turn_id, conversation, .. } => {
                Some((source_thread_id, source_turn_id, conversation))
            }
            _ => None,
        })
        .collect()
}

#[tokio::test]
async fn fork_at_a_middle_turn_copies_exactly_through_it() {
    let (fixture, _launches) = scripted_claude(None, false);
    git_fixture(&fixture);
    let thread = fixture.thread(ThreadStatus::Idle);
    let t1 = settled_turn(&fixture, &thread, "first prompt").await;
    let t2 = settled_turn(&fixture, &thread, "second prompt").await;
    let _t3 = settled_turn(&fixture, &thread, "third prompt").await;
    let source_events_before = fixture.store.events_for_thread(thread.id).unwrap().len();
    let source_session_before = fixture.store.thread_get(thread.id).unwrap().unwrap().provider_session_id;
    let source_checkpoint = fixture.store.checkpoint_get(thread.id, t2).unwrap().unwrap();
    fixture.store.thread_set_tags(thread.id, &["urgent".into(), "experiment".into()]).unwrap();

    let result = fixture.orchestrator.fork_thread(fork_params(thread.id, Some(t2), ForkEnvironment::Local)).await.unwrap();
    let fork = result.thread;

    assert_eq!(user_texts(&fixture, fork.id), ["first prompt", "second prompt"], "later turns never enter the fork");
    assert_eq!(forked_events(&fixture, fork.id), [(thread.id, t2, result.conversation)], "one boundary marker, naming the source");
    let lineage = fork.forked_from.clone().expect("lineage recorded");
    assert_eq!((lineage.thread_id, lineage.turn_id), (thread.id, t2));
    assert_eq!(lineage.environment, ForkEnvironment::Local);
    assert!(fork.title.ends_with("(fork)"), "{}", fork.title);
    assert_eq!(fork.cwd, thread.cwd, "a local fork stays in the source's folder");
    assert_eq!(fork.provider, thread.provider);
    assert_eq!(fork.permission_mode, thread.permission_mode);
    assert_eq!(fork.tags, ["urgent", "experiment"], "the fork starts with a copy of the source's tags");
    assert_eq!(fixture.store.thread_get(fork.id).unwrap().unwrap().tags, ["urgent", "experiment"], "stored, not only in the result");
    fixture.store.thread_set_tags(fork.id, &["waiting".into()]).unwrap();
    assert_eq!(
        fixture.store.thread_get(thread.id).unwrap().unwrap().tags,
        ["urgent", "experiment"],
        "editing the fork's tags leaves the source's alone"
    );

    // The source is untouched: same log, same checkpoints, same session.
    assert_eq!(fixture.store.events_for_thread(thread.id).unwrap().len(), source_events_before);
    let after = fixture.store.thread_get(thread.id).unwrap().unwrap();
    assert_eq!(after.provider_session_id, source_session_before);
    assert!(after.forked_from.is_none());

    // Checkpoints came along under the fork's own thread id, so the same
    // turn id now has one checkpoint per thread.
    let fork_checkpoint = fixture.store.checkpoint_get(fork.id, t2).unwrap().expect("the boundary checkpoint copied");
    assert_eq!(fork_checkpoint.thread_id, fork.id);
    assert_eq!(fork_checkpoint.after, source_checkpoint.after);
    assert!(fixture.store.checkpoint_get(fork.id, t1).unwrap().is_some());
    assert!(fixture.store.checkpoint_get(thread.id, t2).unwrap().is_some(), "the source keeps its own");

    // Reconstruction carries the copied history into the first send.
    assert_eq!(result.conversation, ForkConversation::Reconstructed, "no anchors recorded: labeled reconstruction");
    assert!(fixture.store.meta_get(&format!("handoff:{}", fork.id)).unwrap().is_some_and(|v| !v.is_empty()));
    assert!(fork.provider_session_id.is_none());
}

#[tokio::test]
async fn fork_at_the_first_turn_and_whole_thread_fork() {
    let (fixture, _launches) = scripted_claude(None, false);
    git_fixture(&fixture);
    let thread = fixture.thread(ThreadStatus::Idle);
    let t1 = settled_turn(&fixture, &thread, "first prompt").await;
    let _t2 = settled_turn(&fixture, &thread, "second prompt").await;
    let t3 = settled_turn(&fixture, &thread, "third prompt").await;

    let first = fixture.orchestrator.fork_thread(fork_params(thread.id, Some(t1), ForkEnvironment::Local)).await.unwrap();
    assert_eq!(user_texts(&fixture, first.thread.id), ["first prompt"]);
    assert_eq!(forked_events(&fixture, first.thread.id)[0].1, t1);

    let whole = fixture.orchestrator.fork_thread(fork_params(thread.id, None, ForkEnvironment::Local)).await.unwrap();
    assert_eq!(user_texts(&fixture, whole.thread.id), ["first prompt", "second prompt", "third prompt"]);
    assert_eq!(forked_events(&fixture, whole.thread.id)[0].1, t3, "a whole-thread fork lands on the last settled turn");
}

#[tokio::test]
async fn fork_turn_side_chats_keep_steered_messages_and_pins_but_not_pending_work() {
    let (fixture, _launches) = scripted_claude(None, false);
    let thread = fixture.thread(ThreadStatus::Idle);
    let store = &fixture.store;
    let (turn, prompt, id) = (Uuid::now_v7(), Uuid::now_v7(), Uuid::now_v7());
    for payload in [
        EventPayload::TurnStarted { message_id: prompt, message: UserMessage::text("first prompt"), interaction_mode: Default::default() },
        EventPayload::MessageSteered { message_id: id, message: UserMessage::text("keep this correction") },
        EventPayload::TurnCompleted {
            stop_reason: StopReason::Completed,
            usage: Default::default(),
            cost_usd: None,
            duration_ms: 1,
            terminal_message_id: None,
            quiet: false,
        },
    ] {
        store.event_append(thread.id, Some(turn), payload).unwrap();
    }
    for message_id in [prompt, id] {
        let pin = store.message_pin_target(thread.id, message_id).unwrap().unwrap();
        store.event_append(thread.id, None, EventPayload::MessagePinUpdated { message_id, pinned: true, pin: Some(pin) }).unwrap();
    }
    let pending = methods::QueuedMessage { id: Uuid::now_v7(), thread_id: thread.id, message: UserMessage::text("source only"), paused: false };
    store.event_append(thread.id, None, EventPayload::MessageQueued { message: pending.clone() }).unwrap();

    for _ in 0..2 {
        let fork = fixture.orchestrator.fork_thread(fork_params(thread.id, None, ForkEnvironment::Local)).await.unwrap().thread;
        let pins = store.message_pins(fork.id).unwrap();
        assert_eq!(pins.len(), 2);
        assert_eq!(pins[0].message_id, prompt);
        assert_eq!(pins[0].seq, store.message_pin_target(fork.id, prompt).unwrap().unwrap().seq);
        let copied = &pins[1];
        let target = store.message_pin_target(fork.id, copied.message_id).unwrap().unwrap();
        assert_eq!(copied.seq, target.seq);
        let (owner, copied_turn, message) = store.steering_receipt(copied.message_id).unwrap().unwrap();
        assert_eq!((owner, copied_turn), (fork.id, turn));
        assert_eq!(message.plain_text(), "keep this correction");
        assert!(store.queue_list(Some(fork.id)).unwrap().is_empty());
    }
    assert_eq!(store.steering_receipt(id).unwrap().unwrap().0, thread.id);
    assert_eq!(store.message_pins(thread.id).unwrap()[1].message_id, id);
    assert_eq!(store.queue_list(Some(thread.id)).unwrap()[0].id, pending.id);
}

#[tokio::test]
async fn fork_refuses_unsettled_unknown_and_rewound_turns() {
    let (fixture, _launches) = scripted_claude(None, false);
    git_fixture(&fixture);
    let thread = fixture.thread(ThreadStatus::Idle);
    let t1 = settled_turn(&fixture, &thread, "first prompt").await;
    let t2 = settled_turn(&fixture, &thread, "second prompt").await;

    let unknown = fixture.orchestrator.fork_thread(fork_params(thread.id, Some(Uuid::now_v7()), ForkEnvironment::Local)).await.unwrap_err().to_string();
    assert!(unknown.contains("not in this thread's conversation"), "{unknown}");

    // A rewound turn left the conversation.
    fixture.orchestrator.revert(thread.id, t2, false).await.unwrap();
    let rewound = fixture.orchestrator.fork_thread(fork_params(thread.id, Some(t2), ForkEnvironment::Local)).await.unwrap_err().to_string();
    assert!(rewound.contains("not in this thread's conversation"), "{rewound}");
    // The turn before it still forks, and the rewind history comes along
    // faithfully: the rewound turn's events are copied with the revert that
    // discards them, exactly as the source shows them.
    let ok = fixture.orchestrator.fork_thread(fork_params(thread.id, Some(t1), ForkEnvironment::Local)).await.unwrap();
    assert_eq!(user_texts(&fixture, ok.thread.id), ["first prompt", "second prompt"]);
    assert_eq!(reverted_events(&fixture, &ok.thread).len(), 1, "the revert marker copied with the history it discards");
    assert_eq!(forked_events(&fixture, ok.thread.id)[0].1, t1);
}

#[tokio::test]
async fn fork_while_a_later_turn_runs_reconstructs_and_stays_exact() {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Idle);
    let (live, _) = fixture.park(&thread, Instant::now()).await;
    let (t1, _) = fixture.orchestrator.send(thread.id, UserMessage::text("first prompt")).await.unwrap();
    live.turn_ready.notified().await;
    fixture.orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Completed)).await.unwrap();
    settled(&fixture, &thread).await;
    let (running, _) = fixture.orchestrator.send(thread.id, UserMessage::text("second prompt")).await.unwrap();
    live.turn_ready.notified().await;

    let unsettled = fixture.orchestrator.fork_thread(fork_params(thread.id, Some(running), ForkEnvironment::Local)).await.unwrap_err().to_string();
    assert!(unsettled.contains("finished reply"), "{unsettled}");

    let result = fixture.orchestrator.fork_thread(fork_params(thread.id, Some(t1), ForkEnvironment::Local)).await.unwrap();
    assert_eq!(result.conversation, ForkConversation::Reconstructed, "a running source never forks its session natively");
    assert_eq!(user_texts(&fixture, result.thread.id), ["first prompt"], "the running turn's events stay out");
    assert!(fixture.store.meta_get(&format!("handoff:{}", result.thread.id)).unwrap().is_some_and(|v| !v.is_empty()));

    fixture.orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Completed)).await.unwrap();
}

#[tokio::test]
async fn a_fork_capable_boundary_forks_the_session_natively() {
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

    let result = fixture.orchestrator.fork_thread(fork_params(thread.id, Some(t1), ForkEnvironment::Local)).await.unwrap();
    assert_eq!(result.conversation, ForkConversation::Native);
    assert_eq!(result.thread.provider_session_id.as_deref(), Some("session-a"), "the fork resumes the source session, forked at the boundary");
    assert_eq!(fixture.store.meta_get(&format!("fork_native:{}", result.thread.id)).unwrap().as_deref(), Some("1"));
    let pending = fixture.orchestrator.inner.pending_rewinds.lock().await;
    let point = pending.get(&result.thread.id).expect("the first send forks at the boundary");
    assert_eq!(point.drop_from.turn_id.as_deref(), Some("turn-2"));
    assert_eq!(point.keep_through.as_ref().unwrap().previous_end.as_deref(), Some("end-1"));
}

#[tokio::test]
async fn a_fork_at_a_compact_turn_reconstructs_instead_of_forking_without_a_cut() {
    let (fixture, _launches) = scripted_claude(None, false);
    git_fixture(&fixture);
    let thread = fixture.thread(ThreadStatus::Idle);
    let compact = settled_turn(&fixture, &thread, "first prompt").await;
    let t2 = settled_turn(&fixture, &thread, "second prompt").await;
    // The kept compact turn has no last-entry anchor; only the next turn is named.
    let mut second = fixture.store.checkpoint_get(thread.id, t2).unwrap().unwrap();
    second.provider_turn_id = Some("turn-2".into());
    fixture.store.checkpoint_upsert(&second).unwrap();
    let mut bound = fixture.store.thread_get(thread.id).unwrap().unwrap();
    bound.provider_session_id = Some("session-a".into());
    fixture.store.thread_upsert(&bound).unwrap();

    let result = fixture.orchestrator.fork_thread(fork_params(thread.id, Some(compact), ForkEnvironment::Local)).await.unwrap();
    assert_eq!(result.conversation, ForkConversation::Reconstructed, "no cut anchor: labeled reconstruction");
    assert!(fixture.orchestrator.inner.pending_rewinds.lock().await.get(&result.thread.id).is_none(), "no uncut fork is queued");
    assert!(fixture.store.meta_get(&format!("handoff:{}", result.thread.id)).unwrap().is_some_and(|v| !v.is_empty()));
}

#[tokio::test]
async fn a_worktree_fork_starts_from_the_boundary_files() {
    let (fixture, _launches) = scripted_claude(None, false);
    git_fixture(&fixture);
    let thread = fixture.thread(ThreadStatus::Idle);
    std::fs::write(fixture.root.join("a.txt"), "one\n").unwrap();
    let t1 = settled_turn(&fixture, &thread, "first prompt").await;
    std::fs::write(fixture.root.join("a.txt"), "two\n").unwrap();
    let _t2 = settled_turn(&fixture, &thread, "second prompt").await;
    std::fs::write(fixture.root.join("a.txt"), "three\n").unwrap();
    // The fixture writes the project row directly; a real daemon probes git
    // on add, so record what the probe would find.
    let mut project = fixture.store.project_get(thread.project_id).unwrap().unwrap();
    project.is_git = true;
    fixture.store.project_update(&project).unwrap();

    let result = fixture.orchestrator.fork_thread(fork_params(thread.id, Some(t1), ForkEnvironment::Worktree)).await.unwrap();
    let fork = result.thread;
    let worktree = fork.worktree.clone().expect("the fork got its own worktree");
    assert_eq!(worktree.branch, format!("koko/{}", fork.id));
    assert_eq!(fork.cwd, worktree.path);
    assert_eq!(std::fs::read_to_string(std::path::Path::new(&worktree.path).join("a.txt")).unwrap(), "one\n", "files as of the boundary turn");
    assert_eq!(std::fs::read_to_string(fixture.root.join("a.txt")).unwrap(), "three\n", "the source folder is untouched");
    assert_eq!(user_texts(&fixture, fork.id), ["first prompt"]);
}

#[tokio::test]
async fn work_open_at_the_boundary_settles_in_the_fork_only() {
    let (fixture, _launches) = scripted_claude(None, false);
    git_fixture(&fixture);
    let thread = fixture.thread(ThreadStatus::Idle);
    let t1 = settled_turn(&fixture, &thread, "first prompt").await;
    // A background task and an approval still open when the boundary falls.
    let now = chrono::Utc::now();
    let task = RuntimeTask {
        id: "bg-1".into(),
        thread_id: thread.id,
        origin_turn_id: t1,
        started_seq: 0,
        updated_seq: 0,
        kind: RuntimeTaskKind::Process,
        status: RuntimeTaskStatus::Running,
        title: "Long build".into(),
        detail: None,
        provider_type: None,
        parent_id: None,
        tool_call_id: None,
        provider_thread_id: None,
        model: None,
        effort: None,
        backgrounded: true,
        last_tool_name: None,
        usage: None,
        stats: RuntimeTaskStats::default(),
        capabilities: RuntimeTaskCapabilities::default(),
        started_at: now,
        updated_at: now,
        completed_at: None,
    };
    fixture.store.event_append(thread.id, Some(t1), EventPayload::RuntimeTaskStarted { task }).unwrap();
    let approval = ApprovalRequest {
        id: Uuid::now_v7(),
        thread_id: thread.id,
        turn_id: t1,
        tool_call_id: None,
        tool_name: "Bash".into(),
        input: serde_json::json!({ "command": "make release" }),
        summary: "bash: make release".into(),
        suggestions: Vec::new(),
        created_at: now,
        questions: Vec::new(),
    };
    fixture.store.event_append(thread.id, Some(t1), EventPayload::ApprovalRequested { approval: approval.clone() }).unwrap();

    let result = fixture.orchestrator.fork_thread(fork_params(thread.id, Some(t1), ForkEnvironment::Local)).await.unwrap();
    let fork_tasks = fixture.store.runtime_tasks_for_thread(result.thread.id).unwrap();
    assert_eq!(fork_tasks.len(), 1);
    assert_eq!(fork_tasks[0].status, RuntimeTaskStatus::Interrupted, "the fork does not own the running task");
    assert_eq!(fork_tasks[0].thread_id, result.thread.id);
    let fork_events = fixture.store.events_for_thread(result.thread.id).unwrap();
    assert!(
        fork_events.iter().any(|e| matches!(&e.payload, EventPayload::ApprovalResolved { approval_id, decision: ApprovalDecision::Deny { .. }, .. } if *approval_id == approval.id)),
        "the unanswered approval settles in the fork"
    );

    // The source still owns both, untouched.
    let source_tasks = fixture.store.runtime_tasks_for_thread(thread.id).unwrap();
    assert_eq!(source_tasks[0].status, RuntimeTaskStatus::Running);
    let source_events = fixture.store.events_for_thread(thread.id).unwrap();
    assert!(!source_events.iter().any(|e| matches!(e.payload, EventPayload::ApprovalResolved { .. })));
}

#[tokio::test]
async fn a_repeated_operation_id_returns_the_same_fork() {
    let (fixture, _launches) = scripted_claude(None, false);
    git_fixture(&fixture);
    let thread = fixture.thread(ThreadStatus::Idle);
    let t1 = settled_turn(&fixture, &thread, "first prompt").await;

    let mut params = fork_params(thread.id, Some(t1), ForkEnvironment::Local);
    params.side_chat = Some(true);
    params.operation_id = Some(Uuid::now_v7());
    let first = fixture.orchestrator.fork_thread(params.clone()).await.unwrap();
    let second = fixture.orchestrator.fork_thread(params).await.unwrap();
    assert_eq!(first.thread.id, second.thread.id);
    assert_eq!(second.thread.forked_from.unwrap().side_chat, Some(true));
    assert_eq!(forked_events(&fixture, first.thread.id).len(), 1, "the fork was created once");
}

#[tokio::test]
async fn a_named_permission_mode_starts_the_fork_read_only_without_touching_the_source() {
    let (fixture, _launches) = scripted_claude(None, false);
    git_fixture(&fixture);
    let mut thread = fixture.thread(ThreadStatus::Idle);
    thread.permission_mode = PermissionMode::FullAccess;
    fixture.store.thread_upsert(&thread).unwrap();
    let _t1 = settled_turn(&fixture, &thread, "first prompt").await;

    // A side chat names supervised: its turns ask before mutating anything,
    // even though the parent runs with full access.
    let mut params = fork_params(thread.id, None, ForkEnvironment::Local);
    params.permission_mode = Some(PermissionMode::Supervised);
    let side = fixture.orchestrator.fork_thread(params).await.unwrap();
    assert_eq!(side.thread.permission_mode, PermissionMode::Supervised);
    assert_eq!(
        fixture.store.thread_get(side.thread.id).unwrap().unwrap().permission_mode,
        PermissionMode::Supervised,
        "stored, not only in the result"
    );
    assert_eq!(
        fixture.store.thread_get(thread.id).unwrap().unwrap().permission_mode,
        PermissionMode::FullAccess,
        "the source keeps its own mode"
    );

    // An unnamed mode still inherits the source's for a plain fork.
    let plain = fixture.orchestrator.fork_thread(fork_params(thread.id, None, ForkEnvironment::Local)).await.unwrap();
    assert_eq!(plain.thread.permission_mode, PermissionMode::FullAccess);

    // A side chat that names no mode still starts read-only: the daemon
    // defaults it to supervised instead of inheriting full access (#51).
    let mut params = fork_params(thread.id, None, ForkEnvironment::Local);
    params.side_chat = Some(true);
    let unnamed = fixture.orchestrator.fork_thread(params).await.unwrap();
    assert_eq!(unnamed.thread.permission_mode, PermissionMode::Supervised);
    assert_eq!(
        fixture.store.thread_get(unnamed.thread.id).unwrap().unwrap().permission_mode,
        PermissionMode::Supervised,
        "stored, not only in the result"
    );
}

#[tokio::test]
async fn promoting_a_side_chat_clears_its_marker_for_good() {
    let (fixture, _launches) = scripted_claude(None, false);
    git_fixture(&fixture);
    let thread = fixture.thread(ThreadStatus::Idle);
    let _t1 = settled_turn(&fixture, &thread, "first prompt").await;

    let mut params = fork_params(thread.id, None, ForkEnvironment::Local);
    params.side_chat = Some(true);
    params.permission_mode = Some(PermissionMode::Supervised);
    let side = fixture.orchestrator.fork_thread(params).await.unwrap().thread;
    assert_eq!(side.forked_from.as_ref().unwrap().side_chat, Some(true));

    let promoted = fixture
        .orchestrator
        .update_thread_fields(methods::ThreadsUpdateParams {
            thread_id: side.id,
            title: None,
            pinned: None,
            permission_mode: Some(PermissionMode::FullAccess),
            model: None,
            effort: None,
            keep_out_of_older: None,
            settle: false,
            move_out_of_older: false,
            diff_layout: None,
            tags: None,
            snoozed_until: None,
            snooze_indefinitely: None,
            snooze_client_now: None,
            interaction_mode: None,
            promote_side_chat: true,
        })
        .unwrap();
    assert_eq!(promoted.permission_mode, PermissionMode::FullAccess);
    assert_eq!(
        promoted.forked_from.as_ref().unwrap().side_chat,
        Some(false),
        "promoted, so it lists as a normal thread"
    );
    assert_eq!(promoted.forked_from.as_ref().unwrap().thread_id, thread.id, "lineage stays");
    assert_eq!(
        fixture.store.thread_get(side.id).unwrap().unwrap().forked_from.unwrap().side_chat,
        Some(false),
        "stored, not only in the result"
    );

    // A stale copy from before promotion cannot bring the marker back.
    let mut stale = side.clone();
    stale.title = "Renamed".into();
    fixture.orchestrator.update_thread(stale).unwrap();
    assert_eq!(
        fixture.store.thread_get(side.id).unwrap().unwrap().forked_from.unwrap().side_chat,
        Some(false)
    );
}
