// Included into the parent fixture module: snooze and wake (`snooze.rs`, #47).

fn snooze_update(thread: &Thread, snoozed_until: Option<Option<chrono::DateTime<chrono::Utc>>>, snooze_indefinitely: Option<bool>) -> methods::ThreadsUpdateParams {
    methods::ThreadsUpdateParams {
        thread_id: thread.id,
        title: None,
        pinned: None,
        permission_mode: None,
        model: None,
        effort: None,
        keep_out_of_older: None,
        settle: false,
        move_out_of_older: false,
        diff_layout: None,
        tags: None,
        snoozed_until,
        snooze_indefinitely,
        snooze_client_now: None,
        interaction_mode: None,
        promote_side_chat: false,
    }
}

#[tokio::test]
async fn a_timed_snooze_is_quiet_durable_and_wakes_once_at_its_deadline() {
    let fixture = Fixture::new();
    let o = &fixture.orchestrator;
    let thread = fixture.thread(ThreadStatus::Idle);
    let until = chrono::Utc::now() + chrono::Duration::hours(2);

    let snoozed = o.update_thread_fields(snooze_update(&thread, Some(Some(until)), None)).unwrap();
    assert_eq!(snoozed.snoozed_until, Some(until));
    assert!(!snoozed.snoozed_indefinitely);
    assert_eq!(snoozed.updated_at, thread.updated_at, "snoozing keeps the thread's place in the lists");
    assert!(fixture.store.events_for_thread(thread.id).unwrap().iter().any(|event| matches!(&event.payload,
        EventPayload::ThreadUpdated { thread } if thread.snoozed_until == Some(until))), "clients see the snooze live");

    // A stale copy written by another path cannot unsnooze it.
    let mut stale = thread.clone();
    stale.title = "Renamed".into();
    o.update_thread(stale).unwrap();
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().snoozed_until, Some(until));

    assert_eq!(o.sweep_snoozed_at(until - chrono::Duration::seconds(1)).unwrap(), 0, "not yet due");
    assert_eq!(o.sweep_snoozed_at(until).unwrap(), 1, "the deadline wakes it");
    let woke = fixture.store.thread_get(thread.id).unwrap().unwrap();
    assert!(woke.snoozed_until.is_none() && !woke.snoozed_indefinitely);
    assert_eq!(woke.snooze_woke_at, Some(until), "the wake marker drives unread and one reminder");
    assert_eq!(o.sweep_snoozed_at(until + chrono::Duration::hours(1)).unwrap(), 0, "a snooze wakes at most once");
}

#[tokio::test]
async fn a_preset_from_a_skewed_client_clock_snoozes_for_its_own_length() {
    let fixture = Fixture::new();
    let o = &fixture.orchestrator;
    let thread = fixture.thread(ThreadStatus::Idle);
    let now = chrono::Utc::now();

    // Client clock two hours behind this machine: its 30 minute preset reads
    // as already past here, and used to be refused outright.
    let client_now = now - chrono::Duration::hours(2);
    let mut params = snooze_update(&thread, Some(Some(client_now + chrono::Duration::minutes(30))), None);
    params.snooze_client_now = Some(client_now);
    let snoozed = o.update_thread_fields(params).unwrap();
    let until = snoozed.snoozed_until.unwrap();
    assert!(until > now + chrono::Duration::minutes(29) && until < now + chrono::Duration::minutes(31), "30 minutes from here, got {until}");

    // Client clock three hours ahead: the preset must not stretch to match.
    let client_now = now + chrono::Duration::hours(3);
    let mut params = snooze_update(&thread, Some(Some(client_now + chrono::Duration::minutes(30))), None);
    params.snooze_client_now = Some(client_now);
    let snoozed = o.update_thread_fields(params).unwrap();
    let until = snoozed.snoozed_until.unwrap();
    assert!(until > now + chrono::Duration::minutes(29) && until < now + chrono::Duration::minutes(31), "still 30 minutes, got {until}");
}

