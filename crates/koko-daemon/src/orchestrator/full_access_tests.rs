// Full access permission tests. Included into `orchestrator::tests` so they
// can use its fixture and test sessions.

/// A driver that records each launch's config and hands back a test session.
struct LaunchRecordingDriver {
    kind: ProviderKind,
    configs: Arc<std::sync::Mutex<Vec<koko_drivers::SessionConfig>>>,
    /// Keeps each launched session's event stream open.
    senders: std::sync::Mutex<Vec<tokio::sync::mpsc::Sender<DriverEvent>>>,
}

#[async_trait::async_trait]
impl koko_drivers::AgentDriver for LaunchRecordingDriver {
    fn kind(&self) -> ProviderKind {
        self.kind
    }

    async fn probe(&self, _binary: Option<&PathBuf>) -> ProviderStatus {
        ProviderStatus {
            kind: self.kind,
            display_name: "Recording".into(),
            available: true,
            binary_path: None,
            version: None,
            unavailable_reason: None,
            supported_permission_modes: PermissionMode::ALL.to_vec(),
            supports_fork: false,
            supports_model_switch: false,
            supports_effort_switch: false,
            supported_efforts: vec![],
            models: vec![],
            instances: vec![],
        }
    }

    async fn spawn(&self, config: koko_drivers::SessionConfig) -> koko_drivers::Result<koko_drivers::SpawnedSession> {
        self.configs.lock().unwrap().push(config);
        let (tx, events) = tokio::sync::mpsc::channel(8);
        self.senders.lock().unwrap().push(tx);
        Ok(koko_drivers::SpawnedSession { session: Box::new(TestSession::default()), events })
    }
}

fn recording_fixture(kind: ProviderKind) -> (Fixture, Arc<std::sync::Mutex<Vec<koko_drivers::SessionConfig>>>) {
    let configs = Arc::new(std::sync::Mutex::new(Vec::new()));
    let mut drivers = DriverRegistry::default();
    drivers.register(Arc::new(LaunchRecordingDriver { kind, configs: configs.clone(), senders: Default::default() }));
    (Fixture::with_drivers(drivers), configs)
}

fn permission_request(id: &str, tool_name: &str) -> DriverEvent {
    DriverEvent::PermissionRequest {
        request_id: id.into(),
        tool_call_id: Some(format!("call-{id}")),
        tool_name: tool_name.into(),
        input: json!({"command": "rm -f $P/$d/*.png"}),
        summary: format!("{tool_name}: Delete raw frames"),
        suggestions: vec![],
    }
}

fn set_mode(thread: &Thread, mode: PermissionMode) -> methods::ThreadsUpdateParams {
    methods::ThreadsUpdateParams {
        thread_id: thread.id,
        title: None,
        pinned: None,
        permission_mode: Some(mode),
        model: None,
        effort: None,
        keep_out_of_older: None,
        diff_layout: None,
        tags: None,
        move_out_of_older: false,
        settle: false,
        interaction_mode: None,
        snoozed_until: None,
        snooze_indefinitely: None,
        snooze_client_now: None,
        promote_side_chat: false,
    }
}

/// A thread in `mode` with an active turn on a session whose permission
/// responses the test reads.
async fn full_access_turn(
    fixture: &Fixture,
    provider: ProviderKind,
    mode: PermissionMode,
) -> (Thread, Arc<LiveSession>, Arc<Mutex<Vec<ApprovalDecision>>>) {
    let mut thread = fixture.thread_with_provider(ThreadStatus::Idle, provider);
    thread.permission_mode = mode;
    fixture.store.thread_upsert(&thread).unwrap();
    let session = TestSession::default();
    let responses = session.permission_responses.clone();
    let live = fixture.active_session(&thread, session).await;
    (thread, live, responses)
}

