// Fork from a settled turn (`threads.fork`, issue #277). Included into
// `orchestrator::tests`; uses the scripted Claude driver and the git
// fixture from `session_clear_tests.rs`.

fn fork_params(thread_id: ThreadId, turn_id: Option<TurnId>, environment: ForkEnvironment) -> ThreadsForkParams {
    ThreadsForkParams { thread_id, turn_id, environment, title: None, operation_id: None }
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
    let source_checkpoint = fixture.store.checkpoint_get(thread.id, t2).unwrap().unwrap();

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

    // The source is untouched: same log, same checkpoints, same session.
    assert_eq!(fixture.store.events_for_thread(thread.id).unwrap().len(), source_events_before);
    let after = fixture.store.thread_get(thread.id).unwrap().unwrap();
    assert_eq!(after.provider_session_id, thread.provider_session_id);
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
    // The turn before it still forks, and the rewind history comes along.
    let ok = fixture.orchestrator.fork_thread(fork_params(thread.id, Some(t1), ForkEnvironment::Local)).await.unwrap();
    assert_eq!(user_texts(&fixture, ok.thread.id), ["first prompt"]);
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
async fn a_worktree_fork_starts_from_the_boundary_files() {
    let (fixture, _launches) = scripted_claude(None, false);
    git_fixture(&fixture);
    let thread = fixture.thread(ThreadStatus::Idle);
    std::fs::write(fixture.root.join("a.txt"), "one\n").unwrap();
    let t1 = settled_turn(&fixture, &thread, "first prompt").await;
    std::fs::write(fixture.root.join("a.txt"), "two\n").unwrap();
    let _t2 = settled_turn(&fixture, &thread, "second prompt").await;
    std::fs::write(fixture.root.join("a.txt"), "three\n").unwrap();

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
async fn a_repeated_operation_id_returns_the_same_fork() {
    let (fixture, _launches) = scripted_claude(None, false);
    git_fixture(&fixture);
    let thread = fixture.thread(ThreadStatus::Idle);
    let t1 = settled_turn(&fixture, &thread, "first prompt").await;

    let mut params = fork_params(thread.id, Some(t1), ForkEnvironment::Local);
    params.operation_id = Some(Uuid::now_v7());
    let first = fixture.orchestrator.fork_thread(params.clone()).await.unwrap();
    let second = fixture.orchestrator.fork_thread(params).await.unwrap();
    assert_eq!(first.thread.id, second.thread.id);
    assert_eq!(forked_events(&fixture, first.thread.id).len(), 1, "the fork was created once");
}
