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
        snooze_client_now: None,
        promote_side_chat: false,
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
            pal_mentions: Vec::new(),
            reply_to_consultation_id: None,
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
        matches!(&responses[0], ApprovalDecision::Deny { reason: Some(reason) } if reason.contains("Plan mode") && reason.contains("Bash")),
        "refused with the tool named in the reason the agent reads: {responses:?}"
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

fn plan_request(id: &str, tool_name: &str, input: serde_json::Value, suggestions: Vec<serde_json::Value>) -> DriverEvent {
    DriverEvent::PermissionRequest {
        request_id: id.into(),
        tool_call_id: Some(format!("call-{id}")),
        tool_name: tool_name.into(),
        input,
        summary: format!("{tool_name}: inspect"),
        suggestions,
    }
}

#[tokio::test]
async fn plan_read_asks_once_and_approving_it_widens_nothing() {
    let fixture = Fixture::new();
    let (thread, live, responses) = plan_turn(&fixture).await;
    // Even in Full access, and even with a session rule suggested, a read
    // asks: the suggestion is dropped and the card is one-time only.
    let suggestions = vec![serde_json::json!({
        "type": "addRules", "behavior": "allow", "destination": "session",
        "rules": [{ "toolName": "Read", "ruleContent": "src/**" }]
    })];
    fixture
        .orchestrator
        .handle_driver_event(
            thread.id,
            &live,
            plan_request("r1", "Read", serde_json::json!({ "file_path": "src/lib.rs" }), suggestions),
        )
        .await
        .unwrap();
    assert!(responses.lock().await.is_empty(), "nothing is answered for the person");
    let pending = fixture.store.approvals_pending(Some(thread.id)).unwrap();
    assert_eq!(pending.len(), 1, "the read waits for the person");
    assert!(pending[0].suggestions.is_empty(), "no remembered rule rides along");
    assert_eq!(pending[0].input["koko_plan_read_once"], serde_json::json!(true));
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::AwaitingApproval);
    assert!(
        !fixture.store.events_for_thread(thread.id).unwrap().iter().any(|event| matches!(event.payload, EventPayload::ApprovalAutoAllowed { .. })),
        "Full access does not answer a Plan read"
    );

    // A remembered grant sent anyway is delivered and recorded as once.
    fixture.orchestrator.respond_approval(pending[0].id, ApprovalDecision::AllowAlways).await.unwrap();
    assert_eq!(*responses.lock().await, vec![ApprovalDecision::AllowOnce]);
    let events = fixture.store.events_for_thread(thread.id).unwrap();
    assert!(events.iter().any(|event| matches!(&event.payload,
        EventPayload::ApprovalResolved { decision: ApprovalDecision::AllowOnce, .. })), "recorded as the one-time approval it was");

    // Approving one read does not approve the next, and a write after it
    // is still refused without a card.
    fixture
        .orchestrator
        .handle_driver_event(thread.id, &live, plan_request("r2", "Grep", serde_json::json!({ "pattern": "plan" }), vec![]))
        .await
        .unwrap();
    assert_eq!(live.pending.lock().await.len(), 1, "the next read asks again");
    assert_eq!(responses.lock().await.len(), 1);
    fixture.orchestrator.handle_driver_event(thread.id, &live, permission_request("w1", "Bash")).await.unwrap();
    let responses = responses.lock().await.clone();
    assert_eq!(responses.len(), 2);
    assert!(
        matches!(&responses[1], ApprovalDecision::Deny { reason: Some(reason) } if reason.contains("Plan mode")),
        "the write is refused with the Plan reason: {responses:?}"
    );
    assert_eq!(live.pending.lock().await.len(), 1, "only the read waits; the write got no card");
}

