// Included into the parent fixture module: a thread's persistent goal (#114).

fn goal_set(thread: &Thread, text: &str) -> methods::ThreadsGoalSetParams {
    methods::ThreadsGoalSetParams { thread_id: thread.id, text: text.into(), paused: None, expected_revision: None }
}

#[test]
fn a_goal_is_set_paused_resumed_and_cleared_without_touching_the_transcript() {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Idle);
    fixture.store.thread_upsert(&thread).unwrap();
    let o = &fixture.orchestrator;

    let goal = o.set_thread_goal(goal_set(&thread, "  Ship the parser  ")).unwrap();
    assert_eq!(goal.text, "Ship the parser", "trimmed on the way in");
    assert!(!goal.paused && goal.revision == 1);
    assert_eq!(fixture.store.thread_goal(thread.id).unwrap(), Some(goal.clone()));
    assert!(o.thread_goal_instruction(thread.id).unwrap().unwrap().contains("Ship the parser"));

    // An unchanged set emits no second event.
    let events = fixture.store.events_for_thread(thread.id).unwrap().len();
    assert_eq!(o.set_thread_goal(goal_set(&thread, "Ship the parser")).unwrap(), goal);
    assert_eq!(fixture.store.events_for_thread(thread.id).unwrap().len(), events);

    // Pause withholds the goal from the agent without deleting it; resume restores it.
    let paused = o
        .set_thread_goal(methods::ThreadsGoalSetParams {
            paused: Some(true),
            expected_revision: Some(1),
            ..goal_set(&thread, "Ship the parser")
        })
        .unwrap();
    assert!(paused.paused && paused.revision == 2);
    assert_eq!(o.thread_goal_instruction(thread.id).unwrap(), None, "paused means withheld");
    assert_eq!(fixture.store.thread_goal(thread.id).unwrap().unwrap().text, "Ship the parser", "but still stored");
    // Editing a paused goal keeps it paused.
    let edited = o.set_thread_goal(goal_set(&thread, "Ship the parser and its tests")).unwrap();
    assert!(edited.paused, "an edit does not silently resume");
    let resumed = o
        .set_thread_goal(methods::ThreadsGoalSetParams { paused: Some(false), ..goal_set(&thread, "Ship the parser and its tests") })
        .unwrap();
    assert!(!resumed.paused);
    assert!(o.thread_goal_instruction(thread.id).unwrap().is_some());

    // A stale revision is refused instead of overwriting another client.
    let error = o
        .set_thread_goal(methods::ThreadsGoalSetParams { expected_revision: Some(1), ..goal_set(&thread, "Hijacked") })
        .unwrap_err()
        .to_string();
    assert!(error.contains("another client"), "{error}");
    assert_eq!(fixture.store.thread_goal(thread.id).unwrap().unwrap().text, "Ship the parser and its tests");

    // The bound and the empty case refuse with the limit named.
    let error = o.set_thread_goal(goal_set(&thread, &"x".repeat(methods::MAX_THREAD_GOAL_CHARS + 1))).unwrap_err().to_string();
    assert!(error.contains(&methods::MAX_THREAD_GOAL_CHARS.to_string()), "{error}");
    assert!(o.set_thread_goal(goal_set(&thread, "   ")).is_err());

    // Clear removes it everywhere; clearing again succeeds silently.
    o.clear_thread_goal(methods::ThreadsGoalClearParams { thread_id: thread.id, expected_revision: None }).unwrap();
    assert_eq!(fixture.store.thread_goal(thread.id).unwrap(), None);
    assert_eq!(o.thread_goal_instruction(thread.id).unwrap(), None);
    o.clear_thread_goal(methods::ThreadsGoalClearParams { thread_id: thread.id, expected_revision: Some(0) }).unwrap();

    // No goal event ever becomes a transcript row: the log holds only the
    // goal records themselves, with no turn attached.
    let events = fixture.store.events_for_thread(thread.id).unwrap();
    assert!(events.iter().all(|event| event.turn_id.is_none() && matches!(event.payload, EventPayload::ThreadGoalUpdated { .. })));
}

