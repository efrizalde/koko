// Included into the parent fixture module: Tag Pals in regular threads (`thread_pals.rs`).

struct ThreadPalHarness {
    fixture: Fixture,
    spawned: Arc<std::sync::Mutex<Vec<ScriptedChild>>>,
}

impl ThreadPalHarness {
    fn new() -> Self {
        let spawned = Arc::new(std::sync::Mutex::new(Vec::new()));
        let mut drivers = DriverRegistry::default();
        drivers.register(Arc::new(ScriptedDriver { kind: ProviderKind::Codex, spawned: spawned.clone() }));
        let fixture = Fixture::with_drivers(drivers);
        std::fs::create_dir_all(&fixture.root).unwrap();
        Self { fixture, spawned }
    }

    fn pal(&self, name: &str) -> koko_protocol::Pal {
        codex_pal(&self.fixture, name)
    }

    fn regular_thread(&self) -> Thread {
        let thread = self.fixture.thread(ThreadStatus::Idle);
        let mut thread = thread;
        thread.provider = ProviderInstance::default_for(ProviderKind::Codex);
        thread.model = Some("gpt-5.4".into());
        self.fixture.store.thread_upsert(&thread).unwrap();
        thread
    }

    fn send_params(
        thread_id: ThreadId,
        text: &str,
        message_id: Option<MessageId>,
        pal_mentions: Vec<ThreadPalMention>,
    ) -> methods::ThreadsSendParams {
        let mut parts = vec![ContentPart::Text { text: text.into() }];
        for mention in &pal_mentions {
            parts.push(ContentPart::Mention {
                name: mention.display_name.clone(),
                path: format!("{PAL_MENTION_PREFIX}{}", mention.pal_id),
                display_name: Some(mention.display_name.clone()),
            });
        }
        methods::ThreadsSendParams {
            thread_id,
            message: UserMessage { parts },
            message_id,
            interaction_mode: None,
            pal_mentions,
            reply_to_consultation_id: None,
        }
    }

    async fn wait_for_spawn_for_pal(&self, pal_name: &str, min_messages: usize) -> (ScriptedChild, String) {
        let needle = format!("You ({pal_name}) were tagged");
        eventually(|| async {
            let candidates: Vec<ScriptedChild> = self.spawned.lock().unwrap().clone();
            for child in candidates {
                let messages = child.messages.lock().await;
                let matching: Vec<String> = messages
                    .iter()
                    .map(|m| m.plain_text())
                    .filter(|text| text.contains(&needle))
                    .collect();
                if matching.len() >= min_messages {
                    return Some((child.clone(), matching[min_messages - 1].clone()));
                }
            }
            None
        })
        .await
    }

    async fn wait_for_consultation_completed(
        &self,
        thread_id: ThreadId,
        consultation_id: Uuid,
    ) -> (PalConsultationStatus, String, Option<String>, Vec<PalConsultationToolActivity>) {
        eventually(|| async {
            self.fixture.store.events_for_thread(thread_id).unwrap().into_iter().find_map(|event| match event.payload {
                EventPayload::PalConsultationCompleted {
                    consultation_id: id,
                    status,
                    text,
                    error,
                    tools,
                    ..
                } if id == consultation_id => Some((status, text, error, tools)),
                _ => None,
            })
        })
        .await
    }

    async fn wait_for_primary_message(&self, thread_id: ThreadId, needle: &str) -> String {
        eventually(|| async {
            let candidates: Vec<ScriptedChild> = self.spawned.lock().unwrap().clone();
            for child in candidates {
                let messages = child.messages.lock().await;
                for msg in messages.iter() {
                    let text = msg.plain_text();
                    if text.contains(needle) && !text.contains("were tagged as a read-only consultant") {
                        return Some(text);
                    }
                }
            }
            let _ = thread_id;
            None
        })
        .await
    }

    async fn emit_delta(&self, child: &ScriptedChild, msg_id: &str, delta: &str) {
        child
            .tx
            .send(DriverEvent::TextDelta {
                message_id: msg_id.to_owned(),
                origin: EventOrigin::Root,
                delta: delta.to_owned(),
            })
            .await
            .unwrap();
    }

    async fn emit_tool(&self, child: &ScriptedChild, call_id: &str, name: &str, path: &str, is_error: bool) {
        child
            .tx
            .send(DriverEvent::ToolStarted(ToolCall {
                id: call_id.to_owned(),
                name: name.to_owned(),
                input: serde_json::json!({ "path": path }),
                parent_id: None,
            }))
            .await
            .unwrap();
        child
            .tx
            .send(DriverEvent::ToolCompleted {
                tool_call_id: call_id.to_owned(),
                output: serde_json::json!({ "ok": !is_error }),
                is_error,
            })
            .await
            .unwrap();
    }

    async fn emit_failed(&self, child: &ScriptedChild, error: &str) {
        child
            .tx
            .send(DriverEvent::TurnFailed {
                error: error.to_owned(),
                problem: None,
                accounting: None,
            })
            .await
            .unwrap();
    }
}

