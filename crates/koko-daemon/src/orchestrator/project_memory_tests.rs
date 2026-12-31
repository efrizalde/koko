// Included into the parent fixture module: chats and the project memory experiment (`project_memory.rs`).

fn turn_project_memory(fixture: &Fixture, enabled: bool) {
    let mut settings = fixture.orchestrator.inner.settings.get();
    settings.project_memory.enabled = enabled;
    fixture.orchestrator.inner.settings.set(settings).unwrap();
}

/// A turn of `thread` in which the user says `text`, run to its end.
fn memory_turn(fixture: &Fixture, thread: &Thread, text: &str) -> TurnId {
    let turn_id = Uuid::now_v7();
    let started = EventPayload::TurnStarted {
        message_id: Uuid::now_v7(),
        message: UserMessage::text(text),
        interaction_mode: InteractionMode::Default,
    };
    fixture.orchestrator.emit(thread.id, Some(turn_id), started).unwrap();
    let ended = EventPayload::TurnCompleted {
        stop_reason: StopReason::Completed,
        usage: Usage::default(),
        cost_usd: None,
        duration_ms: 1,
        terminal_message_id: None,
        quiet: false,
    };
    fixture.orchestrator.emit(thread.id, Some(turn_id), ended).unwrap();
    turn_id
}

/// The project's memory once it holds `count` entries: learning runs after the turn, on its own thread.
async fn memories(fixture: &Fixture, count: usize) -> Vec<String> {
    let mut titles = Vec::new();
    for _ in 0..200 {
        let entries = fixture.orchestrator.project_memory().list(fixture.project.id).unwrap();
        titles = entries.into_iter().map(|entry| entry.title).collect();
        if titles.len() == count {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    titles
}

async fn starts_with(fixture: &Fixture, thread: &Thread) -> String {
    // As a spawn does: warm the index first, then read the instructions.
    fixture.orchestrator.warm_project_memory(thread).await;
    fixture.orchestrator.session_instructions(thread).unwrap().map(|instructions| instructions.text).unwrap_or_default()
}

#[tokio::test]
async fn project_memory_is_off_until_the_user_turns_it_on() {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Idle);
    memory_turn(&fixture, &thread, "never round before tax");
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    assert!(!fixture.root.join("memory").join("projects.sqlite").exists(), "nothing is learned or written");
    assert_eq!(starts_with(&fixture, &thread).await, "");
    let (live, _) = fixture.active_app_tool_session(&thread).await;
    let error = fixture.tool(&thread, &live, "one", "koko_project_memory", json!({ "action": "search", "query": "tax" })).await.unwrap_err();
    assert!(error.to_string().contains("Project memory is off"), "{error}");
}

#[tokio::test]
async fn what_one_agent_learns_every_agent_in_the_project_starts_with() {
    let fixture = Fixture::new();
    turn_project_memory(&fixture, true);
    let claude = fixture.thread(ThreadStatus::Idle);
    memory_turn(&fixture, &claude, "never round before tax");
    assert_eq!(memories(&fixture, 1).await, ["never round before tax"]);

    let codex = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Codex);
    let text = starts_with(&fixture, &codex).await;
    assert!(text.contains("never round before tax") && text.contains("koko_project_memory"), "{text}");
    assert!(!Orchestrator::without_project_memory_tool(text).contains("koko_project_memory"), "a session without the tool is not told of it");
    let (live, _) = fixture.active_app_tool_session(&codex).await;
    let found = fixture.tool(&codex, &live, "one", "koko_project_memory", json!({ "action": "search", "query": "tax" })).await.unwrap();
    assert!(found.to_string().contains("never round before tax"), "{found}");

    // A Pal and a free chat have none.
    let pal = codex_pal(&fixture, "Mira");
    let pal_thread = fixture.orchestrator.pal_open(pal.id).await.unwrap().thread_id;
    let pal_thread = fixture.store.thread_get(pal_thread).unwrap().unwrap();
    assert!(!starts_with(&fixture, &pal_thread).await.contains("never round"));

    // Turned off, sessions stop starting with it, and what was saved stays for the user.
    turn_project_memory(&fixture, false);
    assert_eq!(starts_with(&fixture, &codex).await, "");
    assert_eq!(memories(&fixture, 1).await.len(), 1);
    fixture.orchestrator.shutdown().await;
}

#[tokio::test]
async fn a_rewound_turn_and_a_removed_project_take_their_memories_along() {
    let fixture = Fixture::new();
    turn_project_memory(&fixture, true);
    let thread = fixture.thread(ThreadStatus::Idle);
    memory_turn(&fixture, &thread, "never round before tax");
    assert_eq!(memories(&fixture, 1).await.len(), 1);
    let turn_id = memory_turn(&fixture, &thread, "always use tabs in this repo");
    assert_eq!(memories(&fixture, 2).await.len(), 2);
    let reverted = EventPayload::WorkspaceReverted {
        to_turn_id: turn_id,
        commit: "abc".into(),
        files_restored: false,
        conversation: RewindConversation::Unchanged,
        removed_turn_ids: vec![turn_id],
    };
    fixture.orchestrator.emit(thread.id, Some(turn_id), reverted).unwrap();
    assert_eq!(memories(&fixture, 1).await, ["never round before tax"]);

    fixture.orchestrator.remove_project(fixture.project.id).unwrap();
    assert!(memories(&fixture, 0).await.is_empty());
}

#[tokio::test]
async fn an_agent_started_by_another_reads_the_memory_and_does_not_speak_for_the_user() {
    let fixture = Fixture::new();
    turn_project_memory(&fixture, true);
    let mut child = fixture.thread(ThreadStatus::Idle);
    child.subagent = Some(serde_json::from_value(json!({ "task_id": "t", "root_thread_id": Uuid::now_v7(), "parent_turn_id": Uuid::now_v7(), "status": "running", "started_at": chrono::Utc::now() })).unwrap());
    fixture.store.thread_upsert(&child).unwrap();
    memory_turn(&fixture, &child, "always use tabs in this repo");
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(memories(&fixture, 0).await.is_empty());
    let save = json!({ "action": "save", "kind": "decision", "title": "Use tabs" });
    let error = fixture.orchestrator.execute_project_memory(&child, save).await.unwrap_err();
    assert!(error.to_string().contains("can read this memory"), "{error}");
}
