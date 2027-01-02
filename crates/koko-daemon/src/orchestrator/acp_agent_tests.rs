// An ACP agent's turn through the real orchestrator and the generic ACP driver, against a replay of a
// recorded session (`acp_fixtures/`): the V1 recording (Koko offers V2 and falls back) and the V2 one.
// Included into `orchestrator::tests` for its fixture.

/// The replay agent of `recording` as one ACP account of this fixture, with the driver that runs it.
/// `program` is the agent's file name, which picks its quirks.
#[cfg(unix)]
fn acp_fixture(recording: &str, program: &str) -> (Fixture, ProviderInstance, std::path::PathBuf) {
    let mut drivers = DriverRegistry::default();
    let probe_cache = std::env::temp_dir().join(format!("koko-acp-cache-{}", Uuid::now_v7()));
    drivers.register(Arc::new(koko_drivers::acp_agent::AcpAgentDriver::new(Some(&probe_cache))));
    let fixture = Fixture::with_drivers(drivers);
    std::fs::create_dir_all(&fixture.root).unwrap();
    let agent = fixture.root.join(program);
    koko_protocol::process::write_executable(&agent, include_str!("acp_fixtures/replay.py")).unwrap();
    let recording_path = fixture.root.join("echo-agent.json");
    std::fs::write(&recording_path, recording).unwrap();
    let recording = recording_path;
    let mut settings = fixture.orchestrator.inner.settings.get();
    settings.providers.entry(ProviderKind::Acp).or_default().accounts.insert(
        "echo".into(),
        ProviderAccount {
            name: "Echo".into(),
            directory: fixture.root.join("echo-account").to_string_lossy().into_owned(),
            acp: Some(AcpAgent {
                source: AcpAgentSource::Local,
                program: agent.to_string_lossy().into_owned(),
                args: vec!["--fixture".into(), recording.to_string_lossy().into_owned()],
                ..Default::default()
            }),
            ..Default::default()
        },
    );
    fixture.orchestrator.inner.settings.set(settings).unwrap();
    (fixture, ProviderInstance { kind: ProviderKind::Acp, instance: "echo".into() }, probe_cache)
}

fn acp_create(project: &Project, provider: &ProviderInstance, mode: PermissionMode) -> methods::ThreadsCreateParams {
    methods::ThreadsCreateParams { provider: provider.clone(), permission_mode: Some(mode), ..antigravity_create(project, Some(mode)) }
}

/// What the replay agent received, in order.
#[cfg(unix)]
fn acp_received(root: &std::path::Path) -> Vec<serde_json::Value> {
    let received = std::fs::read_to_string(root.join("acp-received.jsonl")).unwrap_or_default();
    received.lines().filter_map(|line| serde_json::from_str(line).ok()).collect()
}

/// Koko's `initialize` offers V2 in its shape and V1 in its own.
#[cfg(unix)]
fn assert_offers_v2(received: &[serde_json::Value]) {
    let init = received.iter().find(|message| message["method"] == "initialize").expect("initialize");
    let params = &init["params"];
    assert_eq!(params["protocolVersion"], 2, "{params}");
    assert_eq!(params["info"]["name"], "koko");
    assert_eq!(params["clientInfo"]["name"], "koko");
    assert!(params["capabilities"].is_object() && params["clientCapabilities"].is_object(), "{params}");
}

/// What the replay agent was told for each of its permission requests, by tool call.
#[cfg(unix)]
fn acp_answers(root: &std::path::Path) -> Vec<(String, String)> {
    let received = std::fs::read_to_string(root.join("acp-received.jsonl")).unwrap_or_default();
    received
        .lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .filter(|message| message["id"].as_str().is_some_and(|id| id.starts_with("agent-")))
        .map(|message| (message["id"].as_str().unwrap().to_owned(), message["result"]["outcome"]["optionId"].as_str().unwrap_or("cancelled").to_owned()))
        .collect()
}

