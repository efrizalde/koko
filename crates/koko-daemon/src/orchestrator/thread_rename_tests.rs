// `koko_thread_rename` (#416). Included into `orchestrator::tests`, after
// `inbound_tests.rs`, so the forwarded case can share its two-daemon `Pair`.

fn title_update(thread_id: Uuid, title: &str) -> methods::ThreadsUpdateParams {
    methods::ThreadsUpdateParams {
        thread_id,
        title: Some(title.into()),
        pinned: None,
        permission_mode: None,
        model: None,
        effort: None,
        keep_out_of_older: None,
        diff_layout: None,
        tags: None,
        snoozed_until: None,
        snooze_indefinitely: None,
        snooze_client_now: None,
        move_out_of_older: false,
        settle: false,
        interaction_mode: None,
        promote_side_chat: false,
    }
}

#[tokio::test]
async fn an_agent_renames_its_own_thread_and_no_other() {
    let fixture = Fixture::new();
    let (thread, live) = fixture.tool_thread(PermissionMode::Supervised).await;
    let other = fixture.thread(ThreadStatus::Idle);

    let renamed = fixture
        .tool(&thread, &live, "r1", "koko_thread_rename", json!({"title": "  Fix the login redirect  "}))
        .await
        .unwrap();
    assert_eq!(renamed["thread_id"], json!(thread.id));
    assert_eq!(renamed["title"], json!("Fix the login redirect"), "the title is trimmed: {renamed}");
    assert_eq!(renamed["previous_title"], json!("Fixture"));
    assert_eq!(renamed["renamed"], json!(true));
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().title, "Fix the login redirect");
    assert_eq!(fixture.store.thread_get(other.id).unwrap().unwrap().title, "Fixture", "no other thread moved");
    // Clients learn it the way they learn every title: a thread_updated event.
    let published = fixture.store.events_for_thread(thread.id).unwrap().into_iter().any(|event| {
        matches!(&event.payload, EventPayload::ThreadUpdated { thread: updated } if updated.title == "Fix the login redirect")
    });
    assert!(published, "the rename is published as thread_updated");

    // Naming a thread locally is refused, even its own: the tool is bound to
    // the caller, so there is no cross-thread rename through it.
    for target in [other.id, thread.id] {
        let error = fixture
            .tool(&thread, &live, "r2", "koko_thread_rename", json!({"title": "Hijacked", "thread_id": target}))
            .await
            .unwrap_err()
            .to_string();
        assert!(error.contains("no thread_id"), "{error}");
    }
    assert_eq!(fixture.store.thread_get(other.id).unwrap().unwrap().title, "Fixture");
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().title, "Fix the login redirect");

    // The same title again is a quiet no-op, not another event.
    let again = fixture
        .tool(&thread, &live, "r3", "koko_thread_rename", json!({"title": "Fix the login redirect"}))
        .await
        .unwrap();
    assert_eq!(again["renamed"], json!(false));
}

#[tokio::test]
async fn a_rename_rejects_empty_overlong_and_multiline_titles() {
    let fixture = Fixture::new();
    let (thread, live) = fixture.tool_thread(PermissionMode::Supervised).await;
    for (title, expected) in [
        ("", "must not be empty"),
        ("   ", "must not be empty"),
        (&"x".repeat(81), "at most 80 characters"),
        ("Two\nlines", "one line"),
    ] {
        let error = fixture
            .tool(&thread, &live, "bad", "koko_thread_rename", json!({"title": title}))
            .await
            .unwrap_err()
            .to_string();
        assert!(error.contains(expected), "{title:?}: {error}");
    }
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().title, "Fixture", "a refused rename writes nothing");
    // Exactly at the cap is fine.
    let longest = "y".repeat(80);
    fixture.tool(&thread, &live, "ok", "koko_thread_rename", json!({"title": longest})).await.unwrap();
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().title, longest);
}

#[tokio::test]
async fn a_hand_set_title_is_not_replaced_without_the_user_asking() {
    let fixture = Fixture::new();
    let (thread, live) = fixture.tool_thread(PermissionMode::Supervised).await;

    // The person renames in a client (`threads.update`).
    fixture.orchestrator.update_session_fields(title_update(thread.id, "My own name for this")).await.unwrap();
    assert!(fixture.store.thread_title_set_by_hand(thread.id).unwrap());

    let error = fixture
        .tool(&thread, &live, "h1", "koko_thread_rename", json!({"title": "Agent's better idea"}))
        .await
        .unwrap_err()
        .to_string();
    assert!(error.contains("set this thread's title by hand") && error.contains("user_requested"), "{error}");
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().title, "My own name for this");

    // When the user asked, the rename goes through and the title is the
    // agent's from then on: a later goal change needs no fresh ask.
    let renamed = fixture
        .tool(&thread, &live, "h2", "koko_thread_rename", json!({"title": "Agent's better idea", "user_requested": true}))
        .await
        .unwrap();
    assert_eq!(renamed["renamed"], json!(true));
    assert!(!fixture.store.thread_title_set_by_hand(thread.id).unwrap());
    fixture.tool(&thread, &live, "h3", "koko_thread_rename", json!({"title": "Goal moved on"})).await.unwrap();

    // A regenerated title also clears the mark: it is not hand-set.
    fixture.orchestrator.update_session_fields(title_update(thread.id, "By hand again")).await.unwrap();
    fixture.orchestrator.update_thread_fields(title_update(thread.id, "Regenerated")).unwrap();
    assert!(!fixture.store.thread_title_set_by_hand(thread.id).unwrap());
    fixture.tool(&thread, &live, "h4", "koko_thread_rename", json!({"title": "After regeneration"})).await.unwrap();
}

