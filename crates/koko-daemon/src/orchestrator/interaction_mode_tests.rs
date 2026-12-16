// Included into the parent fixture module: Plan and Debug interaction
// modes (#111), orthogonal to permission mode.

fn interaction_update(thread: &Thread, mode: Option<InteractionMode>) -> methods::ThreadsUpdateParams {
    methods::ThreadsUpdateParams {
        thread_id: thread.id,
        title: None,
        pinned: None,
        permission_mode: None,
        model: None,
        effort: None,
        keep_out_of_older: None,
        move_out_of_older: false,
        diff_layout: None,
        tags: None,
        settle: false,
        interaction_mode: mode,
        snoozed_until: None,
        snooze_indefinitely: None,
    }
}

#[tokio::test]
async fn a_thread_remembers_its_interaction_mode_until_reset_to_default() {
    let fixture = Fixture::new();
    let o = &fixture.orchestrator;
    let thread = idle_for_days(&fixture, 10);
    let other = idle_for_days(&fixture, 10);
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().interaction_mode, InteractionMode::Default);

    let chosen = o.update_thread_fields(interaction_update(&thread, Some(InteractionMode::Plan))).unwrap();
    assert_eq!(chosen.interaction_mode, InteractionMode::Plan);
    assert_eq!(chosen.updated_at, thread.updated_at, "a mode choice does not bring the thread to the top");
    assert_eq!(
        fixture.store.thread_get(thread.id).unwrap().unwrap().interaction_mode,
        InteractionMode::Plan,
        "kept across a restart read"
    );
    assert_eq!(fixture.store.thread_get(other.id).unwrap().unwrap().interaction_mode, InteractionMode::Default, "that thread only");
    assert!(fixture.store.events_for_thread(thread.id).unwrap().iter().any(|event| matches!(&event.payload,
        EventPayload::ThreadUpdated { thread } if thread.interaction_mode == InteractionMode::Plan)), "clients hear the choice");

    // A stale copy written by another path (a rename) cannot undo the choice.
    let mut stale = thread.clone();
    stale.title = "Renamed".into();
    o.update_thread(stale).unwrap();
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().interaction_mode, InteractionMode::Plan);

    // An update that does not mention the mode leaves it; `default` resets it.
    o.update_thread_fields(interaction_update(&thread, None)).unwrap();
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().interaction_mode, InteractionMode::Plan);
    let reset = o.update_thread_fields(interaction_update(&thread, Some(InteractionMode::Default))).unwrap();
    assert_eq!(reset.interaction_mode, InteractionMode::Default);
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().interaction_mode, InteractionMode::Default);
}

#[tokio::test]
async fn a_per_turn_override_is_recorded_on_the_turn_and_leaves_the_thread_mode() {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Idle);
    fixture.store.thread_upsert(&thread).unwrap();
    fixture.store.thread_set_interaction_mode(thread.id, InteractionMode::Plan).unwrap();

    fixture
        .orchestrator
        .send_client_message(methods::ThreadsSendParams {
            thread_id: thread.id,
            message: UserMessage::text("debug this one turn"),
            message_id: None,
            interaction_mode: Some(InteractionMode::Debug),
        })
        .await
        .unwrap();

    let events = fixture.store.events_for_thread(thread.id).unwrap();
    assert!(
        events.iter().any(|event| matches!(&event.payload,
            EventPayload::TurnStarted { message, interaction_mode, .. }
                if *interaction_mode == InteractionMode::Debug && message.plain_text() == "debug this one turn")),
        "the turn records the override and the person's own words, without the steering text"
    );
    assert_eq!(
        fixture.store.thread_get(thread.id).unwrap().unwrap().interaction_mode,
        InteractionMode::Plan,
        "one steered turn does not change the thread's mode"
    );
}

