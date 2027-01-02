// Included inside orchestrator::tests to reuse its fixture (#218).

fn switch_target(kind: ProviderKind) -> SessionTarget {
    SessionTarget { provider: ProviderInstance::default_for(kind), model: None, effort: None }
}

/// A thread with a conversation: one ask, one edit, one conclusion.
fn conversation(fixture: &Fixture, thread: &Thread) {
    let turn = Uuid::now_v7();
    let emit = |payload: EventPayload| fixture.orchestrator.emit(thread.id, Some(turn), payload).unwrap();
    emit(EventPayload::TurnStarted { message_id: Uuid::now_v7(), message: UserMessage::text("Fix the parser"), interaction_mode: Default::default() });
    emit(EventPayload::ToolCallStarted {
        call: ToolCall {
            id: "edit-1".into(),
            name: "Edit".into(),
            input: serde_json::json!({"file_path": "src/parser.rs"}),
            parent_id: None,
        },
        origin: EventOrigin::Root,
    });
    emit(EventPayload::ToolCallCompleted {
        tool_call_id: "edit-1".into(),
        output: serde_json::json!("patched the parser"),
        output_omitted: false,
        stream_recoverable: false,
        is_error: false,
        result_unknown: false,
    });
    emit(EventPayload::AssistantMessageCompleted {
        message_id: Uuid::now_v7(),
        origin: EventOrigin::Root,
        text: "Parser fixed.".into(),
        thinking: None,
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
async fn an_empty_thread_switches_immediately_with_no_record() {
    let fixture = Fixture::new();
    let mut thread = fixture.thread(ThreadStatus::Idle);
    thread.provider_session_id = None;
    fixture.store.thread_upsert(&thread).unwrap();
    let state = fixture
        .orchestrator
        .set_thread_target(methods::ThreadTargetParams {
            thread_id: thread.id,
            target: switch_target(ProviderKind::Codex),
            inherit_account: false,
        })
        .await
        .unwrap();
    assert_eq!(state.target.provider.kind, ProviderKind::Codex);
    let row = fixture.store.thread_get(thread.id).unwrap().unwrap();
    assert_eq!(row.provider.kind, ProviderKind::Codex, "the authoritative row switched in place");
    assert!(
        !fixture
            .store
            .events_for_thread(thread.id)
            .unwrap()
            .iter()
            .any(|event| matches!(event.payload, EventPayload::SessionTransitioned { .. })),
        "no switch record for an empty thread"
    );
}

#[tokio::test]
async fn arming_changes_nothing_and_cancelling_leaves_it_untouched() {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Idle);
    conversation(&fixture, &thread);
    let before = fixture.store.events_for_thread(thread.id).unwrap().len();

    fixture
        .orchestrator
        .set_thread_target(methods::ThreadTargetParams {
            thread_id: thread.id,
            target: switch_target(ProviderKind::Codex),
            inherit_account: false,
        })
        .await
        .unwrap();
    assert_eq!(fixture.orchestrator.thread_target(thread.id).unwrap().target.provider.kind, ProviderKind::Codex, "armed");
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().provider, thread.provider, "nothing switched yet");
    assert_eq!(fixture.store.events_for_thread(thread.id).unwrap().len(), before, "arming writes no record");

    // Cancel: pick exactly what the thread runs.
    fixture
        .orchestrator
        .set_thread_target(methods::ThreadTargetParams {
            thread_id: thread.id,
            target: SessionTarget { provider: thread.provider.clone(), model: thread.model.clone(), effort: thread.effort.clone() },
            inherit_account: true,
        })
        .await
        .unwrap();
    let state = fixture.orchestrator.thread_target(thread.id).unwrap();
    assert_eq!(state.target.provider, thread.provider);
    assert!(!state.account_override, "cancel pins nothing");
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().provider, thread.provider);
    assert_eq!(fixture.store.events_for_thread(thread.id).unwrap().len(), before, "cancelling writes no record");
}

