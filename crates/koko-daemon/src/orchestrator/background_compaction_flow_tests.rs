// Background compaction through the orchestrator: scripted harness sessions and
// the store. Included into `orchestrator::tests`.

/// A thread on a scripted harness with "Compact in the background" on.
struct Background {
    fixture: Fixture,
    spawned: Arc<std::sync::Mutex<Vec<ScriptedChild>>>,
    thread: Thread,
    kind: ProviderKind,
}

impl Background {
    fn new() -> Self {
        Self::on(ProviderKind::ClaudeCode)
    }

    fn on(kind: ProviderKind) -> Self {
        let spawned = Arc::new(std::sync::Mutex::new(Vec::new()));
        let mut drivers = DriverRegistry::default();
        drivers.register(Arc::new(ScriptedDriver { kind, spawned: spawned.clone() }));
        let fixture = Fixture::with_drivers(drivers);
        let mut settings = fixture.orchestrator.inner.settings.get();
        settings.compaction.background.insert(kind);
        fixture.orchestrator.inner.settings.set(settings).unwrap();
        let thread = fixture.thread_with_provider(ThreadStatus::Idle, kind);
        Self { fixture, spawned, thread, kind }
    }

    fn current(&self) -> Thread {
        self.fixture.store.thread_get(self.thread.id).unwrap().unwrap()
    }

    fn children(&self) -> Vec<ScriptedChild> {
        self.spawned.lock().unwrap().clone()
    }

    /// The `n`th process started (0-based).
    async fn child(&self, n: usize) -> ScriptedChild {
        eventually(|| async { self.children().get(n).cloned() }).await
    }

    async fn last_message(child: &ScriptedChild) -> String {
        child.messages.lock().await.last().map(UserMessage::plain_text).unwrap_or_default()
    }

    /// Send `text` and wait until `child` received it.
    async fn send(&self, text: &str, child: usize) -> ScriptedChild {
        self.fixture.orchestrator.send(self.thread.id, UserMessage::text(text)).await.unwrap();
        let child = self.child(child).await;
        eventually(|| async { Self::last_message(&child).await.ends_with(text).then_some(()) }).await;
        child
    }

    /// Finish the running turn on `child`: it ran in `session`, ended at `end` (Claude Code's last entry,
    /// the others' turn id) and left `used` of 200k tokens.
    async fn finish(&self, child: &ScriptedChild, session: &str, end: &str, used: u64) {
        child.tx.send(DriverEvent::SessionBound { session_id: session.into(), model: None }).await.unwrap();
        let usage = ProviderUsage { context: Some(ContextUsage { used_tokens: used, window_tokens: 200_000 }), limits: None, prompt_cache: None };
        child.tx.send(DriverEvent::UsageUpdated(usage)).await.unwrap();
        child
            .tx
            .send(DriverEvent::MessageCompleted {
                message_id: Uuid::now_v7().to_string(),
                origin: EventOrigin::Root,
                text: format!("Reply ending at {end}"),
                thinking: None,
            })
            .await
            .unwrap();
        child
            .tx
            .send(DriverEvent::TurnCompleted {
                stop_reason: StopReason::Completed,
                usage: Usage::default(),
                cost_usd: Some(0.0),
                duration_ms: 1,
                anchors: if self.kind == ProviderKind::ClaudeCode {
                    TurnAnchors { turn_id: None, previous_end: Some(end.into()) }
                } else {
                    TurnAnchors { turn_id: Some(end.into()), previous_end: None }
                },
                partial: false,
})
            .await
            .unwrap();
        eventually(|| async { (self.current().status == ThreadStatus::Idle).then_some(()) }).await;
    }

