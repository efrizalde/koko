// Included into the parent fixture module: Koko Pals (`pals.rs`, #248).

fn codex_pal(fixture: &Fixture, name: &str) -> koko_protocol::Pal {
    let mut capabilities = koko_protocol::PalCapabilities::default();
    capabilities.model.provider = Some(ProviderInstance::default_for(ProviderKind::Codex));
    capabilities.model.model = Some("gpt-5.4".into());
    fixture
        .orchestrator
        .pals()
        .create(koko_protocol::PalsCreateParams { name: name.into(), capabilities: Some(capabilities), ..Default::default() })
        .unwrap()
}

#[tokio::test]
async fn a_pals_browser_switch_takes_the_tools_and_the_words_away() {
    let fixture = Fixture::new();
    let pal = codex_pal(&fixture, "Mira");
    let thread = fixture.orchestrator.pal_open(pal.id).await.unwrap().thread_id;
    let thread = fixture.store.thread_get(thread).unwrap().unwrap();
    let pals = fixture.orchestrator.pals();
    assert!(pals.browser_allowed(thread.id) && pals.browser_allowed(fixture.thread(ThreadStatus::Idle).id));
    // Browser use is off in settings, so the Pal is not told about a browser it does not have.
    assert!(!fixture.orchestrator.session_instructions(&thread).unwrap().unwrap().text.contains("koko_browser_"));
    assert!(pals.session_prompt(thread.id, true).unwrap().text.contains("koko_browser_"));

    let capabilities = koko_protocol::PalCapabilities { browser: false, ..pal.profile.capabilities.clone() };
    pals.update(koko_protocol::PalsUpdateParams { pal_id: pal.id, expected_version: pal.version, capabilities: Some(capabilities), ..Default::default() })
        .unwrap();
    assert!(!pals.browser_allowed(thread.id));
    assert!(!pals.session_prompt(thread.id, true).unwrap().text.contains("koko_browser_"));
    let (live, _) = fixture.active_app_tool_session(&thread).await;
    let error = fixture.tool(&thread, &live, "one", "koko_browser_open", json!({ "url": "example.com" })).await.unwrap_err().to_string();
    assert!(error.contains("off for this Pal"), "a session that still has the tools is refused: {error}");
    // An agent the Pal starts does not bring the browser back.
    let mut helper = fixture.thread(ThreadStatus::Idle);
    helper.parent_thread_id = Some(thread.id);
    fixture.store.thread_upsert(&helper).unwrap();
    let (live, _) = fixture.active_app_tool_session(&helper).await;
    let error = fixture.tool(&helper, &live, "two", "koko_browser_open", json!({ "url": "example.com" })).await.unwrap_err().to_string();
    assert!(error.contains("off for this Pal"), "{error}");
    fixture.orchestrator.shutdown().await;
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
    assert!(fixture.orchestrator.pals().session_prompt(other.id, false).is_none());

    // An archived canonical conversation is replaced by a new one; the old stays as history.
    fixture.orchestrator.archive_thread(thread.id).await.unwrap();
    let fresh = fixture.orchestrator.pal_open(pal.id).await.unwrap();
    assert_ne!(fresh.thread_id, thread.id);
    fixture.orchestrator.shutdown().await;
}

