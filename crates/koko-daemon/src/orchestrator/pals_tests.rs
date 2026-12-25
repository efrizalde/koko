// Included into the parent fixture module: Koko Pals (`pals.rs`, #248).

fn codex_pal(fixture: &Fixture, name: &str) -> koko_protocol::Pal {
    let mut capabilities = koko_protocol::PalCapabilities::default();
    capabilities.model.provider = Some(ProviderInstance::default_for(ProviderKind::Codex));
    fixture
        .orchestrator
        .pals()
        .create(koko_protocol::PalsCreateParams { name: name.into(), capabilities: Some(capabilities), ..Default::default() })
        .unwrap()
}

#[tokio::test]
async fn opening_a_pal_creates_one_canonical_free_chat_and_reuses_it() {
    let fixture = Fixture::new();
    let pal = codex_pal(&fixture, "Mira");
    let opened = fixture.orchestrator.pal_open(pal.id).await.unwrap();
    let thread = fixture.store.thread_get(opened.thread_id).unwrap().unwrap();
    assert_eq!(thread.project_id, FREE_CHAT_PROJECT_ID);
    assert_eq!(thread.title, "Mira");
    assert_eq!(opened.pal.canonical_thread_id, Some(thread.id));
    assert_eq!(opened.pal.thread_ids, vec![thread.id]);
    let again = fixture.orchestrator.pal_open(pal.id).await.unwrap();
    assert_eq!(again.thread_id, thread.id, "one canonical conversation");

    // The session gets the persona, not the free-chat default.
    let instructions = fixture.orchestrator.session_instructions(&thread).unwrap().unwrap();
    assert!(instructions.text.contains("Active Koko Pal profile: Mira."));
    assert!(instructions.text.contains("## Pal Memory"));
    // An ordinary free chat gets none.
    let other = fixture.thread(ThreadStatus::Idle);
    assert!(fixture.orchestrator.pals().session_prompt(other.id).is_none());

    // An archived canonical conversation is replaced by a new one; the old stays as history.
    fixture.orchestrator.archive_thread(thread.id).await.unwrap();
    let fresh = fixture.orchestrator.pal_open(pal.id).await.unwrap();
    assert_ne!(fresh.thread_id, thread.id);
    fixture.orchestrator.shutdown().await;
}

#[tokio::test]
async fn a_paused_pal_refuses_new_messages_until_resumed() {
    let fixture = Fixture::new();
    let pal = codex_pal(&fixture, "Mira");
    let opened = fixture.orchestrator.pal_open(pal.id).await.unwrap();
    assert!(fixture.orchestrator.ensure_pal_awake(opened.thread_id).is_ok());
    let paused = fixture.orchestrator.pal_lifecycle(pal.id, PalLifecycleAction::Pause).await.unwrap();
    assert_eq!(paused.status, PalStatus::Paused);
    assert!(fixture.orchestrator.ensure_pal_awake(opened.thread_id).unwrap_err().to_string().contains("paused"));
    fixture.orchestrator.pal_lifecycle(pal.id, PalLifecycleAction::Resume).await.unwrap();
    assert!(fixture.orchestrator.ensure_pal_awake(opened.thread_id).is_ok());
    // Restart with nothing running is a fresh start already.
    fixture.orchestrator.pal_lifecycle(pal.id, PalLifecycleAction::Restart).await.unwrap();
    fixture.orchestrator.shutdown().await;
}

#[tokio::test]
async fn deleting_a_pal_needs_confirmation_and_can_keep_its_conversations() {
    let fixture = Fixture::new();
    let pal = codex_pal(&fixture, "Mira");
    let opened = fixture.orchestrator.pal_open(pal.id).await.unwrap();
    let unconfirmed = koko_protocol::PalsDeleteParams { pal_id: pal.id, confirm: false, keep_threads: false };
    assert!(fixture.orchestrator.pal_delete(unconfirmed).await.is_err());
    let keep = koko_protocol::PalsDeleteParams { pal_id: pal.id, confirm: true, keep_threads: true };
    fixture.orchestrator.pal_delete(keep).await.unwrap();
    assert!(fixture.store.thread_get(opened.thread_id).unwrap().is_some(), "kept as an ordinary chat");
    assert!(fixture.orchestrator.pals().link_of(opened.thread_id).is_none());
    assert!(fixture.orchestrator.pals().get(pal.id).is_err());

    let other = codex_pal(&fixture, "Nova");
    let opened = fixture.orchestrator.pal_open(other.id).await.unwrap();
    let delete = koko_protocol::PalsDeleteParams { pal_id: other.id, confirm: true, keep_threads: false };
    fixture.orchestrator.pal_delete(delete).await.unwrap();
    assert!(fixture.store.thread_get(opened.thread_id).unwrap().is_none(), "deleted with the Pal");
    fixture.orchestrator.shutdown().await;
}

#[tokio::test]
async fn a_pal_routine_runs_in_its_own_conversation() {
    let fixture = Fixture::new();
    let pal = codex_pal(&fixture, "Mira");
    let opened = fixture.orchestrator.pal_open(pal.id).await.unwrap();
    let thread = fixture.store.thread_get(opened.thread_id).unwrap().unwrap();
    let result = fixture
        .orchestrator
        .execute_schedule_propose(
            &thread,
            serde_json::json!({"name": "Morning note", "prompt": "Say good morning", "timing": {"kind": "daily", "time": "09:00"}, "time_zone": "Asia/Jakarta"}),
        )
        .unwrap();
    let id: ScheduleId = serde_json::from_value(result["schedule_id"].clone()).unwrap();
    let schedule = fixture.store.schedule_get(id).unwrap().unwrap();
    assert_eq!(schedule.thread_policy, ScheduleThreadPolicy::Continue);
    assert_eq!(schedule.thread_id, Some(thread.id), "the Pal's conversation is the kept thread");
    fixture.orchestrator.shutdown().await;
}