    /// The copy's process compacts into `session`.
    async fn compact(&self, copy: &ScriptedChild, session: &str, before: u64, after: u64) {
        eventually(|| async { (Self::last_message(copy).await == "/compact").then_some(()) }).await;
        copy.tx.send(DriverEvent::SessionBound { session_id: session.into(), model: None }).await.unwrap();
        copy.tx
            .send(DriverEvent::Notice {
                level: NoticeLevel::Info,
                text: koko_drivers::mcp_apps::CONTEXT_COMPACTED.into(),
                data: Some(serde_json::json!({ "pre_tokens": before, "post_tokens": after })),
            })
            .await
            .unwrap();
        copy.tx
            .send(DriverEvent::TurnCompleted {
                stop_reason: StopReason::Completed,
                usage: Usage { input_tokens: 1_000, output_tokens: 500, ..Default::default() },
                cost_usd: Some(0.25),
                duration_ms: 1,
                anchors: TurnAnchors::default(),
                partial: false,
            })
            .await
            .unwrap();
    }

    /// The copy's process compacts into `session` the way Codex, OpenCode, Pi and OMP say it:
    /// no sizes, and usage that describes the call that summarized the session.
    async fn compact_without_sizes(&self, copy: &ScriptedChild, session: &str, summarizing: u64) {
        eventually(|| async { (Self::last_message(copy).await == "/compact").then_some(()) }).await;
        copy.tx.send(DriverEvent::SessionBound { session_id: session.into(), model: None }).await.unwrap();
        let usage =
            ProviderUsage { context: Some(ContextUsage { used_tokens: summarizing, window_tokens: 200_000 }), limits: None, prompt_cache: None };
        copy.tx.send(DriverEvent::UsageUpdated(usage)).await.unwrap();
        copy.tx.send(DriverEvent::Notice { level: NoticeLevel::Info, text: "context compacted".into(), data: None }).await.unwrap();
        copy.tx
            .send(DriverEvent::TurnCompleted {
                stop_reason: StopReason::Completed,
                usage: Usage { input_tokens: 1_000, output_tokens: 500, ..Default::default() },
                cost_usd: Some(0.1),
                duration_ms: 1,
                anchors: TurnAnchors::default(),
                partial: false,
            })
            .await
            .unwrap();
    }

    async fn ready(&self) -> super::background_compaction::Copy {
        eventually(|| async { self.fixture.orchestrator.background_copy(self.thread.id).unwrap() }).await
    }

    fn events(&self) -> Vec<ThreadEvent> {
        self.fixture.store.events_for_thread(self.thread.id).unwrap()
    }
}

#[tokio::test]
async fn a_copy_compacted_in_the_background_takes_over_at_the_next_message() {
    let bg = Background::new();
    let source = bg.send("Refactor the parser", 0).await;
    bg.finish(&source, "source", "end-1", 160_000).await;

    // Past 75% of the limit: a second process forks the session at the end of that turn and compacts.
    let copy = bg.child(1).await;
    assert_eq!(copy.config.resume_session_id.as_deref(), Some("source"));
    assert!(copy.config.fork, "the source session is never written to");
    let cut = copy.config.rewind.as_ref().and_then(|rewind| rewind.keep_through.as_ref()).and_then(|keep| keep.previous_end.clone());
    assert_eq!(cut.as_deref(), Some("end-1"));
    assert_eq!(copy.config.permission_mode, PermissionMode::Supervised);
    bg.compact(&copy, "copy", 160_000, 18_000).await;
    let ready = bg.ready().await;
    assert_eq!((ready.session_id.as_str(), ready.context_tokens_after, ready.cost_usd), ("copy", Some(18_000), Some(0.25)));
    assert_eq!(bg.current().provider_session_id.as_deref(), Some("source"), "nothing changes before the next message");

    // The next message goes to a session that resumes the copy, with nothing to carry.
    let resumed = bg.send("Now the lexer", 2).await;
    assert_eq!(resumed.config.resume_session_id.as_deref(), Some("copy"));
    assert!(!resumed.config.fork);
    assert_eq!(Background::last_message(&resumed).await, "Now the lexer");
    assert_eq!(bg.current().provider_session_id.as_deref(), Some("copy"));
    assert!(source.closes.load(Ordering::SeqCst) >= 1, "the source's process is closed");
    let switched = bg.events().into_iter().find_map(|event| match event.payload {
        EventPayload::BackgroundCompactionSwitched { previous_session_id, session_id, tail_turns, cost_usd, .. } => {
            Some((previous_session_id, session_id, tail_turns, cost_usd))
        }
        _ => None,
    });
    assert_eq!(switched, Some(("source".into(), "copy".into(), 0, Some(0.25))));
    assert!(bg.fixture.orchestrator.background_copy(bg.thread.id).unwrap().is_none());
    // The copy's own spend is counted with the thread's usage.
    let rows = bg.fixture.store.usage_detail(None).unwrap();
    let cost: f64 = rows.iter().filter(|row| row.thread_id == bg.thread.id.to_string()).map(|row| row.reported_cost_usd).sum();
    assert!((cost - 0.25).abs() < 1e-9, "{rows:?}");
}