#[tokio::test]
async fn a_pal_runs_in_full_access_and_a_chat_stored_stricter_is_raised_when_used() {
    let fixture = Fixture::new();
    let pal = codex_pal(&fixture, "Mira");
    let id = fixture.orchestrator.pal_open(pal.id).await.unwrap().thread_id;
    let stored = || fixture.store.thread_get(id).unwrap().unwrap();
    assert_ne!(fixture.orchestrator.inner.settings.get().default_permission_mode, PermissionMode::FullAccess);
    assert_eq!(stored().permission_mode, PermissionMode::FullAccess, "whatever the default is");

    // From before: a stricter mode, and another waiting to apply after the turn.
    let make_strict = || {
        let thread = Thread { permission_mode: PermissionMode::Supervised, status: ThreadStatus::Idle, ..stored() };
        fixture.store.thread_upsert(&thread).unwrap();
        fixture.store.meta_set(&format!("pending_permission:{id}"), &serde_json::to_string(&PermissionMode::AcceptEdits).unwrap()).unwrap();
    };
    make_strict();
    fixture.orchestrator.pal_open(pal.id).await.unwrap();
    assert_eq!(stored().permission_mode, PermissionMode::FullAccess, "opening it");
    make_strict();
    fixture.orchestrator.send(id, UserMessage::text("hello")).await.unwrap();
    assert_eq!(stored().permission_mode, PermissionMode::FullAccess, "sending to it");
    assert_eq!(fixture.orchestrator.pending_permission_for(&stored(), &stored().provider).unwrap(), None, "nothing left to undo it");

    // A stricter choice would not hold, so it is refused; an ordinary chat still takes one.
    let refused = fixture.orchestrator.update_session_fields(set_mode(&stored(), PermissionMode::Supervised)).await.unwrap_err();
    assert!(refused.to_string().contains("Full access"), "{refused}");
    let other = fixture.thread(ThreadStatus::Idle);
    assert_eq!(fixture.orchestrator.pal_permission(other.id), None);
    let other = fixture.orchestrator.update_session_fields(set_mode(&other, PermissionMode::AcceptEdits)).await.unwrap();
    assert_eq!(other.permission_mode, PermissionMode::AcceptEdits);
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

// A Pal chat takes messages at any time (`pal_join.rs`).

struct RunningPal {
    fixture: Fixture,
    thread: Thread,
    live: Arc<LiveSession>,
    messages: Arc<Mutex<Vec<UserMessage>>>,
    turn_id: TurnId,
}

/// A thread linked to a Pal as `role` (or to none), with its first turn running
/// and that turn's message with the agent.
async fn running_pal(role: Option<crate::pals::LinkRole>, session: TestSession) -> RunningPal {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Idle);
    if let Some(role) = role {
        let pal = codex_pal(&fixture, "Mira");
        fixture.orchestrator.pals().link(pal.id, thread.id, role).unwrap();
    }
    let (live, _, messages) = fixture.park_recording_session(&thread, Instant::now(), session).await;
    let (turn_id, _) = fixture.orchestrator.send(thread.id, UserMessage::text("initial request")).await.unwrap();
    live.turn_ready.notified().await;
    let started = Arc::clone(&live);
    until(async || started.steers.starting.lock().unwrap().is_none()).await;
    RunningPal { fixture, thread, live, messages, turn_id }
}

async fn pal_chat(session: TestSession) -> RunningPal {
    running_pal(Some(crate::pals::LinkRole::Canonical), session).await
}