#[tokio::test]
async fn a_send_executes_the_switch_with_a_transcript_summary_when_signed_out() {
    let fixture = Fixture::new();
    let mut thread = fixture.thread(ThreadStatus::Idle);
    // The previous harness is a named account that is signed out: it cannot
    // write the handoff, so Koko derives one and the record says so.
    thread.provider.instance = "work".into();
    fixture.store.thread_upsert(&thread).unwrap();
    add_test_account(&fixture, ProviderKind::ClaudeCode, "work");
    conversation(&fixture, &thread);
    fixture.orchestrator.mark_account_signed_out(&thread.provider, true).unwrap();
    fixture
        .orchestrator
        .set_thread_target(methods::ThreadTargetParams {
            thread_id: thread.id,
            target: switch_target(ProviderKind::Codex),
            inherit_account: false,
        })
        .await
        .unwrap();

    fixture
        .orchestrator
        .send_client_message(methods::ThreadsSendParams {
            thread_id: thread.id,
            message: UserMessage::text("now the tests"),
            message_id: None,
        interaction_mode: None,
        pal_mentions: Vec::new(),
        reply_to_consultation_id: None,
    })
        .await
        .unwrap();

    let record = fixture
        .store
        .events_for_thread(thread.id)
        .unwrap()
        .into_iter()
        .find_map(|event| match event.payload {
            EventPayload::SessionTransitioned { from, to, text, handoff_summary, handoff_source, carried_facts, .. } => {
                Some((from, to, text, handoff_summary, handoff_source, carried_facts))
            }
            _ => None,
        })
        .expect("a switch record");
    let (from, to, text, summary, source, facts) = record;
    assert_eq!((from.kind, to.kind), (ProviderKind::ClaudeCode, ProviderKind::Codex));
    assert!(text.contains("Switched from Claude Code to Codex"), "{text}");
    assert!(text.contains("derived the handoff summary from the transcript"), "{text}");
    assert_eq!(source, Some(HandoffSource::Transcript));
    let summary = summary.expect("a visible summary");
    assert!(summary.contains("Fix the parser") && summary.contains("patched the parser"), "{summary}");
    let facts = facts.expect("carried facts");
    assert!(facts.contains("src/parser.rs") && facts.contains("Permission mode"), "{facts}");
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().provider.kind, ProviderKind::Codex);

    // The receiving harness reads the summary, the facts, and the portable
    // history with its activity outcomes in front of the message.
    let row = fixture.store.thread_get(thread.id).unwrap().unwrap();
    let portable = fixture.orchestrator.portable_message(&row, &UserMessage::text("now the tests")).unwrap();
    let text = portable.plain_text();
    assert!(text.contains("Handoff summary (derived by Koko from the transcript"), "{text}");
    assert!(text.contains("[Activity;"), "activity outcomes ride with the words: {text}");
    assert!(text.contains("patched the parser"), "{text}");
}

#[tokio::test]
async fn a_switch_with_a_saved_session_id_does_not_reopen_the_previous_provider() {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Idle);
    assert!(thread.provider_session_id.is_some());
    conversation(&fixture, &thread);
    fixture
        .orchestrator
        .set_thread_target(methods::ThreadTargetParams {
            thread_id: thread.id,
            target: switch_target(ProviderKind::Codex),
            inherit_account: false,
        })
        .await
        .unwrap();

    tokio::time::timeout(Duration::from_secs(5), fixture.orchestrator.send(thread.id, UserMessage::text("continue")))
        .await
        .expect("switch must not deadlock on the sessions lock")
        .unwrap();
    let switched = fixture.store.thread_get(thread.id).unwrap().unwrap();
    assert_eq!(switched.provider.kind, ProviderKind::Codex);
    let message = fixture.orchestrator.portable_message(&switched, &UserMessage::text("continue")).unwrap();
    assert!(message.plain_text().contains("patched the parser"));
    assert!(fixture.store.events_for_thread(thread.id).unwrap().iter().any(|event| matches!(
        &event.payload,
        EventPayload::SessionTransitioned { handoff_source: Some(HandoffSource::Transcript), handoff_summary: Some(summary), .. }
            if summary.contains("Fix the parser")
    )));
}