#[tokio::test]
async fn plan_mode_refuses_approval_gated_mutations_even_in_full_access() {
    let fixture = Fixture::new();
    let (thread, live, responses) = full_access_turn(&fixture, ProviderKind::ClaudeCode, PermissionMode::FullAccess).await;
    fixture.store.thread_set_interaction_mode(thread.id, InteractionMode::Plan).unwrap();
    // The fixture's turn started before the mode was set; pin it as a send
    // in Plan mode would, since a mid-turn change steers the next turn only.
    let turn_id = live.turn.lock().await.as_ref().unwrap().id;
    fixture.store.meta_set(&format!("turn_interaction:{turn_id}"), InteractionMode::Plan.as_str()).unwrap();

    fixture.orchestrator.handle_driver_event(thread.id, &live, permission_request("p1", "Bash")).await.unwrap();

    let responses = responses.lock().await.clone();
    assert_eq!(responses.len(), 1, "the mutation attempt is answered, not left hanging");
    assert!(
        matches!(&responses[0], ApprovalDecision::Deny { reason: Some(reason) } if reason.contains("Plan mode")),
        "refused with the reason the agent reads: {responses:?}"
    );
    assert!(live.pending.lock().await.is_empty(), "nothing waits for the person");
    assert!(fixture.store.approvals_pending(Some(thread.id)).unwrap().is_empty());
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::Running);
    let events = fixture.store.events_for_thread(thread.id).unwrap();
    assert!(events.iter().any(|event| matches!(event.payload, EventPayload::ApprovalRequested { .. })), "the attempt is on record");
    assert!(
        events.iter().any(|event| matches!(&event.payload,
            EventPayload::ApprovalResolved { decision: ApprovalDecision::Deny { .. }, .. })),
        "and so is its refusal"
    );
    assert!(!events.iter().any(|event| matches!(event.payload, EventPayload::ApprovalAutoAllowed { .. })), "Full access does not override Plan");

    // Questions still ask: clarifying the plan is the point of the mode.
    fixture.orchestrator.handle_driver_event(thread.id, &live, permission_request("q1", "AskUserQuestion")).await.unwrap();
    assert_eq!(live.pending.lock().await.len(), 1, "a question waits for the person");
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::AwaitingApproval);
}

#[tokio::test]
async fn debug_mode_does_not_refuse_mutations_or_grant_permission() {
    let fixture = Fixture::new();
    let (thread, live, responses) = full_access_turn(&fixture, ProviderKind::ClaudeCode, PermissionMode::Supervised).await;
    fixture.store.thread_set_interaction_mode(thread.id, InteractionMode::Debug).unwrap();

    fixture.orchestrator.handle_driver_event(thread.id, &live, permission_request("p1", "Bash")).await.unwrap();

    assert!(responses.lock().await.is_empty(), "Debug neither refuses nor auto-allows: Supervised still asks");
    assert_eq!(live.pending.lock().await.len(), 1);
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::AwaitingApproval);
}

async fn plan_turn(fixture: &Fixture) -> (Thread, Arc<LiveSession>, Arc<Mutex<Vec<ApprovalDecision>>>) {
    let (thread, live, responses) = full_access_turn(fixture, ProviderKind::ClaudeCode, PermissionMode::FullAccess).await;
    fixture.store.thread_set_interaction_mode(thread.id, InteractionMode::Plan).unwrap();
    let turn_id = live.turn.lock().await.as_ref().unwrap().id;
    fixture.store.meta_set(&format!("turn_interaction:{turn_id}"), InteractionMode::Plan.as_str()).unwrap();
    (thread, live, responses)
}

fn plan_exit_question() -> DriverEvent {
    DriverEvent::PermissionRequest {
        request_id: "exit1".into(),
        tool_call_id: Some("interaction_exit".into()),
        tool_name: "AskUserQuestion".into(),
        input: serde_json::json!({
            "questions": [{ "question": "Start implementing this plan?", "options": [{ "label": "Proceed" }, { "label": "Keep planning" }], "multiSelect": false }],
            "koko_plan_exit": {
                "approve_option_id": "proceed",
                "options": [{ "id": "proceed", "label": "Proceed" }, { "id": "keep_planning", "label": "Keep planning" }]
            }
        }),
        summary: "Start implementing this plan?".into(),
        suggestions: vec![],
    }
}

#[tokio::test]
async fn approving_the_plan_prompt_lets_the_same_turn_implement() {
    let fixture = Fixture::new();
    let (thread, live, _responses) = plan_turn(&fixture).await;
    fixture.orchestrator.handle_driver_event(thread.id, &live, permission_request("plan1", "ExitPlanMode")).await.unwrap();
    let card = fixture.store.approvals_pending(Some(thread.id)).unwrap()[0].id;
    fixture.orchestrator.respond_approval(card, ApprovalDecision::AllowOnce).await.unwrap();

    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().interaction_mode, InteractionMode::Default);
    let events = fixture.store.events_for_thread(thread.id).unwrap();
    assert!(events.iter().any(|event| matches!(&event.payload,
        EventPayload::InteractionModeChanged { mode: InteractionMode::Default, reason: InteractionModeChangeReason::PlanApproved })),
        "the daemon issues the flip with its reason");
    // The same turn may now write: Full access allows without asking,
    // where the Plan gate refused before the approval.
    fixture.orchestrator.handle_driver_event(thread.id, &live, permission_request("w1", "Bash")).await.unwrap();
    assert!(live.pending.lock().await.is_empty());
    assert!(fixture.store.events_for_thread(thread.id).unwrap().iter()
        .any(|event| matches!(event.payload, EventPayload::ApprovalAutoAllowed { .. })));
}