#[cfg(unix)]
async fn acp_turn(fixture: &Fixture, thread: &Thread, text: &str, approve: bool) -> (usize, Thread) {
    let mut events = fixture.orchestrator.inner.events.subscribe();
    fixture.orchestrator.send(thread.id, UserMessage::text(text)).await.unwrap();
    let mut cards = 0;
    let settled = tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            let event = events.recv().await.expect("events");
            if event.thread_id != thread.id {
                continue;
            }
            match event.payload {
                EventPayload::ApprovalRequested { approval } => {
                    cards += 1;
                    assert!(approve, "a card in a mode that answers by itself: {approval:?}");
                    fixture.orchestrator.respond_approval(approval.id, ApprovalDecision::AllowOnce).await.unwrap();
                }
                // The turn's end: idle again, with the agent's session bound.
                EventPayload::ThreadUpdated { thread } if thread.status == ThreadStatus::Idle && thread.provider_session_id.is_some() => {
                    return thread;
                }
                _ => {}
            }
        }
    })
    .await
    .expect("the ACP turn settled");
    (cards, settled)
}

#[cfg(unix)]
#[tokio::test]
async fn an_acp_agent_runs_a_recorded_turn_and_its_requests_follow_the_permission_mode() {
    let (fixture, echo, cache) = acp_fixture(include_str!("acp_fixtures/echo-agent.json"), "replay.py");

    // Supervised: the read never waits; the edit outside the workspace is the one card, answered once.
    let supervised = fixture.orchestrator.create_thread(acp_create(&fixture.project, &echo, PermissionMode::Supervised)).await.unwrap();
    let (cards, settled) = acp_turn(&fixture, &supervised, "hello", true).await;
    assert_eq!(cards, 1, "only the edit asks");
    assert_eq!(settled.provider_session_id.as_deref(), Some("echo-session-1"));
    assert_eq!(acp_answers(&fixture.root), [("agent-1".to_string(), "read-once".to_string()), ("agent-2".to_string(), "edit-once".to_string())]);
    // Offered V2, answered in V1's shape: the session ran on V1.
    let received = acp_received(&fixture.root);
    assert_offers_v2(&received);
    assert!(received.iter().any(|message| message["method"] == "session/set_mode"), "V1 sets the mode itself");
    let text: String = fixture
        .store
        .events_for_thread(supervised.id)
        .unwrap()
        .into_iter()
        .filter_map(|event| match event.payload {
            EventPayload::AssistantTextDelta { delta, .. } => Some(delta),
            _ => None,
        })
        .collect();
    assert!(text.ends_with("echo: hello"), "the agent's answer reached the thread: {text:?}");
    let events = fixture.store.events_for_thread(supervised.id).unwrap();
    // Each of the agent's message ids is its own block, on V1 too (T3 Code's `appendText`).
    let transcript = fixture.store.project_transcript_through(supervised.id, events.last().expect("events").seq).unwrap();
    let answers: Vec<&str> = transcript
        .iter()
        .filter_map(|entry| match entry {
            TranscriptEntry::Assistant { text, .. } if !text.is_empty() => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(answers, ["Edited.", "echo: hello"], "{transcript:?}");
    // The edit's old and new text are the patch the transcript draws (T3 Code's `structuredPatch`).
    let edit = events
        .iter()
        .find_map(|event| match &event.payload {
            EventPayload::ToolCallCompleted { tool_call_id, output, .. } if tool_call_id == "edit-1" => Some(output.clone()),
            _ => None,
        })
        .expect("the edit finished");
    assert_eq!(
        edit["diff"],
        "--- /tmp/koko-acp-outside.txt\n+++ /tmp/koko-acp-outside.txt\n@@ -1,1 +1,1 @@\n-before\n+after\n",
        "{edit}"
    );
    // A generic agent's standard prompt usage is the turn's, with no per-agent allowlist: ACP's
    // input counts the 100 cached tokens Koko keeps apart.
    let usage = events.iter().find_map(|event| match &event.payload {
        EventPayload::TurnCompleted { usage, .. } => Some(usage.clone()),
        _ => None,
    });
    assert_eq!(usage.map(|usage| (usage.input_tokens, usage.cache_read_tokens, usage.output_tokens)), Some((20, 100, 30)));

    // Full access: nothing asks, and the agent gets "allow once", never a lasting grant.
    std::fs::remove_file(fixture.root.join("acp-received.jsonl")).unwrap();
    let full = fixture.orchestrator.create_thread(acp_create(&fixture.project, &echo, PermissionMode::FullAccess)).await.unwrap();
    let (cards, _) = acp_turn(&fixture, &full, "again", false).await;
    assert_eq!(cards, 0);
    assert_eq!(acp_answers(&fixture.root), [("agent-1".to_string(), "read-once".to_string()), ("agent-2".to_string(), "edit-once".to_string())]);

    // The session taught Koko the agent's models and modes, for the picker before the next one starts.
    let learned = koko_drivers::acp_agent::Learned::read(&cache.join("acp-agents/echo.json"));
    assert_eq!(learned.models.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["echo-small", "echo-large"]);
    assert_eq!(learned.modes, ["default", "yolo"]);
    assert_eq!(learned.capabilities.as_ref().and_then(|c| c.agent_name.as_deref()), Some("Echo"));
    assert_eq!(learned.capabilities.as_ref().map(|c| c.protocol_version), Some(1));
    let _ = std::fs::remove_dir_all(&cache);
    fixture.orchestrator.shutdown().await;
}

#[cfg(unix)]
#[tokio::test]
async fn a_v1_glm_agent_records_its_prompts_usage_as_the_turns() {
    // The prompt answer reports the prompt's own usage; the V1 types drop it, the wire keeps it.
    let (fixture, echo, cache) = acp_fixture(include_str!("acp_fixtures/echo-agent.json"), "glm-acp-agent");
    let thread = fixture.orchestrator.create_thread(acp_create(&fixture.project, &echo, PermissionMode::FullAccess)).await.unwrap();
    acp_turn(&fixture, &thread, "hello", false).await;
    let usage = fixture
        .store
        .events_for_thread(thread.id)
        .unwrap()
        .into_iter()
        .find_map(|event| match event.payload {
            EventPayload::TurnCompleted { usage, .. } => Some(usage),
            _ => None,
        })
        .expect("the prompt's answer ended the turn");
    // ACP's input counts the 100 cached tokens Koko keeps apart.
    assert_eq!((usage.input_tokens, usage.cache_read_tokens, usage.output_tokens), (20, 100, 30), "{usage:?}");
    let _ = std::fs::remove_dir_all(&cache);
    fixture.orchestrator.shutdown().await;
}

#[cfg(unix)]
#[tokio::test]
async fn an_acp_v2_agent_runs_the_recorded_turn_through_the_same_session() {
    // A V2 agent: `idle` settles the turn with its usage.
    let (fixture, echo, cache) = acp_fixture(include_str!("acp_fixtures/echo-agent-v2.json"), "glm-acp-agent");

    let supervised = fixture.orchestrator.create_thread(acp_create(&fixture.project, &echo, PermissionMode::Supervised)).await.unwrap();
    let (cards, settled) = acp_turn(&fixture, &supervised, "hello", true).await;
    assert_eq!(cards, 1, "only the edit asks");
    assert_eq!(settled.provider_session_id.as_deref(), Some("echo-session-2"));
    assert_eq!(acp_answers(&fixture.root), [("agent-1".to_string(), "read-once".to_string()), ("agent-2".to_string(), "edit-once".to_string())]);

    let received = acp_received(&fixture.root);
    assert_offers_v2(&received);
    // V2 has no `session/set_mode`: the mode is its config option.
    assert!(!received.iter().any(|message| message["method"] == "session/set_mode"));
    let mode = received
        .iter()
        .find(|message| message["method"] == "session/set_config_option" && message["params"]["configId"] == "mode")
        .expect("the mode is set through its option");
    assert_eq!(mode["params"]["type"], "id");

    let events = fixture.store.events_for_thread(supervised.id).unwrap();
    let text: String = events
        .iter()
        .filter_map(|event| match &event.payload {
            EventPayload::AssistantTextDelta { delta, .. } => Some(delta.as_str()),
            _ => None,
        })
        .collect();
    assert!(text.ends_with("echo: dra"), "what streamed: {text:?}");
    // The whole message replaced the streamed draft (T3 Code's `replaceText`): shown once, not appended.
    let transcript = fixture.store.project_transcript_through(supervised.id, events.last().expect("events").seq).unwrap();
    let answers: Vec<&str> = transcript
        .iter()
        .filter_map(|entry| match entry {
            TranscriptEntry::Assistant { text, .. } if !text.is_empty() => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(answers, ["echo: hello"], "{transcript:?}");
    let tools: Vec<&str> = events
        .iter()
        .filter_map(|event| match &event.payload {
            EventPayload::ToolCallStarted { call, .. } => Some(call.id.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(tools, ["read-1", "edit-1"], "each call starts at its first update");
    let read = events
        .iter()
        .find_map(|event| match &event.payload {
            EventPayload::ToolCallCompleted { tool_call_id, output, .. } if tool_call_id == "read-1" => Some(output.to_string()),
            _ => None,
        })
        .expect("the read finished");
    assert!(read.contains("# Fixture"), "the streamed content reached the result: {read}");
    // The edit's patch is the diff the transcript draws, its file named by the Git headers added to the bare hunk.
    let edit = events
        .iter()
        .find_map(|event| match &event.payload {
            EventPayload::ToolCallCompleted { tool_call_id, output, .. } if tool_call_id == "edit-1" => Some(output.clone()),
            _ => None,
        })
        .expect("the edit finished");
    assert_eq!(
        edit["diff"],
        "diff --git \"a//tmp/koko-acp-outside.txt\" \"b//tmp/koko-acp-outside.txt\"\n--- \"a//tmp/koko-acp-outside.txt\"\n+++ \"b//tmp/koko-acp-outside.txt\"\n@@ -1 +1 @@\n-before\n+after\n",
        "{edit}"
    );
    // `idle` ended the turn with the prompt's usage: ACP's input counts the 100 cached tokens Koko keeps apart.
    let usage = events
        .iter()
        .find_map(|event| match &event.payload {
            EventPayload::TurnCompleted { usage, .. } => Some(usage.clone()),
            _ => None,
        })
        .expect("state_update idle ended the turn");
    assert_eq!((usage.input_tokens, usage.cache_read_tokens, usage.output_tokens), (20, 100, 30), "{usage:?}");

    let learned = koko_drivers::acp_agent::Learned::read(&cache.join("acp-agents/echo.json"));
    assert_eq!(learned.modes, ["default", "yolo"], "modes from the mode option");
    let capabilities = learned.capabilities.expect("capabilities");
    assert_eq!((capabilities.protocol_version, capabilities.agent_name.as_deref()), (2, Some("Echo")));
    let _ = std::fs::remove_dir_all(&cache);
    fixture.orchestrator.shutdown().await;
}

#[cfg(unix)]
#[tokio::test]
async fn an_acp_v2_whole_message_after_a_tool_call_replaces_only_its_own_text() {
    // Text, a tool call, text under another message id, then that message whole: the text before the
    // tool stays (T3 Code segments by message id; `replaceText` replaces only its own segment). Then a
    // message that a tool call interrupts, whole after it: it replaces all of its own text, once.
    let (fixture, echo, cache) = acp_fixture(include_str!("acp_fixtures/text-around-tool-v2.json"), "replay.py");
    let thread = fixture.orchestrator.create_thread(acp_create(&fixture.project, &echo, PermissionMode::FullAccess)).await.unwrap();
    acp_turn(&fixture, &thread, "done", false).await;
    let events = fixture.store.events_for_thread(thread.id).unwrap();
    let transcript = fixture.store.project_transcript_through(thread.id, events.last().expect("events").seq).unwrap();
    let answers: Vec<&str> = transcript
        .iter()
        .filter_map(|entry| match entry {
            TranscriptEntry::Assistant { text, .. } if !text.is_empty() => Some(text.as_str()),
            _ => None,
        })
        .collect();
    // The interrupted message is shown once, split where the tool sits (the shared client folds the same).
    assert_eq!(answers, ["Checking the README.", "It says: done", "Then ", "the notes."], "{transcript:#?}");
    let _ = std::fs::remove_dir_all(&cache);
    fixture.orchestrator.shutdown().await;
}

#[cfg(unix)]
#[tokio::test]
async fn a_terminal_sign_in_starts_the_next_chat_on_a_fresh_agent_process() {
    // The echo recording plus session/load, so the fresh process can resume the chat.
    let recording: &'static str = Box::leak(
        include_str!("acp_fixtures/echo-agent.json")
            .replace("\"loadSession\": false", "\"loadSession\": true")
            .replace("\"session/prompt\"", "\"session/load\": { \"echo-session-1\": [] }, \"session/prompt\"")
            .into_boxed_str(),
    );
    let (fixture, echo, cache) = acp_fixture(recording, "replay.py");
    let thread = fixture.orchestrator.create_thread(acp_create(&fixture.project, &echo, PermissionMode::FullAccess)).await.unwrap();
    let initializes = |fixture: &Fixture| {
        acp_received(&fixture.root).iter().filter(|message| message["method"] == "initialize").count()
    };
    acp_turn(&fixture, &thread, "hello", false).await;
    acp_turn(&fixture, &thread, "again", false).await;
    assert_eq!(initializes(&fixture), 1, "the idle process is reused while nothing changed");

    // The terminal sign-in succeeded in its own process: the running agent may never
    // re-read the credentials it wrote, so the next chat starts a fresh process and no
    // authenticate request is sent for the terminal method.
    fixture.orchestrator.note_terminal_sign_in(&echo);
    acp_turn(&fixture, &thread, "after sign-in", false).await;
    assert_eq!(initializes(&fixture), 2, "a fresh agent process started after the terminal sign-in");
    let received = acp_received(&fixture.root);
    assert!(
        !received.iter().any(|message| matches!(message["method"].as_str(), Some("authenticate" | "auth/login"))),
        "no authenticate request for a terminal sign-in: {received:?}"
    );
    let _ = std::fs::remove_dir_all(&cache);
    fixture.orchestrator.shutdown().await;
}

#[tokio::test]
async fn switching_between_acp_agents_pins_instance_and_arms_harness_switch() {
    let fixture = Fixture::new();
    let mut settings = fixture.orchestrator.inner.settings.get();
    let acp = settings.providers.entry(ProviderKind::Acp).or_default();
    for (id, name) in [("copilot", "GitHub Copilot"), ("goose", "Goose")] {
        acp.accounts.insert(
            id.into(),
            ProviderAccount {
                name: name.into(),
                directory: fixture.root.join(id).to_string_lossy().into_owned(),
                acp: Some(AcpAgent { source: AcpAgentSource::Local, program: "echo".into(), ..Default::default() }),
                ..Default::default()
            },
        );
    }
    fixture.orchestrator.inner.settings.set(settings).unwrap();
    let copilot = ProviderInstance { kind: ProviderKind::Acp, instance: "copilot".into() };
    let goose = ProviderInstance { kind: ProviderKind::Acp, instance: "goose".into() };
    let thread = fixture.orchestrator.create_thread(acp_create(&fixture.project, &copilot, PermissionMode::Supervised)).await.unwrap();
    conversation(&fixture, &thread);

    // Even when inherit_account is true, ACP must pin its explicit instance and arm a harness switch.
    let state = fixture
        .orchestrator
        .set_thread_target(methods::ThreadTargetParams {
            thread_id: thread.id,
            target: SessionTarget { provider: goose.clone(), model: None, effort: None },
            inherit_account: true,
        })
        .await
        .unwrap();
    assert_eq!(state.target.provider, goose);
    assert!(state.account_override);
    assert!(state.armed_switch_id.is_some());
    assert!(super::accounts::different_harness(&copilot, &goose));
    assert!(!super::accounts::different_harness(&copilot, &copilot));
    fixture.orchestrator.shutdown().await;
}
