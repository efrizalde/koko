// Thread recap tests. Included into `orchestrator::tests` so they can use
// its fixture and event helpers.

/// A driver whose one-shot answers the test scripts, for recap generation.
struct RecapDriver {
    kind: ProviderKind,
    /// Replies in order; an exhausted queue answers with the default recap.
    replies: Arc<std::sync::Mutex<std::collections::VecDeque<std::result::Result<String, String>>>>,
    prompts: Arc<std::sync::Mutex<Vec<String>>>,
    /// When set, one-shot calls wait for this gate before answering.
    gate: Option<Arc<tokio::sync::Notify>>,
}

impl RecapDriver {
    fn answering(reply: &str) -> (Self, Arc<std::sync::Mutex<Vec<String>>>) {
        let prompts = Arc::new(std::sync::Mutex::new(Vec::new()));
        let driver = Self {
            kind: ProviderKind::ClaudeCode,
            replies: Arc::new(std::sync::Mutex::new([Ok(reply.to_string())].into())),
            prompts: prompts.clone(),
            gate: None,
        };
        (driver, prompts)
    }
}

#[async_trait::async_trait]
impl koko_drivers::AgentDriver for RecapDriver {
    fn kind(&self) -> ProviderKind {
        self.kind
    }

    async fn probe(&self, _binary: Option<&PathBuf>) -> ProviderStatus {
        ProviderStatus {
            kind: self.kind,
            display_name: "Recap".into(),
            available: true,
            binary_path: None,
            version: None,
            unavailable_reason: None,
            supported_permission_modes: PermissionMode::ALL.to_vec(),
            supports_fork: false,
            supports_model_switch: false,
            supports_effort_switch: false,
            supported_efforts: vec![],
            models: vec![],
            instances: vec![],
        }
    }

    async fn one_shot(
        &self,
        _cwd: &std::path::Path,
        prompt: &str,
        _binary: Option<&PathBuf>,
        _env: &std::collections::BTreeMap<String, String>,
    ) -> koko_drivers::Result<String> {
        self.prompts.lock().unwrap().push(prompt.to_string());
        if let Some(gate) = &self.gate {
            gate.notified().await;
        }
        match self.replies.lock().unwrap().pop_front() {
            Some(Ok(text)) => Ok(text),
            Some(Err(message)) => Err(koko_drivers::DriverError::Protocol(message)),
            None => Ok("## Objective\nDefault recap.".to_string()),
        }
    }

    async fn spawn(&self, _config: koko_drivers::SessionConfig) -> koko_drivers::Result<koko_drivers::SpawnedSession> {
        Err(koko_drivers::DriverError::Unsupported("sessions".into()))
    }
}

fn recap_fixture(driver: RecapDriver) -> Fixture {
    let mut drivers = DriverRegistry::default();
    drivers.register(Arc::new(driver));
    Fixture::with_drivers(drivers)
}

/// Append one settled turn (request, reply, completion) to the thread.
fn recap_settled_turn(fixture: &Fixture, thread: &Thread, request: &str, reply: &str) -> TurnId {
    let turn_id = Uuid::now_v7();
    let orchestrator = &fixture.orchestrator;
    orchestrator
        .emit(thread.id, Some(turn_id), EventPayload::TurnStarted { message_id: Uuid::now_v7(), message: UserMessage::text(request), interaction_mode: Default::default() })
        .unwrap();
    orchestrator
        .emit(
            thread.id,
            Some(turn_id),
            EventPayload::AssistantMessageCompleted {
                message_id: Uuid::now_v7(),
                origin: EventOrigin::Root,
                text: reply.into(),
                thinking: None,
            },
        )
        .unwrap();
    orchestrator
        .emit(
            thread.id,
            Some(turn_id),
            EventPayload::TurnCompleted {
                stop_reason: StopReason::Completed,
                usage: Usage::default(),
                cost_usd: None,
                duration_ms: 1,
                terminal_message_id: None,
                quiet: false,
            },
        )
        .unwrap();
    turn_id
}

async fn recap_until_settled(fixture: &Fixture, thread_id: ThreadId) -> methods::ThreadRecapState {
    eventually(|| async {
        let state = fixture.orchestrator.thread_recap_state(thread_id).unwrap();
        (!state.generating).then_some(state)
    })
    .await
}

