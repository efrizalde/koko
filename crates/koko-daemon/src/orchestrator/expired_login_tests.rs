// Expired-login recovery (#107): a Claude Code turn that fails on an expired
// stored login stays open, the login is refreshed through Claude Code's own
// auth-status path, and the same turn continues in place once. Included into
// `orchestrator::tests`.

#[cfg(unix)]
struct ExpiredLoginFixture {
    fixture: Fixture,
    thread: Thread,
    live: Arc<LiveSession>,
    messages: Arc<Mutex<Vec<UserMessage>>>,
    config_dir: PathBuf,
    turn_id: TurnId,
}

/// A running Claude Code turn whose stored login expired, with a fake `claude`
/// whose `auth status` optionally rotates the login after `delay_secs`.
#[cfg(unix)]
async fn expired_login_fixture(refresh: bool, delay_secs: &str) -> ExpiredLoginFixture {
    expired_login_fixture_failing_sends(refresh, delay_secs, None).await
}

/// The same fixture, with the provider's sends failing after `send_fails_after`
/// successes (`None` never fails).
#[cfg(unix)]
async fn expired_login_fixture_failing_sends(refresh: bool, delay_secs: &str, send_fails_after: Option<usize>) -> ExpiredLoginFixture {
    let fixture = Fixture::new();
    let config_dir = fixture.root.join(format!("claude-config-{}", Uuid::now_v7()));
    std::fs::create_dir_all(&config_dir).unwrap();
    let now_ms = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap().as_millis() as u64;
    std::fs::write(
        config_dir.join(".credentials.json"),
        json!({ "claudeAiOauth": { "accessToken": "a", "refreshToken": "r", "expiresAt": now_ms - 1_000 } }).to_string(),
    )
    .unwrap();
    let fresh = now_ms + 8 * 60 * 60 * 1000;
    let rotate = if refresh {
        format!(
            "printf '%s' '{{\"claudeAiOauth\":{{\"accessToken\":\"b\",\"refreshToken\":\"r2\",\"expiresAt\":{fresh}}}}}' > \"$CLAUDE_CONFIG_DIR/.credentials.json\"\n"
        )
    } else {
        String::new()
    };
    let binary = config_dir.join("claude");
    koko_protocol::process::write_executable(
        &binary,
        format!(
            "#!/bin/sh\necho run >> \"$CLAUDE_CONFIG_DIR/runs\"\nsleep {delay_secs}\n{rotate}echo '{{\"loggedIn\":true,\"authMethod\":\"claude.ai\",\"subscriptionType\":\"max\"}}'\n"
        ),
    )
    .unwrap();
    let mut settings = fixture.orchestrator.inner.settings.get();
    let provider = settings.providers.entry(ProviderKind::ClaudeCode).or_default();
    provider.binary = Some(binary.to_string_lossy().into_owned());
    provider.env.insert("CLAUDE_CONFIG_DIR".into(), config_dir.to_string_lossy().into_owned());
    for key in ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"] {
        provider.env.insert(key.into(), String::new());
    }
    fixture.orchestrator.inner.settings.set(settings).unwrap();

    let thread = fixture.thread(ThreadStatus::Running);
    let session = TestSession { send_fails_after, ..Default::default() };
    let (live, _, messages) = fixture.park_recording_session(&thread, Instant::now(), session).await;
    let turn_id = Uuid::now_v7();
    *live.turn.lock().await = Some(ActiveTurn {
        response_id: Uuid::now_v7(),
        id: turn_id,
        started: Instant::now(),
        startup_started: Instant::now(),
        provider: ProviderKind::ClaudeCode,
        session_reused: true,
        first_event_observed: true,
        messages: HashMap::new(),
        active_messages: HashMap::new(),
        terminal_message_id: None,
        completed: false,
        pending_completion: None,
        internal: None,
        rotation_seed: None,
        login_recovery: None,
        login_recovery_attempted: false,
        network_edge_attempts: 0,
                tool_loop: Default::default(),
                progress_watch: Default::default(),
    });
    *live.last_turn_id.lock().await = Some(turn_id);
    fixture
        .orchestrator
        .emit(
            thread.id,
            Some(turn_id),
            EventPayload::TurnStarted { message_id: Uuid::now_v7(), message: UserMessage::text("do the thing"), interaction_mode: Default::default() },
        )
        .unwrap();
    ExpiredLoginFixture { fixture, thread, live, messages, config_dir, turn_id }
}