#[tokio::test]
async fn a_switch_survives_a_stalled_handoff_send_or_reply_and_interrupt() {
    for block_send in [true, false] {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        conversation(&fixture, &thread);
        let thread = fixture.store.thread_get(thread.id).unwrap().unwrap();
        let session = TestSession { hang_interrupt: !block_send, ..Default::default() };
        let interrupts = session.interrupts.clone();
        let (live, _, messages) = fixture.park_recording_session(&thread, Instant::now(), session).await;
        let blocked = if block_send { Some(messages.lock().await) } else { None };
        fixture.orchestrator.set_handoff_timeout(Duration::from_millis(50));
        let target = switch_target(ProviderKind::Codex);
        tokio::time::timeout(Duration::from_secs(5), fixture.orchestrator.prepare_harness_switch(&thread, &target, None))
            .await
            .expect("stalled provider must not block a switch")
            .unwrap();
        drop(blocked);
        assert_eq!(messages.lock().await.len(), usize::from(!block_send));
        assert_eq!(interrupts.load(Ordering::SeqCst), 1);
        assert!(live.turn.lock().await.is_none());
        let prepared = fixture.orchestrator.take_switch_handoff(&thread, &target).unwrap().unwrap();
        assert_eq!(prepared.source, HandoffSource::Transcript);
        assert!(prepared.summary.contains("Fix the parser"));
    }
}

#[tokio::test]
async fn a_superseded_preparation_never_reports_its_summary() {
    let fixture = Fixture::new();
    let mut thread = fixture.thread(ThreadStatus::Idle);
    conversation(&fixture, &thread);
    // A handoff prepared for Codex, then the user picks Cursor instead: the
    // admission for Cursor must drop the Codex preparation, not report it.
    let prepared = super::harness_switch::SwitchHandoff {
        from: thread.provider.clone(),
        to: switch_target(ProviderKind::Codex),
        through: thread.last_seq,
        summary: "for codex".into(),
        source: HandoffSource::Transcript,
        why: None,
        facts: String::new(),
    };
    fixture.store.meta_set(&format!("switch_handoff:{}", thread.id), &serde_json::to_string(&prepared).unwrap()).unwrap();
    fixture.orchestrator.admit_target(&mut thread, switch_target(ProviderKind::Pi)).unwrap();
    let record = fixture.store.events_for_thread(thread.id).unwrap().into_iter().rev().find_map(|event| match event.payload {
        EventPayload::SessionTransitioned { handoff_summary, .. } => Some(handoff_summary),
        _ => None,
    });
    assert_eq!(record, Some(None), "no summary from the superseded switch");
    assert!(fixture.store.meta_get(&format!("switch_handoff:{}", thread.id)).unwrap().is_none_or(|saved| saved.is_empty()));
}

#[tokio::test]
async fn closing_without_sending_lapses_only_the_arm_it_saw() {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Idle);
    conversation(&fixture, &thread);
    let before = fixture.store.events_for_thread(thread.id).unwrap().len();

    // Arm, then close without sending: the arm lapses, nothing else moves.
    let armed = fixture
        .orchestrator
        .set_thread_target(methods::ThreadTargetParams {
            thread_id: thread.id,
            target: switch_target(ProviderKind::Codex),
            inherit_account: false,
        })
        .await
        .unwrap();
    let armed_id = armed.armed_switch_id.clone().expect("an armed switch carries its identity");
    let lapsed = fixture
        .orchestrator
        .lapse_armed_switch(methods::ThreadTargetLapseParams { thread_id: thread.id, armed_switch_id: armed_id.clone() })
        .await
        .unwrap();
    assert_eq!(lapsed.target.provider, thread.provider, "closing lapses the arm");
    assert_eq!(lapsed.armed_switch_id, None);
    assert!(!lapsed.pending_next_turn && !lapsed.account_override, "lapse pins nothing");
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().provider, thread.provider);
    assert_eq!(fixture.store.events_for_thread(thread.id).unwrap().len(), before, "lapsing writes no record");

    // A repeated close signal for the same arm is a no-op.
    let again = fixture
        .orchestrator
        .lapse_armed_switch(methods::ThreadTargetLapseParams { thread_id: thread.id, armed_switch_id: armed_id })
        .await
        .unwrap();
    assert_eq!(again.target.provider, thread.provider);

    // Re-arming mints a new identity: the earlier close signal, arriving
    // late, cannot cancel the pick made after reopening.
    let rearmed = fixture
        .orchestrator
        .set_thread_target(methods::ThreadTargetParams {
            thread_id: thread.id,
            target: switch_target(ProviderKind::Codex),
            inherit_account: false,
        })
        .await
        .unwrap();
    let rearmed_id = rearmed.armed_switch_id.clone().expect("re-armed identity");
    assert_ne!(rearmed_id, armed.armed_switch_id.unwrap());
    let stale = fixture
        .orchestrator
        .lapse_armed_switch(methods::ThreadTargetLapseParams {
            thread_id: thread.id,
            armed_switch_id: "an-earlier-arm".into(),
        })
        .await
        .unwrap();
    assert_eq!(stale.target.provider.kind, ProviderKind::Codex, "a stale close signal leaves the new pick armed");
    assert_eq!(stale.armed_switch_id.as_deref(), Some(rearmed_id.as_str()));
}