#[tokio::test]
async fn recap_generates_from_settled_history_and_caches_it() {
    let (driver, prompts) = RecapDriver::answering("## Objective\nFix the login redirect.");
    let fixture = recap_fixture(driver);
    let thread = fixture.thread(ThreadStatus::Idle);
    recap_settled_turn(&fixture, &thread, "Fix the login redirect loop", "The redirect loop came from a stale cookie.");
    let second = recap_settled_turn(&fixture, &thread, "Add a regression test", "Added the test; it passes.");

    let started = fixture.orchestrator.start_thread_recap(thread.id).unwrap();
    assert!(started.generating || started.recap.is_some(), "generation starts at once: {started:?}");
    let state = recap_until_settled(&fixture, thread.id).await;
    let recap = state.recap.expect("a recap is cached");
    assert_eq!(recap.text, "## Objective\nFix the login redirect.");
    assert_eq!(recap.through_turn_id, second);
    assert_eq!(recap.turn_count, 2);
    assert!(!recap.stale, "nothing newer exists yet");
    assert!(state.error.is_none());

    // The prompt carried the transcript, and only the transcript.
    let prompts = prompts.lock().unwrap();
    assert_eq!(prompts.len(), 1);
    assert!(prompts[0].contains("Fix the login redirect loop"), "{}", prompts[0]);
    assert!(prompts[0].contains("Added the test; it passes."), "{}", prompts[0]);
    assert!(prompts[0].contains("## Open items"), "the section shape is requested: {}", prompts[0]);

    // A plain read serves the cache without another model call.
    let again = fixture.orchestrator.thread_recap_state(thread.id).unwrap();
    assert_eq!(again.recap.unwrap().text, recap.text);
    assert_eq!(prompts.len(), 1);
}

#[tokio::test]
async fn recap_marks_stale_when_a_new_turn_lands() {
    let (driver, _) = RecapDriver::answering("## Objective\nFirst pass.");
    let fixture = recap_fixture(driver);
    let thread = fixture.thread(ThreadStatus::Idle);
    recap_settled_turn(&fixture, &thread, "Start the work", "Started.");
    fixture.orchestrator.start_thread_recap(thread.id).unwrap();
    let fresh = recap_until_settled(&fixture, thread.id).await;
    assert!(!fresh.recap.unwrap().stale);

    // Bookkeeping events do not stale the recap.
    fixture
        .orchestrator
        .emit(thread.id, None, EventPayload::ProviderUsageUpdated { usage: ProviderUsage::default() })
        .unwrap();
    assert!(!fixture.orchestrator.thread_recap_state(thread.id).unwrap().recap.unwrap().stale);

    // A new turn does, and the cached text stays readable meanwhile.
    recap_settled_turn(&fixture, &thread, "Keep going", "Continued.");
    let stale = fixture.orchestrator.thread_recap_state(thread.id).unwrap();
    let recap = stale.recap.expect("the old recap stays");
    assert!(recap.stale);
    assert_eq!(recap.turn_count, 1);
    assert_eq!(recap.text, "## Objective\nFirst pass.");

    // Regenerating covers the newer history and clears staleness.
    fixture.orchestrator.start_thread_recap(thread.id).unwrap();
    let renewed = recap_until_settled(&fixture, thread.id).await;
    let recap = renewed.recap.unwrap();
    assert!(!recap.stale);
    assert_eq!(recap.turn_count, 2);
}

#[tokio::test]
async fn recap_failure_keeps_the_old_recap_and_records_the_error() {
    let replies = Arc::new(std::sync::Mutex::new(std::collections::VecDeque::from([
        Ok("## Objective\nGood recap.".to_string()),
        Err("provider exploded".to_string()),
    ])));
    let driver = RecapDriver {
        kind: ProviderKind::ClaudeCode,
        replies,
        prompts: Arc::new(std::sync::Mutex::new(Vec::new())),
        gate: None,
    };
    let fixture = recap_fixture(driver);
    let thread = fixture.thread(ThreadStatus::Idle);
    recap_settled_turn(&fixture, &thread, "Do the thing", "Done.");
    fixture.orchestrator.start_thread_recap(thread.id).unwrap();
    let good = recap_until_settled(&fixture, thread.id).await;
    assert_eq!(good.recap.as_ref().unwrap().text, "## Objective\nGood recap.");

    fixture.orchestrator.start_thread_recap(thread.id).unwrap();
    let failed = recap_until_settled(&fixture, thread.id).await;
    assert_eq!(failed.recap.unwrap().text, "## Objective\nGood recap.", "a failure never clears the cache");
    let error = failed.error.expect("the failure is recorded");
    assert!(error.contains("provider exploded"), "{error}");
}

#[tokio::test]
async fn recap_without_a_settled_turn_refuses_plainly() {
    let (driver, prompts) = RecapDriver::answering("unused");
    let fixture = recap_fixture(driver);
    let thread = fixture.thread(ThreadStatus::Idle);

    let state = fixture.orchestrator.start_thread_recap(thread.id).unwrap();
    assert!(!state.generating);
    assert!(state.recap.is_none());
    assert_eq!(state.error.as_deref(), Some("Finish a turn first, then generate a recap."));
    assert!(prompts.lock().unwrap().is_empty(), "no model call without settled history");
}

