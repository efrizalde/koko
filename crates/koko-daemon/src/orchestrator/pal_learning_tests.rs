// Included into the parent fixture module: Pals learning (`pal_learning.rs`, #248).

/// A fixed zone in which `now` is 04:00, inside the review's night.
fn night_zone(now: chrono::DateTime<chrono::Utc>) -> jiff::tz::TimeZone {
    use chrono::Timelike as _;
    let seconds = i64::from(now.num_seconds_from_midnight());
    let mut offset = 4 * 3600 - seconds;
    if offset < -12 * 3600 {
        offset += 24 * 3600;
    }
    jiff::tz::TimeZone::fixed(jiff::tz::Offset::from_seconds(offset as i32).unwrap())
}

fn human_turns(fixture: &Fixture, thread_id: ThreadId, count: usize) {
    for i in 0..count {
        fixture
            .store
            .event_append(
                thread_id,
                Some(uuid::Uuid::now_v7()),
                EventPayload::TurnStarted {
                    message_id: uuid::Uuid::now_v7(),
                    message: UserMessage::text(format!("question {i}")),
                    interaction_mode: Default::default(),
                },
            )
            .unwrap();
    }
}

async fn settled_review(fixture: &Fixture, pal_id: koko_protocol::PalId) -> koko_protocol::PalLearningState {
    for _ in 0..400 {
        let state = fixture.orchestrator.pal_learning_get(pal_id).unwrap();
        if !state.running && state.last_review.as_ref().is_some_and(|run| run.outcome != koko_protocol::PalLearningOutcome::Running) {
            return state;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("the review never settled");
}

#[tokio::test]
async fn run_review_now_refuses_a_paused_pal_or_one_without_memory() {
    let fixture = Fixture::new();
    let pal = codex_pal(&fixture, "Mira");
    fixture.orchestrator.pal_lifecycle(pal.id, PalLifecycleAction::Pause).await.unwrap();
    assert!(fixture.orchestrator.pal_learning_run_now(pal.id).unwrap_err().to_string().contains("paused"));
    fixture.orchestrator.pal_lifecycle(pal.id, PalLifecycleAction::Resume).await.unwrap();
    let current = fixture.orchestrator.pals().get(pal.id).unwrap();
    let mut capabilities = current.profile.capabilities.clone();
    capabilities.memory = false;
    fixture
        .orchestrator
        .pals()
        .update(koko_protocol::PalsUpdateParams {
            pal_id: pal.id,
            expected_version: current.version,
            capabilities: Some(capabilities),
            ..Default::default()
        })
        .unwrap();
    assert!(fixture.orchestrator.pal_learning_run_now(pal.id).unwrap_err().to_string().contains("memory"));
    fixture.orchestrator.shutdown().await;
}

#[tokio::test]
async fn a_review_runs_in_a_hidden_review_conversation_and_a_failure_keeps_the_watermarks() {
    let fixture = Fixture::new();
    let pal = codex_pal(&fixture, "Mira");
    let started = fixture.orchestrator.pal_learning_run_now(pal.id).unwrap();
    assert!(started.running);
    // The fixture has no harness, so the turn fails.
    let state = settled_review(&fixture, pal.id).await;
    let run = state.last_review.unwrap();
    assert_eq!(run.outcome, koko_protocol::PalLearningOutcome::Failed);
    assert!(run.manual && run.summary.is_some());
    let row = fixture.orchestrator.pals().learning_row(pal.id).unwrap();
    assert!(row.reviewed_at.is_none(), "a failed review leaves the material for the next");
    let lane = row.lane.expect("a review conversation");
    assert_eq!(fixture.orchestrator.pals().link_of(lane), Some((pal.id, crate::pals::LinkRole::Review)));
    assert_eq!(fixture.store.thread_get(lane).unwrap().unwrap().project_id, FREE_CHAT_PROJECT_ID);
    assert_eq!(fixture.store.thread_get(lane).unwrap().unwrap().permission_mode, PermissionMode::FullAccess);
    let listed = fixture.orchestrator.pals().get(pal.id).unwrap();
    assert_eq!(listed.review_thread_id, Some(lane));
    assert!(listed.thread_ids.contains(&lane), "kept out of the chat list with the Pal's other threads");
    assert!(listed.last_activity_at.is_none(), "a review is not the user's activity");
    // The review conversation is the Pal's, so it gets the persona and its memory.
    let thread = fixture.store.thread_get(lane).unwrap().unwrap();
    assert!(fixture.orchestrator.session_instructions(&thread).unwrap().unwrap().text.contains("Active Koko Pal profile: Mira."));
    fixture.orchestrator.shutdown().await;
}

#[tokio::test]
async fn a_review_lane_from_before_messages_another_pal_without_a_held_click() {
    let chat = Chat::new();
    let (writer, other) = (codex_pal(&chat.fixture, "Writer"), codex_pal(&chat.fixture, "Riri"));
    let to = chat.fixture.orchestrator.pal_open(other.id).await.unwrap().thread_id;
    // The lane as earlier versions stored it, kept by the Pal and started by its next review.
    let mut lane = chat.party("Writer learning review", ProviderKind::Codex, PermissionMode::AcceptEdits, false).await;
    chat.fixture.orchestrator.pals().link(writer.id, lane.thread.id, crate::pals::LinkRole::Review).unwrap();
    chat.fixture.orchestrator.pals().update_learning(writer.id, |row| row.lane = Some(lane.thread.id)).unwrap();
    chat.fixture.orchestrator.pal_learning_run_now(writer.id).unwrap();
    until(async || chat.fixture.store.thread_get(lane.thread.id).unwrap().unwrap().status == ThreadStatus::Running).await;
    assert_eq!(chat.fixture.orchestrator.pals().learning_row(writer.id).unwrap().lane, Some(lane.thread.id), "the same lane");
    lane.thread = chat.fixture.store.thread_get(lane.thread.id).unwrap().unwrap();
    assert_eq!(lane.thread.permission_mode, PermissionMode::FullAccess);

    until(async || chat.fixture.orchestrator.inner.sessions.lock().await.contains_key(&lane.thread.id)).await;
    lane.live = chat.fixture.orchestrator.inner.sessions.lock().await.get(&lane.thread.id).cloned().unwrap();
    until(async || lane.live.turn.lock().await.is_some()).await;
    let sent = chat.send(&lane, json!({ "thread_id": to, "body": "a tip for you" })).await;
    assert_eq!((sent["delivered_as"].as_str(), chat.record(&sent).held_reason), (Some("queued"), None), "{sent}");
    chat.fixture.orchestrator.shutdown().await;
}

#[tokio::test]
async fn the_nightly_tick_reviews_after_twenty_human_messages_once_a_day() {
    let fixture = Fixture::new();
    let chatty = codex_pal(&fixture, "Mira");
    let quiet = codex_pal(&fixture, "Nova");
    let paused = codex_pal(&fixture, "Orin");
    let opened = fixture.orchestrator.pal_open(chatty.id).await.unwrap();
    human_turns(&fixture, opened.thread_id, 20);
    let paused_thread = fixture.orchestrator.pal_open(paused.id).await.unwrap();
    human_turns(&fixture, paused_thread.thread_id, 25);
    fixture.orchestrator.pal_lifecycle(paused.id, PalLifecycleAction::Pause).await.unwrap();
    let now = chrono::Utc::now() + chrono::Duration::seconds(1);
    let zone = night_zone(now);
    let started = now - chrono::Duration::hours(1);
    fixture.orchestrator.pal_learning_tick(now, &zone, started).await;
    let reviewed = fixture.orchestrator.pals().learning_row(chatty.id).unwrap();
    assert!(reviewed.checked_day.is_some());
    let run = reviewed.last_review.expect("twenty messages start a review");
    assert!(!run.manual);
    assert!(reviewed.lane.is_some());
    let skipped = fixture.orchestrator.pals().learning_row(quiet.id).unwrap();
    assert!(skipped.checked_day.is_some() && skipped.last_review.is_none(), "no material: looked at, skipped");
    let asleep = fixture.orchestrator.pals().learning_row(paused.id).unwrap();
    assert!(asleep.checked_day.is_none() && asleep.last_review.is_none(), "never while paused");
    // A second tick the same night does nothing more.
    let before = fixture.orchestrator.pals().learning_row(chatty.id).unwrap();
    fixture.orchestrator.pal_learning_tick(now + chrono::Duration::minutes(10), &zone, started).await;
    assert_eq!(fixture.orchestrator.pals().learning_row(chatty.id).unwrap().last_review, before.last_review);
    // Daytime looks at nobody.
    let noon =
        jiff::tz::TimeZone::fixed(jiff::tz::Offset::from_seconds(night_zone(now).to_fixed_offset().unwrap().seconds() + 8 * 3600).unwrap());
    let fresh = codex_pal(&fixture, "Pax");
    fixture.orchestrator.pal_learning_tick(now, &noon, started).await;
    assert!(fixture.orchestrator.pals().learning_row(fresh.id).unwrap().checked_day.is_none());
    fixture.orchestrator.shutdown().await;
}

#[tokio::test]
async fn a_draft_without_a_helper_fails_plainly_and_frees_the_slot() {
    let fixture = Fixture::new();
    let params = koko_protocol::PalsDraftsCreateParams { description: "A patient Japanese tutor".into(), name: None };
    let error = fixture.orchestrator.pal_draft_create(params.clone()).await.unwrap_err();
    assert!(error.to_string().contains("Could not write a draft"), "{error}");
    // The one generation slot is free again.
    assert!(fixture.orchestrator.pal_draft_create(params).await.is_err());
    let empty = koko_protocol::PalsDraftsCreateParams { description: "  ".into(), name: None };
    assert!(fixture.orchestrator.pal_draft_create(empty).await.unwrap_err().to_string().contains("Describe"));
    fixture.orchestrator.shutdown().await;
}

#[tokio::test]
async fn heartbeat_retires_a_suggestion_only_after_a_person_replies() {
    use koko_protocol::{HeartbeatAction, HeartbeatMessage, PalsHeartbeatParams};
    let fixture = Fixture::new();
    let pal = codex_pal(&fixture, "Mira");
    let o = &fixture.orchestrator;
    let tid = o.pal_open(pal.id).await.unwrap().thread_id;
    let pals = o.pals();
    pals.heartbeat_action(PalsHeartbeatParams {
        pal_id: pal.id,
        revision: 0,
        action: HeartbeatAction::Configure { enabled: true, interval_minutes: 60, quiet_start: 0, quiet_end: 0 },
    })
    .unwrap();
    let mut state = pals.heartbeat_candidates().unwrap().pop().unwrap().1;
    let now = chrono::Utc::now();
    state.view.message = Some(HeartbeatMessage {
        id: uuid::Uuid::now_v7(),
        at: now - chrono::Duration::seconds(1),
        thread_id: tid,
        text: "Try offline?".into(),
        reason: "Test".into(),
    });
    assert!(pals.heartbeat_save(pal.id, &mut state).unwrap());
    o.heartbeat_tick().await;
    let h = pals.get(pal.id).unwrap().heartbeat.unwrap();
    let id = h.message.unwrap().id;
    let snoozed =
        pals.heartbeat_action(PalsHeartbeatParams { pal_id: pal.id, revision: h.revision, action: HeartbeatAction::Later { id } }).unwrap();
    human_turns(&fixture, tid, 1);
    // Bring the snooze forward without waiting two hours.
    pals.heartbeat_action(PalsHeartbeatParams {
        pal_id: pal.id,
        revision: snoozed.heartbeat.unwrap().revision,
        action: HeartbeatAction::Run,
    })
    .unwrap();
    o.heartbeat_tick().await;
    o.heartbeat_tick().await;
    let restored = pals.get(pal.id).unwrap().heartbeat.unwrap().message.unwrap();
    assert_eq!(restored.id, id);
    assert!(restored.at >= now);
    human_turns(&fixture, tid, 1);
    o.heartbeat_tick().await;
    let h = pals.get(pal.id).unwrap().heartbeat.unwrap();
    assert!(h.message.is_none());
    assert!(h.next_at.unwrap() >= now + chrono::Duration::minutes(60));
    assert_eq!(h.month_tokens, 0);
    o.shutdown().await;
}