#[tokio::test]
async fn an_active_goal_rides_every_turn_in_the_providers_copy_only_and_pause_withholds_it() {
    let spawned = Arc::new(std::sync::Mutex::new(Vec::new()));
    let mut drivers = DriverRegistry::default();
    drivers.register(Arc::new(ScriptedDriver { kind: ProviderKind::ClaudeCode, spawned: spawned.clone() }));
    let fixture = Fixture::with_drivers(drivers);
    std::fs::create_dir_all(&fixture.root).unwrap();
    let thread = fixture.thread(ThreadStatus::Idle);
    fixture.store.thread_upsert(&thread).unwrap();
    fixture.orchestrator.set_thread_goal(goal_set(&thread, "Land the release")).unwrap();

    fixture.orchestrator.send(thread.id, UserMessage::text("first request")).await.unwrap();
    let agent = eventually(|| async { spawned.lock().unwrap().first().cloned() }).await;
    eventually(|| async { (!agent.messages.lock().await.is_empty()).then_some(()) }).await;
    let first = agent.messages.lock().await[0].clone();
    assert!(first.plain_text().contains("<thread-goal>\nLand the release\n</thread-goal>"), "{}", first.plain_text());
    assert!(first.plain_text().contains("first request"));
    agent.finish("done").await;
    eventually(|| async { (fixture.store.thread_get(thread.id).unwrap().unwrap().status == ThreadStatus::Idle).then_some(()) }).await;

    // It keeps reaching the agent on later turns of the same session...
    fixture.orchestrator.send(thread.id, UserMessage::text("second request")).await.unwrap();
    eventually(|| async { (agent.messages.lock().await.len() == 2).then_some(()) }).await;
    assert!(agent.messages.lock().await[1].plain_text().contains("Land the release"));
    agent.finish("done").await;
    eventually(|| async { (fixture.store.thread_get(thread.id).unwrap().unwrap().status == ThreadStatus::Idle).then_some(()) }).await;

    // ...and pausing withholds it from the next turn without deleting it.
    fixture
        .orchestrator
        .set_thread_goal(methods::ThreadsGoalSetParams { paused: Some(true), ..goal_set(&thread, "Land the release") })
        .unwrap();
    fixture.orchestrator.send(thread.id, UserMessage::text("third request")).await.unwrap();
    eventually(|| async { (agent.messages.lock().await.len() == 3).then_some(()) }).await;
    assert!(!agent.messages.lock().await[2].plain_text().contains("Land the release"), "paused goals are withheld");
    assert!(fixture.store.thread_goal(thread.id).unwrap().is_some(), "but the goal is still stored");

    // The transcript keeps only the person's own words.
    let stored = fixture.store.events_for_thread(thread.id).unwrap();
    assert!(stored.iter().all(|event| !matches!(&event.payload,
        EventPayload::TurnStarted { message, .. } if message.plain_text().contains("thread-goal"))));
}

#[test]
fn a_fork_inherits_the_current_goal_and_then_edits_its_own() {
    let fixture = Fixture::new();
    let source = fixture.thread(ThreadStatus::Idle);
    let fork = fixture.thread(ThreadStatus::Idle);
    fixture.store.thread_upsert(&source).unwrap();
    fixture.store.thread_upsert(&fork).unwrap();
    fixture.orchestrator.set_thread_goal(goal_set(&source, "Original objective")).unwrap();

    fixture.orchestrator.inherit_thread_goal(source.id, fork.id).unwrap();
    assert_eq!(fixture.store.thread_goal(fork.id).unwrap(), fixture.store.thread_goal(source.id).unwrap());

    fixture.orchestrator.set_thread_goal(goal_set(&fork, "Fork objective")).unwrap();
    assert_eq!(fixture.store.thread_goal(source.id).unwrap().unwrap().text, "Original objective", "the parent is untouched");
    assert_eq!(fixture.store.thread_goal(fork.id).unwrap().unwrap().text, "Fork objective");
}