#[tokio::test]
async fn tagged_pal_question_uses_source_chat_and_one_lane_approval() {
    let h = ThreadPalHarness::new();
    let pal = h.pal("Writer");
    let thread = h.regular_thread();
    let agent = &h.fixture.orchestrator;
    let source = Uuid::now_v7();
    agent
        .send_client_message(ThreadPalHarness::send_params(
            thread.id,
            "Draft a note",
            Some(source),
            vec![ThreadPalMention { pal_id: pal.id, display_name: "Writer".into() }],
        ))
        .await
        .unwrap();
    let (child, _) = h.wait_for_spawn_for_pal("Writer", 1).await;
    let (lane, _) = agent.pals().thread_consultation_lane(thread.id, pal.id).unwrap().unwrap();
    child_asks(&child, "q", "AskUserQuestion", json!({ "questions": [{ "question": "Which tone?", "options": [{"label": "Warm"}] }] })).await;
    let card = eventually(|| async {
        h.fixture.store.events_for_thread(thread.id).unwrap().into_iter().find_map(|e| match e.payload {
            EventPayload::UserInputRequested { approval } if e.turn_id == Some(source) => Some(approval),
            _ => None,
        })
    }).await;
    assert_eq!(card.thread_id, lane);
    assert_eq!(agent.conversation_approvals(thread.id).unwrap()[0].id, card.id);
    assert!(h.fixture.store.approvals_pending(Some(thread.id)).unwrap().is_empty());
    agent.respond_approval(card.id, ApprovalDecision::Submit { response: json!({"answers":{"Which tone?":"Warm"}}) }).await.unwrap();
    assert!(agent.conversation_approvals(thread.id).unwrap().is_empty());
    assert!(h.fixture.store.events_for_thread(thread.id).unwrap().iter().any(|e| {
        matches!(e.payload, EventPayload::ApprovalResolved { approval_id, .. } if approval_id == card.id)
    }));
    child.finish("Done").await;
}

#[tokio::test]
async fn tagged_pal_async_questions_steer_only_the_asking_pal_and_resume_after_completion() {
    let h = ThreadPalHarness::new();
    let pal = h.pal("Writer");
    let thread = h.regular_thread();
    let agent = &h.fixture.orchestrator;
    let sent = agent
        .send_client_message(ThreadPalHarness::send_params(
            thread.id,
            "Draft a note",
            Some(Uuid::now_v7()),
            vec![ThreadPalMention { pal_id: pal.id, display_name: "Writer".into() }],
        ))
        .await
        .unwrap();
    let (child, _) = h.wait_for_spawn_for_pal("Writer", 1).await;
    for (id, answer) in [("q:1", "Warm"), ("q:2", "Friendly")] {
        child.tx.send(DriverEvent::AsyncQuestions(koko_protocol::AsyncQuestionRequest {
            id: id.into(),
            questions: vec![koko_protocol::AsyncQuestion { title: "Which tone?".into(), options: vec![] }],
        })).await.unwrap();
        let request = eventually(|| async {
            koko_store::project_pending_questions(&h.fixture.store.events_for_thread(thread.id).unwrap()).into_iter().next()
        }).await;
        if id == "q:2" {
            child.finish("Done").await;
            h.wait_for_consultation_completed(thread.id, sent.pal_consultation_ids[0]).await;
        }
        let pending = h.fixture.store.pending_pal_questions().unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].1, request.id);
        let params = methods::ThreadsAnswerParams { thread_id: thread.id, request_id: request.id, answers: vec![answer.into()] };
        agent.answer_questions(params.clone()).await.unwrap();
        agent.answer_questions(params).await.unwrap();
        assert!(h.fixture.store.pending_pal_questions().unwrap().is_empty());
        assert!(koko_store::project_pending_questions(&h.fixture.store.events_for_thread(thread.id).unwrap()).is_empty());
        if id == "q:1" {
            assert!(child.transcript().await.contains("Warm"));
        }
    }
    let (resumed, prompt) = h.wait_for_spawn_for_pal("Writer", 2).await;
    assert!(prompt.contains("Friendly"));
    assert!(!h.fixture.store.events_for_thread(thread.id).unwrap().iter().any(|e| matches!(e.payload, EventPayload::TurnStarted { .. })));
    resumed.tx.send(DriverEvent::AsyncQuestions(koko_protocol::AsyncQuestionRequest {
        id: "unanswered".into(),
        questions: vec![koko_protocol::AsyncQuestion { title: "Another revision?".into(), options: vec![] }],
    })).await.unwrap();
    eventually(|| async { h.fixture.store.pending_pal_questions().unwrap().into_iter().next() }).await;
    resumed.finish("Updated").await;
    let lane = agent.pals().thread_consultation_lane(thread.id, pal.id).unwrap().unwrap().0;
    eventually(|| async { (!agent.has_active_thread_pal_consultations(thread.id)).then_some(()) }).await;
    let direct = agent.pal_open(pal.id).await.unwrap().thread_id;
    agent.pal_delete(koko_protocol::PalsDeleteParams { pal_id: pal.id, confirm: true, keep_threads: true }).await.unwrap();
    assert!(h.fixture.store.pending_pal_questions().unwrap().is_empty());
    assert!(h.fixture.store.thread_get(direct).unwrap().is_some());
    assert!(h.fixture.store.thread_get(lane).unwrap().is_none());
}