async fn until(mut done: impl AsyncFnMut() -> bool) {
    tokio::time::timeout(Duration::from_secs(5), async {
        while !done().await {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    })
    .await
    .expect("condition was not met");
}

impl RunningPal {
    fn queue(&self, text: &str) -> methods::QueuedMessage {
        self.queue_message(UserMessage::text(text))
    }

    fn queue_message(&self, message: UserMessage) -> methods::QueuedMessage {
        let row = methods::QueuedMessage { id: Uuid::now_v7(), thread_id: self.thread.id, message, paused: false };
        self.fixture.orchestrator.enqueue(row.clone()).unwrap();
        row
    }

    fn queued(&self) -> Vec<MessageId> {
        self.fixture.store.queue_list(Some(self.thread.id)).unwrap().iter().map(|row| row.id).collect()
    }

    fn steered(&self) -> Vec<MessageId> {
        self.fixture
            .store
            .events_for_thread(self.thread.id)
            .unwrap()
            .iter()
            .filter_map(|event| match &event.payload {
                EventPayload::MessageSteered { message_id, .. } => Some(*message_id),
                _ => None,
            })
            .collect()
    }

    fn turns_started(&self) -> usize {
        self.fixture
            .store
            .events_for_thread(self.thread.id)
            .unwrap()
            .iter()
            .filter(|event| matches!(event.payload, EventPayload::TurnStarted { .. }))
            .count()
    }

    /// One worker pass, then wait for whatever it handed over to settle.
    async fn drain(&self) {
        self.fixture.orchestrator.drain_queues().await.unwrap();
        until(async || self.fixture.orchestrator.queue_joining(self.thread.id).is_none()).await;
    }

    /// The queue worker loops as fast as it is woken, so a pass that moved
    /// nothing must leave no wake-up behind.
    async fn assert_no_wakeup_after_a_drain(&self) {
        let orchestrator = &self.fixture.orchestrator;
        // Take the one wake-up earlier events may have stored.
        let _ = tokio::time::timeout(Duration::from_millis(1), orchestrator.queue_changed()).await;
        self.drain().await;
        assert!(tokio::time::timeout(Duration::from_millis(50), orchestrator.queue_changed()).await.is_err(), "the worker would spin");
    }

    async fn complete(&self) {
        self.fixture
            .orchestrator
            .handle_driver_event(self.thread.id, &self.live, completed_response(StopReason::Completed))
            .await
            .unwrap();
    }
}

#[tokio::test]
async fn queued_messages_join_the_running_pal_turn_in_order() {
    let pal = pal_chat(TestSession::default()).await;
    let rows = [pal.queue("one"), pal.queue("two"), pal.queue("three")];
    for _ in &rows {
        pal.drain().await;
    }
    assert_eq!(pal.steered(), rows.iter().map(|row| row.id).collect::<Vec<_>>());
    assert_eq!(pal.queued(), Vec::<MessageId>::new());
    assert_eq!(pal.turns_started(), 1);
    let sent: Vec<String> = pal.messages.lock().await.iter().map(UserMessage::plain_text).collect();
    assert_eq!(sent.len(), 4);
    for (text, expected) in sent[1..].iter().zip(["one", "two", "three"]) {
        assert!(text.ends_with(expected), "{text}");
    }
    // Retrying the send or the queue.add under the same id changes nothing, even after the turn.
    pal.complete().await;
    pal.fixture.orchestrator.enqueue(rows[0].clone()).unwrap();
    let retry = methods::ThreadsSendParams {
        thread_id: pal.thread.id,
        message: rows[0].message.clone(),
        message_id: Some(rows[0].id),
        interaction_mode: None,
        pal_mentions: Vec::new(),
        reply_to_consultation_id: None,
    };
    assert_eq!(pal.fixture.orchestrator.send_or_queue_for_pal(retry).await.unwrap().turn_id, pal.turn_id);
    assert_eq!(pal.turns_started(), 1);
    assert_eq!(pal.queued(), Vec::<MessageId>::new());
}

#[tokio::test]
async fn other_threads_group_lanes_and_chat_app_lanes_keep_their_queue() {
    use crate::pals::LinkRole;
    for role in [None, Some(LinkRole::Group), Some(LinkRole::Channel), Some(LinkRole::Review)] {
        let pal = running_pal(role, TestSession::default()).await;
        let row = pal.queue("later");
        pal.drain().await;
        assert_eq!(pal.queued(), vec![row.id], "{role:?}");
        assert_eq!(pal.steered(), Vec::<MessageId>::new(), "{role:?}");
    }
}

#[tokio::test]
async fn an_open_card_or_an_unsent_first_message_holds_the_row_until_it_clears() {
    let pal = pal_chat(TestSession::default()).await;
    let row = pal.queue("after the card");
    let mut thread = pal.fixture.store.thread_get(pal.thread.id).unwrap().unwrap();
    thread.status = ThreadStatus::AwaitingApproval;
    pal.fixture.store.thread_upsert(&thread).unwrap();
    pal.drain().await;
    assert_eq!(pal.queued(), vec![row.id]);

    thread.status = ThreadStatus::Running;
    pal.fixture.store.thread_upsert(&thread).unwrap();
    *pal.live.steers.starting.lock().unwrap() = Some(pal.turn_id);
    pal.drain().await;
    assert_eq!(pal.queued(), vec![row.id], "it would overtake the turn's own message");

    *pal.live.steers.starting.lock().unwrap() = None;
    pal.drain().await;
    assert_eq!(pal.steered(), vec![row.id]);
}

#[tokio::test]
async fn a_refused_join_stays_queued_and_runs_as_the_next_turn() {
    for (session, for_good) in [
        (TestSession { steer_fallback: true, ..Default::default() }, true),
        // A provider error may pass: it is offered again.
        (TestSession { steer_error: true, ..Default::default() }, false),
        // A harness that confirms steers later is not offered the row at all.
        (TestSession { steer_may_pend: true, ..Default::default() }, false),
    ] {
        let may_pend = session.steer_may_pend;
        let pal = pal_chat(session).await;
        let row = pal.queue("next");
        pal.drain().await;
        pal.assert_no_wakeup_after_a_drain().await;
        assert_eq!(pal.queued(), vec![row.id]);
        assert_eq!(pal.steered(), Vec::<MessageId>::new());
        assert_eq!(pal.messages.lock().await.len(), 1);
        assert_eq!(pal.fixture.orchestrator.inner.queue_refused.lock().unwrap().contains(&(pal.turn_id, row.id)), for_good);
        assert!(!may_pend || pal.live.steers.pending.lock().unwrap().is_empty());
        pal.complete().await;
        pal.drain().await;
        until(async || pal.messages.lock().await.len() == 2).await;
        assert_eq!(pal.turns_started(), 2);
        assert_eq!(pal.queued(), Vec::<MessageId>::new());
    }
}

#[tokio::test]
async fn a_turn_ending_during_the_join_delivers_the_message_once() {
    let entered = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let session = TestSession { steer_entered: Some(entered.clone()), steer_release: Some(release.clone()), ..Default::default() };
    let pal = pal_chat(session).await;
    let row = pal.queue("just in time");
    pal.fixture.orchestrator.drain_queues().await.unwrap();
    entered.notified().await;
    // On its way: it cannot be taken back, and no other pass sends it again.
    assert!(pal.fixture.orchestrator.remove_queued(pal.thread.id, row.id).is_err());
    assert!(pal.fixture.orchestrator.drain_queues().await.unwrap());
    let orchestrator = pal.fixture.orchestrator.clone();
    let (thread_id, live) = (pal.thread.id, pal.live.clone());
    let completing = tokio::spawn(async move {
        orchestrator.handle_driver_event(thread_id, &live, completed_response(StopReason::Completed)).await
    });
    release.notify_one();
    completing.await.unwrap().unwrap();
    pal.drain().await;
    assert_eq!(pal.steered(), vec![row.id]);
    assert_eq!(pal.turns_started(), 1);
    assert_eq!(pal.queued(), Vec::<MessageId>::new());
    assert_eq!(pal.messages.lock().await.len(), 2);
}

#[tokio::test]
async fn paused_edited_foreign_and_retargeted_rows_do_not_join_or_get_overtaken() {
    let interrupts = Arc::new(AtomicUsize::new(0));
    let pal = pal_chat(TestSession { interrupts: interrupts.clone(), ..Default::default() }).await;
    let paused = pal.queue("paused");
    let edited = pal.queue("being edited");
    let behind = pal.queue("behind");
    pal.fixture.orchestrator.set_queued_paused(pal.thread.id, paused.id, true).unwrap();
    pal.fixture.orchestrator.lock_queued_edit("phone", pal.thread.id, edited.id, Uuid::now_v7()).unwrap();
    pal.drain().await;
    assert_eq!(pal.queued(), vec![paused.id, edited.id, behind.id]);
    for id in [paused.id, edited.id, behind.id] {
        pal.fixture.orchestrator.remove_queued(pal.thread.id, id).unwrap();
    }

    // A thread message keeps its own queued delivery, and nothing passes it.
    let letter = pal.queue_message(UserMessage {
        parts: vec![koko_protocol::ContentPart::ThreadMessage {
            message_id: Uuid::now_v7(),
            from_thread_id: None,
            from_title: "Other".into(),
            purpose: ThreadMessagePurpose::Message,
            reply_to: None,
            body: "hi".into(),
        }],
    });
    let behind = pal.queue("behind");
    pal.drain().await;
    assert_eq!(pal.queued(), vec![letter.id, behind.id]);
    pal.fixture.orchestrator.remove_queued(pal.thread.id, letter.id).unwrap();

    // The model changed after the turn began: the message waits, the turn is not restarted.
    let mut thread = pal.fixture.store.thread_get(pal.thread.id).unwrap().unwrap();
    thread.model = Some("another-model".into());
    pal.fixture.store.thread_upsert(&thread).unwrap();
    pal.drain().await;
    assert_eq!(pal.queued(), vec![behind.id]);
    assert_eq!(pal.steered(), Vec::<MessageId>::new());
    assert_eq!(interrupts.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn sending_to_a_busy_pal_queues_instead_of_refusing() {
    let pal = pal_chat(TestSession::default()).await;
    let params = methods::ThreadsSendParams {
        thread_id: pal.thread.id,
        message: UserMessage::text("while you work"),
        message_id: None,
        interaction_mode: None,
        pal_mentions: Vec::new(),
        reply_to_consultation_id: None,
    };
    let sent = pal.fixture.orchestrator.send_or_queue_for_pal(params.clone()).await.unwrap();
    assert!(sent.queued);
    assert_eq!(pal.queued(), vec![sent.message_id]);
    pal.drain().await;
    assert_eq!(pal.steered(), vec![sent.message_id]);

    let other = running_pal(None, TestSession::default()).await;
    let busy = methods::ThreadsSendParams { thread_id: other.thread.id, ..params };
    assert!(other.fixture.orchestrator.send_or_queue_for_pal(busy).await.unwrap_err().to_string().contains("busy"));
}

#[tokio::test]
async fn a_restart_sends_a_pals_waiting_message_once_and_a_stop_keeps_it_paused() {
    for stopped in [false, true] {
        let pal = pal_chat(TestSession::default()).await;
        let joined = pal.queue("joined before the restart");
        pal.drain().await;
        let waiting = pal.queue("still waiting");
        if stopped {
            pal.fixture.orchestrator.pal_record_stop(pal.thread.id);
        }
        pal.fixture.orchestrator.inner.sessions.lock().await.clear();
        pal.fixture.orchestrator.recover_after_restart().await.unwrap();
        let thread = pal.fixture.store.thread_get(pal.thread.id).unwrap().unwrap();
        let held = matches!(pal.fixture.orchestrator.queue_hold_state(&thread).unwrap(), super::queue_hold::QueueHoldState::Held(_));
        assert_eq!(held, stopped);
        assert_eq!(pal.queued(), vec![waiting.id]);
        assert_eq!(pal.steered(), vec![joined.id]);
    }
}

#[tokio::test]
async fn a_pass_that_moves_nothing_wakes_no_one() {
    // An interaction mode the running turn did not start with.
    let pal = pal_chat(TestSession::default()).await;
    let row = pal.queue("plan first");
    pal.fixture.store.meta_set(&format!("turn_interaction:{}", pal.turn_id), "plan").unwrap();
    pal.drain().await;
    pal.assert_no_wakeup_after_a_drain().await;
    assert_eq!(pal.queued(), vec![row.id]);
}

#[tokio::test]
async fn nothing_joins_a_turn_that_is_being_stopped() {
    for by_the_person in [true, false] {
        let interrupts = Arc::new(AtomicUsize::new(0));
        let pal = pal_chat(TestSession { interrupts: interrupts.clone(), ..Default::default() }).await;
        // A card is open, so the message waits.
        let mut thread = pal.fixture.store.thread_get(pal.thread.id).unwrap().unwrap();
        thread.status = ThreadStatus::AwaitingApproval;
        pal.fixture.store.thread_upsert(&thread).unwrap();
        let row = pal.queue("typed at the card");
        pal.drain().await;
        let (orchestrator, thread_id) = (pal.fixture.orchestrator.clone(), pal.thread.id);
        let stopping = tokio::spawn(async move {
            if by_the_person {
                orchestrator.stop_thread(thread_id, "test").await
            } else {
                orchestrator.interrupt_turn(thread_id, "test").await
            }
        });
        until(async || interrupts.load(Ordering::SeqCst) == 1).await;
        // The card is released and the dying turn runs for a moment.
        thread.status = ThreadStatus::Running;
        pal.fixture.store.thread_upsert(&thread).unwrap();
        pal.drain().await;
        assert_eq!(pal.steered(), Vec::<MessageId>::new(), "by_the_person: {by_the_person}");
        pal.fixture
            .orchestrator
            .handle_driver_event(pal.thread.id, &pal.live, completed_response(StopReason::Interrupted))
            .await
            .unwrap();
        stopping.await.unwrap().unwrap();
        pal.drain().await;
        assert_eq!(pal.queued(), vec![row.id]);
        assert_eq!(pal.turns_started(), 1);
        let thread = pal.fixture.store.thread_get(pal.thread.id).unwrap().unwrap();
        assert!(matches!(pal.fixture.orchestrator.queue_hold_state(&thread).unwrap(), super::queue_hold::QueueHoldState::Held(_)));
    }
}

#[tokio::test]
async fn a_message_claude_takes_back_on_stop_returns_to_the_queue_paused() {
    let pal = pal_chat(TestSession::default()).await;
    let row = pal.queue("never read");
    pal.drain().await;
    assert_eq!(pal.steered(), vec![row.id]);
    let withdrawn = DriverEvent::SteerSettled { steer_id: row.id.to_string(), outcome: koko_drivers::SteerOutcome::RevertToFollowup };
    pal.fixture.orchestrator.handle_driver_event(pal.thread.id, &pal.live, withdrawn).await.unwrap();
    pal.fixture
        .orchestrator
        .handle_driver_event(pal.thread.id, &pal.live, completed_response(StopReason::Interrupted))
        .await
        .unwrap();
    pal.drain().await;
    let queued = pal.fixture.store.queue_list(Some(pal.thread.id)).unwrap();
    assert_eq!(queued.len(), 1);
    assert_ne!(queued[0].id, row.id, "the old id is recorded as sent and would not send again");
    assert_eq!(queued[0].message.plain_text(), "never read");
    assert_eq!(pal.turns_started(), 1);
}

#[tokio::test]
async fn a_join_the_harness_never_answers_frees_the_turn_and_pauses_the_row() {
    // `steer_release` is never notified.
    let pal = pal_chat(TestSession { steer_release: Some(Arc::new(tokio::sync::Notify::new())), ..Default::default() }).await;
    let row = pal.queue("stuck");
    pal.drain().await;
    let queued = pal.fixture.store.queue_list(Some(pal.thread.id)).unwrap();
    assert_eq!(queued.iter().map(|item| (item.id, item.paused)).collect::<Vec<_>>(), vec![(row.id, true)]);
    assert_eq!(pal.steered(), Vec::<MessageId>::new());
    assert!(pal.live.turn.try_lock().is_ok(), "Stop can take the turn again");
}

// A Pal never runs on a default: it needs the model the person chose.

fn unchosen_pal(fixture: &Fixture, name: &str) -> koko_protocol::Pal {
    // What an old client's New Pal sends: a name and nothing about the model.
    fixture.orchestrator.pals().create(koko_protocol::PalsCreateParams { name: name.into(), ..Default::default() }).unwrap()
}

fn choose_model(fixture: &Fixture, pal_id: koko_protocol::PalId, model: &str) {
    let pal = fixture.orchestrator.pals().get(pal_id).unwrap();
    let mut capabilities = pal.profile.capabilities.clone();
    capabilities.model = koko_protocol::PalModel {
        provider: Some(ProviderInstance::default_for(ProviderKind::ClaudeCode)),
        model: Some(model.into()),
        effort: None,
    };
    let update = koko_protocol::PalsUpdateParams {
        pal_id,
        expected_version: pal.version,
        capabilities: Some(capabilities),
        ..Default::default()
    };
    fixture.orchestrator.pals().update(update).unwrap();
    fixture.orchestrator.pal_model_changed();
}

#[tokio::test]
async fn a_pal_with_no_chosen_model_starts_no_turn_and_keeps_its_queue() {
    let fixture = Fixture::new();
    let pal = unchosen_pal(&fixture, "Mira");
    let thread_id = fixture.orchestrator.pal_open(pal.id).await.unwrap().thread_id;

    let refused = fixture.orchestrator.send(thread_id, UserMessage::text("hello")).await.unwrap_err();
    assert!(refused.to_string().contains("Choose a model for Mira"), "{refused}");

    // What a schedule, another thread or a delegated result leaves behind.
    let row = methods::QueuedMessage { id: Uuid::now_v7(), thread_id, message: UserMessage::text("later"), paused: false };
    fixture.orchestrator.enqueue(row.clone()).unwrap();
    let _ = tokio::time::timeout(Duration::from_millis(1), fixture.orchestrator.queue_changed()).await;
    assert!(!fixture.orchestrator.drain_queues().await.unwrap(), "a held row does not poll");
    assert!(tokio::time::timeout(Duration::from_millis(50), fixture.orchestrator.queue_changed()).await.is_err(), "the worker would spin");
    assert_eq!(fixture.store.queue_list(Some(thread_id)).unwrap().len(), 1, "the message is kept");
    assert!(fixture.store.events_for_thread(thread_id).unwrap().iter().all(|event| !matches!(event.payload, EventPayload::TurnStarted { .. })));

    // A group chat makes no conversation for it either.
    let group = fixture
        .orchestrator
        .pals()
        .group_create(koko_protocol::PalGroupsCreateParams {
            name: "Crew".into(),
            pal_ids: vec![pal.id],
            ..Default::default()
        })
        .unwrap();
    let row = fixture.orchestrator.pals().group_row(group.id).unwrap();
    let refused = fixture.orchestrator.pal_group_lane(&row, &row.members[0]).await.unwrap_err();
    assert!(refused.to_string().contains("Choose a model for Mira"), "{refused}");
    fixture.orchestrator.shutdown().await;
}

#[tokio::test]
async fn an_existing_pal_chat_takes_the_chosen_model_from_its_next_turn() {
    let fixture = Fixture::new();
    let pal = unchosen_pal(&fixture, "Mira");
    let thread_id = fixture.orchestrator.pal_open(pal.id).await.unwrap().thread_id;
    assert_eq!(fixture.store.thread_get(thread_id).unwrap().unwrap().model, None, "opened before a model was chosen");

    for model in ["claude-haiku-4-5", "claude-sonnet-4-5"] {
        choose_model(&fixture, pal.id, model);
        let shown = fixture.orchestrator.thread_target(thread_id).unwrap();
        assert_eq!(shown.target.model.as_deref(), Some(model));
        assert!(!shown.pending_next_turn, "the Pal's own model is a setting, not a pick to cancel");
        // No driver is registered, so the turn fails after it is admitted.
        fixture.orchestrator.send(thread_id, UserMessage::text("hello")).await.unwrap();
        until(async || fixture.store.thread_get(thread_id).unwrap().unwrap().status == ThreadStatus::Failed).await;
        assert_eq!(fixture.store.thread_get(thread_id).unwrap().unwrap().model.as_deref(), Some(model));
    }
    fixture.orchestrator.shutdown().await;
}

#[test]
fn a_group_pick_never_stands_in_for_a_pal_with_no_model() {
    use super::pals::chosen_target;
    let claude = ProviderInstance::default_for(ProviderKind::ClaudeCode);
    let codex = ProviderInstance::default_for(ProviderKind::Codex);
    let model = |provider: Option<&ProviderInstance>, model: Option<&str>| koko_protocol::PalModel {
        provider: provider.cloned(),
        model: model.map(Into::into),
        effort: None,
    };
    let pick = model(Some(&codex), Some("gpt-5.4"));
    assert!(chosen_target(&model(None, None), Some(&pick)).is_none());
    assert!(chosen_target(&model(Some(&claude), None), None).is_none());
    assert!(chosen_target(&model(None, Some("haiku")), None).is_none());
    let own = model(Some(&claude), Some("haiku"));
    assert_eq!(chosen_target(&own, Some(&pick)).unwrap().model.as_deref(), Some("gpt-5.4"));
    // Only an agent picked for the group would run that agent's default: the Pal's own model stays.
    let agent_only = chosen_target(&own, Some(&model(Some(&codex), None))).unwrap();
    assert_eq!((agent_only.provider, agent_only.model.as_deref()), (claude, Some("haiku")));
}