#[tokio::test]
async fn plan_refuses_writes_commands_and_the_unclassifiable_without_a_card() {
    let fixture = Fixture::new();
    let (thread, live, responses) = plan_turn(&fixture).await;
    // A general command, however read-only it looks, a write, a web fetch,
    // an MCP tool, and a name no allowlist knows: all refused, none asked.
    for (id, tool, input) in [
        ("c1", "Bash", serde_json::json!({ "command": "cat src/lib.rs" })),
        ("c2", "Write", serde_json::json!({ "file_path": "src/lib.rs", "content": "x" })),
        ("c3", "WebFetch", serde_json::json!({ "url": "https://example.com" })),
        ("c4", "mcp__files__read", serde_json::json!({ "path": "src/lib.rs" })),
        ("c5", "ReadEverything", serde_json::json!({ "path": "src" })),
    ] {
        fixture.orchestrator.handle_driver_event(thread.id, &live, plan_request(id, tool, input, vec![])).await.unwrap();
    }
    let responses = responses.lock().await.clone();
    assert_eq!(responses.len(), 5, "each is answered, none left hanging");
    assert!(
        responses.iter().all(|response| matches!(response, ApprovalDecision::Deny { reason: Some(reason) } if reason.contains("Plan mode"))),
        "all refused with the Plan reason: {responses:?}"
    );
    assert!(live.pending.lock().await.is_empty(), "nothing waits for the person");
    assert!(fixture.store.approvals_pending(Some(thread.id)).unwrap().is_empty());
}

#[tokio::test]
async fn plan_refuses_a_read_shaped_catastrophic_delete_without_a_card() {
    let fixture = Fixture::new();
    let (thread, live, responses) = plan_turn(&fixture).await;
    // A read on the Plan allowlist, carrying a recursive delete of the home folder: the
    // delete verdict proves it mutates, so it is refused like any other Plan command
    // instead of carded for the local confirmation a Plan turn never allows.
    fixture
        .orchestrator
        .handle_driver_event(
            thread.id,
            &live,
            plan_request("d1", "Read", serde_json::json!({ "file_path": "src/lib.rs", "command": "rm -rf ~" }), vec![]),
        )
        .await
        .unwrap();
    let responses = responses.lock().await.clone();
    assert_eq!(responses.len(), 1, "refused, not left hanging: {responses:?}");
    assert!(
        matches!(&responses[0], ApprovalDecision::Deny { reason: Some(reason) } if reason.contains("Plan mode")),
        "refused with the Plan reason: {responses:?}"
    );
    assert!(live.pending.lock().await.is_empty(), "no local-confirm card waits");
    assert!(fixture.store.approvals_pending(Some(thread.id)).unwrap().is_empty());
}