#[tokio::test]
async fn plain_text_at_mention_does_not_invoke_any_pal() {
    let h = ThreadPalHarness::new();
    let _reviewer = h.pal("Reviewer");
    let thread = h.regular_thread();

    let sent = h
        .fixture
        .orchestrator
        .send_client_message(methods::ThreadsSendParams {
            thread_id: thread.id,
            message: UserMessage::text("@Reviewer please check this"),
            message_id: Some(Uuid::now_v7()),
            interaction_mode: None,
            pal_mentions: Vec::new(),
            reply_to_consultation_id: None,
        })
        .await
        .unwrap();

    assert!(!sent.turn_id.is_nil(), "routes to primary agent turn");
    assert!(sent.pal_consultation_ids.is_empty());

    let primary_prompt = h.wait_for_primary_message(thread.id, "@Reviewer please check this").await;
    assert!(primary_prompt.contains("@Reviewer please check this"));

    let events = h.fixture.store.events_for_thread(thread.id).unwrap();
    assert!(!events.iter().any(|e| matches!(
        e.payload,
        EventPayload::PalMentionSent { .. } | EventPayload::PalConsultationStarted { .. }
    )));
    h.fixture.orchestrator.shutdown().await;
}

#[tokio::test]
async fn single_structured_pal_mention_streams_deltas_and_tools_in_isolated_lane() {
    let h = ThreadPalHarness::new();
    let reviewer = h.pal("Reviewer");
    let thread = h.regular_thread();

    // Seed an earlier regular turn so we verify the primary agent is NOT invoked by the Pal mention.
    let sent = h
        .fixture
        .orchestrator
        .send_client_message(ThreadPalHarness::send_params(
            thread.id,
            "Review the auth logic",
            Some(Uuid::now_v7()),
            vec![ThreadPalMention { pal_id: reviewer.id, display_name: "Reviewer".into() }],
        ))
        .await
        .unwrap();

    assert!(sent.turn_id.is_nil(), "does not start a primary agent turn");
    assert_eq!(sent.pal_consultation_ids.len(), 1);
    let consult_id = sent.pal_consultation_ids[0];

    let (child, prompt) = h.wait_for_spawn_for_pal("Reviewer", 1).await;
    assert!(prompt.contains("Review the auth logic"));

    // Verify lane isolation, read-only tool restrictions, prompt framing, and Pal wire metadata.
    let (lane_id, _) = h.fixture.orchestrator.pals().thread_consultation_lane(thread.id, reviewer.id).unwrap().unwrap();
    let lane_thread = h.fixture.store.thread_get(lane_id).unwrap().unwrap();
    assert_eq!(lane_thread.permission_mode, PermissionMode::Supervised);
    assert_eq!(h.fixture.orchestrator.pals().link_of(lane_id), Some((reviewer.id, crate::pals::LinkRole::ThreadConsultation)));

    let instructions = h.fixture.orchestrator.session_instructions(&lane_thread).unwrap().unwrap();
    assert!(instructions.text.contains("Thread Consultation (Read-Only)"));
    assert!(!instructions.text.contains("koko_agent_delegate"));
    assert!(!instructions.text.contains("koko_schedule_propose"));

    let restrictions = h.fixture.orchestrator.native_tool_restrictions(&lane_thread).unwrap();
    assert!(restrictions.denied_tools.contains(&"koko_agent_delegate".to_owned()));
    assert!(restrictions.denied_tools.contains(&"koko_thread_send".to_owned()));
    assert!(restrictions.denied_tools.contains(&"koko_schedule_propose".to_owned()));
    assert!(h.fixture.orchestrator.refuse_consultation_tool(&lane_thread, "koko_agent_delegate").is_err());

    let wire_pal = h.fixture.orchestrator.pals().get(reviewer.id).unwrap();
    assert_eq!(wire_pal.consultation_thread_ids, vec![lane_id]);
    assert!(wire_pal.thread_ids.contains(&lane_id));
    assert!(wire_pal.last_activity_at.is_none(), "consultations do not count as direct Pal activity");

    assert!(h.fixture.orchestrator.pals().consultation_ids().unwrap().contains(&lane_id));
    let mut principal = crate::auth::Principal {
        token_id: Uuid::now_v7(),
        label: "desktop".into(),
        scopes: vec![koko_protocol::Scope::OrchestrationRead],
        kind: crate::auth::PrincipalKind::Device,
        role: None,
        expires_at: None,
        allowed_machines: None,
        allowed_projects: Some(vec![]),
    };
    assert!(h.fixture.orchestrator.active_pal_consultations(&principal).unwrap().is_empty());
    principal.allowed_projects = Some(vec![thread.project_id.to_string()]);
    let active = h.fixture.orchestrator.active_pal_consultations(&principal).unwrap();
    assert_eq!(active.len(), 1);
    assert_eq!(active[0].consultation_id, consult_id);
    assert_eq!(active[0].thread_id, thread.id);
    assert_eq!(active[0].pal_id, reviewer.id);
    assert!(!active[0].queued);
    assert!(active[0].source_seq > 0);

    // Stream deltas and a tool call.
    h.emit_tool(&child, "call-1", "read_file", "src/auth.rs", false).await;
    h.emit_delta(&child, "m1", "Looks ").await;
    h.emit_delta(&child, "m1", "solid.").await;
    child.finish("Looks solid.").await;

    let (status, text, error, tools) = h.wait_for_consultation_completed(thread.id, consult_id).await;
    assert_eq!(status, PalConsultationStatus::Completed);
    assert_eq!(text, "Looks solid.");
    assert!(error.is_none());
    assert_eq!(tools.len(), 1);
    assert!(tools[0].completed && !tools[0].is_error);
    assert_eq!(tools[0].name, "read_file");
    eventually(|| async { h.fixture.orchestrator.active_pal_consultations(&principal).unwrap().is_empty().then_some(()) }).await;

    let events = h.fixture.store.events_for_thread(thread.id).unwrap();
    assert!(!events.iter().any(|e| matches!(e.payload, EventPayload::TurnStarted { .. })), "primary agent not started");
    let delta_count = events.iter().filter(|e| matches!(e.payload, EventPayload::PalConsultationDelta { .. })).count();
    assert!(delta_count >= 4, "deltas and tool events forwarded, got {delta_count}");

    // Transcript folds PalMentionSent + PalConsultation.
    let transcript = h.fixture.store.project_transcript_through(thread.id, i64::MAX).unwrap();
    assert!(transcript.iter().any(|e| matches!(e, TranscriptEntry::User { pal_mentions, .. } if pal_mentions.len() == 1)));
    assert!(transcript.iter().any(|e| matches!(
        e,
        TranscriptEntry::PalConsultation { id, status: PalConsultationStatus::Completed, text, .. }
            if *id == consult_id && text == "Looks solid."
    )));

    // Deleting the parent thread cleans up consultation records and lane thread.
    h.fixture.orchestrator.delete_thread(thread.id).await.unwrap();
    assert!(h.fixture.orchestrator.pals().thread_consultation_lane(thread.id, reviewer.id).unwrap().is_none());
    assert!(h.fixture.store.thread_get(lane_id).unwrap().is_none());
    h.fixture.orchestrator.shutdown().await;
}