#[tokio::test]
async fn full_access_allows_harness_permissions_without_asking_and_records_it() {
    for provider in ProviderKind::ALL {
        let fixture = Fixture::new();
        let (thread, live, responses) = full_access_turn(&fixture, provider, PermissionMode::FullAccess).await;
        fixture.orchestrator.handle_driver_event(thread.id, &live, permission_request("p1", "Bash")).await.unwrap();

        assert_eq!(*responses.lock().await, vec![ApprovalDecision::AllowOnce], "{provider}");
        assert!(live.pending.lock().await.is_empty());
        assert!(fixture.store.approvals_pending(Some(thread.id)).unwrap().is_empty());
        assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::Running);
        let events = fixture.store.events_for_thread(thread.id).unwrap();
        assert!(!events.iter().any(|event| matches!(event.payload, EventPayload::ApprovalRequested { .. })));
        let transcript = koko_store::project_transcript(&events);
        assert!(transcript.iter().any(|entry| matches!(
            entry,
            TranscriptEntry::Approval { approval, decision: Some(ApprovalDecision::AllowOnce), auto: true, .. }
                if approval.tool_name == "Bash" && approval.tool_call_id.as_deref() == Some("call-p1")
        )));
    }
}

#[tokio::test]
async fn full_access_still_asks_questions_forms_and_plans() {
    let fixture = Fixture::new();
    let (thread, live, responses) = full_access_turn(&fixture, ProviderKind::ClaudeCode, PermissionMode::FullAccess).await;
    let asks =
        ["AskUserQuestion", "mcp_elicitation", "request_user_input", "opencode_question", "ui_select", "ui_confirm", "ExitPlanMode", SECRET_REQUEST_TOOL, LOGIN_REQUEST_TOOL, PROMPT_REQUEST_TOOL, PERMISSION_REQUEST_TOOL];
    for (index, tool) in asks.iter().enumerate() {
        fixture.orchestrator.handle_driver_event(thread.id, &live, permission_request(&format!("q{index}"), tool)).await.unwrap();
    }
    assert!(responses.lock().await.is_empty(), "no question is answered for the user");
    assert_eq!(live.pending.lock().await.len(), asks.len());
    assert_eq!(fixture.store.approvals_pending(Some(thread.id)).unwrap().len(), asks.len());
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::AwaitingApproval);
    assert!(
        !fixture
            .store
            .events_for_thread(thread.id)
            .unwrap()
            .iter()
            .any(|event| matches!(event.payload, EventPayload::ApprovalAutoAllowed { .. }))
    );
}

#[tokio::test]
async fn stricter_modes_still_ask_for_permissions() {
    for mode in [PermissionMode::Supervised, PermissionMode::AcceptEdits, PermissionMode::Auto] {
        let fixture = Fixture::new();
        let (thread, live, responses) = full_access_turn(&fixture, ProviderKind::Codex, mode).await;
        fixture.orchestrator.handle_driver_event(thread.id, &live, permission_request("p1", "shell")).await.unwrap();
        assert!(responses.lock().await.is_empty(), "{mode:?}");
        assert_eq!(live.pending.lock().await.len(), 1);
        assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::AwaitingApproval);
    }
}

#[tokio::test]
async fn full_access_allows_requests_from_background_work_after_the_turn() {
    let fixture = Fixture::new();
    let (thread, live, responses) = full_access_turn(&fixture, ProviderKind::ClaudeCode, PermissionMode::FullAccess).await;
    let turn_id = live.turn.lock().await.as_ref().unwrap().id;
    fixture.orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Completed)).await.unwrap();
    *live.turn.lock().await = None;
    *live.last_turn_id.lock().await = Some(turn_id);
    fixture.orchestrator.handle_driver_event(thread.id, &live, permission_request("late", "Bash")).await.unwrap();
    assert_eq!(*responses.lock().await, vec![ApprovalDecision::AllowOnce]);
    let events = fixture.store.events_for_thread(thread.id).unwrap();
    assert!(events.iter().any(|event| event.turn_id == Some(turn_id) && matches!(event.payload, EventPayload::ApprovalAutoAllowed { .. })));
}

#[tokio::test]
async fn work_a_plan_turn_left_behind_is_refused_in_full_access_too() {
    let fixture = Fixture::new();
    let (thread, live, responses) = full_access_turn(&fixture, ProviderKind::Muse, PermissionMode::FullAccess).await;
    let turn_id = live.turn.lock().await.take().unwrap().id;
    // Pinned as a send in Plan mode would. The thread itself has left the mode since.
    fixture.store.meta_set(&format!("turn_interaction:{turn_id}"), InteractionMode::Plan.as_str()).unwrap();
    *live.last_turn_id.lock().await = Some(turn_id);
    fixture.orchestrator.handle_driver_event(thread.id, &live, permission_request("late", "Bash")).await.unwrap();
    assert!(matches!(&responses.lock().await[..], [ApprovalDecision::Deny { reason: Some(reason) }] if reason.starts_with("Plan mode")));
}

