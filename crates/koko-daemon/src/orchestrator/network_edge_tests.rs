// Temporary network-edge retry: a Claude Code turn refused by a 403
// challenge page under an authentication-failed label retries in place up
// to three times instead of failing as signed out. Included into
// `orchestrator::tests`, reusing the expired-login fixture's held turn.

#[cfg(unix)]
const EDGE_ERROR: &str = "authentication_failed: API Error: 403 Attention Required! Please complete the security check";

#[cfg(unix)]
impl ExpiredLoginFixture {
    async fn fail_edge(&self, input_tokens: u64, cost_usd: f64) {
        self.fail_with(EDGE_ERROR, input_tokens, cost_usd).await;
    }

    async fn fail_with(&self, error: &str, input_tokens: u64, cost_usd: f64) {
        self.fixture
            .orchestrator
            .handle_driver_event(
                self.thread.id,
                &self.live,
                DriverEvent::TurnFailed {
                    error: error.into(),
                    problem: koko_drivers::failure::classify(ProviderKind::ClaudeCode, error),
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

    fn retry_notices(&self) -> Vec<String> {
        self.events()
            .into_iter()
            .filter_map(|payload| match payload {
                EventPayload::ProviderNotice { text, .. } if text.starts_with("Temporary network block; retrying") => Some(text),
                _ => None,
            })
            .collect()
    }

    async fn wait_for_messages(&self, count: usize) {
        self.wait_for("the retry continuation", |s| s.messages.try_lock().is_ok_and(|messages| messages.len() == count)).await;
    }
}

#[cfg(unix)]
#[tokio::test]
async fn an_edge_block_retries_in_place_and_the_same_turn_completes() {
    let setup = expired_login_fixture(true, "0").await;
    setup.fail_edge(10, 0.5).await;
    setup.wait_for_messages(1).await;
    let messages = setup.messages.lock().await;
    assert!(messages[0].plain_text().contains("temporary network block"), "{}", messages[0].plain_text());
    drop(messages);
    assert_eq!(setup.retry_notices().len(), 1);
    assert!(setup.retry_notices()[0].contains("attempt 1 of 3"), "{}", setup.retry_notices()[0]);
    assert_eq!(setup.count("turn_failed"), 0, "the user never saw a failure");
    assert_eq!(setup.count("turn_started"), 1, "one turn, not two");
    assert_eq!(setup.runs(), 0, "no login refresh runs for a network block");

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
    let rows = setup.fixture.store.usage_detail(None).unwrap();
    assert_eq!(rows.len(), 1, "accounting settles exactly once");
    assert_eq!(rows[0].usage.input_tokens, 15, "blocked attempt plus continuation");
    assert_eq!(rows[0].reported_cost_usd, 0.75);
}

#[cfg(unix)]
#[tokio::test]
async fn still_blocked_after_the_last_retry_fails_once_as_a_temporary_block() {
    let setup = expired_login_fixture(true, "0").await;
    for attempt in 1..=3 {
        setup.fail_edge(10, 0.5).await;
        setup.wait_for_messages(attempt).await;
    }
    assert_eq!(setup.retry_notices().len(), 3);
    for (index, notice) in setup.retry_notices().iter().enumerate() {
        assert!(notice.contains(&format!("attempt {} of 3", index + 1)), "{notice}");
    }
    // The third retry is refused the same way: the turn fails once, named
    // a temporary block with no sign-in suggested, and the session is kept.
    setup.fail_edge(10, 0.5).await;
    assert_eq!(setup.count("turn_failed"), 1);
    assert_eq!(setup.messages.lock().await.len(), 3, "no fourth retry");
    let problem = setup
        .events()
        .into_iter()
        .find_map(|payload| match payload {
            EventPayload::TurnFailed { problem, .. } => problem,
            _ => None,
        })
        .expect("the temporary-block problem");
    assert_eq!((problem.kind, problem.subject.as_deref()), (koko_protocol::rpc::ProblemKind::Offline, Some("network_edge")));
    assert!(problem.hint.as_deref().is_some_and(|hint| hint.contains("login is fine")), "{problem:?}");
    assert_eq!(problem.action.map(|action| action.id).as_deref(), Some("retry"), "no re-login is suggested");
    assert!(
        setup.fixture.orchestrator.inner.sessions.lock().await.contains_key(&setup.thread.id),
        "the session is kept so sending a message continues"
    );
    let rows = setup.fixture.store.usage_detail(None).unwrap();
    assert_eq!(rows.len(), 1, "all four attempts settle exactly once");
    assert_eq!(rows[0].usage.input_tokens, 40);
    assert_eq!(setup.runs(), 0, "no login refresh ever ran");
}

#[cfg(unix)]
#[tokio::test]
async fn a_real_credential_failure_and_a_bare_403_never_take_the_edge_retry() {
    // A refused key, even beside a challenge marker, fails as signed out.
    let setup = expired_login_fixture(true, "0").await;
    setup.fail_with("Invalid API key · Please run /login (403 Attention Required)", 10, 0.5).await;
    assert_eq!(setup.count("turn_failed"), 1);
    assert!(setup.retry_notices().is_empty());
    assert!(setup.messages.lock().await.is_empty(), "nothing was continued");
    let problem = setup
        .events()
        .into_iter()
        .find_map(|payload| match payload {
            EventPayload::TurnFailed { problem, .. } => problem,
            _ => None,
        })
        .expect("the failure keeps its current problem");
    assert_eq!(problem.kind, koko_protocol::rpc::ProblemKind::SignedOut);

    // A bare 403 under the auth label, with no challenge marker, keeps its
    // current handling: this fixture's login is due, so the expired-login
    // recovery refreshes it and continues, with no edge retry notice.
    let setup = expired_login_fixture(true, "0").await;
    setup.fail_with("authentication_failed: API Error: 403 Forbidden", 10, 0.5).await;
    setup.wait_for_messages(1).await;
    assert!(setup.retry_notices().is_empty(), "no edge retry for a bare 403");
    assert_eq!(setup.runs(), 1, "the existing login refresh ran instead");
    assert!(setup.messages.lock().await[0].plain_text().contains("login token had expired"));
    assert_eq!(setup.count("turn_failed"), 0);
}

#[cfg(unix)]
#[tokio::test]
async fn stop_during_the_retry_wait_settles_the_turn_as_stopped() {
    let setup = expired_login_fixture(true, "0").await;
    setup.fail_edge(10, 0.5).await;
    setup.fixture.orchestrator.interrupt_turn(setup.thread.id, "test stop").await.unwrap();
    let completed = setup.events().into_iter().find_map(|payload| match payload {
        EventPayload::TurnCompleted { stop_reason, usage, cost_usd, .. } => Some((stop_reason, usage, cost_usd)),
        _ => None,
    });
    let (stop_reason, usage, cost) = completed.expect("Stop ended the turn");
    assert_eq!(stop_reason, StopReason::Interrupted);
    assert_eq!(usage.input_tokens, 10, "the blocked attempt's accounting settles");
    assert_eq!(cost, Some(0.5));
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert!(setup.messages.lock().await.is_empty(), "no retry after Stop");
    assert_eq!(setup.count("turn_failed"), 0);
    assert_eq!(setup.count("turn_completed"), 1, "settled exactly once");
}

#[cfg(unix)]
#[tokio::test]
async fn real_input_during_the_retry_wait_is_sent_in_place_of_the_continuation() {
    let setup = expired_login_fixture(true, "0").await;
    setup.fail_edge(10, 0.5).await;
    setup.steer("also check the tests").await;
    assert!(setup.messages.lock().await.is_empty(), "held during the wait, not sent into the block");
    setup.wait_for_messages(1).await;
    let messages = setup.messages.lock().await;
    assert_eq!(messages[0].plain_text(), "also check the tests", "the user's words, not the synthetic continuation");
    assert_eq!(setup.count("turn_failed"), 0);
}

#[cfg(unix)]
#[tokio::test]
async fn a_retry_that_cannot_be_sent_queues_held_input_and_fails_as_a_block() {
    let setup = expired_login_fixture_failing_sends(true, "0", Some(0)).await;
    setup.fail_edge(10, 0.5).await;
    setup.steer("also check the tests").await;
    setup.wait_for("the turn to fail", |s| s.count("turn_failed") == 1).await;
    assert_eq!(setup.retry_notices().len(), 1, "the failed send does not plan another retry");
    assert_eq!(setup.queued_texts(), vec!["also check the tests"], "held input queues instead of being lost");
    let problem = setup
        .events()
        .into_iter()
        .find_map(|payload| match payload {
            EventPayload::TurnFailed { problem, .. } => problem,
            _ => None,
        })
        .expect("the temporary-block problem");
    assert_eq!(problem.subject.as_deref(), Some("network_edge"));
}