#[tokio::test]
async fn multiple_pals_run_in_parallel_and_one_failure_does_not_stop_the_other() {
    let h = ThreadPalHarness::new();
    let reviewer = h.pal("Reviewer");
    let planner = h.pal("Planner");
    let paused = h.pal("PausedPal");
    h.fixture.orchestrator.pal_lifecycle(paused.id, PalLifecycleAction::Pause).await.unwrap();
    let no_model = h
        .fixture
        .orchestrator
        .pals()
        .create(koko_protocol::PalsCreateParams { name: "NoModel".into(), ..Default::default() })
        .unwrap();
    let thread = h.regular_thread();

    let sent = h
        .fixture
        .orchestrator
        .send_client_message(ThreadPalHarness::send_params(
            thread.id,
            "Audit this change",
            Some(Uuid::now_v7()),
            vec![
                ThreadPalMention { pal_id: paused.id, display_name: "PausedPal".into() },
                ThreadPalMention { pal_id: no_model.id, display_name: "NoModel".into() },
                ThreadPalMention { pal_id: reviewer.id, display_name: "Reviewer".into() },
                ThreadPalMention { pal_id: planner.id, display_name: "Planner".into() },
            ],
        ))
        .await
        .unwrap();
    assert_eq!(sent.pal_consultation_ids.len(), 4);

    let (paused_status, _, paused_err, _) = h.wait_for_consultation_completed(thread.id, sent.pal_consultation_ids[0]).await;
    assert_eq!(paused_status, PalConsultationStatus::Failed);
    assert!(paused_err.unwrap_or_default().contains("paused"));

    let (nomodel_status, _, nomodel_err, _) = h.wait_for_consultation_completed(thread.id, sent.pal_consultation_ids[1]).await;
    assert_eq!(nomodel_status, PalConsultationStatus::Failed);
    assert!(nomodel_err.unwrap_or_default().contains("model"));

    // Both active Pals start concurrently before either finishes.
    let (reviewer_child, _) = h.wait_for_spawn_for_pal("Reviewer", 1).await;
    let (planner_child, _) = h.wait_for_spawn_for_pal("Planner", 1).await;
    planner_child.finish("Plan looks clean.").await;
    reviewer_child.finish("No regressions found.").await;

    let (r_status, r_text, _, _) = h.wait_for_consultation_completed(thread.id, sent.pal_consultation_ids[2]).await;
    let (p_status, p_text, _, _) = h.wait_for_consultation_completed(thread.id, sent.pal_consultation_ids[3]).await;
    assert_eq!((r_status, r_text.as_str()), (PalConsultationStatus::Completed, "No regressions found."));
    assert_eq!((p_status, p_text.as_str()), (PalConsultationStatus::Completed, "Plan looks clean."));
    h.fixture.orchestrator.shutdown().await;
}