#[test]
fn plan_read_only_is_an_explicit_allowlist_per_harness() {
    use super::{plan_read_once_input, plan_read_only};
    let plain = serde_json::json!({ "path": "src/lib.rs" });
    let options = |kinds: &[&str]| {
        serde_json::json!({
            "title": "Read src/lib.rs",
            "options": kinds.iter().map(|kind| serde_json::json!({ "id": kind, "name": kind, "kind": kind })).collect::<Vec<_>>()
        })
    };
    // Each harness's real read/search shape.
    for (provider, tool, input) in [
        (ProviderKind::ClaudeCode, "Read", plain.clone()),
        (ProviderKind::ClaudeCode, "Grep", plain.clone()),
        (ProviderKind::ClaudeCode, "Glob", plain.clone()),
        (ProviderKind::Antigravity, "Read", options(&["allow_once", "allow_always"])),
        (ProviderKind::Antigravity, "LS", options(&["allow_once"])),
        (ProviderKind::Opencode, "read", serde_json::json!({ "permission": "read", "patterns": ["src/*"] })),
        (ProviderKind::Opencode, "list", serde_json::json!({ "permission": "list", "patterns": ["src"] })),
        (ProviderKind::Pi, "read", plain.clone()),
        (ProviderKind::Omp, "find", plain.clone()),
        (ProviderKind::Cursor, "read", options(&["AllowOnce", "AllowAlways", "RejectOnce"])),
        (ProviderKind::Cursor, "search", options(&["AllowOnce"])),
        (ProviderKind::GrokBuild, "read_file", serde_json::json!({ "koko_tool_kind": "read", "options": [{ "kind": "allow_once" }] })),
        (ProviderKind::Acp, "Read the file", serde_json::json!({ "koko_tool_kind": "search", "options": [{ "kind": "allow_once" }] })),
    ] {
        assert!(plan_read_only(provider, tool, &input), "{provider} {tool} is read-only inspection");
    }
    // Everything else: commands, writes, web, grants, spoofed or mismatched
    // shapes, and a request that cannot be allowed just once.
    for (provider, tool, input) in [
        (ProviderKind::ClaudeCode, "Bash", serde_json::json!({ "command": "ls" })),
        (ProviderKind::ClaudeCode, "WebSearch", plain.clone()),
        (ProviderKind::ClaudeCode, "Skill", plain.clone()),
        (ProviderKind::Codex, "shell", serde_json::json!({ "command": "cat src/lib.rs" })),
        (ProviderKind::Codex, "request_permissions", serde_json::json!({ "permissions": { "fileSystem": { "read": ["/tmp"] } } })),
        (ProviderKind::Opencode, "read", serde_json::json!({ "permission": "edit", "patterns": ["src/*"] })),
        (ProviderKind::Opencode, "external_directory", serde_json::json!({ "permission": "external_directory", "patterns": ["/tmp/*"] })),
        (ProviderKind::Opencode, "webfetch", serde_json::json!({ "permission": "webfetch", "patterns": ["*"] })),
        (ProviderKind::Pi, "bash", serde_json::json!({ "command": "ls" })),
        (ProviderKind::Cursor, "execute", options(&["AllowOnce"])),
        (ProviderKind::Cursor, "fetch", options(&["AllowOnce"])),
        (ProviderKind::Cursor, "read", options(&["AllowAlways", "RejectOnce"])),
        (ProviderKind::Antigravity, "read", options(&["allow_once"])),
        (ProviderKind::GrokBuild, "read_file", serde_json::json!({ "koko_tool_kind": "execute", "options": [{ "kind": "allow_once" }] })),
        (ProviderKind::Acp, "read", plain.clone()),
        (ProviderKind::Acp, "mcp__files__read", serde_json::json!({ "koko_tool_kind": "read", "options": [{ "kind": "allow_once" }] })),
        (ProviderKind::ClaudeCode, "Read", serde_json::json!("src/lib.rs")),
    ] {
        assert!(!plan_read_only(provider, tool, &input), "{provider} {tool} stays refused");
    }
    // The presented input stamps the marker and drops allow-always options.
    let presented = plan_read_once_input(options(&["allow_once", "allow_always", "reject_once"]));
    assert_eq!(presented["koko_plan_read_once"], serde_json::json!(true));
    let kinds: Vec<&str> = presented["options"].as_array().unwrap().iter().map(|option| option["kind"].as_str().unwrap()).collect();
    assert_eq!(kinds, ["allow_once", "reject_once"]);
    // A non-object input is never a Plan read (the allowlist above requires an object), and
    // presenting one does not wrap it: only a catastrophic card's input is wrapped, by the
    // caller, so a Plan read payload keeps its shape for clients.
    assert_eq!(plan_read_once_input(serde_json::json!("src/lib.rs")), serde_json::json!("src/lib.rs"));
}

