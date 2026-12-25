// Continuing after a request-too-large rejection (issue #562). Included into
// `orchestrator::tests`; uses the scripted Claude driver of
// `claude_session_tests.rs`, which records every spawn's resume id and the
// provider copy of every message.

/// A thread whose last turn carried images and was refused for its size.
fn oversized_thread(fixture: &Fixture) -> Thread {
    refused_thread(fixture, "API Error: 413 {\"error\":{\"type\":\"request_too_large\",\"message\":\"Request too large\"}}")
}

/// A thread whose last turn carried images and failed with `error`.
fn refused_thread(fixture: &Fixture, error: &str) -> Thread {
    let thread = fixture.thread(ThreadStatus::Failed);
    let turn = Uuid::now_v7();
    let message = UserMessage {
        parts: vec![
            ContentPart::Text { text: "Compare these screenshots and fix the layout".into() },
            // Real PNG bytes: images are validated by content before they
            // reach the agent, so a retry only resends decodable pictures.
            ContentPart::Image { media_type: "image/png".into(), data: pasted_png(1) },
            ContentPart::Image { media_type: "image/png".into(), data: pasted_png(1) },
        ],
    };
    fixture
        .orchestrator
        .emit(thread.id, Some(turn), EventPayload::TurnStarted { message_id: Uuid::now_v7(), message, interaction_mode: Default::default() })
        .unwrap();
    fixture
        .orchestrator
        .emit(
            thread.id,
            Some(turn),
            EventPayload::TurnFailed { error: error.into(), problem: None, usage: None, cost_usd: None },
        )
        .unwrap();
    thread
}

fn last_launch_messages(launches: &Arc<std::sync::Mutex<Vec<ScriptedLaunch>>>) -> Vec<UserMessage> {
    launches.lock().unwrap().last().unwrap().messages.try_lock().unwrap().clone()
}

#[tokio::test]
async fn a_follow_up_after_a_size_refusal_continues_fresh_without_the_images() {
    let (fixture, launches) = scripted_claude(None, false);
    let thread = oversized_thread(&fixture);

    fixture.orchestrator.send(thread.id, UserMessage::text("Just fix the header spacing")).await.unwrap();
    let settled = settled(&fixture, &thread).await;
    assert_eq!(settled.status, ThreadStatus::Idle);

    let launches_now = launches.lock().unwrap();
    assert_eq!(launches_now.len(), 1, "one fresh session");
    assert_eq!(launches_now[0].config.resume_session_id, None, "the oversized session is not resumed");
    drop(launches_now);
    let sent = last_launch_messages(&launches);
    assert_eq!(sent.len(), 1, "the follow-up is sent exactly once");
    let text = sent[0].plain_text();
    assert!(text.contains("Compare these screenshots and fix the layout"), "the original request rides the handoff: {text}");
    assert!(text.contains("[image]"), "attachments are placeholders, not bytes: {text}");
    assert!(text.contains("do not redo or roll back completed work"), "{text}");
    assert_eq!(text.matches("Just fix the header spacing").count(), 1, "the new message appears once: {text}");
    assert!(
        !sent[0].parts.iter().any(|part| matches!(part, ContentPart::Image { .. } | ContentPart::Media { .. })),
        "no old image reaches the fresh session"
    );

    // The visible history keeps the image turn and shows the follow-up once.
    let events = fixture.store.events_for_thread(thread.id).unwrap();
    let starts: Vec<&UserMessage> = events
        .iter()
        .filter_map(|event| match &event.payload {
            EventPayload::TurnStarted { message, .. } => Some(message),
            _ => None,
        })
        .collect();
    assert_eq!(starts.len(), 2);
    assert!(starts[0].parts.iter().any(|part| matches!(part, ContentPart::Image { .. })), "prior history stays visible");
    assert_eq!(starts[1].plain_text(), "Just fix the header spacing");
    assert!(
        events.iter().any(|event| matches!(
            &event.payload,
            EventPayload::SessionTransitioned { native_resume: false, text, .. } if text.contains("too large")
        )),
        "the thread says why a new session continues it"
    );
    assert_eq!(fixture.store.meta_get(&format!("handoff:{}", thread.id)).unwrap().as_deref(), Some(""), "the handoff is delivered once");
}