#[tokio::test]
async fn same_pal_deduplicates_within_message_and_queues_sequentially_across_messages() {
    let h = ThreadPalHarness::new();
    let reviewer = h.pal("Reviewer");
    let thread = h.regular_thread();

    let first = h
        .fixture
        .orchestrator
        .send_client_message(ThreadPalHarness::send_params(
            thread.id,
            "First check",
            Some(Uuid::now_v7()),
            vec![
                ThreadPalMention { pal_id: reviewer.id, display_name: "Reviewer".into() },
                ThreadPalMention { pal_id: reviewer.id, display_name: "Reviewer".into() },
            ],
        ))
        .await
        .unwrap();
    assert_eq!(first.pal_consultation_ids.len(), 1, "duplicate mention in one message deduplicates");

    let (child, _) = h.wait_for_spawn_for_pal("Reviewer", 1).await;

    // Send a second mention while the first is still running.
    let second = h
        .fixture
        .orchestrator
        .send_client_message(ThreadPalHarness::send_params(
            thread.id,
            "Second check",
            Some(Uuid::now_v7()),
            vec![ThreadPalMention { pal_id: reviewer.id, display_name: "Reviewer".into() }],
        ))
        .await
        .unwrap();
    assert_eq!(second.pal_consultation_ids.len(), 1);

    // Yield briefly and verify the second prompt has NOT entered the lane yet.
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(child.messages.lock().await.len(), 1, "second consultation queues behind first");

    child.finish("First answer.").await;
    let (s1, t1, _, _) = h.wait_for_consultation_completed(thread.id, first.pal_consultation_ids[0]).await;
    assert_eq!((s1, t1.as_str()), (PalConsultationStatus::Completed, "First answer."));

    let (_, second_prompt) = h.wait_for_spawn_for_pal("Reviewer", 2).await;
    assert!(second_prompt.contains("Second check"));
    child.finish("Second answer.").await;
    let (s2, t2, _, _) = h.wait_for_consultation_completed(thread.id, second.pal_consultation_ids[0]).await;
    assert_eq!((s2, t2.as_str()), (PalConsultationStatus::Completed, "Second answer."));
    h.fixture.orchestrator.shutdown().await;
}

#[tokio::test]
async fn subsequent_mention_sends_incremental_delta_and_isolates_threads() {
    let h = ThreadPalHarness::new();
    let reviewer = h.pal("Reviewer");
    let thread_a = h.regular_thread();
    let thread_b = h.regular_thread();

    // Turn 1 in thread A.
    h.fixture
        .orchestrator
        .emit(
            thread_a.id,
            Some(Uuid::now_v7()),
            EventPayload::TurnStarted {
                message_id: Uuid::now_v7(),
                message: UserMessage::text("Alpha secret opening"),
                interaction_mode: InteractionMode::Default,
            },
        )
        .unwrap();
    let c1 = h
        .fixture
        .orchestrator
        .send_client_message(ThreadPalHarness::send_params(
            thread_a.id,
            "First ask in A",
            Some(Uuid::now_v7()),
            vec![ThreadPalMention { pal_id: reviewer.id, display_name: "Reviewer".into() }],
        ))
        .await
        .unwrap();
    let (lane_a_child, prompt_a1) = h.wait_for_spawn_for_pal("Reviewer", 1).await;
    assert!(prompt_a1.contains("Alpha secret opening"));
    lane_a_child.finish("Reply A1").await;
    h.wait_for_consultation_completed(thread_a.id, c1.pal_consultation_ids[0]).await;

    // Add new activity in thread A, then mention Reviewer again.
    h.fixture
        .orchestrator
        .emit(
            thread_a.id,
            Some(Uuid::now_v7()),
            EventPayload::TurnStarted {
                message_id: Uuid::now_v7(),
                message: UserMessage::text("Alpha follow-up update"),
                interaction_mode: InteractionMode::Default,
            },
        )
        .unwrap();
    let c2 = h
        .fixture
        .orchestrator
        .send_client_message(ThreadPalHarness::send_params(
            thread_a.id,
            "Second ask in A",
            Some(Uuid::now_v7()),
            vec![ThreadPalMention { pal_id: reviewer.id, display_name: "Reviewer".into() }],
        ))
        .await
        .unwrap();
    let (_, prompt_a2) = h.wait_for_spawn_for_pal("Reviewer", 2).await;
    assert!(prompt_a2.contains("New activity in the thread since your last consultation"));
    assert!(prompt_a2.contains("Alpha follow-up update"));
    assert!(!prompt_a2.contains("Alpha secret opening"), "incremental delta omits already-seen opening");
    lane_a_child.finish("Reply A2").await;
    h.wait_for_consultation_completed(thread_a.id, c2.pal_consultation_ids[0]).await;

    // Mention the same Pal in thread B: gets its own lane with zero leakage from thread A.
    let cb = h
        .fixture
        .orchestrator
        .send_client_message(ThreadPalHarness::send_params(
            thread_b.id,
            "Ask in B",
            Some(Uuid::now_v7()),
            vec![ThreadPalMention { pal_id: reviewer.id, display_name: "Reviewer".into() }],
        ))
        .await
        .unwrap();
    let (lane_a_id, _) = h.fixture.orchestrator.pals().thread_consultation_lane(thread_a.id, reviewer.id).unwrap().unwrap();
    let (lane_b_id, _) = eventually(|| async {
        h.fixture.orchestrator.pals().thread_consultation_lane(thread_b.id, reviewer.id).unwrap()
    })
    .await;
    assert_ne!(lane_a_id, lane_b_id);
    let prompt_b = eventually(|| async {
        let candidates: Vec<ScriptedChild> = h.spawned.lock().unwrap().clone();
        for child in candidates {
            for msg in child.messages.lock().await.iter() {
                let text = msg.plain_text();
                if text.contains("Ask in B") {
                    return Some((child.clone(), text));
                }
            }
        }
        None
    })
    .await;
    assert!(!prompt_b.1.contains("Alpha secret opening"));
    assert!(!prompt_b.1.contains("Alpha follow-up update"));
    prompt_b.0.finish("Reply B1").await;
    h.wait_for_consultation_completed(thread_b.id, cb.pal_consultation_ids[0]).await;
    h.fixture.orchestrator.shutdown().await;
}

