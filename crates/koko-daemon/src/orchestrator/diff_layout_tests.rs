// Included into the parent fixture module: a thread's own diff layout (#287).

fn layout_update(thread: &Thread, diff_layout: Option<Option<DiffLayout>>) -> methods::ThreadsUpdateParams {
    methods::ThreadsUpdateParams {
        thread_id: thread.id,
        title: None,
        pinned: None,
        permission_mode: None,
        model: None,
        effort: None,
        keep_out_of_older: None,
        move_out_of_older: false,
        settle: false,
        diff_layout,
        tags: None,
        snoozed_until: None,
        snooze_indefinitely: None,
        snooze_client_now: None,
        interaction_mode: None,
        promote_side_chat: false,
    }
}

#[tokio::test]
async fn a_thread_remembers_its_diff_layout_until_reset_to_the_default() {
    let fixture = Fixture::new();
    let o = &fixture.orchestrator;
    let thread = idle_for_days(&fixture, 10);
    let other = idle_for_days(&fixture, 10);
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().diff_layout, None, "no choice follows the default");

    let chosen = o.update_thread_fields(layout_update(&thread, Some(Some(DiffLayout::Split)))).unwrap();
    assert_eq!(chosen.diff_layout, Some(DiffLayout::Split));
    assert_eq!(chosen.updated_at, thread.updated_at, "a reading preference does not bring the thread to the top");
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().diff_layout, Some(DiffLayout::Split), "kept across a restart read");
    assert_eq!(fixture.store.thread_get(other.id).unwrap().unwrap().diff_layout, None, "that thread only");
    assert!(fixture.store.events_for_thread(thread.id).unwrap().iter().any(|event| matches!(&event.payload,
        EventPayload::ThreadUpdated { thread } if thread.diff_layout == Some(DiffLayout::Split))), "clients hear the choice");

    // A stale copy written by another path (a rename) cannot undo the choice.
    let mut stale = thread.clone();
    stale.title = "Renamed".into();
    o.update_thread(stale).unwrap();
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().diff_layout, Some(DiffLayout::Split));

    // An update that does not mention the layout leaves it; `null` resets it.
    o.update_thread_fields(layout_update(&thread, None)).unwrap();
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().diff_layout, Some(DiffLayout::Split));
    let reset = o.update_thread_fields(layout_update(&thread, Some(None))).unwrap();
    assert_eq!(reset.diff_layout, None, "back to the default");
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().diff_layout, None);
}