#[tokio::test]
async fn recap_generate_is_idempotent_while_running() {
    let gate = Arc::new(tokio::sync::Notify::new());
    let driver = RecapDriver {
        kind: ProviderKind::ClaudeCode,
        replies: Arc::new(std::sync::Mutex::new(std::collections::VecDeque::new())),
        prompts: Arc::new(std::sync::Mutex::new(Vec::new())),
        gate: Some(gate.clone()),
    };
    let prompts = driver.prompts.clone();
    let fixture = recap_fixture(driver);
    let thread = fixture.thread(ThreadStatus::Idle);
    recap_settled_turn(&fixture, &thread, "Long thread", "Long answer.");

    let first = fixture.orchestrator.start_thread_recap(thread.id).unwrap();
    assert!(first.generating);
    let second = fixture.orchestrator.start_thread_recap(thread.id).unwrap();
    assert!(second.generating, "a second request reports the running generation");
    // Let the generation reach the model call, then release it. `notify_one`
    // stores a permit when the waiter has not registered yet.
    eventually(|| async { (!prompts.lock().unwrap().is_empty()).then_some(()) }).await;
    gate.notify_one();
    let done = recap_until_settled(&fixture, thread.id).await;
    assert!(done.recap.is_some());
    assert_eq!(prompts.lock().unwrap().len(), 1, "one generation ran, not two");
}

#[tokio::test]
async fn recap_survives_a_store_reopen() {
    let (driver, _) = RecapDriver::answering("## Objective\nPersisted.");
    let mut drivers = DriverRegistry::default();
    drivers.register(Arc::new(driver));
    let fixture = Fixture::build(drivers, None, true);
    let thread = fixture.thread(ThreadStatus::Idle);
    recap_settled_turn(&fixture, &thread, "Persist me", "Persisted.");
    fixture.orchestrator.start_thread_recap(thread.id).unwrap();
    let state = recap_until_settled(&fixture, thread.id).await;
    assert_eq!(state.recap.as_ref().unwrap().text, "## Objective\nPersisted.");

    // A fresh store handle on the same database (a daemon restart) reads it back.
    let reopened = Store::open(&fixture.root.join("state.sqlite")).unwrap();
    let raw = reopened.meta_get(&format!("thread_recap:{}", thread.id)).unwrap().expect("the cache is on disk");
    assert!(raw.contains("Persisted."), "{raw}");
    let state = fixture.orchestrator.thread_recap_state(thread.id).unwrap();
    assert_eq!(state.recap.unwrap().turn_count, 1);
}

#[tokio::test]
async fn recap_covers_only_settled_turns_while_one_runs() {
    let (driver, prompts) = RecapDriver::answering("## Objective\nSettled part.");
    let fixture = recap_fixture(driver);
    let thread = fixture.thread(ThreadStatus::Idle);
    recap_settled_turn(&fixture, &thread, "Settled request", "Settled reply.");
    // A second turn starts but never settles.
    let running = Uuid::now_v7();
    fixture
        .orchestrator
        .emit(
            thread.id,
            Some(running),
            EventPayload::TurnStarted { message_id: Uuid::now_v7(), message: UserMessage::text("Unsettled request"), interaction_mode: Default::default() },
        )
        .unwrap();

    fixture.orchestrator.start_thread_recap(thread.id).unwrap();
    let state = recap_until_settled(&fixture, thread.id).await;
    let recap = state.recap.unwrap();
    assert_eq!(recap.turn_count, 1, "the running turn is not covered");
    assert!(recap.stale, "the running turn already makes the recap stale");
    let prompts = prompts.lock().unwrap();
    assert!(prompts[0].contains("Settled request"));
    assert!(!prompts[0].contains("Unsettled request"), "unsettled history never enters the recap");
}

#[test]
fn recap_chunks_stay_within_budget() {
    let blocks: Vec<String> = (0..10).map(|i| format!("block {i} {}", "x".repeat(900))).collect();
    let chunks = super::recap::chunk_blocks(&blocks, 2000);
    assert!(chunks.len() > 1);
    assert!(chunks.iter().all(|chunk| chunk.chars().count() <= 2000), "every chunk fits its budget");
    let joined = chunks.join("\n\n");
    for i in 0..10 {
        assert!(joined.contains(&format!("block {i}")), "block {i} survives chunking");
    }
    // One oversized block splits instead of overflowing.
    let chunks = super::recap::chunk_blocks(&["y".repeat(5000)], 2000);
    assert_eq!(chunks.len(), 3);
    assert!(chunks.iter().all(|chunk| chunk.chars().count() <= 2000));
}