#[cfg(unix)]
impl ExpiredLoginFixture {
    async fn fail_expired(&self, input_tokens: u64, cost_usd: f64) {
        self.fixture
            .orchestrator
            .handle_driver_event(
                self.thread.id,
                &self.live,
                DriverEvent::TurnFailed {
                    error: "Failed to authenticate: OAuth token has expired. Please log in again".into(),
                    problem: koko_drivers::failure::classify(
                        ProviderKind::ClaudeCode,
                        "Failed to authenticate: OAuth token has expired. Please log in again",
                    ),
                    accounting: Some(Box::new(koko_drivers::TurnAccounting {
                        usage: Usage { input_tokens, ..Default::default() },
                        cost_usd: Some(cost_usd),
                        duration_ms: 10,
                        partial: true,
                    })),
                },
            )
            .await
            .unwrap();
    }

    fn events(&self) -> Vec<EventPayload> {
        self.fixture.store.events_for_thread(self.thread.id).unwrap().into_iter().map(|event| event.payload).collect()
    }

    fn count(&self, kind: &str) -> usize {
        self.events().iter().filter(|payload| payload.kind() == kind).count()
    }

    fn runs(&self) -> usize {
        std::fs::read_to_string(self.config_dir.join("runs")).map_or(0, |text| text.lines().count())
    }

    /// Steer real input into the turn while it waits for the refresh.
    async fn steer(&self, text: &str) {
        self.fixture
            .orchestrator
            .steer(methods::QueuedMessage { id: Uuid::now_v7(), thread_id: self.thread.id, message: UserMessage::text(text), paused: false })
            .await
            .unwrap();
    }

    fn queued_texts(&self) -> Vec<String> {
        self.fixture.store.queue_list(Some(self.thread.id)).unwrap().iter().map(|queued| queued.message.plain_text()).collect()
    }

    fn noticed_recovery(&self) -> bool {
        self.events().iter().any(|payload| {
            matches!(payload, EventPayload::ProviderNotice { text, .. } if text == "Login token had expired; refreshed and continued")
        })
    }

    async fn wait_for(&self, what: &str, mut done: impl FnMut(&Self) -> bool) {
        tokio::time::timeout(Duration::from_secs(10), async {
            while !done(self) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("timed out waiting for {what}"));
    }
}

#[cfg(unix)]
#[tokio::test]
async fn an_expired_login_refreshes_and_the_same_turn_continues_once() {
    let setup = expired_login_fixture(true, "0").await;
    setup.fail_expired(10, 0.5).await;
    setup.wait_for("the continuation prompt", |s| s.messages.try_lock().is_ok_and(|messages| messages.len() == 1)).await;
    let messages = setup.messages.lock().await;
    assert!(messages[0].plain_text().contains("login token had expired"), "{}", messages[0].plain_text());
    drop(messages);
    assert_eq!(setup.count("turn_failed"), 0, "the user never saw the failure");
    assert_eq!(setup.count("turn_started"), 1, "one turn, not two");
    assert!(
        setup.events().iter().any(|payload| matches!(
            payload,
            EventPayload::ProviderNotice { text, .. } if text == "Login token had expired; refreshed and continued"
        )),
        "the recovery is visible in the transcript"
    );
    assert_eq!(setup.fixture.store.thread_get(setup.thread.id).unwrap().unwrap().status, ThreadStatus::Running);

    // The continuation completes: the failed attempt's usage and cost settle
    // with it, exactly once.
    setup
        .fixture
        .orchestrator
        .handle_driver_event(
            setup.thread.id,
            &setup.live,
            DriverEvent::TurnCompleted {
                stop_reason: StopReason::Completed,
                usage: Usage { input_tokens: 5, ..Default::default() },
                cost_usd: Some(0.25),
                duration_ms: 20,
                anchors: TurnAnchors::default(),
                partial: false,
            },
        )
        .await
        .unwrap();
    let completed = setup.events().into_iter().find_map(|payload| match payload {
        EventPayload::TurnCompleted { usage, cost_usd, .. } => Some((usage, cost_usd)),
        _ => None,
    });
    let (usage, cost) = completed.expect("the turn completed");
    assert_eq!(usage.input_tokens, 15, "failed attempt plus continuation");
    assert_eq!(cost, Some(0.75));
    let rows = setup.fixture.store.usage_detail(None).unwrap();
    assert_eq!(rows.len(), 1, "one usage row for the turn");
    assert_eq!(rows[0].usage.input_tokens, 15);
    assert_eq!(setup.runs(), 1, "one refresh");
}

#[cfg(unix)]
#[tokio::test]
async fn a_second_expiry_in_the_same_turn_surfaces_instead_of_looping() {
    let setup = expired_login_fixture(true, "0").await;
    setup.fail_expired(10, 0.5).await;
    setup.wait_for("the continuation prompt", |s| s.messages.try_lock().is_ok_and(|messages| messages.len() == 1)).await;
    setup.fail_expired(3, 0.1).await;
    assert_eq!(setup.count("turn_failed"), 1, "the second failure is reported");
    assert_eq!(setup.messages.lock().await.len(), 1, "no second continuation");
    assert_eq!(setup.runs(), 1, "no second refresh");
    let rows = setup.fixture.store.usage_detail(None).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].usage.input_tokens, 13, "both attempts settle exactly once");
    // The failure itself carries the same figures, so the thread and the
    // Usage page agree about what the failed turn spent.
    let failed = setup.events().into_iter().find_map(|payload| match payload {
        EventPayload::TurnFailed { usage, cost_usd, .. } => Some((usage, cost_usd)),
        _ => None,
    });
    let (usage, cost) = failed.expect("the turn failed");
    assert_eq!(usage.expect("reported usage rides the failure").input_tokens, 13);
    assert_eq!(cost, Some(0.6));
}