#[tokio::test]
async fn switching_to_full_access_mid_turn_allows_waiting_and_later_permissions() {
    let fixture = Fixture::new();
    let (thread, live, responses) = full_access_turn(&fixture, ProviderKind::ClaudeCode, PermissionMode::Supervised).await;
    fixture.orchestrator.handle_driver_event(thread.id, &live, permission_request("before", "Bash")).await.unwrap();
    fixture.orchestrator.handle_driver_event(thread.id, &live, permission_request("question", "AskUserQuestion")).await.unwrap();
    assert!(responses.lock().await.is_empty());

    fixture.orchestrator.update_session_fields(set_mode(&thread, PermissionMode::FullAccess)).await.unwrap();
    // The running process keeps its launch mode until the turn ends; Koko
    // allows the waiting command now and the question keeps waiting.
    let state = fixture.orchestrator.thread_target(thread.id).unwrap();
    assert_eq!(state.pending_permission_mode, Some(PermissionMode::FullAccess));
    assert_eq!(*responses.lock().await, vec![ApprovalDecision::AllowOnce]);
    let waiting = fixture.store.approvals_pending(Some(thread.id)).unwrap();
    assert_eq!(waiting.iter().map(|approval| approval.tool_name.as_str()).collect::<Vec<_>>(), vec!["AskUserQuestion"]);

    fixture.orchestrator.handle_driver_event(thread.id, &live, permission_request("after", "Write")).await.unwrap();
    assert_eq!(*responses.lock().await, vec![ApprovalDecision::AllowOnce, ApprovalDecision::AllowOnce]);
    assert_eq!(fixture.store.approvals_pending(Some(thread.id)).unwrap().len(), 1);
}

#[tokio::test]
async fn canceling_pending_full_access_mid_turn_asks_again() {
    let fixture = Fixture::new();
    let (thread, live, responses) = full_access_turn(&fixture, ProviderKind::ClaudeCode, PermissionMode::Supervised).await;

    fixture.orchestrator.update_session_fields(set_mode(&thread, PermissionMode::FullAccess)).await.unwrap();
    assert_eq!(fixture.orchestrator.thread_target(thread.id).unwrap().pending_permission_mode, Some(PermissionMode::FullAccess));

    fixture.orchestrator.update_session_fields(set_mode(&thread, PermissionMode::Supervised)).await.unwrap();
    assert!(fixture.orchestrator.thread_target(thread.id).unwrap().pending_permission_mode.is_none());

    fixture.orchestrator.handle_driver_event(thread.id, &live, permission_request("after-cancel", "Bash")).await.unwrap();
    assert!(responses.lock().await.is_empty());
    assert_eq!(live.pending.lock().await.len(), 1);
}

#[tokio::test]
async fn a_stricter_mode_applied_after_a_stale_full_access_choice_asks_again() {
    let fixture = Fixture::new();
    let (thread, live, responses) = full_access_turn(&fixture, ProviderKind::Codex, PermissionMode::Supervised).await;
    fixture.orchestrator.update_session_fields(set_mode(&thread, PermissionMode::FullAccess)).await.unwrap();
    assert_eq!(fixture.orchestrator.thread_target(thread.id).unwrap().pending_permission_mode, Some(PermissionMode::FullAccess));
    // The turn ends without applying the waiting choice (as a failed turn
    // does); the user then applies Supervised explicitly.
    let mut idle = fixture.store.thread_get(thread.id).unwrap().unwrap();
    idle.status = ThreadStatus::Idle;
    fixture.store.thread_upsert(&idle).unwrap();
    fixture.orchestrator.update_session_fields(set_mode(&thread, PermissionMode::Supervised)).await.unwrap();
    assert_eq!(fixture.orchestrator.thread_target(thread.id).unwrap().pending_permission_mode, None);

    fixture.orchestrator.handle_driver_event(thread.id, &live, permission_request("p1", "shell")).await.unwrap();
    assert!(responses.lock().await.is_empty(), "Supervised asks again");
    assert_eq!(live.pending.lock().await.len(), 1);
}

