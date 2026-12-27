// Included into the parent fixture module: turn recaps for the attention list (`turn_recap.rs`, #178).

/// An idle top-level thread whose latest turn is `turn_id`.
fn recap_thread(fixture: &Fixture, turn_id: TurnId) -> Thread {
    let mut thread = fixture.thread(ThreadStatus::Archived);
    thread.id = Uuid::now_v7();
    thread.status = ThreadStatus::Idle;
    fixture.store.thread_upsert(&thread).unwrap();
    start_turn_event(fixture, thread.id, turn_id);
    thread
}

fn start_turn_event(fixture: &Fixture, thread_id: ThreadId, turn_id: TurnId) {
    let started = EventPayload::TurnStarted {
        message_id: Uuid::now_v7(),
        message: UserMessage::text("go"),
        interaction_mode: InteractionMode::Default,
    };
    fixture.store.event_append(thread_id, Some(turn_id), started).unwrap();
}

fn turn_end(turn_id: TurnId, stop_reason: Option<StopReason>, at: chrono::DateTime<chrono::Utc>) -> super::turn_recap::TurnEnd {
    super::turn_recap::TurnEnd { turn_id, stop_reason, duration_ms: stop_reason.map(|_| 65_000), at, automation: false }
}

#[tokio::test]
async fn a_finished_turn_gets_one_recap_and_a_newer_turn_replaces_it() {
    let fixture = Fixture::new();
    let o = &fixture.orchestrator;
    let now = chrono::Utc::now();
    let first = Uuid::now_v7();
    let thread = recap_thread(&fixture, first);

    assert!(o.write_turn_recap(thread.id, turn_end(first, Some(StopReason::Completed), now), now).await.unwrap());
    let recap = fixture.store.thread_get(thread.id).unwrap().unwrap().recap.unwrap();
    assert_eq!((recap.turn_id, recap.outcome, recap.duration_ms), (first, TurnRecapOutcome::Completed, Some(65_000)));
    assert_eq!(recap.files_changed, None, "no checkpoint for the turn: unknown, not zero");
    assert!(fixture.store.events_for_thread(thread.id).unwrap().iter().any(|event| matches!(&event.payload,
        EventPayload::ThreadUpdated { thread } if thread.recap.is_some())), "lists see the recap");

    // A quick follow-up started before the first recap was written: the first writes nothing.
    let second = Uuid::now_v7();
    start_turn_event(&fixture, thread.id, second);
    assert!(!o.write_turn_recap(thread.id, turn_end(first, Some(StopReason::Completed), now), now).await.unwrap());
    // The new turn starting clears the old recap; its own end writes the new one.
    let mut current = fixture.store.thread_get(thread.id).unwrap().unwrap();
    o.older_turn_started(&mut current).unwrap();
    assert!(current.recap.is_none());
    assert!(fixture.store.thread_get(thread.id).unwrap().unwrap().recap.is_none());
    assert!(o.write_turn_recap(thread.id, turn_end(second, Some(StopReason::Interrupted), now), now).await.unwrap());
    let recap = fixture.store.thread_get(thread.id).unwrap().unwrap().recap.unwrap();
    assert_eq!((recap.turn_id, recap.outcome), (second, TurnRecapOutcome::Stopped));

    // An upsert of a stale copy never touches the stored recap.
    let mut stale = thread.clone();
    stale.title = "Renamed".into();
    o.update_thread(stale).unwrap();
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().recap.unwrap().turn_id, second);
}

#[tokio::test]
async fn waiting_failure_stale_and_automation_rules() {
    let fixture = Fixture::new();
    let o = &fixture.orchestrator;
    let now = chrono::Utc::now();

    // Finished with an approval still open: waiting on you, not merely done.
    let turn = Uuid::now_v7();
    let waiting = recap_thread(&fixture, turn);
    fixture
        .store
        .approval_insert(&ApprovalRequest {
            id: Uuid::now_v7(),
            thread_id: waiting.id,
            turn_id: turn,
            tool_call_id: None,
            tool_name: "Bash".into(),
            input: serde_json::json!({}),
            summary: "run it".into(),
            suggestions: Vec::new(),
            created_at: now,
            questions: Vec::new(),
        })
        .unwrap();
    o.write_turn_recap(waiting.id, turn_end(turn, Some(StopReason::Completed), now), now).await.unwrap();
    assert_eq!(fixture.store.thread_get(waiting.id).unwrap().unwrap().recap.unwrap().outcome, TurnRecapOutcome::Waiting);

    // A failure with no reply is recapped from the failure alone.
    let turn = Uuid::now_v7();
    let failed = recap_thread(&fixture, turn);
    o.write_turn_recap(failed.id, turn_end(turn, None, now), now).await.unwrap();
    let recap = fixture.store.thread_get(failed.id).unwrap().unwrap().recap.unwrap();
    assert_eq!((recap.outcome, recap.duration_ms), (TurnRecapOutcome::Failed, None));

    // A turn that ended long before the recap came due (the machine slept) is not recapped.
    let turn = Uuid::now_v7();
    let stale = recap_thread(&fixture, turn);
    let long_ago = now - chrono::Duration::minutes(30);
    assert!(!o.write_turn_recap(stale.id, turn_end(turn, Some(StopReason::Completed), long_ago), now).await.unwrap());
    assert!(fixture.store.thread_get(stale.id).unwrap().unwrap().recap.is_none());

    // An automation-driven thread gets at most one recap per interval.
    let turn = Uuid::now_v7();
    let auto = recap_thread(&fixture, turn);
    let automated = |turn_id, at| super::turn_recap::TurnEnd { automation: true, ..turn_end(turn_id, Some(StopReason::Completed), at) };
    assert!(o.write_turn_recap(auto.id, automated(turn, now), now).await.unwrap());
    let next = Uuid::now_v7();
    start_turn_event(&fixture, auto.id, next);
    let soon = now + chrono::Duration::minutes(1);
    assert!(!o.write_turn_recap(auto.id, automated(next, soon), soon).await.unwrap(), "within the interval");
    let later = now + chrono::Duration::minutes(11);
    let last = Uuid::now_v7();
    start_turn_event(&fixture, auto.id, last);
    assert!(o.write_turn_recap(auto.id, automated(last, later), later).await.unwrap(), "after the interval");

    // A subagent thread is never listed for attention, so it gets none.
    let turn = Uuid::now_v7();
    let mut child = recap_thread(&fixture, turn);
    child.parent_thread_id = Some(waiting.id);
    fixture.store.thread_upsert(&child).unwrap();
    assert!(!o.write_turn_recap(child.id, turn_end(turn, Some(StopReason::Completed), now), now).await.unwrap());
}
