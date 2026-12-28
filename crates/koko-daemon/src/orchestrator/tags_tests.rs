// Included into the parent fixture module: a thread's tags (#307).

fn tags_update(thread: &Thread, tags: Option<Vec<String>>) -> methods::ThreadsUpdateParams {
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
        diff_layout: None,
        tags,
        snoozed_until: None,
        snooze_indefinitely: None,
        snooze_client_now: None,
        interaction_mode: None,
        promote_side_chat: false,
    }
}

#[tokio::test]
async fn tags_are_edited_quietly_normalized_and_cleared() {
    let fixture = Fixture::new();
    let o = &fixture.orchestrator;
    let thread = idle_for_days(&fixture, 10);
    let other = idle_for_days(&fixture, 10);
    assert!(fixture.store.thread_get(thread.id).unwrap().unwrap().tags.is_empty(), "untagged by default");

    let tagged = o
        .update_thread_fields(tags_update(
            &thread,
            Some(vec![" urgent ".into(), "Urgent".into(), "waiting  on review".into(), "".into()]),
        ))
        .unwrap();
    assert_eq!(tagged.tags, ["urgent", "waiting on review"], "trimmed, collapsed, deduped");
    assert_eq!(tagged.updated_at, thread.updated_at, "organizing does not bring the thread to the top");
    assert_eq!(
        fixture.store.thread_get(thread.id).unwrap().unwrap().tags,
        ["urgent", "waiting on review"],
        "kept across a restart read"
    );
    assert!(fixture.store.thread_get(other.id).unwrap().unwrap().tags.is_empty(), "that thread only");
    assert!(
        fixture.store.events_for_thread(thread.id).unwrap().iter().any(|event| matches!(&event.payload,
            EventPayload::ThreadUpdated { thread } if thread.tags == ["urgent", "waiting on review"])),
        "clients hear the edit, so other machines' lists show the chips"
    );

    // Bounds: at most 8 tags, each at most 24 characters, normalized not refused.
    let many: Vec<String> = (0..12).map(|i| format!("tag-{i}-{}", "x".repeat(30))).collect();
    let bounded = o.update_thread_fields(tags_update(&thread, Some(many))).unwrap();
    assert_eq!(bounded.tags.len(), MAX_THREAD_TAGS);
    assert!(bounded.tags.iter().all(|tag| tag.chars().count() <= MAX_THREAD_TAG_CHARS));

    // A stale copy written by another path (a rename) cannot undo the tags.
    let mut stale = thread.clone();
    stale.title = "Renamed".into();
    o.update_thread(stale).unwrap();
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().tags, bounded.tags);

    // An update that does not mention tags leaves them; an empty list clears them.
    o.update_thread_fields(tags_update(&thread, None)).unwrap();
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().tags, bounded.tags);
    let cleared = o.update_thread_fields(tags_update(&thread, Some(Vec::new()))).unwrap();
    assert!(cleared.tags.is_empty());
    assert!(fixture.store.thread_get(thread.id).unwrap().unwrap().tags.is_empty());
}