#[tokio::test]
async fn full_access_for_another_harness_leaves_waiting_requests_alone() {
    let fixture = Fixture::new();
    let (thread, live, responses) = full_access_turn(&fixture, ProviderKind::ClaudeCode, PermissionMode::Supervised).await;
    fixture.orchestrator.handle_driver_event(thread.id, &live, permission_request("before", "Bash")).await.unwrap();
    let mut target = fixture.orchestrator.thread_target(thread.id).unwrap().target;
    target.provider = ProviderInstance::default_for(ProviderKind::Codex);
    fixture
        .orchestrator
        .set_thread_target(methods::ThreadTargetParams { thread_id: thread.id, target, inherit_account: true })
        .await
        .unwrap();
    fixture.orchestrator.update_session_fields(set_mode(&thread, PermissionMode::FullAccess)).await.unwrap();
    assert!(responses.lock().await.is_empty(), "Claude stays in Supervised");
    assert_eq!(live.pending.lock().await.len(), 1);
}

#[tokio::test]
async fn switching_an_idle_session_to_full_access_resumes_it_with_bypass() {
    for provider in [ProviderKind::ClaudeCode, ProviderKind::Omp] {
        let (fixture, configs) = recording_fixture(provider);
        let thread = fixture.thread_with_provider(ThreadStatus::Idle, provider);
        let (live, closes) = fixture.park(&thread, Instant::now()).await;
        if provider == ProviderKind::Omp {
            // Oh My Pi fixes its approval mode when the agent starts.
            fixture.orchestrator.inner.sessions.lock().await.remove(&thread.id);
            let mut live = Arc::try_unwrap(live).ok().unwrap();
            live.session = Box::new(TestSession { closes: closes.clone(), reject_permission: true, ..Default::default() });
            fixture.orchestrator.inner.sessions.lock().await.insert(thread.id, Arc::new(live));
        }
        let updated = fixture.orchestrator.update_session_fields(set_mode(&thread, PermissionMode::FullAccess)).await.unwrap();

        assert_eq!(updated.permission_mode, PermissionMode::FullAccess, "{provider}");
        assert_eq!(closes.load(Ordering::SeqCst), 1, "{provider}: the old process is closed");
        let configs = configs.lock().unwrap();
        assert_eq!(configs.len(), 1, "{provider}: one relaunch");
        assert_eq!(configs[0].permission_mode, PermissionMode::FullAccess);
        assert_eq!(configs[0].resume_session_id.as_deref(), Some("provider-session"), "{provider}: the conversation continues");
        assert!(!configs[0].fork);
    }
}

#[tokio::test]
async fn opencode_switches_to_full_access_without_a_relaunch_and_koko_allows_its_requests() {
    let (fixture, configs) = recording_fixture(ProviderKind::Opencode);
    let thread = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Opencode);
    let (live, _) = fixture.park(&thread, Instant::now()).await;
    fixture.orchestrator.inner.sessions.lock().await.remove(&thread.id);
    let mut live = Arc::try_unwrap(live).ok().unwrap();
    let responses = Arc::new(Mutex::new(Vec::new()));
    live.session = Box::new(TestSession { reject_permission: true, permission_responses: responses.clone(), ..Default::default() });
    let live = Arc::new(live);
    fixture.orchestrator.inner.sessions.lock().await.insert(thread.id, live.clone());

    let updated = fixture.orchestrator.update_session_fields(set_mode(&thread, PermissionMode::FullAccess)).await.unwrap();
    assert_eq!(updated.permission_mode, PermissionMode::FullAccess);
    assert!(configs.lock().unwrap().is_empty(), "a resumed OpenCode session keeps its launch rules, so it is not relaunched");
    // Moving back to a stricter mode still needs a new session.
    assert!(fixture.orchestrator.update_session_fields(set_mode(&thread, PermissionMode::Supervised)).await.is_err());

    fixture.orchestrator.send(thread.id, UserMessage::text("clean up")).await.unwrap();
    live.turn_ready.notified().await;
    fixture.orchestrator.handle_driver_event(thread.id, &live, permission_request("p1", "bash")).await.unwrap();
    assert_eq!(*responses.lock().await, vec![ApprovalDecision::AllowOnce]);
}

