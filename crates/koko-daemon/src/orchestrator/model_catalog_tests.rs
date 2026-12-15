// A broken model catalog rebuilds the provider process, bounded, and a
// manual follow-up after the card never reuses the broken process.
// Included into `orchestrator::tests` for its fixture and scripted driver.

#[tokio::test]
async fn a_broken_model_catalog_rebuilds_bounded_and_manual_retry_starts_fresh() {
    let catalog_failure = || vec![DriverEvent::TurnFailed { error: "model not found: example-model".into(), problem: None, accounting: None }];
    let answer = |id: &str, text: &str| {
        vec![
            DriverEvent::SessionBound { session_id: id.into(), model: None },
            DriverEvent::MessageCompleted { message_id: format!("{id}-m"), origin: EventOrigin::Root, text: text.into(), thinking: None },
            completed_response(StopReason::Completed),
        ]
    };
    let driver = Arc::new(ScriptedAgyDriver::new(
        ProviderKind::Codex,
        false,
        vec![
            // First turn of the thread: two broken catalogs, then the
            // rebuilt process answers. No failure card.
            ScriptStep::Events(catalog_failure()),
            ScriptStep::Events(catalog_failure()),
            ScriptStep::Events(answer("conv-1", "recovered answer")),
            // Second turn: every attempt fails the same way. The bound
            // stops the rebuilds and the card surfaces.
            ScriptStep::Events(catalog_failure()),
            ScriptStep::Events(catalog_failure()),
            ScriptStep::Events(catalog_failure()),
            // Manual follow-up after the card: a fresh process, not the
            // broken one, and it answers.
            ScriptStep::Events(answer("conv-2", "manual retry answer")),
        ],
    ));
    let mut drivers = DriverRegistry::default();
    drivers.register(driver.clone());
    let fixture = Fixture::with_drivers_and_gateway(drivers, None);
    std::fs::create_dir_all(&fixture.root).unwrap();
    let thread = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Codex);
    fixture.store.thread_upsert(&thread).unwrap();
    let mut events = fixture.orchestrator.inner.events.subscribe();

    fixture.orchestrator.send(thread.id, UserMessage::text("first question")).await.unwrap();
    wait_for_thread_status(&mut events, thread.id, ThreadStatus::Idle).await;
    assert_eq!(driver.spawns.lock().unwrap().len(), 3, "first turn rebuilt twice, then answered");
    let stored = fixture.store.events_for_thread(thread.id).unwrap();
    assert!(
        !stored.iter().any(|event| matches!(event.payload, EventPayload::TurnFailed { .. })),
        "a recovered first turn shows no failure card"
    );

    fixture.orchestrator.send(thread.id, UserMessage::text("second question")).await.unwrap();
    wait_for_thread_status(&mut events, thread.id, ThreadStatus::Failed).await;
    assert_eq!(driver.spawns.lock().unwrap().len(), 5, "rebuilds stop at the transient bound");
    let stored = fixture.store.events_for_thread(thread.id).unwrap();
    let problem = stored
        .iter()
        .find_map(|event| match &event.payload {
            EventPayload::TurnFailed { problem, .. } => problem.clone(),
            _ => None,
        })
        .expect("the exhausted failure carries a problem");
    assert_eq!(
        (problem.kind, problem.subject.as_deref(), problem.action.as_ref().map(|action| action.id.as_str())),
        (koko_protocol::rpc::ProblemKind::NotFound, Some("codex"), Some("choose_model")),
        "a genuinely unknown model still reports honestly"
    );
    assert!(
        !fixture.orchestrator.inner.sessions.lock().await.contains_key(&thread.id),
        "the broken process is retired, not kept for the next send"
    );

    fixture.orchestrator.send(thread.id, UserMessage::text("manual retry")).await.unwrap();
    wait_for_thread_status(&mut events, thread.id, ThreadStatus::Idle).await;
    assert_eq!(driver.spawns.lock().unwrap().len(), 6, "manual retry rebuilt instead of reusing the broken process");
}