#[cfg(unix)]
#[tokio::test]
async fn a_login_still_expired_after_the_refresh_fails_the_turn_as_today() {
    let setup = expired_login_fixture(false, "0").await;
    setup.fail_expired(10, 0.5).await;
    setup.wait_for("the turn to fail", |s| s.count("turn_failed") == 1).await;
    assert!(setup.messages.lock().await.is_empty(), "nothing was continued");
    assert!(
        !setup.events().iter().any(|payload| matches!(payload, EventPayload::ProviderNotice { text, .. } if text.contains("refreshed"))),
        "no recovery notice for a recovery that did not happen"
    );
    let problem = setup.events().into_iter().find_map(|payload| match payload {
        EventPayload::TurnFailed { problem, .. } => problem,
        _ => None,
    });
    let problem = problem.expect("the signed-out problem stays");
    assert_eq!(problem.kind, koko_protocol::rpc::ProblemKind::SignedOut);
    assert_eq!(problem.action.map(|action| action.id).as_deref(), Some("sign_in"));
    let rows = setup.fixture.store.usage_detail(None).unwrap();
    assert_eq!(rows.len(), 1, "the failed attempt's usage still settles");
    assert_eq!(rows[0].usage.input_tokens, 10);
    let failed = setup.events().into_iter().find_map(|payload| match payload {
        EventPayload::TurnFailed { usage, cost_usd, .. } => Some((usage, cost_usd)),
        _ => None,
    });
    let (usage, cost) = failed.expect("the turn failed");
    assert_eq!(usage.expect("reported usage rides the failure").input_tokens, 10);
    assert_eq!(cost, Some(0.5));
}

#[cfg(unix)]
#[tokio::test]
async fn real_input_during_the_wait_resumes_in_place_of_the_synthetic_prompt() {
    let setup = expired_login_fixture(true, "1").await;
    setup.fail_expired(10, 0.5).await;
    let result = setup
        .fixture
        .orchestrator
        .steer(methods::QueuedMessage {
            id: Uuid::now_v7(),
            thread_id: setup.thread.id,
            message: UserMessage::text("also check the tests"),
            paused: false,
        })
        .await
        .unwrap();
    assert_eq!(result.turn_id, setup.turn_id);
    assert!(setup.messages.lock().await.is_empty(), "held during the wait, not sent into the expired login");
    setup.wait_for("the held input to be sent", |s| s.messages.try_lock().is_ok_and(|messages| messages.len() == 1)).await;
    let messages = setup.messages.lock().await;
    assert_eq!(messages[0].plain_text(), "also check the tests", "the user's words, not the synthetic continuation");
    assert_eq!(setup.count("message_steered"), 1);
    assert_eq!(setup.count("turn_failed"), 0);
}