#[test]
fn the_rename_tool_takes_no_thread_id_and_says_when_to_use_it() {
    let definitions = crate::app_tools::native_tool_definitions();
    let rename = definitions.iter().find(|tool| tool.name == "koko_thread_rename").expect("rename tool");
    let properties = rename.input_schema["properties"].as_object().unwrap();
    assert!(!properties.contains_key("thread_id"), "locally there is no identifier to target another thread");
    assert!(!properties.contains_key("machine"), "machine arrives only with a network");
    assert_eq!(rename.input_schema["required"], json!(["title"]));
    for expected in ["user asks", "goal", "do not rename routinely", "set the current title by hand"] {
        assert!(rename.description.contains(expected), "description misses {expected:?}: {}", rename.description);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_forwarded_rename_needs_a_thread_id_and_follows_the_fence() {
    let Some(p) = Pair::new().await else { return };
    p.set_mode(PermissionMode::Auto);

    // The calling side refuses before anything is sent.
    let error = p.on_b("koko_thread_rename", json!({"title": "No target"})).await.unwrap_err().to_string();
    assert!(error.contains("thread_id"), "{error}");
    assert!(p.inbound_on_b().is_empty(), "nothing reached machine b");

    // The serving side refuses a call that arrives without one anyway.
    let error = p.serve_on_b(p.call_params("koko_thread_rename", json!({"title": "No target"}), PermissionMode::Auto)).await.unwrap_err();
    assert!(error.message.contains("thread_id is required"), "{error:?}");

    // Two threads on b: one machine a started, one the user's own.
    let project = p.b.state.store.projects_list().unwrap().into_iter().find(|project| project.name == "repo-b").unwrap();
    let own = |title: &str, origin: Option<Origin>| {
        let now = chrono::Utc::now();
        Thread {
            roots: Vec::new(),
            id: Uuid::now_v7(),
            project_id: project.id,
            title: title.into(),
            provider: ProviderInstance::default_for(ProviderKind::ClaudeCode),
            model: None,
            effort: None,
            permission_mode: PermissionMode::Supervised,
            status: ThreadStatus::Idle,
            worktree: None,
            cwd: project.path.clone(),
            provider_session_id: None,
            pinned: false,
            created_at: now,
            updated_at: now,
            last_seq: 0,
            parent_thread_id: None,
            coordinator_project_id: None,
            origin,
            inbound: None,
            moved: None,
            older_at: None,
            keep_out_of_older: false,
                snoozed_until: None,
                snoozed_indefinitely: false,
                snooze_woke_at: None,
                last_turn_attention: None,
                recap: None,
                problem: None,
                archived_with: None,
            diff_layout: None,
            interaction_mode: Default::default(),
            branch: None,
            tags: Vec::new(),
            latest_reply_preview: None,
            next_turn_target: None,
            quoted_from: None,
            comparison_group_id: None,
            read_only: false,
            subagent: None,
            delegation: None,
            members: Vec::new(),
            forked_from: None,
        }
    };
    let started_by_a = own(
        "Started by a",
        Some(Origin {
            machine_id: p.a.id(),
            machine_name: "a".into(),
            thread_id: Some(p.parent.id),
            operation_id: Uuid::now_v7(),
            kind: OriginKind::Composer,
            permission_cap: PermissionMode::Auto,
            hops: vec![p.a.id()],
        }),
    );
    let users = own("The user's thread on b", None);
    for thread in [&started_by_a, &users] {
        p.b.state.store.thread_upsert(thread).unwrap();
    }

    // Below Full access the fence keeps a forwarded rename off the user's thread.
    let error = p
        .serve_on_b(p.call_params(
            "koko_thread_rename",
            json!({"thread_id": users.id, "title": "Renamed from a"}),
            PermissionMode::Auto,
        ))
        .await
        .unwrap_err();
    assert_eq!(error.code, codes::FORBIDDEN, "{error:?}");
    assert_eq!(p.b.state.store.thread_get(users.id).unwrap().unwrap().title, "The user's thread on b");

    // Its own work it may rename, through the whole calling path.
    let renamed = p.on_b("koko_thread_rename", json!({"thread_id": started_by_a.id, "title": "Renamed from a"})).await.unwrap();
    assert_eq!(renamed["renamed"], json!(true), "{renamed}");
    assert_eq!(p.b.state.store.thread_get(started_by_a.id).unwrap().unwrap().title, "Renamed from a");
}