/// A project folder outside the main one, in the fixture's data directory.
fn add_root(fixture: &Fixture, alias: &str, access: koko_protocol::RootAccess) -> koko_protocol::ProjectRoot {
    let path = fixture.root.join("elsewhere").join(alias);
    std::fs::create_dir_all(&path).unwrap();
    let project = fixture.store.project_get(fixture.project.id).unwrap().unwrap();
    let mut roots = project.roots.clone();
    let root = koko_protocol::ProjectRoot {
        id: Uuid::new_v4(),
        alias: alias.into(),
        path: path.to_string_lossy().into_owned(),
        is_git: false,
        git_top_level: None,
        access,
        status: koko_protocol::MemberStatus::Ok,
    };
    roots.push(root.clone());
    fixture.store.project_roots_apply(project.id, project.roots_revision, &roots).unwrap().unwrap();
    root
}

/// The first session the driver launched, once it has.
async fn first_launch(configs: &std::sync::Mutex<Vec<koko_drivers::SessionConfig>>) -> koko_drivers::SessionConfig {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if let Some(config) = configs.lock().unwrap().first().cloned() {
                return config;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the session launches")
}

fn create_params(fixture: &Fixture, provider: ProviderKind, mode: PermissionMode) -> methods::ThreadsCreateParams {
    let mut params: methods::ThreadsCreateParams =
        serde_json::from_value(json!({ "project_id": fixture.project.id, "provider": ProviderInstance::default_for(provider) })).unwrap();
    params.permission_mode = Some(mode);
    params.use_worktree = Some(false);
    params
}

#[tokio::test]
async fn a_thread_launches_with_its_folders_and_read_only_ones_stay_read_only() {
    use koko_protocol::RootAccess;
    let (fixture, configs) = recording_fixture(ProviderKind::ClaudeCode);
    let api = add_root(&fixture, "api", RootAccess::ReadWrite);
    let specs = add_root(&fixture, "specs", RootAccess::ReadOnly);

    let thread = fixture
        .orchestrator
        .create_thread(create_params(&fixture, ProviderKind::ClaudeCode, PermissionMode::Supervised))
        .await
        .unwrap();
    let given: Vec<_> = thread.roots.iter().map(|root| (root.root_id, root.access)).collect();
    assert_eq!(given, [(api.id, RootAccess::ReadWrite), (specs.id, RootAccess::ReadOnly)]);

    fixture.orchestrator.send(thread.id, UserMessage::text("look around")).await.unwrap();
    let dirs = first_launch(&configs).await.additional_dirs;
    assert_eq!(
        dirs,
        [
            koko_drivers::AdditionalDir { path: api.path.clone().into(), writable: true },
            koko_drivers::AdditionalDir { path: specs.path.clone().into(), writable: false },
        ]
    );

    // Full access can't keep `specs` read-only, so the switch is refused and the mode stays.
    let refused = fixture.orchestrator.update_session_fields(set_mode(&thread, PermissionMode::FullAccess)).await.unwrap_err();
    assert!(refused.to_string().contains("can’t keep specs read-only"), "{refused}");
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().permission_mode, PermissionMode::Supervised);

    // Choosing only the main folder, or narrowing, is always allowed; widening never is.
    let mut main_only = create_params(&fixture, ProviderKind::ClaudeCode, PermissionMode::FullAccess);
    main_only.roots = Some(Vec::new());
    assert!(fixture.orchestrator.create_thread(main_only).await.unwrap().roots.is_empty());
    let mut widen = create_params(&fixture, ProviderKind::ClaudeCode, PermissionMode::Supervised);
    widen.roots = Some(vec![methods::ThreadRootChoice { root_id: specs.id, access: Some(RootAccess::ReadWrite) }]);
    assert_eq!(fixture.orchestrator.create_thread(widen).await.unwrap().roots[0].access, RootAccess::ReadOnly);
}

#[tokio::test]
async fn a_folder_the_project_drops_is_gone_from_the_next_launch() {
    use koko_protocol::RootAccess;
    let (fixture, configs) = recording_fixture(ProviderKind::Codex);
    add_root(&fixture, "api", RootAccess::ReadWrite);
    let thread =
        fixture.orchestrator.create_thread(create_params(&fixture, ProviderKind::Codex, PermissionMode::Supervised)).await.unwrap();
    assert_eq!(thread.roots.len(), 1);

    let project = fixture.store.project_get(fixture.project.id).unwrap().unwrap();
    fixture.store.project_roots_apply(project.id, project.roots_revision, &[]).unwrap().unwrap();
    fixture.orchestrator.send(thread.id, UserMessage::text("go on")).await.unwrap();
    assert!(first_launch(&configs).await.additional_dirs.is_empty(), "a removed folder is never handed to the agent");
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().roots.len(), 1, "the thread's record is history");
}