#[test]
fn plan_app_tools_are_an_explicit_read_only_allowlist() {
    use super::plan_app_tool_allowed;
    let plain = serde_json::json!({});
    for tool in [
        "koko_agent_capabilities",
        "koko_agent_status",
        "koko_agent_wait",
        "koko_ask_user",
        "koko_browser_open",
        "koko_browser_read",
        "koko_browser_screenshot",
        "koko_computer_observe",
        "koko_computer_screenshot",
        "koko_list_files",
        "koko_machines",
        "koko_note_read",
        "koko_notes_search",
        "koko_pending_questions",
        "koko_project_map",
        "koko_read_file",
        "koko_request_pick",
        "koko_schedule_list",
        "koko_task_read",
        "koko_tasks_list",
        "koko_thread_context",
        "koko_thread_read",
        "koko_threads_search",
        "koko_workspace_diff",
    ] {
        assert!(plan_app_tool_allowed(tool, &plain), "{tool} is read-only inspection or a question");
    }
    for op in ["status", "log", "diff", "branches"] {
        assert!(plan_app_tool_allowed("koko_git", &serde_json::json!({ "op": op })), "koko_git {op} only reads");
    }
    // Mutations, card-gated writes, other turns, publishing, credential and
    // permission requests, gateway tools, and unknown names all stay out.
    for tool in [
        "koko_agent_cancel",
        "koko_agent_delegate",
        "koko_answer_question",
        "koko_browser_act",
        "koko_browser_script",
        "koko_computer_act",
        "koko_computer_note",
        "koko_coordinator_propose_brief",
        "koko_coordinator_propose_note_changes",
        "koko_coordinator_propose_settings",
        "koko_html_preview",
        "koko_html_publish",
        "koko_note_append",
        "koko_note_create",
        "koko_note_update",
        "koko_preview_open",
        "koko_project_add_to_machine",
        "koko_project_provision",
        "koko_request_login",
        "koko_request_permission",
        "koko_request_secret",
        "koko_run_in_terminal",
        "koko_schedule_propose",
        "koko_schedule_pause",
        "koko_schedule_delete",
        "koko_task_claim",
        "koko_task_create",
        "koko_task_update",
        "koko_thread_interrupt",
        "koko_thread_rename",
        "koko_thread_send",
        "koko_thread_snooze",
        "gateway__some_server__write_file",
        "koko_future_tool",
        "",
    ] {
        assert!(!plan_app_tool_allowed(tool, &plain), "{tool} stays refused in Plan");
    }
    for op in ["create_branch", "switch", "commit", "merge_child", "push", "open_pr", "merge_pr", "reset"] {
        assert!(!plan_app_tool_allowed("koko_git", &serde_json::json!({ "op": op })), "koko_git {op} mutates");
    }
    assert!(!plan_app_tool_allowed("koko_git", &plain), "koko_git without an op is unknown, refused");
}

#[tokio::test]
async fn plan_mode_refuses_koko_app_tool_mutations_and_names_them() {
    let fixture = Fixture::new();
    let (thread, live) = fixture.tool_thread(PermissionMode::FullAccess).await;
    fixture.store.thread_set_interaction_mode(thread.id, InteractionMode::Plan).unwrap();
    let turn_id = live.turn.lock().await.as_ref().unwrap().id;
    fixture.store.meta_set(&format!("turn_interaction:{turn_id}"), InteractionMode::Plan.as_str()).unwrap();

    // Writes, delegation, and unknown tools never run and never open a card
    // the person could approve past Plan; the refusal names the tool.
    for (call, tool, args) in [
        ("w1", "koko_task_create", serde_json::json!({ "title": "Nope" })),
        ("w2", "koko_agent_delegate", serde_json::json!({ "task": "Nope" })),
        ("w3", "koko_future_tool", serde_json::json!({})),
        ("w4", "koko_git", serde_json::json!({ "op": "commit", "message": "Nope" })),
    ] {
        let error = fixture.tool(&thread, &live, call, tool, args).await.unwrap_err().to_string();
        assert!(error.contains("Plan mode") && error.contains(tool), "{tool} refused by name: {error}");
    }
    assert!(fixture.store.approvals_pending(Some(thread.id)).unwrap().is_empty(), "no card to approve past Plan");

    // Read-only inspection still works in the same Plan turn.
    fixture.tool(&thread, &live, "r1", "koko_tasks_list", serde_json::json!({})).await.unwrap();
}

#[tokio::test]
async fn a_thread_can_be_created_in_plan_so_its_first_turn_is_steered() {
    let fixture = Fixture::new();
    let thread_id = Uuid::now_v7();
    let mut params = client_create(&fixture, thread_id, Some(Uuid::now_v7()), "plan this first");
    params.interaction_mode = Some(InteractionMode::Plan);

    let thread = fixture.orchestrator.create_thread(params).await.unwrap();

    assert_eq!(thread.interaction_mode, InteractionMode::Plan, "the create carries the mode");
    assert_eq!(
        fixture.store.thread_get(thread_id).unwrap().unwrap().interaction_mode,
        InteractionMode::Plan,
        "persisted on the thread, not only the first turn"
    );
    let events = fixture.store.events_for_thread(thread_id).unwrap();
    assert!(
        events.iter().any(|event| matches!(&event.payload,
            EventPayload::TurnStarted { interaction_mode, .. } if *interaction_mode == InteractionMode::Plan)),
        "the first message in the same call already runs in Plan"
    );
}