#[tokio::test]
async fn refining_or_cancelling_the_plan_prompt_keeps_plan() {
    for decision in [ApprovalDecision::Deny { reason: Some("Add tests first".into()) }, ApprovalDecision::Deny { reason: None }] {
        let fixture = Fixture::new();
        let (thread, live, _responses) = plan_turn(&fixture).await;
        fixture.orchestrator.handle_driver_event(thread.id, &live, permission_request("plan1", "ExitPlanMode")).await.unwrap();
        let card = fixture.store.approvals_pending(Some(thread.id)).unwrap()[0].id;
        fixture.orchestrator.respond_approval(card, decision).await.unwrap();
        assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().interaction_mode, InteractionMode::Plan);
        assert!(!fixture.store.events_for_thread(thread.id).unwrap().iter()
            .any(|event| matches!(event.payload, EventPayload::InteractionModeChanged { .. })));
        fixture.orchestrator.handle_driver_event(thread.id, &live, permission_request("w1", "Bash")).await.unwrap();
        assert!(!fixture.store.events_for_thread(thread.id).unwrap().iter()
            .any(|event| matches!(event.payload, EventPayload::ApprovalAutoAllowed { .. })), "still refused in Plan");
    }
}

#[tokio::test]
async fn a_structured_exit_plan_question_flips_only_on_its_approval_option() {
    for (answer, flips) in [("Proceed", true), ("Keep planning", false)] {
        let fixture = Fixture::new();
        let (thread, live, _responses) = plan_turn(&fixture).await;
        fixture.orchestrator.handle_driver_event(thread.id, &live, plan_exit_question()).await.unwrap();
        let card = fixture.store.approvals_pending(Some(thread.id)).unwrap()[0].id;
        fixture
            .orchestrator
            .respond_approval(
                card,
                ApprovalDecision::Submit {
                    response: serde_json::json!({ "answers": { "Start implementing this plan?": answer } }),
                },
            )
            .await
            .unwrap();
        let mode = fixture.store.thread_get(thread.id).unwrap().unwrap().interaction_mode;
        assert_eq!(mode, if flips { InteractionMode::Default } else { InteractionMode::Plan }, "{answer}");
    }
}

#[tokio::test]
async fn a_stale_or_unmarked_question_never_flips_plan() {
    // An ordinary question answered with an approving word is not the
    // provider's plan form.
    let fixture = Fixture::new();
    let (thread, live, _responses) = plan_turn(&fixture).await;
    let mut event = plan_exit_question();
    if let DriverEvent::PermissionRequest { input, .. } = &mut event {
        input.as_object_mut().unwrap().remove("koko_plan_exit");
    }
    fixture.orchestrator.handle_driver_event(thread.id, &live, event).await.unwrap();
    let card = fixture.store.approvals_pending(Some(thread.id)).unwrap()[0].id;
    fixture
        .orchestrator
        .respond_approval(
            card,
            ApprovalDecision::Submit { response: serde_json::json!({ "answers": { "Start implementing this plan?": "Proceed" } }) },
        )
        .await
        .unwrap();
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().interaction_mode, InteractionMode::Plan);

    // The exact form, but the turn that asked it has ended.
    let fixture = Fixture::new();
    let (thread, live, _responses) = plan_turn(&fixture).await;
    fixture.orchestrator.handle_driver_event(thread.id, &live, plan_exit_question()).await.unwrap();
    let card = fixture.store.approvals_pending(Some(thread.id)).unwrap()[0].id;
    live.turn.lock().await.as_mut().unwrap().completed = true;
    fixture
        .orchestrator
        .respond_approval(
            card,
            ApprovalDecision::Submit { response: serde_json::json!({ "answers": { "Start implementing this plan?": "Proceed" } }) },
        )
        .await
        .unwrap();
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().interaction_mode, InteractionMode::Plan);
}