#[cfg(unix)]
#[tokio::test]
async fn stop_during_the_wait_settles_the_retained_accounting() {
    let setup = expired_login_fixture(true, "1").await;
    setup.fail_expired(10, 0.5).await;
    setup.fixture.orchestrator.interrupt_turn(setup.thread.id, "test stop").await.unwrap();
    let completed = setup.events().into_iter().find_map(|payload| match payload {
        EventPayload::TurnCompleted { stop_reason, usage, cost_usd, .. } => Some((stop_reason, usage, cost_usd)),
        _ => None,
    });
    let (stop_reason, usage, cost) = completed.expect("Stop ended the turn");
    assert_eq!(stop_reason, StopReason::Interrupted);
    assert_eq!(usage.input_tokens, 10, "the retained failed result settles");
    assert_eq!(cost, Some(0.5));
    // The refresh finishing later continues nothing.
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    assert!(setup.messages.lock().await.is_empty(), "no continuation after Stop");
    assert_eq!(setup.count("turn_failed"), 0);
    assert_eq!(setup.count("turn_completed"), 1, "settled exactly once");
}

#[cfg(unix)]
#[tokio::test]
async fn stop_during_the_wait_queues_held_input_paused_instead_of_losing_it() {
    let setup = expired_login_fixture(true, "1").await;
    setup.fail_expired(10, 0.5).await;
    setup.steer("also check the tests").await;
    setup.fixture.orchestrator.interrupt_turn(setup.thread.id, "test stop").await.unwrap();
    assert_eq!(setup.count("turn_completed"), 1, "Stop ended the turn");
    assert_eq!(setup.queued_texts(), vec!["also check the tests"], "acknowledged input survives Stop");
    // The stopped turn holds its queue, so the held input waits for resume
    // instead of firing a new turn right after Stop.
    let holds = setup.fixture.orchestrator.queue_holds(&setup.fixture.store.queue_list(Some(setup.thread.id)).unwrap()).unwrap();
    assert_eq!(holds.len(), 1);
    assert_eq!(holds[0].reason, methods::QueueHoldReason::Stopped);
    // The refresh finishing later continues nothing and queues nothing twice.
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    assert!(setup.messages.lock().await.is_empty(), "no continuation after Stop");
    assert_eq!(setup.queued_texts(), vec!["also check the tests"], "queued exactly once");
}

#[cfg(unix)]
#[tokio::test]
async fn a_continuation_that_cannot_be_sent_shows_no_recovery_notice_and_queues_held_input() {
    let setup = expired_login_fixture_failing_sends(true, "1", Some(0)).await;
    setup.fail_expired(10, 0.5).await;
    setup.steer("also check the tests").await;
    setup.wait_for("the turn to fail", |s| s.count("turn_failed") == 1).await;
    assert!(setup.messages.lock().await.is_empty(), "nothing reached the provider");
    assert!(!setup.noticed_recovery(), "no notice claiming a continuation that never went out");
    assert_eq!(setup.queued_texts(), vec!["also check the tests"], "held input queues instead of being lost");
}

#[cfg(unix)]
#[tokio::test]
async fn a_partial_continuation_queues_only_the_held_input_that_never_arrived() {
    let setup = expired_login_fixture_failing_sends(true, "1", Some(1)).await;
    setup.fail_expired(10, 0.5).await;
    setup.steer("first held input").await;
    setup.steer("second held input").await;
    setup.wait_for("the turn to fail", |s| s.count("turn_failed") == 1).await;
    let messages = setup.messages.lock().await;
    assert_eq!(messages.len(), 1, "only the first held input reached the provider");
    assert_eq!(messages[0].plain_text(), "first held input");
    drop(messages);
    assert!(!setup.noticed_recovery(), "no notice for a continuation that failed partway");
    assert_eq!(setup.queued_texts(), vec!["second held input"], "the delivered input is not queued again");
}

#[cfg(unix)]
#[tokio::test]
async fn a_provider_exit_during_the_wait_queues_held_input_instead_of_losing_it() {
    let setup = expired_login_fixture(true, "1").await;
    setup.fail_expired(10, 0.5).await;
    setup.steer("also check the tests").await;
    // The provider exits while the turn waits: the exit path claims the
    // retained wait and fails the turn with the original error.
    let mut turn = setup.live.turn.lock().await.take().expect("the held turn");
    assert!(setup.fixture.orchestrator.fail_retained_login_recovery(setup.thread.id, &mut turn));
    assert_eq!(setup.count("turn_failed"), 1, "the retained failure ends the turn");
    assert_eq!(setup.queued_texts(), vec!["also check the tests"], "acknowledged input survives the exit");
    // The refresh finishing later continues nothing and queues nothing twice.
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    assert!(setup.messages.lock().await.is_empty(), "no continuation after the exit");
    assert_eq!(setup.queued_texts(), vec!["also check the tests"], "queued exactly once");
}

