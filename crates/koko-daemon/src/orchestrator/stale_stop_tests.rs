// Stale stops after a session clear (#869). Included into `orchestrator::tests`.

fn cleared(fixture: &Fixture, thread: &Thread) -> EventSeq {
    let provider = thread.provider.clone();
    fixture.orchestrator.emit(thread.id, None, EventPayload::SessionCleared { previous_session_id: None, provider }).unwrap().seq
}

#[test]
fn a_stop_from_a_view_older_than_the_latest_clear_is_stale() {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Running);
    // The view of round A, sent before any clear.
    let before = fixture.store.thread_get(thread.id).unwrap().unwrap().last_seq;
    // Never cleared: no stop is stale, whatever view it was sent from.
    assert!(!fixture.orchestrator.stop_is_stale(thread.id, Some(0)).unwrap());
    assert!(!fixture.orchestrator.stop_is_stale(thread.id, Some(before)).unwrap());

    let clear = cleared(&fixture, &thread);
    // Recorded by the append itself, so it is there the moment the clear exists.
    assert_eq!(fixture.store.meta_get(&format!("last_clear_seq:{}", thread.id)).unwrap(), Some(clear.to_string()));
    assert!(fixture.orchestrator.stop_is_stale(thread.id, Some(before)).unwrap(), "sent before the clear: refused");
    assert!(!fixture.orchestrator.stop_is_stale(thread.id, Some(clear)).unwrap(), "a view that holds the clear stops the new round");
    assert!(!fixture.orchestrator.stop_is_stale(thread.id, Some(clear + 5)).unwrap());
    assert!(!fixture.orchestrator.stop_is_stale(thread.id, None).unwrap(), "no view: today's behavior");

    // A second clear moves the boundary forward.
    let again = cleared(&fixture, &thread);
    assert!(fixture.orchestrator.stop_is_stale(thread.id, Some(clear)).unwrap());
    assert!(!fixture.orchestrator.stop_is_stale(thread.id, Some(again)).unwrap());
}

#[test]
fn a_clear_on_one_thread_does_not_make_another_threads_stops_stale() {
    let fixture = Fixture::new();
    let cleared_thread = fixture.thread(ThreadStatus::Running);
    let other = fixture.thread(ThreadStatus::Running);
    cleared(&fixture, &cleared_thread);
    assert!(!fixture.orchestrator.stop_is_stale(other.id, Some(0)).unwrap());
}

#[test]
fn a_stop_from_an_older_client_carries_no_view_and_acts_as_before() {
    let thread_id = ThreadId::now_v7();
    let params: koko_protocol::methods::ThreadsStopParams = serde_json::from_value(serde_json::json!({ "thread_id": thread_id })).unwrap();
    assert_eq!(params.seen_through, None);
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Running);
    cleared(&fixture, &thread);
    assert!(!fixture.orchestrator.stop_is_stale(thread.id, params.seen_through).unwrap());
}

#[tokio::test]
async fn a_stop_that_waits_for_a_clear_is_refused_instead_of_stopping_the_new_round() {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Running);
    let before = fixture.store.thread_get(thread.id).unwrap().unwrap().last_seq;
    // Hold the gate a clear holds while it lands: the stop queues behind it, so its check runs
    // after the clear is recorded, not before it.
    let admission = fixture.orchestrator.session_admission(thread.id).await;
    let held = admission.lock().await;
    let orchestrator = fixture.orchestrator.clone();
    let stop = tokio::spawn(async move { orchestrator.stop_thread_if_current(thread.id, Some(before), "test").await });
    cleared(&fixture, &thread);
    assert!(!stop.is_finished(), "the stop cannot check or interrupt while the clear holds the gate");
    drop(held);
    assert!(!stop.await.unwrap().unwrap(), "refused as stale: nothing was stopped");
    // A view that holds the clear is not refused: it reaches the stop itself, which here only
    // fails because the fixture thread has no live session to interrupt.
    let clear = fixture.store.thread_get(thread.id).unwrap().unwrap().last_seq;
    assert!(fixture.orchestrator.stop_thread_if_current(thread.id, Some(clear), "test").await.is_err());
}