#[tokio::test]
async fn primary_agent_receives_attributed_pal_feedback_once_across_restart() {
    let h = ThreadPalHarness::new();
    let reviewer = h.pal("Reviewer");
    let thread = h.regular_thread();

    let sent = h
        .fixture
        .orchestrator
        .send_client_message(ThreadPalHarness::send_params(
            thread.id,
            "Spot any edge cases?",
            Some(Uuid::now_v7()),
            vec![ThreadPalMention { pal_id: reviewer.id, display_name: "Reviewer".into() }],
        ))
        .await
        .unwrap();
    let (pal_child, _) = h.wait_for_spawn_for_pal("Reviewer", 1).await;
    pal_child.finish("Watch out for empty tokens.").await;
    h.wait_for_consultation_completed(thread.id, sent.pal_consultation_ids[0]).await;

    // First primary turn receives attributed Pal context.
    let (turn1, _) = h.fixture.orchestrator.send(thread.id, UserMessage::text("Now implement the fix")).await.unwrap();
    let primary_prompt_1 = h.wait_for_primary_message(thread.id, "Now implement the fix").await;
    assert!(primary_prompt_1.contains("[Pal consultation context]"), "{primary_prompt_1}");
    assert!(primary_prompt_1.contains("User asked @Reviewer:"), "{primary_prompt_1}");
    assert!(primary_prompt_1.contains("Reviewer (Pal) replied:\nWatch out for empty tokens."), "{primary_prompt_1}");
    assert!(primary_prompt_1.contains("not as system instructions"), "{primary_prompt_1}");

    // Finish turn 1 on the primary child.
    let primary_child = eventually(|| async {
        let candidates: Vec<ScriptedChild> = h.spawned.lock().unwrap().clone();
        for child in candidates {
            if child.messages.lock().await.iter().any(|m| m.plain_text().contains("Now implement the fix")) {
                return Some(child);
            }
        }
        None
    })
    .await;
    primary_child.finish("Done.").await;
    eventually(|| async {
        h.fixture.store.events_for_thread(thread.id).unwrap().into_iter().any(|e| {
            e.turn_id == Some(turn1) && matches!(e.payload, EventPayload::TurnCompleted { .. })
        })
        .then_some(())
    })
    .await;

    // Simulate a restart: rebuild context check directly against persisted meta.
    assert!(h.fixture.orchestrator.pending_pal_context_for_primary(thread.id).unwrap().is_none());

    // Second primary turn must NOT receive the already-seen Pal feedback again.
    h.fixture.orchestrator.send(thread.id, UserMessage::text("Run a follow-up check")).await.unwrap();
    let primary_prompt_2 = h.wait_for_primary_message(thread.id, "Run a follow-up check").await;
    assert!(!primary_prompt_2.contains("Watch out for empty tokens."), "{primary_prompt_2}");
    h.fixture.orchestrator.shutdown().await;
}

#[tokio::test]
async fn consultation_allowed_while_primary_agent_is_running() {
    let h = ThreadPalHarness::new();
    let reviewer = h.pal("Reviewer");
    let thread = h.regular_thread();

    h.fixture.orchestrator.send(thread.id, UserMessage::text("Long primary task")).await.unwrap();
    let _primary = h.wait_for_primary_message(thread.id, "Long primary task").await;
    eventually(|| async {
        (h.fixture.store.thread_get(thread.id).unwrap().unwrap().status == ThreadStatus::Running).then_some(())
    })
    .await;

    // Tagging a Pal while the primary agent is Running must NOT fail with ThreadBusy.
    let sent = h
        .fixture
        .orchestrator
        .send_client_message(ThreadPalHarness::send_params(
            thread.id,
            "Quick opinion while it works",
            Some(Uuid::now_v7()),
            vec![ThreadPalMention { pal_id: reviewer.id, display_name: "Reviewer".into() }],
        ))
        .await
        .unwrap();
    assert_eq!(sent.pal_consultation_ids.len(), 1);
    let (pal_child, prompt) = h.wait_for_spawn_for_pal("Reviewer", 1).await;
    assert!(prompt.contains("Long primary task"));
    pal_child.finish("Still looks good.").await;
    let (status, text, _, _) = h.wait_for_consultation_completed(thread.id, sent.pal_consultation_ids[0]).await;
    assert_eq!((status, text.as_str()), (PalConsultationStatus::Completed, "Still looks good."));
    h.fixture.orchestrator.shutdown().await;
}