#[tokio::test]
async fn closing_never_lapses_a_same_harness_pending_pick() {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Idle);
    conversation(&fixture, &thread);

    // A same-harness model pick (#496) is pending, carries no arm identity,
    // and survives closing exactly as before.
    let pick = SessionTarget { provider: thread.provider.clone(), model: Some("sonnet".into()), effort: None };
    let state = fixture
        .orchestrator
        .set_thread_target(methods::ThreadTargetParams { thread_id: thread.id, target: pick, inherit_account: true })
        .await
        .unwrap();
    assert!(state.pending_next_turn, "the model pick is pending");
    assert_eq!(state.armed_switch_id, None, "a same-harness pick is not an armed switch");
    let after = fixture
        .orchestrator
        .lapse_armed_switch(methods::ThreadTargetLapseParams {
            thread_id: thread.id,
            armed_switch_id: "anything".into(),
        })
        .await
        .unwrap();
    assert_eq!(after.target.model.as_deref(), Some("sonnet"), "closing leaves the pending pick stored");
    assert!(after.pending_next_turn);
}

#[tokio::test]
async fn a_switch_carries_unanswered_attachments_once_and_names_the_missing() {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Idle);
    fixture.store.thread_upsert(&thread).unwrap();
    let emit = |turn: TurnId, payload: EventPayload| fixture.orchestrator.emit(thread.id, Some(turn), payload).unwrap();
    let answered_image = ContentPart::Image { media_type: "image/png".into(), data: pasted_png(1) };
    let failed_image = ContentPart::Image { media_type: "image/png".into(), data: pasted_png(2_000) };
    // One answered turn with an image, then a failed turn with an image, a
    // voice note that is still here, and a file that is gone.
    let answered = Uuid::now_v7();
    emit(
        answered,
        EventPayload::TurnStarted {
            message_id: Uuid::now_v7(),
            message: UserMessage { parts: vec![ContentPart::Text { text: "this one".into() }, answered_image.clone()] },
            interaction_mode: Default::default(),
        },
    );
    emit(
        answered,
        EventPayload::AssistantMessageCompleted { message_id: Uuid::now_v7(), origin: EventOrigin::Root, text: "Seen.".into(), thinking: None },
    );
    emit(
        answered,
        EventPayload::TurnCompleted {
            stop_reason: StopReason::Completed,
            usage: Usage::default(),
            cost_usd: None,
            duration_ms: 1,
            terminal_message_id: None,
            quiet: false,
        },
    );
    let voice_id = Uuid::now_v7();
    let assets = &fixture.orchestrator.inner.paths.assets;
    std::fs::create_dir_all(assets).unwrap();
    std::fs::write(assets.join(voice_id.to_string()), b"voice").unwrap();
    fixture
        .store
        .asset_insert(&methods::AssetInfo {
            id: voice_id,
            name: "note.ogg".into(),
            media_type: "audio/ogg".into(),
            size: 5,
            created_at: chrono::Utc::now(),
        })
        .unwrap();
    let voice = ContentPart::Attachment {
        asset_id: voice_id,
        name: "note.ogg".into(),
        media_type: "audio/ogg".into(),
        size: 5,
        duration_ms: None,
    };
    let gone = ContentPart::Attachment {
        asset_id: Uuid::now_v7(),
        name: "gone.pdf".into(),
        media_type: "application/pdf".into(),
        size: 9,
        duration_ms: None,
    };
    let failed = Uuid::now_v7();
    emit(
        failed,
        EventPayload::TurnStarted {
            message_id: Uuid::now_v7(),
            message: UserMessage {
                parts: vec![ContentPart::Text { text: "and this".into() }, failed_image.clone(), voice.clone(), gone],
            },
            interaction_mode: Default::default(),
        },
    );
    emit(failed, EventPayload::TurnFailed { error: "usage limit".into(), problem: None, usage: None, cost_usd: None });

    let mut row = fixture.store.thread_get(thread.id).unwrap().unwrap();
    fixture.orchestrator.admit_target(&mut row, switch_target(ProviderKind::Codex)).unwrap();
    let portable = fixture.orchestrator.portable_message(&row, &UserMessage::text("try again")).unwrap();
    let images: Vec<&ContentPart> = portable.parts.iter().filter(|part| matches!(part, ContentPart::Image { .. })).collect();
    assert_eq!(images, vec![&failed_image], "only the unanswered image rides the switch: {:?}", portable.parts);
    assert!(portable.parts.contains(&voice), "the voice note rides too: {:?}", portable.parts);
    let text = portable.plain_text();
    assert!(text.contains("never answered"), "{text}");
    assert!(text.contains("gone.pdf is no longer on this machine"), "the missing file is named: {text}");

    // A retry that already carries the image never sends it twice.
    let retry = UserMessage { parts: vec![ContentPart::Text { text: "try again".into() }, failed_image.clone()] };
    let portable = fixture.orchestrator.portable_message(&row, &retry).unwrap();
    assert_eq!(
        portable.parts.iter().filter(|part| matches!(part, ContentPart::Image { .. })).count(),
        1,
        "no duplicate image: {:?}",
        portable.parts
    );

    // Without the switch flag the same handoff stays text only, as a size
    // refusal recovery needs.
    fixture.store.meta_set(&format!("handoff_attachments:{}", thread.id), "").unwrap();
    let portable = fixture.orchestrator.portable_message(&row, &UserMessage::text("try again")).unwrap();
    assert!(
        !portable.parts.iter().any(|part| matches!(part, ContentPart::Image { .. } | ContentPart::Attachment { .. })),
        "a non-switch handoff carries no attachments: {:?}",
        portable.parts
    );
}