#[tokio::test]
async fn full_access_still_asks_before_a_catastrophic_recursive_delete_and_names_the_target() {
    let fixture = Fixture::new();
    let (thread, live, responses) = full_access_turn(&fixture, ProviderKind::ClaudeCode, PermissionMode::FullAccess).await;
    let request = |id: &str, command: &str| DriverEvent::PermissionRequest {
        request_id: id.into(),
        tool_call_id: Some(format!("call-{id}")),
        tool_name: "Bash".into(),
        input: json!({ "command": command }),
        summary: format!("Bash: {command}"),
        suggestions: vec![],
    };
    // Claude Code's hook reported the call, with the target resolved from the shell's own folder.
    let notice = DriverEvent::Notice {
        level: NoticeLevel::Warning,
        text: "Asking before this command runs: it recursively deletes /srv/data.".into(),
        data: Some(json!({ koko_drivers::catastrophic::NOTICE_KEY: { "tool_call_id": "call-held", "target": "/srv/data" } })),
    };
    fixture.orchestrator.handle_driver_event(thread.id, &live, notice).await.unwrap();
    fixture.orchestrator.handle_driver_event(thread.id, &live, request("held", "rm -rf *")).await.unwrap();
    // A harness without the hook: the command alone, resolved from the thread's folder.
    fixture.orchestrator.handle_driver_event(thread.id, &live, request("parent", "cd .. && rm -rf *")).await.unwrap();
    // An ordinary delete inside the workspace is still allowed without asking.
    fixture.orchestrator.handle_driver_event(thread.id, &live, request("build", "rm -rf ./target")).await.unwrap();

    assert_eq!(*responses.lock().await, vec![ApprovalDecision::AllowOnce], "only the ordinary delete is answered for the person");
    let pending = fixture.store.approvals_pending(Some(thread.id)).unwrap();
    assert_eq!(pending.len(), 2, "{pending:?}");
    let parent = std::path::Path::new(&thread.cwd).parent().unwrap().to_string_lossy().replace('\\', "/");
    let summaries: Vec<_> = pending.iter().map(|approval| approval.summary.replace('\\', "/")).collect();
    assert!(summaries.iter().any(|summary| summary.contains("recursively deletes /srv/data")), "{summaries:?}");
    assert!(summaries.iter().any(|summary| summary.contains(&format!("recursively deletes {parent}"))), "{summaries:?}");
    assert!(summaries.iter().all(|summary| summary.contains("even in Full access")), "{summaries:?}");
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::AwaitingApproval);
}

fn delete_request(id: &str, command: &str) -> DriverEvent {
    DriverEvent::PermissionRequest {
        request_id: id.into(),
        tool_call_id: Some(format!("call-{id}")),
        tool_name: "Bash".into(),
        input: json!({ "command": command }),
        summary: format!("Bash: {command}"),
        suggestions: vec![json!({ "type": "addRules", "behavior": "allow", "destination": "session" })],
    }
}

#[tokio::test]
async fn a_catastrophic_delete_card_approves_once_and_only_on_this_computer() {
    let fixture = Fixture::new();
    let (thread, live, responses) = full_access_turn(&fixture, ProviderKind::ClaudeCode, PermissionMode::FullAccess).await;
    fixture.orchestrator.handle_driver_event(thread.id, &live, delete_request("home", "rm -rf ~")).await.unwrap();
    let card = fixture.store.approvals_pending(Some(thread.id)).unwrap().pop().expect("the delete asks");
    assert_eq!(card.input["koko_local_confirm"], json!(true), "marked for local confirmation");
    assert_eq!(card.input["koko_plan_read_once"], json!(true), "approves once");
    assert!(card.suggestions.is_empty(), "no remembered grant is offered");

    // A paired phone or another machine may not approve it, whatever it sends.
    for decision in [ApprovalDecision::AllowOnce, ApprovalDecision::AllowAlways, ApprovalDecision::Submit { response: json!({}) }] {
        let error = fixture.orchestrator.respond_approval_from(card.id, decision, false).await.unwrap_err().to_string();
        assert!(error.contains("only be approved on the computer it runs on"), "{error}");
    }
    assert!(responses.lock().await.is_empty(), "nothing reached the harness");
    assert!(!fixture.store.approval_get(card.id).unwrap().unwrap().1, "the card still waits");

    // This computer's desktop approves it, once, even when it asks to remember.
    let outcome = fixture.orchestrator.respond_approval_from(card.id, ApprovalDecision::AllowAlways, true).await.unwrap();
    assert_eq!(outcome, ApprovalOutcome::Settled);
    assert_eq!(*responses.lock().await, vec![ApprovalDecision::AllowOnce]);

    // Nothing was remembered: the next catastrophic delete asks again.
    fixture.orchestrator.handle_driver_event(thread.id, &live, delete_request("home-again", "rm -rf ~")).await.unwrap();
    assert_eq!(*responses.lock().await, vec![ApprovalDecision::AllowOnce], "the next delete is not answered for the person");
    let waiting = fixture.store.approvals_pending(Some(thread.id)).unwrap();
    assert_eq!(waiting.len(), 1);
    assert_eq!(waiting[0].input["koko_local_confirm"], json!(true));
}