#[tokio::test]
async fn indefinite_snooze_never_wakes_by_time_and_manual_wake_clears_it() {
    let fixture = Fixture::new();
    let o = &fixture.orchestrator;
    let thread = fixture.thread(ThreadStatus::Idle);

    let snoozed = o.update_thread_fields(snooze_update(&thread, None, Some(true))).unwrap();
    assert!(snoozed.snoozed_indefinitely && snoozed.snoozed_until.is_none());
    assert_eq!(o.sweep_snoozed_at(chrono::Utc::now() + chrono::Duration::days(365)).unwrap(), 0);

    let woke = o.update_thread_fields(snooze_update(&thread, Some(None), Some(false))).unwrap();
    assert!(!woke.snoozed_indefinitely && woke.snoozed_until.is_none());
    assert!(woke.snooze_woke_at.is_none(), "a manual wake needs no reminder marker");
}

#[tokio::test]
async fn snooze_validation_refuses_conflicts_past_deadlines_and_archived_threads() {
    let fixture = Fixture::new();
    let o = &fixture.orchestrator;
    let thread = fixture.thread(ThreadStatus::Idle);
    let future = chrono::Utc::now() + chrono::Duration::hours(1);
    assert!(o.update_thread_fields(snooze_update(&thread, Some(Some(future)), Some(true))).is_err(), "timed and indefinite conflict");
    let past = chrono::Utc::now() - chrono::Duration::minutes(1);
    assert!(o.update_thread_fields(snooze_update(&thread, Some(Some(past)), None)).is_err(), "a past deadline is refused");
    assert!(fixture.store.thread_get(thread.id).unwrap().unwrap().snoozed_until.is_none(), "a refused snooze changes nothing");

    o.archive_thread(thread.id).await.unwrap();
    assert!(o.update_thread_fields(snooze_update(&thread, None, Some(true))).is_err(), "archived threads cannot snooze");
}

#[tokio::test]
async fn archiving_ends_a_snooze_and_archive_undo_restores_the_exact_place() {
    let fixture = Fixture::new();
    let o = &fixture.orchestrator;
    let thread = fixture.thread(ThreadStatus::Idle);
    o.update_thread_fields(snooze_update(&thread, None, Some(true))).unwrap();

    o.archive_thread(thread.id).await.unwrap();
    let archived = fixture.store.thread_get(thread.id).unwrap().unwrap();
    assert_eq!(archived.status, ThreadStatus::Archived);
    assert!(!archived.snoozed_indefinitely, "archiving ends the snooze");

    // Undo: the pre-archive updated_at comes back, so lists sort it into its
    // exact prior place; an explicit unarchive goes to the top instead.
    let back = o.unarchive_thread_restoring(thread.id, Some(thread.updated_at)).unwrap();
    assert_eq!(back.updated_at, thread.updated_at);
    assert_eq!(back.status, ThreadStatus::Idle);
    o.archive_thread(thread.id).await.unwrap();
    let top = o.unarchive_thread(thread.id).unwrap();
    assert!(top.updated_at > thread.updated_at, "explicit unarchive keeps go-to-top");
}

#[tokio::test]
async fn a_failure_wakes_a_snoozed_thread_early() {
    let fixture = Fixture::new();
    let o = &fixture.orchestrator;
    let thread = fixture.thread(ThreadStatus::Idle);
    o.update_thread_fields(snooze_update(&thread, None, Some(true))).unwrap();

    o.emit(thread.id, None, EventPayload::TurnFailed { error: "boom".into(), problem: None, usage: None, cost_usd: None }).unwrap();
    let woke = fixture.store.thread_get(thread.id).unwrap().unwrap();
    assert!(!woke.snoozed_indefinitely, "a failure never waits behind a snooze");
    assert!(woke.snooze_woke_at.is_none(), "an early wake needs no reminder marker");
}

#[tokio::test]
async fn pinning_is_quiet_so_undo_restores_pin_order() {
    let fixture = Fixture::new();
    let o = &fixture.orchestrator;
    let thread = fixture.thread(ThreadStatus::Idle);
    let mut params = snooze_update(&thread, None, None);
    params.pinned = Some(true);
    let pinned = o.update_thread_fields(params).unwrap();
    assert!(pinned.pinned);
    assert_eq!(pinned.updated_at, thread.updated_at, "pinning keeps the thread's place");
    let mut params = snooze_update(&thread, None, None);
    params.pinned = Some(false);
    let unpinned = o.update_thread_fields(params).unwrap();
    assert!(!unpinned.pinned);
    assert_eq!(unpinned.updated_at, thread.updated_at);
}