#[tokio::test]
async fn a_switch_to_a_text_only_model_refuses_the_carried_image_by_name() {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Idle);
    fixture.store.thread_upsert(&thread).unwrap();
    let failed = Uuid::now_v7();
    fixture
        .orchestrator
        .emit(
            thread.id,
            Some(failed),
            EventPayload::TurnStarted {
                message_id: Uuid::now_v7(),
                message: UserMessage {
                    parts: vec![
                        ContentPart::Text { text: "look".into() },
                        ContentPart::Image { media_type: "image/png".into(), data: pasted_png(1) },
                    ],
                },
                interaction_mode: Default::default(),
            },
        )
        .unwrap();
    fixture
        .orchestrator
        .emit(thread.id, Some(failed), EventPayload::TurnFailed { error: "usage limit".into(), problem: None, usage: None, cost_usd: None })
        .unwrap();
    let mut settings = fixture.orchestrator.inner.settings.get();
    settings.providers.entry(ProviderKind::Codex).or_default().model_image_input.insert("texty".into(), false);
    fixture.orchestrator.inner.settings.set(settings).unwrap();
    fixture
        .orchestrator
        .set_thread_target(methods::ThreadTargetParams {
            thread_id: thread.id,
            target: SessionTarget {
                provider: ProviderInstance::default_for(ProviderKind::Codex),
                model: Some("texty".into()),
                effort: None,
            },
            inherit_account: false,
        })
        .await
        .unwrap();
    let error = fixture
        .orchestrator
        .send_client_message(methods::ThreadsSendParams {
            thread_id: thread.id,
            message: UserMessage::text("try again"),
            message_id: None,
            interaction_mode: None,
            pal_mentions: Vec::new(),
            reply_to_consultation_id: None,
        })
        .await
        .unwrap_err();
    assert!(error.downcast_ref::<super::image_capability::ImageInputRefused>().is_some(), "{error:#}");
    assert!(error.to_string().contains("can't see images"), "{error}");
    let starts = fixture
        .store
        .events_for_thread(thread.id)
        .unwrap()
        .iter()
        .filter(|event| matches!(event.payload, EventPayload::TurnStarted { .. }))
        .count();
    assert_eq!(starts, 1, "nothing was persisted for the refused retry");
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().provider.kind, ProviderKind::ClaudeCode);
}