#[tokio::test]
async fn turns_finished_while_the_copy_compacted_ride_along_with_the_next_message() {
    let bg = Background::new();
    let source = bg.send("first", 0).await;
    bg.finish(&source, "source", "end-1", 160_000).await;
    let copy = bg.child(1).await;

    // The thread keeps working while the copy compacts.
    bg.send("second", 0).await;
    bg.finish(&source, "source", "end-2", 170_000).await;
    assert_eq!(bg.children().len(), 2, "one copy per thread at a time");
    bg.compact(&copy, "copy", 160_000, 18_000).await;
    bg.ready().await;

    let resumed = bg.send("third", 2).await;
    let sent = Background::last_message(&resumed).await;
    assert!(sent.starts_with("[Koko] This session continues from a compacted copy"), "{sent}");
    assert!(sent.contains("[User]\nsecond") && sent.contains("Reply ending at end-2"), "{sent}");
    assert!(!sent.contains("[User]\nfirst"), "the copy holds the first turn: {sent}");
    assert!(sent.ends_with("third"));
    // The person's own message is stored as typed.
    let stored = bg.events().into_iter().rev().find_map(|event| match event.payload {
        EventPayload::TurnStarted { message, .. } => Some(message.plain_text()),
        _ => None,
    });
    assert_eq!(stored.as_deref(), Some("third"));
}

#[tokio::test]
async fn a_copy_that_went_stale_is_discarded_and_the_thread_stays_on_its_session() {
    let bg = Background::new();
    let source = bg.send("first", 0).await;
    bg.finish(&source, "source", "end-1", 160_000).await;
    let copy = bg.child(1).await;
    bg.compact(&copy, "copy", 160_000, 18_000).await;
    bg.ready().await;

    // The harness compacted the source itself before the next message.
    bg.fixture
        .orchestrator
        .emit(
            bg.thread.id,
            None,
            EventPayload::ProviderNotice { level: NoticeLevel::Info, text: koko_drivers::mcp_apps::CONTEXT_COMPACTED.into(), data: None, problem: None },
        )
        .unwrap();
    bg.send("second", 0).await;
    assert_eq!(bg.current().provider_session_id.as_deref(), Some("source"));
    let discarded = bg.events().into_iter().find_map(|event| match event.payload {
        EventPayload::BackgroundCompactionDiscarded { reason, cost_usd, .. } => Some((reason, cost_usd)),
        _ => None,
    });
    assert_eq!(discarded, Some((BackgroundCompactionDiscard::Stale, Some(0.25))));
    assert!(bg.fixture.orchestrator.background_copy(bg.thread.id).unwrap().is_none());
}

#[tokio::test]
async fn a_copy_that_did_not_shrink_is_discarded_at_once() {
    let bg = Background::new();
    let source = bg.send("first", 0).await;
    bg.finish(&source, "source", "end-1", 160_000).await;
    let copy = bg.child(1).await;
    bg.compact(&copy, "copy", 160_000, 150_000).await;
    let reason = eventually(|| async {
        bg.events().into_iter().find_map(|event| match event.payload {
            EventPayload::BackgroundCompactionDiscarded { reason, .. } => Some(reason),
            _ => None,
        })
    })
    .await;
    assert_eq!(reason, BackgroundCompactionDiscard::ValidationFailed);
    assert!(bg.fixture.orchestrator.background_copy(bg.thread.id).unwrap().is_none());
    // Not prepared again on the same session at about the same size.
    bg.send("second", 0).await;
    bg.finish(&source, "source", "end-2", 165_000).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(bg.children().len(), 2);
}