#[tokio::test]
async fn a_follow_up_after_an_unreadable_image_continues_fresh_without_the_images() {
    let (fixture, launches) = scripted_claude(None, false);
    let thread = refused_thread(&fixture, "API Error: 400 {\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"message\":\"Could not process image\"}}");

    fixture.orchestrator.send(thread.id, UserMessage::text("Ignore the pictures and just fix the header")).await.unwrap();
    assert_eq!(settled(&fixture, &thread).await.status, ThreadStatus::Idle);
    assert_eq!(launches.lock().unwrap()[0].config.resume_session_id, None, "the session holding the bad image is not resumed");
    let sent = last_launch_messages(&launches);
    assert_eq!(sent.len(), 1);
    let text = sent[0].plain_text();
    assert!(text.contains("Compare these screenshots and fix the layout"), "the original request rides the handoff: {text}");
    assert!(!sent[0].parts.iter().any(|part| matches!(part, ContentPart::Image { .. } | ContentPart::Media { .. })), "no old image is resent");
    assert!(!text.contains(".png"), "nor named as a file the agent could read back: {text}");
    let events = fixture.store.events_for_thread(thread.id).unwrap();
    assert!(
        events.iter().any(|event| matches!(
            &event.payload,
            EventPayload::SessionTransitioned { native_resume: false, text, .. } if text.contains("couldn't read an image") && text.contains("still shown here")
        )),
        "the thread says what was left out and why"
    );
    let first = events.iter().find_map(|event| match &event.payload {
        EventPayload::TurnStarted { message, .. } => Some(message),
        _ => None,
    });
    assert!(first.unwrap().parts.iter().any(|part| matches!(part, ContentPart::Image { .. })), "the original message keeps its images");
}

#[tokio::test]
async fn a_normal_or_unrelatedly_failed_thread_resumes_its_session() {
    for error in [None, Some("connection reset by peer")] {
        let (fixture, launches) = scripted_claude(None, false);
        let thread = fixture.thread(ThreadStatus::Idle);
        let turn = Uuid::now_v7();
        fixture
            .orchestrator
            .emit(thread.id, Some(turn), EventPayload::TurnStarted { message_id: Uuid::now_v7(), message: UserMessage::text("one"), interaction_mode: Default::default() })
            .unwrap();
        let _ = match error {
            Some(error) => fixture
                .orchestrator
                .emit(thread.id, Some(turn), EventPayload::TurnFailed { error: error.into(), problem: None, usage: None, cost_usd: None })
                .unwrap(),
            None => fixture
                .orchestrator
                .emit(
                    thread.id,
                    Some(turn),
                    EventPayload::TurnCompleted {
                        stop_reason: StopReason::Completed,
                        usage: Usage::default(),
                        cost_usd: None,
                        duration_ms: 1,
                        terminal_message_id: None,
                        quiet: false,
                    },
                )
                .unwrap(),
        };
        fixture.orchestrator.send(thread.id, UserMessage::text("two")).await.unwrap();
        settled(&fixture, &thread).await;
        let launches_now = launches.lock().unwrap();
        assert_eq!(launches_now.len(), 1);
        assert_eq!(
            launches_now[0].config.resume_session_id.as_deref(),
            Some("provider-session"),
            "error {error:?} never triggers the handoff"
        );
        drop(launches_now);
        let sent = last_launch_messages(&launches);
        let sent_text = sent[0].plain_text();
        assert!(sent_text.contains("Selected model for this turn:"), "{sent_text}");
        assert!(sent_text.ends_with("\n\ntwo"), "no portable context rides an ordinary resume: {sent_text}");
    }
}