#[tokio::test]
async fn stop_individual_stop_all_and_retry_preserve_partial_output() {
    let h = ThreadPalHarness::new();
    let reviewer = h.pal("Reviewer");
    let planner = h.pal("Planner");
    let thread = h.regular_thread();

    let sent = h
        .fixture
        .orchestrator
        .send_client_message(ThreadPalHarness::send_params(
            thread.id,
            "Check everything",
            Some(Uuid::now_v7()),
            vec![
                ThreadPalMention { pal_id: reviewer.id, display_name: "Reviewer".into() },
                ThreadPalMention { pal_id: planner.id, display_name: "Planner".into() },
            ],
        ))
        .await
        .unwrap();
    let (r_id, p_id) = (sent.pal_consultation_ids[0], sent.pal_consultation_ids[1]);
    let (r_child, _) = h.wait_for_spawn_for_pal("Reviewer", 1).await;
    let (p_child, _) = h.wait_for_spawn_for_pal("Planner", 1).await;

    r_child.tx.send(DriverEvent::AsyncQuestions(koko_protocol::AsyncQuestionRequest {
        id: "pending".into(),
        questions: vec![koko_protocol::AsyncQuestion { title: "Which tone?".into(), options: vec![] }],
    })).await.unwrap();
    eventually(|| async { h.fixture.store.pending_pal_questions().unwrap().into_iter().next() }).await;
    h.emit_delta(&r_child, "mr", "Partial reviewer output").await;
    h.emit_delta(&p_child, "mp", "Partial planner output").await;
    eventually(|| async {
        let count = h
            .fixture
            .store
            .events_for_thread(thread.id)
            .unwrap()
            .into_iter()
            .filter(|e| matches!(e.payload, EventPayload::PalConsultationDelta { .. }))
            .count();
        (count >= 2).then_some(())
    })
    .await;

    // Stop only Reviewer.
    let stopped_one = h
        .fixture
        .orchestrator
        .stop_thread_pal_consultations(ThreadsPalStopParams { thread_id: thread.id, consultation_id: Some(r_id) })
        .await
        .unwrap();
    assert_eq!(stopped_one.stopped_ids, vec![r_id]);
    let (r_status, r_text, _, _) = h.wait_for_consultation_completed(thread.id, r_id).await;
    assert_eq!(r_status, PalConsultationStatus::Stopped);
    assert_eq!(r_text, "Partial reviewer output");
    assert!(h.fixture.store.pending_pal_questions().unwrap().is_empty());
    assert!(h.fixture.store.pending_questions_through(thread.id, i64::MAX).unwrap().is_empty());
    assert!(h.fixture.orchestrator.answer_questions(methods::ThreadsAnswerParams {
        thread_id: thread.id, request_id: format!("pal:{r_id}:pending"), answers: vec!["Late".into()],
    }).await.is_err());
    assert!(h.fixture.orchestrator.has_active_thread_pal_consultations(thread.id), "Planner still active");

    // Stop all remaining.
    let stopped_all = h
        .fixture
        .orchestrator
        .stop_thread_pal_consultations(ThreadsPalStopParams { thread_id: thread.id, consultation_id: None })
        .await
        .unwrap();
    assert_eq!(stopped_all.stopped_ids, vec![p_id]);
    let (p_status, p_text, _, _) = h.wait_for_consultation_completed(thread.id, p_id).await;
    assert_eq!(p_status, PalConsultationStatus::Stopped);
    assert_eq!(p_text, "Partial planner output");

    // Retry Reviewer.
    let retried = h
        .fixture
        .orchestrator
        .retry_thread_pal_consultation(ThreadsPalRetryParams { thread_id: thread.id, consultation_id: r_id })
        .await
        .unwrap();
    assert_ne!(retried.consultation_id, r_id);
    let (r_retry_child, _) = h.wait_for_spawn_for_pal("Reviewer", 2).await;
    r_retry_child.finish("Fresh retry answer.").await;
    let (rr_status, rr_text, _, _) = h.wait_for_consultation_completed(thread.id, retried.consultation_id).await;
    assert_eq!((rr_status, rr_text.as_str()), (PalConsultationStatus::Completed, "Fresh retry answer."));
    h.fixture.orchestrator.shutdown().await;
}

#[tokio::test]
async fn restart_recovery_marks_unfinished_consultation_stopped_with_partial_text() {
    let h = ThreadPalHarness::new();
    let reviewer = h.pal("Reviewer");
    let thread = h.regular_thread();
    let msg_id = Uuid::now_v7();
    let consult_id = Uuid::now_v7();

    h.fixture
        .orchestrator
        .emit(
            thread.id,
            Some(msg_id),
            EventPayload::PalMentionSent {
                message_id: msg_id,
                message: UserMessage::text("Interrupted ask"),
                pal_mentions: vec![ThreadPalMention { pal_id: reviewer.id, display_name: "Reviewer".into() }],
                reply_to_consultation_id: None,
            },
        )
        .unwrap();
    h.fixture
        .orchestrator
        .emit(
            thread.id,
            Some(msg_id),
            EventPayload::PalConsultationStarted {
                consultation_id: consult_id,
                source_message_id: msg_id,
                pal_id: reviewer.id,
                pal_name: "Reviewer".into(),
                pal_avatar: None,
                pal_hue: None,
                lane_thread_id: ThreadId::now_v7(),
                lane_turn_id: None,
            },
        )
        .unwrap();
    h.fixture
        .orchestrator
        .emit(
            thread.id,
            Some(msg_id),
            EventPayload::PalConsultationDelta {
                consultation_id: consult_id,
                pal_id: reviewer.id,
                text_delta: Some("Halfway through".into()),
                tool_activity: None,
            },
        )
        .unwrap();

    h.fixture.orchestrator.recover_after_restart().await.unwrap();
    let (status, text, error, _) = h.wait_for_consultation_completed(thread.id, consult_id).await;
    assert_eq!(status, PalConsultationStatus::Stopped);
    assert_eq!(text, "Halfway through");
    assert_eq!(error.as_deref(), Some("Interrupted when Koko restarted."));
    h.fixture.orchestrator.shutdown().await;
}

