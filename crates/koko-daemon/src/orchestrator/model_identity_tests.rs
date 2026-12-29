// Model and effort identity line. Included into `orchestrator::tests`.

#[tokio::test]
async fn the_agent_is_told_its_model_and_effort_once_per_session_and_on_change() {
    let fixture = Fixture::new();
    let mut thread = fixture.thread(ThreadStatus::Idle);
    thread.model = Some("opus".into());
    thread.effort = Some("high".into());
    fixture.store.thread_upsert(&thread).unwrap();
    let (live, _, messages) = fixture.park_recording(&thread, Instant::now()).await;
    // This session's instructions could not carry the line, so the first
    // turn's provider copy states it instead.
    fixture.orchestrator.identity_forget(thread.id);
    fixture
        .orchestrator
        .send_client_message(methods::ThreadsSendParams {
            thread_id: thread.id,
            message: UserMessage::text("hello"),
            message_id: None,
            interaction_mode: None,
            pal_mentions: Vec::new(),
            reply_to_consultation_id: None,
        })
        .await
        .unwrap();
    eventually(|| async { (!messages.lock().await.is_empty()).then_some(()) }).await;
    let sent = messages.lock().await[0].plain_text();
    assert!(sent.contains("Selected model for this turn: \"opus\""), "{sent}");
    assert!(sent.contains("Selected reasoning effort for this turn: \"high\""), "{sent}");
    assert!(sent.contains("hello"), "{sent}");
    // The transcript keeps the person's own words only.
    let stored = fixture
        .store
        .events_for_thread(thread.id)
        .unwrap()
        .into_iter()
        .find_map(|event| match event.payload {
            EventPayload::TurnStarted { message, .. } => Some(message.plain_text()),
            _ => None,
        })
        .unwrap();
    assert_eq!(stored, "hello");
    // Same session, same values: no repeat. A change is told on the next
    // turn, and a new spawned session is told again.
    assert_eq!(fixture.orchestrator.identity_update(&thread, &live), None);
    let mut changed = thread.clone();
    changed.model = Some("sonnet".into());
    changed.effort = Some("low".into());
    let update = fixture.orchestrator.identity_update(&changed, &live).expect("a change is told");
    assert!(update.contains("\"sonnet\"") && update.contains("\"low\""), "{update}");
    fixture.orchestrator.identity_seen(&changed, &live, &update);
    assert_eq!(fixture.orchestrator.identity_update(&changed, &live), None);
    let (respawned, _, _) = fixture.park_recording(&changed, Instant::now()).await;
    assert_eq!(fixture.orchestrator.identity_update(&changed, &respawned), None, "spawn instructions told the new session");
    fixture.orchestrator.identity_forget(thread.id);
    assert!(fixture.orchestrator.identity_update(&changed, &respawned).is_some(), "a session that was not told is told on its next turn");
}
