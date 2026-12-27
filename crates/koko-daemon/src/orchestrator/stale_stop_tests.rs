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