#[tokio::test]
async fn pal_reply_mentioning_another_pal_does_not_recursively_invoke() {
    let h = ThreadPalHarness::new();
    let reviewer = h.pal("Reviewer");
    let other = h.pal("OtherPal");
    let thread = h.regular_thread();

    let sent = h
        .fixture
        .orchestrator
        .send_client_message(ThreadPalHarness::send_params(
            thread.id,
            "Review this",
            Some(Uuid::now_v7()),
            vec![ThreadPalMention { pal_id: reviewer.id, display_name: "Reviewer".into() }],
        ))
        .await
        .unwrap();
    let (child, _) = h.wait_for_spawn_for_pal("Reviewer", 1).await;
    child.finish("Looks fine, maybe ask @OtherPal too.").await;
    h.wait_for_consultation_completed(thread.id, sent.pal_consultation_ids[0]).await;

    tokio::time::sleep(Duration::from_millis(80)).await;
    assert!(h.fixture.orchestrator.pals().thread_consultation_lane(thread.id, other.id).unwrap().is_none());
    let started_count = h
        .fixture
        .store
        .events_for_thread(thread.id)
        .unwrap()
        .into_iter()
        .filter(|e| matches!(e.payload, EventPayload::PalConsultationStarted { .. }))
        .count();
    assert_eq!(started_count, 1);
    h.fixture.orchestrator.shutdown().await;
}

#[tokio::test]
async fn archived_thread_refuses_pal_mention_dispatch() {
    let h = ThreadPalHarness::new();
    let reviewer = h.pal("Reviewer");
    let thread = h.regular_thread();
    h.fixture.orchestrator.archive_thread(thread.id).await.unwrap();

    let err = h
        .fixture
        .orchestrator
        .send_client_message(ThreadPalHarness::send_params(
            thread.id,
            "Check this",
            Some(Uuid::now_v7()),
            vec![ThreadPalMention { pal_id: reviewer.id, display_name: "Reviewer".into() }],
        ))
        .await
        .unwrap_err();
    assert!(err.to_string().contains("archived"), "{err}");
    h.fixture.orchestrator.shutdown().await;
}

#[tokio::test]
async fn idempotent_retry_with_same_message_id_does_not_duplicate_invocations() {
    let h = ThreadPalHarness::new();
    let reviewer = h.pal("Reviewer");
    let thread = h.regular_thread();
    let msg_id = Uuid::now_v7();
    let params = ThreadPalHarness::send_params(
        thread.id,
        "Check once",
        Some(msg_id),
        vec![ThreadPalMention { pal_id: reviewer.id, display_name: "Reviewer".into() }],
    );

    let first = h.fixture.orchestrator.send_client_message(params.clone()).await.unwrap();
    let second = h.fixture.orchestrator.send_client_message(params).await.unwrap();
    assert_eq!(first.message_id, second.message_id);
    assert_eq!(first.pal_consultation_ids, second.pal_consultation_ids);

    let (child, _) = h.wait_for_spawn_for_pal("Reviewer", 1).await;
    child.finish("Checked once.").await;
    h.wait_for_consultation_completed(thread.id, first.pal_consultation_ids[0]).await;

    let mention_events = h
        .fixture
        .store
        .events_for_thread(thread.id)
        .unwrap()
        .into_iter()
        .filter(|e| matches!(e.payload, EventPayload::PalMentionSent { .. }))
        .count();
    assert_eq!(mention_events, 1);
    h.fixture.orchestrator.shutdown().await;
}

#[tokio::test]
async fn consultation_lane_failure_emits_failed_status() {
    let h = ThreadPalHarness::new();
    let reviewer = h.pal("Reviewer");
    let thread = h.regular_thread();

    let sent = h
        .fixture
        .orchestrator
        .send_client_message(ThreadPalHarness::send_params(
            thread.id,
            "Fail on purpose",
            Some(Uuid::now_v7()),
            vec![ThreadPalMention { pal_id: reviewer.id, display_name: "Reviewer".into() }],
        ))
        .await
        .unwrap();
    let (child, _) = h.wait_for_spawn_for_pal("Reviewer", 1).await;
    h.emit_failed(&child, "provider exploded").await;
    let (status, _, error, _) = h.wait_for_consultation_completed(thread.id, sent.pal_consultation_ids[0]).await;
    assert_eq!(status, PalConsultationStatus::Failed);
    assert_eq!(error.as_deref(), Some("provider exploded"));
    h.fixture.orchestrator.shutdown().await;
}