#[tokio::test]
async fn a_newer_successful_reply_ends_the_recovery() {
    let (fixture, launches) = scripted_claude(None, false);
    let thread = oversized_thread(&fixture);
    // The thread already continued and answered after the refusal.
    let turn = Uuid::now_v7();
    fixture
        .orchestrator
        .emit(thread.id, Some(turn), EventPayload::TurnStarted { message_id: Uuid::now_v7(), message: UserMessage::text("again"), interaction_mode: Default::default() })
        .unwrap();
    fixture
        .orchestrator
        .emit(
            thread.id,
            Some(turn),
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
    let mut idle = fixture.store.thread_get(thread.id).unwrap().unwrap();
    idle.status = ThreadStatus::Idle;
    fixture.store.thread_upsert(&idle).unwrap();

    fixture.orchestrator.send(thread.id, UserMessage::text("next")).await.unwrap();
    settled(&fixture, &thread).await;
    assert_eq!(launches.lock().unwrap()[0].config.resume_session_id.as_deref(), Some("provider-session"));
}

#[tokio::test]
async fn regenerate_after_a_size_refusal_retries_the_same_turn_unchanged() {
    let (fixture, launches) = scripted_claude(None, false);
    let thread = oversized_thread(&fixture);

    fixture.orchestrator.regenerate(thread.id).await.unwrap();
    settled(&fixture, &thread).await;
    let launches_now = launches.lock().unwrap();
    assert_eq!(launches_now.len(), 1);
    assert_eq!(
        launches_now[0].config.resume_session_id.as_deref(),
        Some("provider-session"),
        "an explicit retry is not converted into a handoff"
    );
    drop(launches_now);
    let sent = last_launch_messages(&launches);
    assert!(sent[0].parts.iter().any(|part| matches!(part, ContentPart::Image { .. })), "the retry sends the turn as it was");
    assert!(!sent[0].plain_text().contains("Saved Koko conversation context"));
}

#[tokio::test]
async fn background_work_in_the_session_is_left_alone() {
    let (fixture, launches) = scripted_claude(None, false);
    let thread = oversized_thread(&fixture);
    let (live, _) = fixture.orchestrator.ensure_session(&fixture.store.thread_get(thread.id).unwrap().unwrap()).await.unwrap();
    let task = background_agent(&thread);
    live.tasks.lock().await.insert(task.id.clone(), task);

    fixture.orchestrator.send(thread.id, UserMessage::text("while that runs")).await.unwrap();
    settled(&fixture, &thread).await;
    let launches_now = launches.lock().unwrap();
    assert_eq!(launches_now.len(), 1, "the live session is reused, not closed from under its background work");
    assert_eq!(launches_now[0].closes.load(Ordering::SeqCst), 0);
}

/// A prior turn whose history holds the rejected `toolu_bad1` call (completed
/// as an error), a successful sibling, and a later successful call reusing the
/// same id.
fn rejected_tool_history(fixture: &Fixture, thread: &Thread) {
    let turn = Uuid::now_v7();
    let emit = |payload: EventPayload| fixture.orchestrator.emit(thread.id, Some(turn), payload).unwrap();
    emit(EventPayload::TurnStarted {
        message_id: Uuid::now_v7(),
        message: UserMessage::text("Run the checks"),
        interaction_mode: Default::default(),
    });
    let call = |id: &str, name: &str, command: &str| ToolCall {
        id: id.into(),
        name: name.into(),
        input: serde_json::json!({ "command": command }),
        parent_id: None,
    };
    emit(EventPayload::ToolCallStarted { call: call("toolu_bad1", "Bash", "bad command"), origin: EventOrigin::Root });
    emit(EventPayload::ToolCallCompleted {
        tool_call_id: "toolu_bad1".into(),
        output: serde_json::json!("bad output"),
        output_omitted: false,
        stream_recoverable: false,
        is_error: true,
        result_unknown: false,
    });
    emit(EventPayload::ToolCallStarted { call: call("toolu_ok1", "Read", "sibling command"), origin: EventOrigin::Root });
    emit(EventPayload::ToolCallCompleted {
        tool_call_id: "toolu_ok1".into(),
        output: serde_json::json!("sibling output"),
        output_omitted: false,
        stream_recoverable: false,
        is_error: false,
        result_unknown: false,
    });
    emit(EventPayload::ToolCallStarted { call: call("toolu_bad1", "Bash", "later command"), origin: EventOrigin::Root });
    emit(EventPayload::ToolCallCompleted {
        tool_call_id: "toolu_bad1".into(),
        output: serde_json::json!("later output"),
        output_omitted: false,
        stream_recoverable: false,
        is_error: false,
        result_unknown: false,
    });
    emit(EventPayload::AssistantMessageCompleted {
        message_id: Uuid::now_v7(),
        origin: EventOrigin::Root,
        text: "Checks ran".into(),
        thinking: Some("orphaned reasoning".into()),
    });
    emit(EventPayload::TurnCompleted {
        stop_reason: StopReason::Completed,
        usage: Usage::default(),
        cost_usd: None,
        duration_ms: 1,
        terminal_message_id: None,
        quiet: false,
    });
}

#[tokio::test]
async fn a_rejected_tool_call_retries_once_on_a_fresh_session_without_that_call() {
    let (fixture, launches) = scripted_claude(Some(ScriptedAnswer::RejectedToolCall), false);
    let thread = fixture.thread(ThreadStatus::Idle);
    rejected_tool_history(&fixture, &thread);

    fixture.orchestrator.send(thread.id, UserMessage::text("Now fix the header")).await.unwrap();
    assert_eq!(settled(&fixture, &thread).await.status, ThreadStatus::Idle, "the turn recovers without user intervention");

    {
        let launches_now = launches.lock().unwrap();
        assert_eq!(launches_now.len(), 2, "the poisoned session, then one fresh session");
        assert_eq!(launches_now[0].config.resume_session_id.as_deref(), Some("provider-session"));
        assert_eq!(launches_now[1].config.resume_session_id, None, "the fresh session does not resume the poisoned history");
    }
    let sent = last_launch_messages(&launches);
    assert_eq!(sent.len(), 1, "the message is resent exactly once");
    let text = sent[0].plain_text();
    assert!(text.contains("Note: the provider rejected one earlier tool call, Bash (id toolu_bad1)"), "{text}");
    assert!(text.contains("left out of the history in this message"), "{text}");
    assert!(!text.contains("bad command") && !text.contains("bad output"), "the rejected call and its result are left out: {text}");
    assert!(text.contains("sibling output"), "the successful sibling stays: {text}");
    assert!(text.contains("later output"), "the later same-id call stays: {text}");
    assert!(!text.contains("orphaned reasoning"), "thinking is not resent as an orphaned block: {text}");
    assert_eq!(text.matches("Now fix the header").count(), 1, "{text}");

    let events = fixture.store.events_for_thread(thread.id).unwrap();
    assert!(
        !events.iter().any(|event| matches!(event.payload, EventPayload::TurnFailed { .. })),
        "the recovered turn never shows as failed"
    );
    assert_eq!(fixture.store.meta_get(&format!("handoff:{}", thread.id)).unwrap().as_deref(), Some(""));
    assert_eq!(
        fixture.store.meta_get(&super::oversized::rejected_tool_key(thread.id)).unwrap().as_deref(),
        Some(""),
        "the note is delivered once and then gone"
    );

    // A new user turn carries no note and no handoff.
    fixture.orchestrator.send(thread.id, UserMessage::text("And the footer")).await.unwrap();
    assert_eq!(settled(&fixture, &thread).await.status, ThreadStatus::Idle);
    let sent = last_launch_messages(&launches);
    let text = sent.last().unwrap().plain_text();
    assert!(!text.contains("provider rejected"), "the note disappears after the successful retry: {text}");
    assert!(text.contains("And the footer"), "{text}");
}

#[tokio::test]
async fn a_follow_up_after_a_rejected_tool_call_continues_fresh_without_that_call() {
    let (fixture, launches) = scripted_claude(None, false);
    let thread = fixture.thread(ThreadStatus::Failed);
    rejected_tool_history(&fixture, &thread);
    let turn = Uuid::now_v7();
    fixture
        .orchestrator
        .emit(
            thread.id,
            Some(turn),
            EventPayload::TurnStarted {
                message_id: Uuid::now_v7(),
                message: UserMessage::text("Keep going"),
                interaction_mode: Default::default(),
            },
        )
        .unwrap();
    fixture
        .orchestrator
        .emit(thread.id, Some(turn), EventPayload::TurnFailed { error: REJECTED_TOOL.into(), problem: None, usage: None, cost_usd: None })
        .unwrap();

    fixture.orchestrator.send(thread.id, UserMessage::text("Try the other approach")).await.unwrap();
    assert_eq!(settled(&fixture, &thread).await.status, ThreadStatus::Idle);

    let launches_now = launches.lock().unwrap();
    assert_eq!(launches_now.len(), 1, "one fresh session");
    assert_eq!(launches_now[0].config.resume_session_id, None, "the locked session is not resumed");
    drop(launches_now);
    let sent = last_launch_messages(&launches);
    assert_eq!(sent.len(), 1);
    let text = sent[0].plain_text();
    assert!(text.contains("Bash (id toolu_bad1)"), "{text}");
    assert!(!text.contains("bad command") && !text.contains("bad output"), "{text}");
    assert!(text.contains("sibling output") && text.contains("later output"), "{text}");
    assert!(text.contains("Keep going"), "the failed request rides the handoff: {text}");

    let events = fixture.store.events_for_thread(thread.id).unwrap();
    assert!(
        events.iter().any(|event| matches!(
            &event.payload,
            EventPayload::SessionTransitioned { native_resume: false, text, .. }
                if text.contains("rejected a tool call") && text.contains("still shown here")
        )),
        "the thread says what was left out and why"
    );
    assert_eq!(
        fixture.store.meta_get(&super::oversized::rejected_tool_key(thread.id)).unwrap().as_deref(),
        Some(""),
        "the note is delivered once and then gone"
    );
}