#[cfg(unix)]
#[tokio::test]
async fn shutdown_during_the_wait_queues_held_input_and_settles_retained_accounting() {
    let setup = expired_login_fixture(true, "1").await;
    setup.fail_expired(10, 0.5).await;
    setup.steer("also check the tests").await;
    // The daemon shuts down while the turn waits: the exit path claims the
    // retained wait, then ends the turn interrupted for the shutdown.
    let mut turn = setup.live.turn.lock().await.take().expect("the held turn");
    let (usage, cost_usd) = setup.fixture.orchestrator.settle_retained_login_wait(setup.thread.id, &mut turn);
    setup.fixture.orchestrator.interrupt_turn_for_shutdown(setup.thread.id, turn.id, usage, cost_usd).await;
    assert_eq!(setup.queued_texts(), vec!["also check the tests"], "acknowledged input survives the shutdown");
    let completed = setup.events().into_iter().find_map(|payload| match payload {
        EventPayload::TurnCompleted { stop_reason, usage, cost_usd, .. } => Some((stop_reason, usage, cost_usd)),
        _ => None,
    });
    let (stop_reason, usage, cost) = completed.expect("the shutdown ended the turn");
    assert_eq!(stop_reason, StopReason::Interrupted);
    assert_eq!(usage.input_tokens, 10, "the retained failed result settles on the ending");
    assert_eq!(cost, Some(0.5));
    let rows = setup.fixture.store.usage_detail(None).unwrap();
    assert_eq!(rows.len(), 1, "one usage row for the turn");
    assert_eq!(rows[0].usage.input_tokens, 10);
    // The interrupted settlement holds the queue, so the held input waits
    // for resume instead of firing into the shutdown.
    let holds = setup.fixture.orchestrator.queue_holds(&setup.fixture.store.queue_list(Some(setup.thread.id)).unwrap()).unwrap();
    assert_eq!(holds.len(), 1);
    assert_eq!(holds[0].reason, methods::QueueHoldReason::Stopped);
    // The refresh finishing later continues nothing and queues nothing twice.
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    assert!(setup.messages.lock().await.is_empty(), "no continuation after the shutdown");
    assert_eq!(setup.queued_texts(), vec!["also check the tests"], "queued exactly once");
    assert_eq!(setup.count("turn_completed"), 1, "settled exactly once");
}

#[cfg(unix)]
#[tokio::test]
async fn an_external_signal_during_the_wait_queues_held_input_and_settles_retained_accounting() {
    let setup = expired_login_fixture(true, "1").await;
    setup.fail_expired(10, 0.5).await;
    setup.steer("also check the tests").await;
    // An external signal stops the provider while the turn waits: the exit
    // path claims the retained wait, then ends the turn interrupted.
    let mut turn = setup.live.turn.lock().await.take().expect("the held turn");
    let (usage, cost_usd) = setup.fixture.orchestrator.settle_retained_login_wait(setup.thread.id, &mut turn);
    setup.fixture.orchestrator.interrupt_exited_turn(setup.thread.id, &setup.live, turn.id, usage, cost_usd).await;
    assert_eq!(setup.queued_texts(), vec!["also check the tests"], "acknowledged input survives the signal exit");
    assert_eq!(setup.count("turn_failed"), 0, "a signal exit is interrupted, never failed");
    let completed = setup.events().into_iter().find_map(|payload| match payload {
        EventPayload::TurnCompleted { stop_reason, usage, cost_usd, .. } => Some((stop_reason, usage, cost_usd)),
        _ => None,
    });
    let (stop_reason, usage, cost) = completed.expect("the signal exit ended the turn");
    assert_eq!(stop_reason, StopReason::Interrupted);
    assert_eq!(usage.input_tokens, 10, "the retained failed result settles on the ending");
    assert_eq!(cost, Some(0.5));
    let holds = setup.fixture.orchestrator.queue_holds(&setup.fixture.store.queue_list(Some(setup.thread.id)).unwrap()).unwrap();
    assert_eq!(holds.len(), 1);
    assert_eq!(holds[0].reason, methods::QueueHoldReason::Stopped);
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    assert!(setup.messages.lock().await.is_empty(), "no continuation after the signal exit");
    assert_eq!(setup.queued_texts(), vec!["also check the tests"], "queued exactly once");
    assert_eq!(setup.count("turn_completed"), 1, "settled exactly once");
}