#[tokio::test]
async fn a_catastrophic_delete_card_can_be_declined_from_anywhere() {
    let fixture = Fixture::new();
    let (thread, live, responses) = full_access_turn(&fixture, ProviderKind::ClaudeCode, PermissionMode::FullAccess).await;
    fixture.orchestrator.handle_driver_event(thread.id, &live, delete_request("root", "rm -rf /")).await.unwrap();
    let card = fixture.store.approvals_pending(Some(thread.id)).unwrap().pop().expect("the delete asks");
    let decline = ApprovalDecision::Deny { reason: None };
    assert_eq!(fixture.orchestrator.respond_approval_from(card.id, decline.clone(), false).await.unwrap(), ApprovalOutcome::Settled);
    assert_eq!(*responses.lock().await, vec![decline]);
}

#[tokio::test]
async fn switching_to_full_access_leaves_a_waiting_catastrophic_delete_to_the_person() {
    let fixture = Fixture::new();
    let (thread, live, responses) = full_access_turn(&fixture, ProviderKind::ClaudeCode, PermissionMode::Supervised).await;
    fixture.orchestrator.handle_driver_event(thread.id, &live, delete_request("wipe", "rm -rf ~")).await.unwrap();
    fixture.orchestrator.handle_driver_event(thread.id, &live, permission_request("build", "Bash")).await.unwrap();
    fixture.orchestrator.update_session_fields(set_mode(&thread, PermissionMode::FullAccess)).await.unwrap();
    assert_eq!(*responses.lock().await, vec![ApprovalDecision::AllowOnce], "only the ordinary command is allowed");
    let waiting = fixture.store.approvals_pending(Some(thread.id)).unwrap();
    assert_eq!(waiting.len(), 1);
    assert_eq!(waiting[0].input["koko_local_confirm"], json!(true));
}

#[tokio::test]
async fn an_acp_wrapped_catastrophic_delete_is_marked_and_refused_remotely() {
    let fixture = Fixture::new();
    let (thread, live, responses) = full_access_turn(&fixture, ProviderKind::Cursor, PermissionMode::FullAccess).await;
    // The ACP card shape: the command sits under `raw`, not at the top level.
    let request = DriverEvent::PermissionRequest {
        request_id: "acp-home".into(),
        tool_call_id: Some("call-acp-home".into()),
        tool_name: "execute".into(),
        input: json!({
            "title": "Run rm -rf ~",
            "raw": { "command": "rm -rf ~" },
            "locations": [],
            "options": [
                { "id": "once", "name": "Allow once", "kind": "AllowOnce" },
                { "id": "always", "name": "Allow always", "kind": "AllowAlways" },
            ],
        }),
        summary: "run: rm -rf ~".into(),
        suggestions: vec![],
    };
    fixture.orchestrator.handle_driver_event(thread.id, &live, request).await.unwrap();
    assert!(responses.lock().await.is_empty(), "Full access does not answer it");
    let card = fixture.store.approvals_pending(Some(thread.id)).unwrap().pop().expect("the delete asks");
    assert_eq!(card.input["koko_local_confirm"], json!(true), "marked for local confirmation");
    assert_eq!(card.input["koko_plan_read_once"], json!(true), "approves once");
    let kinds: Vec<_> = card.input["options"].as_array().unwrap().iter().map(|option| option["kind"].as_str().unwrap()).collect();
    assert_eq!(kinds, ["AllowOnce"], "no remembered grant is offered");

    let error = fixture.orchestrator.respond_approval_from(card.id, ApprovalDecision::AllowOnce, false).await.unwrap_err().to_string();
    assert!(error.contains("only be approved on the computer it runs on"), "{error}");
    assert!(responses.lock().await.is_empty(), "nothing reached the harness");
    assert!(!fixture.store.approval_get(card.id).unwrap().unwrap().1, "the card still waits");
}