#[tokio::test]
async fn shutdown_stops_a_copy_being_prepared() {
    let bg = Background::new();
    let source = bg.send("first", 0).await;
    bg.finish(&source, "source", "end-1", 160_000).await;
    let copy = bg.child(1).await;
    eventually(|| async { (Background::last_message(&copy).await == "/compact").then_some(()) }).await;
    bg.fixture.orchestrator.shutdown().await;
    assert!(copy.closes.load(Ordering::SeqCst) >= 1, "the copy's process is stopped");
    let reason = bg.events().into_iter().find_map(|event| match event.payload {
        EventPayload::BackgroundCompactionDiscarded { reason, .. } => Some(reason),
        _ => None,
    });
    assert_eq!(reason, Some(BackgroundCompactionDiscard::Shutdown));
}

#[tokio::test]
async fn nothing_is_prepared_with_the_switch_off() {
    let bg = Background::new();
    let mut settings = bg.fixture.orchestrator.inner.settings.get();
    settings.compaction.background.clear();
    bg.fixture.orchestrator.inner.settings.set(settings).unwrap();
    let source = bg.send("first", 0).await;
    bg.finish(&source, "source", "end-1", 190_000).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(bg.children().len(), 1);
}

#[tokio::test]
async fn an_agent_that_forks_before_a_turn_carries_that_turn_into_the_copy() {
    for kind in [ProviderKind::Codex, ProviderKind::Opencode, ProviderKind::Pi, ProviderKind::Omp] {
        let bg = Background::on(kind);
        let source = bg.send("Map the modules", 0).await;
        bg.finish(&source, "source", "turn-1", 100_000).await;
        bg.send("Refactor the parser", 0).await;
        bg.finish(&source, "source", "turn-2", 160_000).await;

        // Cut before the last finished turn: the source keeps every turn, the copy all before it.
        let copy = bg.child(1).await;
        assert_eq!(copy.config.resume_session_id.as_deref(), Some("source"), "{kind:?}");
        assert!(copy.config.fork, "{kind:?}: the source session is never written to");
        let rewind = copy.config.rewind.clone().unwrap();
        assert_eq!(rewind.drop_from.turn_id.as_deref(), Some("turn-2"), "{kind:?}");
        assert!(rewind.keep_through.is_none(), "{kind:?}");
        bg.compact_without_sizes(&copy, "copy", 158_000).await;
        let ready = bg.ready().await;
        assert!(ready.anchor_in_tail, "{kind:?}");
        assert_eq!(ready.context_tokens_after, None, "{kind:?}: the summarizing call's size is not the copy's");

        let resumed = bg.send("Now the lexer", 2).await;
        assert_eq!(resumed.config.resume_session_id.as_deref(), Some("copy"), "{kind:?}");
        let sent = Background::last_message(&resumed).await;
        assert!(sent.contains("[User]\nRefactor the parser") && sent.contains("Reply ending at turn-2"), "{kind:?}: {sent}");
        assert!(!sent.contains("[User]\nMap the modules"), "{kind:?}: the copy holds the first turn: {sent}");
        assert!(sent.ends_with("Now the lexer"), "{kind:?}");
        let switched = bg.events().into_iter().find_map(|event| match event.payload {
            EventPayload::BackgroundCompactionSwitched { tail_turns, context_tokens_after, .. } => Some((tail_turns, context_tokens_after)),
            _ => None,
        });
        assert_eq!(switched, Some((1, None)), "{kind:?}");
    }
}

#[tokio::test]
async fn no_copy_is_cut_before_a_sessions_first_turn() {
    let bg = Background::on(ProviderKind::Codex);
    let source = bg.send("Read the whole repository", 0).await;
    bg.finish(&source, "source", "turn-1", 190_000).await;
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    assert_eq!(bg.children().len(), 1, "forking before the only turn would leave nothing to compact");
}