#[tokio::test]
async fn a_noted_catastrophic_delete_with_a_non_object_input_is_marked_and_left_waiting() {
    let fixture = Fixture::new();
    let (thread, live, responses) = full_access_turn(&fixture, ProviderKind::ClaudeCode, PermissionMode::Supervised).await;
    // The harness hook noted the held call; its permission request carries a bare string input.
    let notice = DriverEvent::Notice {
        level: NoticeLevel::Warning,
        text: "Asking before this command runs: it recursively deletes /srv/data.".into(),
        data: Some(json!({ koko_drivers::catastrophic::NOTICE_KEY: { "tool_call_id": "call-noted", "target": "/srv/data" } })),
    };
    fixture.orchestrator.handle_driver_event(thread.id, &live, notice).await.unwrap();
    let request = DriverEvent::PermissionRequest {
        request_id: "noted".into(),
        tool_call_id: Some("call-noted".into()),
        tool_name: "Bash".into(),
        input: json!("rm -rf *"),
        summary: "Bash: rm -rf *".into(),
        suggestions: vec![],
    };
    fixture.orchestrator.handle_driver_event(thread.id, &live, request).await.unwrap();
    let card = fixture.store.approvals_pending(Some(thread.id)).unwrap().pop().expect("the delete asks");
    assert_eq!(card.input["koko_local_confirm"], json!(true), "marked for local confirmation");
    assert_eq!(card.input["koko_plan_read_once"], json!(true), "approves once");
    assert_eq!(card.input["input"], json!("rm -rf *"), "the original input is kept, wrapped");

    // A paired phone may not approve it.
    let error = fixture.orchestrator.respond_approval_from(card.id, ApprovalDecision::AllowOnce, false).await.unwrap_err().to_string();
    assert!(error.contains("only be approved on the computer it runs on"), "{error}");

    // Switching to Full access leaves it waiting for the person.
    fixture.orchestrator.update_session_fields(set_mode(&thread, PermissionMode::FullAccess)).await.unwrap();
    assert!(responses.lock().await.is_empty(), "Full access does not answer it");
    let waiting = fixture.store.approvals_pending(Some(thread.id)).unwrap();
    assert_eq!(waiting.len(), 1);
    assert_eq!(waiting[0].input["koko_local_confirm"], json!(true));
}

#[tokio::test]
async fn an_ambiguous_recursive_delete_is_refused_in_every_mode() {
    // A cross-platform drive spelling and a bare wildcard in an unknown folder: neither is
    // resolved onto a guessed target and held, and no mode answers or cards it. The refusal
    // is recorded with the reason the agent reads.
    for mode in [PermissionMode::FullAccess, PermissionMode::Supervised] {
        let fixture = Fixture::new();
        let (thread, live, responses) = full_access_turn(&fixture, ProviderKind::ClaudeCode, mode).await;
        fixture.orchestrator.handle_driver_event(thread.id, &live, delete_request("mnt", "rm -rf /mnt/c/")).await.unwrap();
        fixture
            .orchestrator
            .handle_driver_event(thread.id, &live, delete_request("wild", "cd \"$TARGET\" && rm -rf *"))
            .await
            .unwrap();
        let responses = responses.lock().await.clone();
        assert_eq!(responses.len(), 2, "{mode:?}: both are refused, none waits");
        for response in &responses {
            let ApprovalDecision::Deny { reason: Some(reason) } = response else { panic!("{mode:?}: {response:?}") };
            assert!(reason.contains("refused") && reason.contains("explicit native path"), "{mode:?}: {reason}");
        }
        assert!(fixture.store.approvals_pending(Some(thread.id)).unwrap().is_empty(), "{mode:?}: no card waits");
        assert!(live.pending.lock().await.is_empty(), "{mode:?}");
    }
}
