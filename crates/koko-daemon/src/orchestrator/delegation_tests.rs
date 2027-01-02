// Orchestrator V2 delegation tests. Included into `orchestrator::tests` so they
// can use its fixture, live-session helpers and scripted sessions.

/// One agent process the scripted driver started.
#[derive(Clone)]
struct ScriptedChild {
    tx: tokio::sync::mpsc::Sender<DriverEvent>,
    messages: Arc<Mutex<Vec<UserMessage>>>,
    interrupts: Arc<AtomicUsize>,
    closes: Arc<AtomicUsize>,
    cwd: PathBuf,
    /// How the daemon started it: what it resumes, whether it forks, where it cuts.
    config: koko_drivers::SessionConfig,
}

impl ScriptedChild {
    /// Everything this agent was sent, as one searchable string.
    async fn transcript(&self) -> String {
        serde_json::to_string(&*self.messages.lock().await).unwrap()
    }

    async fn finish(&self, text: &str) {
        self.tx
            .send(DriverEvent::MessageCompleted {
                message_id: Uuid::now_v7().to_string(),
                origin: EventOrigin::Root,
                text: text.into(),
                thinking: None,
            })
            .await
            .unwrap();
        self.tx.send(completed_response(StopReason::Completed)).await.unwrap();
    }
}

struct ScriptedSession {
    tx: tokio::sync::mpsc::Sender<DriverEvent>,
    messages: Arc<Mutex<Vec<UserMessage>>>,
    interrupts: Arc<AtomicUsize>,
    closes: Arc<AtomicUsize>,
}

#[async_trait::async_trait]
impl AgentSession for ScriptedSession {
    async fn send_message(&self, _message_id: &str, message: &UserMessage) -> koko_drivers::Result<()> {
        self.messages.lock().await.push(message.clone());
        Ok(())
    }

    async fn compact(&self) -> koko_drivers::Result<()> {
        self.messages.lock().await.push(UserMessage::text("/compact"));
        Ok(())
    }

    async fn steer(&self, _message_id: &str, message: &UserMessage) -> koko_drivers::Result<()> {
        self.messages.lock().await.push(message.clone());
        Ok(())
    }

    async fn interrupt(&self) -> koko_drivers::Result<()> {
        self.interrupts.fetch_add(1, Ordering::SeqCst);
        let _ = self.tx.send(completed_response(StopReason::Interrupted)).await;
        Ok(())
    }

    async fn set_permission_mode(&self, _mode: PermissionMode) -> koko_drivers::Result<()> {
        Ok(())
    }

    async fn set_model(&self, _model: &str) -> koko_drivers::Result<()> {
        Ok(())
    }

    async fn set_effort(&self, _effort: &str) -> koko_drivers::Result<()> {
        Ok(())
    }

    async fn respond_permission(&self, _request_id: &str, _decision: &ApprovalDecision) -> koko_drivers::Result<()> {
        Ok(())
    }

    async fn close(&self) -> koko_drivers::Result<()> {
        self.closes.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
}

/// A driver whose agents the test controls event by event.
struct ScriptedDriver {
    kind: ProviderKind,
    spawned: Arc<std::sync::Mutex<Vec<ScriptedChild>>>,
}

#[async_trait::async_trait]
impl koko_drivers::AgentDriver for ScriptedDriver {
    fn kind(&self) -> ProviderKind {
        self.kind
    }

    async fn probe(&self, _binary: Option<&PathBuf>) -> ProviderStatus {
        ProviderStatus {
            kind: self.kind,
            display_name: "Scripted".into(),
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
        let (tx, events) = tokio::sync::mpsc::channel(64);
        let child = ScriptedChild {
            tx: tx.clone(),
            messages: Arc::new(Mutex::new(Vec::new())),
            interrupts: Arc::new(AtomicUsize::new(0)),
            closes: Arc::new(AtomicUsize::new(0)),
            cwd: config.cwd.clone(),
            config: config.clone(),
        };
        let session =
            ScriptedSession { tx, messages: child.messages.clone(), interrupts: child.interrupts.clone(), closes: child.closes.clone() };
        self.spawned.lock().unwrap().push(child);
        Ok(koko_drivers::SpawnedSession { session: Box::new(session), events })
    }
}

struct Delegating {
    fixture: Fixture,
    spawned: Arc<std::sync::Mutex<Vec<ScriptedChild>>>,
    parent: Thread,
    live: Arc<LiveSession>,
    parent_messages: Arc<Mutex<Vec<UserMessage>>>,
}

impl Delegating {
    async fn new() -> Self {
        Self::with_mode(PermissionMode::Supervised).await
    }

    async fn with_mode(mode: PermissionMode) -> Self {
        Self::build(mode, None).await
    }

    /// A parent whose stored target is a model alias (`opus`) that its provider
    /// then reports by its canonical id (`claude-opus-5-5`), as Claude Code does.
    async fn with_aliased_model() -> Self {
        let target = |provider| SessionTarget { provider, model: Some("opus".into()), effort: Some("high".into()) };
        let t = Self::build(PermissionMode::Supervised, Some(Box::new(target))).await;
        t.fixture
            .orchestrator
            .process_driver_event(
                t.parent.id,
                &t.live,
                DriverEvent::SessionBound { session_id: "provider-session".into(), model: Some("claude-opus-5-5".into()) },
                false,
            )
            .await
            .unwrap();
        let parent = t.fixture.store.thread_get(t.parent.id).unwrap().unwrap();
        assert_eq!((parent.model.as_deref(), parent.status), (Some("claude-opus-5-5"), ThreadStatus::Running));
        // The first send consumed the stored alias pick (#496); the target now
        // reads as the canonical model the thread runs, and is not pending.
        let state = t.fixture.orchestrator.thread_target(t.parent.id).unwrap();
        assert_eq!(state.target.model.as_deref(), Some("claude-opus-5-5"));
        assert!(!state.pending_next_turn);
        t
    }

    async fn build(mode: PermissionMode, target: Option<Box<dyn Fn(ProviderInstance) -> SessionTarget>>) -> Self {
        let spawned = Arc::new(std::sync::Mutex::new(Vec::new()));
        let mut drivers = DriverRegistry::default();
        drivers.register(Arc::new(ScriptedDriver { kind: ProviderKind::ClaudeCode, spawned: spawned.clone() }));
        drivers.register(Arc::new(ScriptedDriver { kind: ProviderKind::Codex, spawned: spawned.clone() }));
        let fixture = Fixture::with_drivers(drivers);
        std::fs::create_dir_all(&fixture.root).unwrap();
        fixture.orchestrator.set_delegation_debounce(Duration::from_millis(60));
        let mut parent = fixture.thread(ThreadStatus::Idle);
        parent.title = "Parent thread".into();
        parent.permission_mode = mode;
        fixture.store.thread_upsert(&parent).unwrap();
        if let Some(target) = target {
            let target = serde_json::to_string(&target(parent.provider.clone())).unwrap();
            fixture.store.meta_set(&format!("target:{}", parent.id), &target).unwrap();
        }
        let (live, _, parent_messages) = fixture.park_recording(&parent, Instant::now()).await;
        fixture.orchestrator.send(parent.id, UserMessage::text("coordinate the work")).await.unwrap();
        live.turn_ready.notified().await;
        Self { fixture, spawned, parent, live, parent_messages }
    }

    async fn tool(&self, name: &str, args: serde_json::Value) -> anyhow::Result<serde_json::Value> {
        self.fixture.tool(&self.parent, &self.live, &Uuid::now_v7().to_string(), name, args).await
    }

    async fn delegate(&self, args: serde_json::Value) -> serde_json::Value {
        self.tool("koko_agent_delegate", args).await.unwrap()
    }

    /// The scripted agent whose brief mentions `needle`, once it has been sent its task.
    async fn agent(&self, needle: &str) -> ScriptedChild {
        eventually(|| async {
            let candidates: Vec<ScriptedChild> = self.spawned.lock().unwrap().clone();
            for candidate in candidates {
                if candidate.transcript().await.contains(needle) {
                    return Some(candidate);
                }
            }
            None
        })
        .await
    }

    /// The `attempt`-th scripted agent (0-based) whose brief mentions
    /// `needle`: a rebuilt process is a new agent sent the same brief.
    async fn agent_attempt(&self, needle: &str, attempt: usize) -> ScriptedChild {
        eventually(|| async {
            let candidates: Vec<ScriptedChild> = self.spawned.lock().unwrap().clone();
            let mut matching = Vec::new();
            for candidate in candidates {
                if candidate.transcript().await.contains(needle) {
                    matching.push(candidate);
                }
            }
            matching.into_iter().nth(attempt)
        })
        .await
    }

    fn delegation(&self, task_id: &serde_json::Value) -> Thread {
        let task_id = Uuid::parse_str(task_id.as_str().unwrap()).unwrap();
        self.fixture.store.delegation_find_by_task(task_id).unwrap().unwrap()
    }

    fn queued_results(&self) -> Vec<Vec<AgentResultItem>> {
        self.fixture
            .store
            .queue_list(Some(self.parent.id))
            .unwrap()
            .into_iter()
            .filter_map(|queued| match queued.message.parts.as_slice() {
                [ContentPart::AgentResults { items }] => Some(items.clone()),
                _ => None,
            })
            .collect()
    }

    /// End the parent's turn so results queue instead of steering.
    async fn end_parent_turn(&self) {
        self.fixture
            .orchestrator
            .process_driver_event(self.parent.id, &self.live, completed_response(StopReason::Completed), false)
            .await
            .unwrap();
        assert_eq!(self.fixture.store.thread_get(self.parent.id).unwrap().unwrap().status, ThreadStatus::Idle);
    }

    async fn child_session(&self, thread: &Thread) -> Arc<LiveSession> {
        eventually(|| async { self.fixture.orchestrator.inner.sessions.lock().await.get(&thread.id).cloned() }).await
    }
}

#[track_caller]
fn eventually<T, F, Fut>(mut check: F) -> impl std::future::Future<Output = T>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Option<T>>,
{
    // Name the waiting call site: a bare timeout here says nothing about which
    // condition never landed, and these tests have many waits in a row.
    let caller = std::panic::Location::caller();
    async move {
        // Generous: a loaded CI runner takes several seconds per step (8 s flaked on macOS runners).
        tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                if let Some(value) = check().await {
                    return value;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("condition was not met in time (wait started at {caller})"))
    }
}

fn run_git(dir: &std::path::Path, args: &[&str]) -> String {
    let output = std::process::Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(["-c", "user.name=t", "-c", "user.email=t@t"])
        .args(args)
        .output()
        .unwrap();
    assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
    String::from_utf8_lossy(&output.stdout).trim().to_owned()
}

fn init_project_repo(dir: &std::path::Path) {
    std::fs::create_dir_all(dir).unwrap();
    run_git(dir, &["init", "-q"]);
    run_git(dir, &["config", "core.autocrlf", "false"]);
    std::fs::write(dir.join("tracked.txt"), "one\n").unwrap();
    run_git(dir, &["add", "."]);
    run_git(dir, &["commit", "-q", "-m", "init"]);
}

#[test]
fn child_permission_is_never_broader_than_the_parents() {
    use super::delegation::resolve_child_permission as resolve;
    use PermissionMode::*;
    use ProviderKind::{ClaudeCode, Codex};
    assert_eq!(resolve(AcceptEdits, ClaudeCode, ClaudeCode, None).unwrap(), AcceptEdits, "inherits on the same harness");
    assert_eq!(resolve(AcceptEdits, ClaudeCode, Codex, None).unwrap(), Supervised, "another harness drops to supervised");
    assert_eq!(resolve(FullAccess, ClaudeCode, Codex, None).unwrap(), FullAccess, "a full-access parent may hand it on");
    assert_eq!(resolve(AcceptEdits, ClaudeCode, Codex, Some(Supervised)).unwrap(), Supervised);
    assert_eq!(resolve(FullAccess, ClaudeCode, ClaudeCode, Some(AcceptEdits)).unwrap(), AcceptEdits);
    assert!(resolve(Supervised, ClaudeCode, ClaudeCode, Some(FullAccess)).is_err());
    assert!(resolve(AcceptEdits, ClaudeCode, Codex, Some(AcceptEdits)).is_err(), "no equivalent mapping across harnesses");
    assert!(resolve(AcceptEdits, ClaudeCode, ClaudeCode, Some(Auto)).is_err());
    // Muse has no supervised mode, so neither refusal may point at it.
    for requested in [None, Some(Supervised), Some(AcceptEdits)] {
        let refusal = resolve(AcceptEdits, ClaudeCode, ProviderKind::Muse, requested).unwrap_err().to_string();
        assert!(refusal.contains("from a thread in Full access"), "{refusal}");
    }
    assert_eq!(resolve(AcceptEdits, ProviderKind::Muse, ProviderKind::Muse, None).unwrap(), AcceptEdits);
    assert_eq!(resolve(FullAccess, ClaudeCode, ProviderKind::Muse, Some(AcceptEdits)).unwrap(), AcceptEdits);
}

#[test]
fn uniform_cross_driver_delegation_and_forwarding_matrix() {
    use super::accounts::validate_driver_permission;
    use super::delegation::resolve_child_permission as resolve;
    use crate::network::forward::{Decision, ToolClass, decide, effective_mode};
    use koko_drivers::registry::DriverRegistry;

    let rank = |mode: PermissionMode| match mode {
        PermissionMode::Supervised => 0u8,
        PermissionMode::AcceptEdits => 1,
        PermissionMode::Auto => 2,
        PermissionMode::FullAccess => 3,
    };
    let drivers = DriverRegistry::with_defaults();

    // Every (parent_kind, child_kind, parent_mode, requested_mode) combination:
    // 1. Delegation never widens permissions above parent_mode.
    // 2. Non-FullAccess cross-provider defaults narrow strictly to Supervised.
    // 3. Combining resolved child mode with validate_driver_permission never silently escalates to FullAccess.
    for parent_kind in ProviderKind::ALL.into_iter().chain([ProviderKind::Acp]) {
        for child_kind in ProviderKind::ALL.into_iter().chain([ProviderKind::Acp]) {
            for parent_mode in PermissionMode::ALL {
                let Ok(default_resolved) = resolve(parent_mode, parent_kind, child_kind, None) else {
                    // Muse has no supervised mode to narrow to, so nothing it could be asked for is allowed either.
                    assert!(child_kind == ProviderKind::Muse && parent_mode != PermissionMode::FullAccess);
                    assert!(PermissionMode::ALL.into_iter().all(|mode| resolve(parent_mode, parent_kind, child_kind, Some(mode)).is_err()));
                    continue;
                };
                assert!(
                    rank(default_resolved) <= rank(parent_mode),
                    "default delegation escalated {parent_kind:?}({parent_mode:?}) -> {child_kind:?}({default_resolved:?})"
                );
                if parent_kind != child_kind && parent_mode != PermissionMode::FullAccess {
                    assert_eq!(default_resolved, PermissionMode::Supervised);
                }
                if parent_mode != PermissionMode::FullAccess {
                    assert_ne!(
                        default_resolved,
                        PermissionMode::FullAccess,
                        "non-FullAccess parent must never yield FullAccess child"
                    );
                }
                // Unsupported child harness modes must fail closed, never upgrade.
                let validated = validate_driver_permission(&drivers, child_kind, None, default_resolved);
                if (child_kind == ProviderKind::Cursor && !matches!(default_resolved, PermissionMode::Auto | PermissionMode::FullAccess))
                    || (matches!(child_kind, ProviderKind::Pi | ProviderKind::Omp) && default_resolved == PermissionMode::Auto)
                {
                    assert!(validated.is_err(), "{child_kind:?} should refuse {default_resolved:?}");
                } else {
                    assert!(validated.is_ok(), "{child_kind:?} should accept {default_resolved:?}: {validated:?}");
                }
                // Print-only/unprobed Antigravity (empty DriverRegistry) also refuses non-FullAccess without escalation.
                if child_kind == ProviderKind::Antigravity && default_resolved != PermissionMode::FullAccess {
                    assert!(validate_driver_permission(&DriverRegistry::default(), child_kind, None, default_resolved).is_err());
                }

                for requested in PermissionMode::ALL {
                    let result = resolve(parent_mode, parent_kind, child_kind, Some(requested));
                    if let Ok(resolved) = result {
                        assert_eq!(resolved, requested);
                        assert!(
                            rank(resolved) <= rank(parent_mode),
                            "explicit delegation escalated {parent_kind:?}({parent_mode:?}) -> {child_kind:?}({resolved:?})"
                        );
                    }
                }
            }
        }
    }

    // Remote tool forwarding policy stays fenced outside the model across high-impact classes.
    for class in [ToolClass::Operate, ToolClass::NoteWrite, ToolClass::TerminalRun, ToolClass::Computer, ToolClass::Delegation] {
        assert_eq!(decide(PermissionMode::Supervised, class), Decision::Ask, "{class:?} must ask under Supervised");
    }
    assert_eq!(decide(PermissionMode::Auto, ToolClass::TerminalRun), Decision::Ask);
    assert_eq!(decide(PermissionMode::FullAccess, ToolClass::Computer), Decision::Ask);
    assert_eq!(effective_mode(PermissionMode::FullAccess, ToolClass::Computer), PermissionMode::Supervised);
}

#[tokio::test]
async fn update_thread_fields_refuses_unsupported_driver_modes() {
    let fixture = Fixture::new();
    let mode_update = |thread: &Thread, mode: PermissionMode| methods::ThreadsUpdateParams {
        thread_id: thread.id,
        title: None,
        pinned: None,
        permission_mode: Some(mode),
        model: None,
        effort: None,
        keep_out_of_older: None,
        diff_layout: None,
        tags: None,
        snoozed_until: None,
        snooze_indefinitely: None,
        snooze_client_now: None,
        move_out_of_older: false,
        settle: false,
        interaction_mode: None,
        promote_side_chat: false,
    };

    // Cursor SDK refuses Supervised and AcceptEdits through direct update_thread_fields calls.
    let mut sdk_cursor = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Cursor);
    sdk_cursor.permission_mode = PermissionMode::Auto;
    sdk_cursor.provider_session_id = Some("cursor-sdk:session-1".into());
    fixture.store.thread_upsert(&sdk_cursor).unwrap();
    for mode in [PermissionMode::Supervised, PermissionMode::AcceptEdits] {
        assert!(fixture.orchestrator.update_thread_fields(mode_update(&sdk_cursor, mode)).is_err(), "Cursor SDK should refuse {mode:?}");
    }

    // Legacy Cursor ACP refuses AcceptEdits through update_thread_fields while allowing Supervised.
    let mut legacy_cursor = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Cursor);
    legacy_cursor.permission_mode = PermissionMode::Supervised;
    legacy_cursor.provider_session_id = Some("legacy-acp-1".into());
    fixture.store.thread_upsert(&legacy_cursor).unwrap();
    assert!(fixture.orchestrator.update_thread_fields(mode_update(&legacy_cursor, PermissionMode::AcceptEdits)).is_err());
    assert!(fixture.orchestrator.update_thread_fields(mode_update(&legacy_cursor, PermissionMode::Supervised)).is_ok());

    // Pi and Oh My Pi refuse Auto through direct update_thread_fields calls.
    for kind in [ProviderKind::Pi, ProviderKind::Omp] {
        let mut thread = fixture.thread_with_provider(ThreadStatus::Idle, kind);
        thread.permission_mode = PermissionMode::Supervised;
        fixture.store.thread_upsert(&thread).unwrap();
        assert!(fixture.orchestrator.update_thread_fields(mode_update(&thread, PermissionMode::Auto)).is_err(), "{kind:?} should refuse Auto");
    }
}

#[tokio::test]
async fn delegate_shared_creates_a_one_shot_child_with_only_the_brief() {
    let t = Delegating::new().await;
    let result = t
        .delegate(json!({"task": "Audit the parser for panics.\nList each one.", "role": "research", "owns": ["src/parser/**"], "title": "Parser audit"}))
        .await;
    assert_eq!(result["status"], "running");
    assert_eq!(result["workspace"], "shared");
    assert_eq!(result["title"], "Parser audit");
    assert!(result.get("branch").is_none());
    assert!(result["operation_id"].as_str().is_some());

    let child = t.delegation(&result["task_id"]);
    assert_eq!(child.id.to_string(), result["thread_id"].as_str().unwrap());
    assert_eq!(child.parent_thread_id, Some(t.parent.id));
    assert_eq!(child.cwd, t.parent.cwd, "a shared child works in the parent's checkout");
    assert!(child.worktree.is_none());
    assert_eq!(child.permission_mode, t.parent.permission_mode);
    assert_eq!(child.provider.kind, t.parent.provider.kind);
    let info = child.delegation.clone().unwrap();
    assert_eq!((info.depth, info.role, info.workspace), (1, DelegationRole::Research, DelegationWorkspace::Shared));
    assert_eq!(info.owns, vec!["src/parser/**".to_string()]);
    assert_eq!(info.status, DelegationStatus::Running);
    assert!(info.base_commit.is_none() && info.worktree_state.is_none());

    // Hidden by default like subagents, but listed under its parent.
    assert_eq!(t.fixture.store.delegation_children(t.parent.id).unwrap().len(), 1);
    assert_eq!(t.fixture.store.delegation_active_count(t.parent.id).unwrap(), 1);

    // The child's first turn carries one task message from the parent, and nothing else of the parent's conversation.
    let agent = t.agent("Audit the parser").await;
    let sent = agent.transcript().await;
    for expected in [
        "You are a delegated research agent working for thread \\\"Parent thread\\\".",
        "You share the parent's checkout and branch. Do not commit, stash, reset, checkout, rebase or switch branches; the parent integrates.",
        "You own: src/parser/**. Avoid editing other paths; other agents may own them.",
        "Your final message is returned to the parent as your result, so end with a concise summary of what you did, what changed, and anything unresolved.",
        "Task:\\nAudit the parser for panics.\\nList each one.",
    ] {
        assert!(sent.contains(expected), "brief is missing {expected:?}: {sent}");
    }
    assert!(!sent.contains("coordinate the work"), "the parent's history never reaches the child");
    let started = t
        .fixture
        .store
        .events_for_thread(child.id)
        .unwrap()
        .into_iter()
        .find_map(|event| match event.payload {
            EventPayload::TurnStarted { message_id, message, .. } => Some((message_id, message)),
            _ => None,
        })
        .expect("the child's first turn started");
    let ContentPart::ThreadMessage { message_id, from_thread_id, from_title, purpose, reply_to, .. } = &started.1.parts[0] else {
        panic!("first part must be a thread message: {:?}", started.1.parts)
    };
    assert_eq!(started.1.parts.len(), 1);
    assert_eq!(
        (*message_id, *from_thread_id, from_title.as_str(), *purpose, *reply_to),
        (started.0, Some(t.parent.id), "Parent thread", ThreadMessagePurpose::Task, None)
    );
    let record = t.fixture.store.thread_message_get(started.0).unwrap().expect("a thread_messages row backs the brief");
    assert_eq!(
        (record.purpose, record.state, record.from_thread_id, record.to_thread_id),
        (ThreadMessagePurpose::Task, ThreadMessageState::Delivered, Some(t.parent.id), child.id)
    );
}

#[tokio::test]
async fn retrying_a_delegate_call_returns_the_same_child() {
    let t = Delegating::new().await;
    let args = json!({"task": "Index the repository", "request_key": "index-repo"});
    let first = t.delegate(args.clone()).await;
    let retry = t.delegate(args).await;
    assert_eq!(first["task_id"], retry["task_id"]);
    assert_eq!(first["thread_id"], retry["thread_id"]);
    assert_eq!(t.fixture.store.delegation_children(t.parent.id).unwrap().len(), 1);
    let _ = t.agent("Index the repository").await;
    assert_eq!(t.spawned.lock().unwrap().len(), 1, "a retry never starts a second agent");
    // Another request key is new work.
    let other = t.delegate(json!({"task": "Index the repository", "request_key": "index-repo-2"})).await;
    assert_ne!(first["task_id"], other["task_id"]);
    // Another thread cannot claim this operation.
    let child = t.delegation(&first["task_id"]);
    let operation = child.delegation.unwrap().operation_id;
    let stranger = t.fixture.thread(ThreadStatus::Idle);
    let (stranger_live, _, _) = t.fixture.park_recording(&stranger, Instant::now()).await;
    t.fixture.orchestrator.send(stranger.id, UserMessage::text("hi")).await.unwrap();
    stranger_live.turn_ready.notified().await;
    let error = t
        .fixture
        .tool(&stranger, &stranger_live, "steal", "koko_agent_delegate", json!({"task": "x", "operation_id": operation}))
        .await
        .unwrap_err();
    assert!(error.to_string().contains("another thread"), "{error}");
}

#[tokio::test]
async fn depth_and_active_children_limits_come_from_settings_and_explain_the_next_step() {
    let t = Delegating::new().await;
    let mut settings = t.fixture.orchestrator.inner.settings.get();
    settings.orchestration = OrchestrationSettings { max_active_children: 2, lead_max_children: 6, max_depth: 1, ..Default::default() };
    t.fixture.orchestrator.inner.settings.set(settings.clone()).unwrap();

    let first = t.delegate(json!({"task": "one"})).await;
    t.delegate(json!({"task": "two"})).await;
    let error = t.tool("koko_agent_delegate", json!({"task": "three"})).await.unwrap_err().to_string();
    assert!(error.contains("2 delegated agents running (max 2)") && error.contains("koko_agent_cancel"), "{error}");

    // A child may not delegate when depth is capped at 1.
    let child = t.delegation(&first["task_id"]);
    let child_live = t.child_session(&child).await;
    let depth_error =
        t.fixture.tool(&child, &child_live, "nested", "koko_agent_delegate", json!({"task": "nested"})).await.unwrap_err().to_string();
    assert!(depth_error.contains("depth limit reached (max 1)") && depth_error.contains("Settings"), "{depth_error}");

    // Raising the depth allows it and records depth 2.
    settings.orchestration.max_depth = 2;
    t.fixture.orchestrator.inner.settings.set(settings).unwrap();
    let nested = t.fixture.tool(&child, &child_live, "nested-2", "koko_agent_delegate", json!({"task": "nested"})).await.unwrap();
    let grandchild =
        t.fixture.store.delegation_find_by_task(Uuid::parse_str(nested["task_id"].as_str().unwrap()).unwrap()).unwrap().unwrap();
    assert_eq!(grandchild.delegation.unwrap().depth, 2);
    assert_eq!(grandchild.parent_thread_id, Some(child.id));

    // Finished agents free their slot. "one" stays running while its own
    // agent "nested" runs, so "two" is the one that frees a slot here.
    t.agent("two").await.finish("done two").await;
    eventually(|| async { (t.fixture.store.delegation_active_count(t.parent.id).unwrap() == 1).then_some(()) }).await;
    t.delegate(json!({"task": "three"})).await;
}

#[tokio::test]
async fn delegation_permissions_are_a_subset_of_the_parents() {
    let t = Delegating::with_mode(PermissionMode::Supervised).await;
    let error = t.tool("koko_agent_delegate", json!({"task": "x", "permission_mode": "full-access"})).await.unwrap_err();
    assert!(error.to_string().contains("conservative subset"), "{error}");
    let ok = t.delegate(json!({"task": "y", "permission_mode": "supervised"})).await;
    assert_eq!(t.delegation(&ok["task_id"]).permission_mode, PermissionMode::Supervised);

    let accept = Delegating::with_mode(PermissionMode::AcceptEdits).await;
    let same = accept.delegate(json!({"task": "same harness"})).await;
    assert_eq!(accept.delegation(&same["task_id"]).permission_mode, PermissionMode::AcceptEdits);
    let other = accept.delegate(json!({"task": "other harness", "provider": "codex"})).await;
    let other = accept.delegation(&other["task_id"]);
    assert_eq!((other.provider.kind, other.permission_mode), (ProviderKind::Codex, PermissionMode::Supervised));
    assert!(other.model.is_none(), "a model of another harness is never inherited");
}

#[tokio::test]
async fn delegate_worktree_is_seeded_from_uncommitted_state_and_reports_its_branch() {
    let t = Delegating::new().await;
    init_project_repo(&t.fixture.root);
    std::fs::write(t.fixture.root.join("wip.txt"), "uncommitted parent work\n").unwrap();
    std::fs::write(t.fixture.root.join("tracked.txt"), "one\ntwo\n").unwrap();

    let result = t.delegate(json!({"task": "Implement the feature", "workspace": "worktree", "role": "implementation"})).await;
    let child = t.delegation(&result["task_id"]);
    let info = child.delegation.clone().unwrap();
    assert_eq!(info.workspace, DelegationWorkspace::Worktree);
    assert_eq!(info.worktree_state, Some(WorktreeState::Active));
    let branch = format!("koko/{}", child.id);
    assert_eq!(result["branch"], json!(branch));
    assert_eq!(info.branch.as_deref(), Some(branch.as_str()));
    let worktree = child.worktree.clone().expect("a worktree child has its own checkout");
    assert_eq!((worktree.branch.as_str(), child.cwd.as_str()), (branch.as_str(), worktree.path.as_str()));
    assert_ne!(child.cwd, t.parent.cwd);
    assert_eq!(std::fs::read_to_string(std::path::Path::new(&worktree.path).join("wip.txt")).unwrap(), "uncommitted parent work\n");
    assert_eq!(std::fs::read_to_string(std::path::Path::new(&worktree.path).join("tracked.txt")).unwrap(), "one\ntwo\n");
    assert_eq!(run_git(std::path::Path::new(&worktree.path), &["rev-parse", "HEAD"]), info.base_commit.clone().unwrap());
    // The parent's own checkout and index are untouched.
    assert!(run_git(&t.fixture.root, &["status", "--porcelain"]).contains("wip.txt"));

    let agent = t.agent("Implement the feature").await;
    assert_eq!(agent.cwd, PathBuf::from(&worktree.path));
    let sent = agent.transcript().await;
    assert!(sent.contains(&format!("You work in your own worktree on branch {branch}, seeded from the parent's current changes. Commit your work on top of the branch's current history before you finish; do not rewrite, squash or rebase what is already there. Do not push.")), "{sent}");

    // The child commits; completion records the commit and diffstat against the seed.
    std::fs::write(std::path::Path::new(&worktree.path).join("feature.txt"), "a\nb\nc\n").unwrap();
    run_git(std::path::Path::new(&worktree.path), &["add", "."]);
    run_git(std::path::Path::new(&worktree.path), &["commit", "-q", "-m", "feature"]);
    agent.finish("Implemented it.").await;
    let done = eventually(|| async {
        let thread = t.delegation(&result["task_id"]);
        (thread.delegation.as_ref().unwrap().status != DelegationStatus::Running).then_some(thread)
    })
    .await;
    let info = done.delegation.unwrap();
    assert_eq!(info.status, DelegationStatus::Completed);
    assert_eq!(info.result.as_deref(), Some("Implemented it."));
    assert_eq!(info.head_commit.as_deref(), Some(run_git(std::path::Path::new(&worktree.path), &["rev-parse", "HEAD"]).as_str()));
    assert_eq!(info.diffstat, Some(DiffStat { files: 1, additions: 3, deletions: 0 }));
    assert_eq!(info.worktree_state, Some(WorktreeState::Active), "unmerged work is never removed");
}

#[tokio::test]
async fn worktree_result_warns_when_the_child_left_uncommitted_changes() {
    let t = Delegating::new().await;
    init_project_repo(&t.fixture.root);
    let result = t.delegate(json!({"task": "Implement the feature", "workspace": "worktree"})).await;
    let child = t.delegation(&result["task_id"]);
    let worktree = child.worktree.clone().expect("a worktree child has its own checkout");
    let agent = t.agent("Implement the feature").await;
    std::fs::write(std::path::Path::new(&worktree.path).join("left-over.txt"), "not committed\n").unwrap();
    agent.finish("All done.").await;
    let done = eventually(|| async {
        let thread = t.delegation(&result["task_id"]);
        (thread.delegation.as_ref().unwrap().status != DelegationStatus::Running).then_some(thread)
    })
    .await;
    let text = done.delegation.unwrap().result.unwrap();
    assert!(text.starts_with("All done."), "{text}");
    assert!(text.contains("uncommitted changes that are not on the branch"), "{text}");
}

#[tokio::test]
async fn worktree_delegation_needs_a_git_project() {
    let t = Delegating::new().await;
    let error = t.tool("koko_agent_delegate", json!({"task": "x", "workspace": "worktree"})).await.unwrap_err();
    assert!(error.to_string().contains("needs a git repository") && error.to_string().contains("shared"), "{error}");
    assert!(t.fixture.store.delegation_children(t.parent.id).unwrap().is_empty());
    let error = t.tool("koko_agent_delegate", json!({"task": "x", "owns": ["a/**"], "workspace": "worktree"})).await.unwrap_err();
    assert!(error.to_string().contains("owns only applies"), "{error}");
}

#[tokio::test]
async fn children_finishing_together_wake_a_running_parent_with_one_steered_batch() {
    let t = Delegating::new().await;
    // Both results must land inside one window however slowly a loaded machine (a Windows timer ticks every 15 ms) runs them.
    t.fixture.orchestrator.set_delegation_debounce(Duration::from_millis(1500));
    let a = t.delegate(json!({"task": "task alpha", "role": "review"})).await;
    let b = t.delegate(json!({"task": "task beta"})).await;
    let (alpha, beta) = (t.agent("task alpha").await, t.agent("task beta").await);
    alpha.finish("alpha found two problems").await;
    tokio::time::sleep(Duration::from_millis(20)).await;
    beta.finish("beta is fine").await;

    let steered = eventually(|| async {
        let messages = t.parent_messages.lock().await;
        messages.iter().find(|message| matches!(message.parts.as_slice(), [ContentPart::AgentResults { .. }])).cloned()
    })
    .await;
    let [ContentPart::AgentResults { items }] = steered.parts.as_slice() else { unreachable!() };
    assert_eq!(items.len(), 2, "one batched message for both children");
    let by_task = |id: &serde_json::Value| items.iter().find(|item| item.task_id.to_string() == id.as_str().unwrap()).unwrap().clone();
    let (item_a, item_b) = (by_task(&a["task_id"]), by_task(&b["task_id"]));
    assert_eq!(
        (item_a.status, item_a.role, item_a.result.as_deref()),
        (DelegationStatus::Completed, DelegationRole::Review, Some("alpha found two problems"))
    );
    assert_eq!(item_b.result.as_deref(), Some("beta is fine"));
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert!(t.queued_results().is_empty(), "a steered batch is not queued as well");
    assert_eq!(
        t.parent_messages
            .lock()
            .await
            .iter()
            .filter(|message| matches!(message.parts.as_slice(), [ContentPart::AgentResults { .. }]))
            .count(),
        1
    );
    let events = t.fixture.store.events_for_thread(t.parent.id).unwrap();
    assert_eq!(events.iter().filter(|event| matches!(&event.payload, EventPayload::MessageSteered { message, .. } if matches!(message.parts.as_slice(), [ContentPart::AgentResults { .. }]))).count(), 1);
    // The flattened text agents read.
    let text = steered.parts[0].orchestration_text().unwrap();
    assert!(text.starts_with("Results from 2 delegated agent(s):") && text.contains("delegate again with a full brief"), "{text}");
}

#[tokio::test]
async fn a_child_finishing_steers_an_aliased_parent_without_interrupting_it_or_its_other_children() {
    // Issue #110: the parent's stored target says `opus`, its row the reported
    // `claude-opus-5-5`. That is no model switch, so results are steered into
    // the running turn and the sibling keeps running.
    let t = Delegating::with_aliased_model().await;
    let a = t.delegate(json!({"task": "task alpha"})).await;
    let b = t.delegate(json!({"task": "task beta"})).await;
    let (alpha, beta) = (t.agent("task alpha").await, t.agent("task beta").await);
    alpha.finish("alpha is done").await;

    eventually(|| async {
        let messages = t.parent_messages.lock().await;
        messages.iter().any(|message| matches!(message.parts.as_slice(), [ContentPart::AgentResults { .. }])).then_some(())
    })
    .await;
    let events = t.fixture.store.events_for_thread(t.parent.id).unwrap();
    assert!(
        events.iter().any(|event| matches!(&event.payload, EventPayload::MessageSteered { message, .. } if matches!(message.parts.as_slice(), [ContentPart::AgentResults { .. }]))),
        "the results are steered into the running turn"
    );
    assert!(!events.iter().any(|event| matches!(event.payload, EventPayload::TurnCompleted { .. } | EventPayload::TurnFailed { .. })));
    assert_eq!(t.fixture.store.thread_get(t.parent.id).unwrap().unwrap().status, ThreadStatus::Running);
    assert_eq!(t.delegation(&a["task_id"]).delegation.unwrap().status, DelegationStatus::Completed);
    assert_eq!(t.delegation(&b["task_id"]).delegation.unwrap().status, DelegationStatus::Running);
    assert_eq!(beta.interrupts.load(Ordering::SeqCst), 0);
    // The next turn keeps the live session: the alias is not a reconfiguration.
    t.end_parent_turn().await;
    t.fixture.orchestrator.send(t.parent.id, UserMessage::text("next step")).await.unwrap();
    t.live.turn_ready.notified().await;
    let parent = t.fixture.store.thread_get(t.parent.id).unwrap().unwrap();
    assert_eq!(parent.model.as_deref(), Some("claude-opus-5-5"));
    assert!(Arc::ptr_eq(&t.fixture.orchestrator.inner.sessions.lock().await[&t.parent.id], &t.live));
}

#[tokio::test]
async fn a_real_target_switch_queues_agent_results_instead_of_interrupting_the_parent() {
    let t = Delegating::new().await;
    let b = t.delegate(json!({"task": "task beta"})).await;
    let a = t.delegate(json!({"task": "task alpha"})).await;
    let (alpha, beta) = (t.agent("task alpha").await, t.agent("task beta").await);
    // The user picked another model for the next turn while this one runs.
    let mut target = t.fixture.orchestrator.thread_target(t.parent.id).unwrap().target;
    target.model = Some("sonnet".into());
    t.fixture.store.meta_set(&format!("target:{}", t.parent.id), &serde_json::to_string(&target).unwrap()).unwrap();
    alpha.finish("alpha is done").await;

    let items = eventually(|| async { t.queued_results().into_iter().next() }).await;
    assert_eq!(items[0].task_id.to_string(), a["task_id"].as_str().unwrap());
    assert_eq!(t.fixture.store.thread_get(t.parent.id).unwrap().unwrap().status, ThreadStatus::Running);
    assert_eq!(t.delegation(&b["task_id"]).delegation.unwrap().status, DelegationStatus::Running);
    assert_eq!(beta.interrupts.load(Ordering::SeqCst), 0);
    assert!(!t.parent_messages.lock().await.iter().any(|m| matches!(m.parts.as_slice(), [ContentPart::AgentResults { .. }])));
}

#[tokio::test]
async fn a_user_steer_that_switches_model_restarts_the_turn_but_keeps_the_children() {
    let t = Delegating::new().await;
    let b = t.delegate(json!({"task": "task beta"})).await;
    let beta = t.agent("task beta").await;
    let mut target = t.fixture.orchestrator.thread_target(t.parent.id).unwrap().target;
    target.model = Some("sonnet".into());
    t.fixture.store.meta_set(&format!("target:{}", t.parent.id), &serde_json::to_string(&target).unwrap()).unwrap();
    // The recording session never acknowledges the interrupt, so the grace
    // deadline settles the turn before the message starts the next one.
    let steered = t
        .fixture
        .orchestrator
        .steer(methods::QueuedMessage { id: Uuid::now_v7(), thread_id: t.parent.id, message: UserMessage::text("use sonnet now"), paused: false })
        .await
        .unwrap();
    assert!(t.fixture.store.turn_started_receipt(t.parent.id, steered.message_id).unwrap().is_some(), "the message started a new turn");
    assert_eq!(t.fixture.store.thread_get(t.parent.id).unwrap().unwrap().model.as_deref(), Some("sonnet"));
    assert_eq!(t.delegation(&b["task_id"]).delegation.unwrap().status, DelegationStatus::Running);
    assert_eq!(beta.interrupts.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn results_queue_for_an_idle_parent_and_late_results_merge_into_the_queued_message() {
    let t = Delegating::new().await;
    t.delegate(json!({"task": "first job"})).await;
    t.delegate(json!({"task": "second job"})).await;
    t.end_parent_turn().await;

    t.agent("first job").await.finish("first done").await;
    let queued = eventually(|| async { (!t.queued_results().is_empty()).then(|| t.queued_results()) }).await;
    assert_eq!((queued.len(), queued[0].len()), (1, 1));
    // A second result after the window replaces the queued message with a merged one.
    t.agent("second job").await.finish("second done").await;
    let merged = eventually(|| async { t.queued_results().first().filter(|items| items.len() == 2).cloned() }).await;
    assert_eq!(t.queued_results().len(), 1, "never a second queued results message");
    assert_eq!(merged.iter().map(|item| item.result.clone().unwrap()).collect::<Vec<_>>(), vec!["first done", "second done"]);
    let events = t.fixture.store.events_for_thread(t.parent.id).unwrap();
    assert_eq!(
        events.iter().filter(|event| matches!(event.payload, EventPayload::MessageRemoved { .. })).count(),
        1,
        "the earlier message was removed"
    );
}

#[tokio::test]
async fn a_reopened_childs_second_result_replaces_its_first_still_queued_for_the_parent() {
    let t = Delegating::new().await;
    let started = t.delegate(json!({"task": "check both cases"})).await;
    let agent = t.agent("check both cases").await;
    let child = t.delegation(&started["task_id"]);
    t.end_parent_turn().await;

    // The first outcome queues for the idle parent and stays there, undrained.
    agent.finish("first result").await;
    let queued = eventually(|| async { t.queued_results().into_iter().next() }).await;
    assert_eq!(queued[0].result.as_deref(), Some("first result"));

    // A follow-up reopens the finished child, and it finishes again under the
    // same task id. The new outcome replaces the queued first one instead of
    // being dropped as already landed.
    t.fixture.orchestrator.send(child.id, UserMessage::text("continue with the second case")).await.unwrap();
    eventually(|| async { agent.transcript().await.contains("continue with the second case").then_some(()) }).await;
    agent.finish("second result").await;
    let replaced = eventually(|| async {
        t.queued_results().into_iter().next().filter(|items| items[0].result.as_deref() == Some("second result"))
    })
    .await;
    assert_eq!(replaced.len(), 1);
    assert_eq!(t.queued_results().len(), 1, "never a second queued results message");
}

/// A dev server started with the harness's own background shell (Claude Code's
/// `run_in_background` Bash, Codex's background terminal, OMP's async job).
fn background_process(id: &str) -> DriverRuntimeTask {
    DriverRuntimeTask {
        id: id.into(),
        kind: RuntimeTaskKind::Process,
        status: RuntimeTaskStatus::Running,
        title: "pnpm start --lan".into(),
        detail: None,
        provider_type: Some("local_bash".into()),
        parent_id: None,
        tool_call_id: None,
        provider_thread_id: None,
        model: None,
        effort: None,
        backgrounded: true,
        last_tool_name: None,
        usage: None,
        stats: RuntimeTaskStats::default(),
        capabilities: RuntimeTaskCapabilities::default(),
    }
}

/// The task is still running, in the store and on the live session.
async fn still_running(fixture: &Fixture, thread: &Thread, live: &LiveSession, id: &str) {
    let stored = fixture.store.runtime_tasks_for_thread(thread.id).unwrap();
    assert!(stored.iter().any(|task| task.id == id && task.status.is_active()), "the background task stays listed: {stored:?}");
    assert!(live.tasks.lock().await.get(id).is_some_and(|task| task.status.is_active()), "the background task keeps running");
}

#[tokio::test]
async fn results_start_the_next_turn_while_a_background_process_keeps_running() {
    // ADE-75: a parent that started Metro in the background and ended its turn
    // kept its agent results queued for as long as Metro ran.
    let t = Delegating::new().await;
    t.delegate(json!({"task": "build the screen"})).await;
    t.fixture
        .orchestrator
        .process_driver_event(t.parent.id, &t.live, DriverEvent::RuntimeTaskStarted(background_process("metro")), false)
        .await
        .unwrap();
    t.end_parent_turn().await;

    t.agent("build the screen").await.finish("the screen is built").await;
    let items = eventually(|| async { t.queued_results().into_iter().next() }).await;
    assert_eq!(items[0].result.as_deref(), Some("the screen is built"));

    assert!(!t.fixture.orchestrator.drain_queues().await.unwrap(), "nothing is left waiting");
    assert!(t.queued_results().is_empty());
    let events = t.fixture.store.events_for_thread(t.parent.id).unwrap();
    assert!(events.iter().any(|event| matches!(&event.payload, EventPayload::TurnStarted { message, .. }
        if matches!(message.parts.as_slice(), [ContentPart::AgentResults { .. }]))));
    eventually(|| async {
        t.parent_messages.lock().await.iter().any(|m| matches!(m.parts.as_slice(), [ContentPart::AgentResults { .. }])).then_some(())
    })
    .await;
    assert_eq!(t.fixture.store.thread_get(t.parent.id).unwrap().unwrap().status, ThreadStatus::Running);
    assert!(Arc::ptr_eq(&t.fixture.orchestrator.inner.sessions.lock().await[&t.parent.id], &t.live), "the same session runs the turn");
    still_running(&t.fixture, &t.parent, &t.live, "metro").await;
}

#[tokio::test]
async fn an_interrupted_turn_settles_at_once_even_with_a_native_agent_running() {
    let t = Delegating::new().await;
    let result = t.delegate(json!({"task": "mid job"})).await;
    let child = t.delegation(&result["task_id"]);
    let child_live = t.child_session(&child).await;
    let agent = t.agent("mid job").await;
    // A native subagent the child launched is still running when its turn is
    // interrupted: the delegation ends now, not when that agent reports.
    let mut native = background_process("native-helper");
    native.kind = RuntimeTaskKind::Agent;
    t.fixture
        .orchestrator
        .process_driver_event(child.id, &child_live, DriverEvent::RuntimeTaskStarted(native), false)
        .await
        .unwrap();
    t.end_parent_turn().await;
    agent.tx.send(completed_response(StopReason::Interrupted)).await.unwrap();

    let items = eventually(|| async { t.queued_results().into_iter().next() }).await;
    assert_eq!(items[0].status, DelegationStatus::Interrupted);
    assert_eq!(t.delegation(&result["task_id"]).delegation.unwrap().status, DelegationStatus::Interrupted);
}

#[tokio::test]
async fn a_child_waiting_on_its_own_agent_stays_running_until_it_settles() {
    let t = Delegating::new().await;
    let result = t.delegate(json!({"task": "mid job"})).await;
    let child = t.delegation(&result["task_id"]);
    let child_live = t.child_session(&child).await;
    t.fixture.tool(&child, &child_live, "nested", "koko_agent_delegate", json!({"task": "leaf job"})).await.unwrap();
    let mid_agent = t.agent("mid job").await;
    let leaf_agent = t.agent("leaf job").await;
    t.end_parent_turn().await;

    // The child ends its turn while its own agent still runs: the parent
    // hears nothing yet and the delegation stays running.
    mid_agent.finish("waiting for the leaf").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(t.delegation(&result["task_id"]).delegation.unwrap().status, DelegationStatus::Running);
    assert!(t.queued_results().is_empty(), "no holding text reaches the parent");

    // The leaf result reaches the child and starts its next turn; that
    // turn's text is the result the parent gets.
    leaf_agent.finish("leaf done").await;
    eventually(|| async {
        let _ = t.fixture.orchestrator.drain_queues().await;
        mid_agent.transcript().await.contains("leaf done").then_some(())
    })
    .await;
    mid_agent.finish("final answer").await;
    let items = eventually(|| async { t.queued_results().into_iter().next() }).await;
    assert_eq!((items[0].status, items[0].result.as_deref()), (DelegationStatus::Completed, Some("final answer")));
}

#[tokio::test]
async fn a_queued_follow_up_holds_the_delegation_until_that_turn_settles() {
    let t = Delegating::new().await;
    let result = t.delegate(json!({"task": "queued job"})).await;
    let child = t.delegation(&result["task_id"]);
    let agent = t.agent("queued job").await;
    t.end_parent_turn().await;
    // A follow-up is queued before the child's turn ends, so the turn that
    // follows it is the one that reports.
    t.fixture
        .orchestrator
        .enqueue(methods::QueuedMessage {
            id: Uuid::now_v7(),
            thread_id: child.id,
            message: UserMessage::text("one more thing"),
            paused: false,
        })
        .unwrap();
    agent.finish("first answer").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(t.delegation(&result["task_id"]).delegation.unwrap().status, DelegationStatus::Running);
    assert!(t.queued_results().is_empty(), "no early result reaches the parent");

    eventually(|| async {
        let _ = t.fixture.orchestrator.drain_queues().await;
        agent.transcript().await.contains("one more thing").then_some(())
    })
    .await;
    agent.finish("second answer").await;
    let items = eventually(|| async { t.queued_results().into_iter().next() }).await;
    assert_eq!((items[0].status, items[0].result.as_deref()), (DelegationStatus::Completed, Some("second answer")));
}

#[tokio::test]
async fn a_child_waiting_on_its_remote_agent_stays_running_until_it_settles() {
    let t = Delegating::new().await;
    let result = t.delegate(json!({"task": "mid job"})).await;
    let child = t.delegation(&result["task_id"]);
    let agent = t.agent("mid job").await;
    // An agent this child delegated to another machine is still running, so
    // its result will start the child again when it lands.
    let now = chrono::Utc::now();
    let mut remote = t
        .fixture
        .store
        .remote_child_insert(&RemoteChild {
            task_id: Uuid::now_v7(),
            operation_id: Uuid::now_v7(),
            parent_thread_id: child.id,
            target: "other-machine".into(),
            remote_thread_id: None,
            state: RemoteChildState::Running,
            stop_requested: false,
            last_seq: 0,
            title: "remote leaf job".into(),
            provider: None,
            model: None,
            info: DelegationInfo {
                task_id: Uuid::nil(),
                operation_id: Uuid::nil(),
                parent_thread_id: child.id,
                depth: 2,
                role: DelegationRole::General,
                workspace: DelegationWorkspace::Shared,
                default_override: None,
                owns: vec![],
                status: DelegationStatus::Running,
                result: None,
                error: None,
                terminal_reason: None,
                files_touched: vec![],
                conflicts: vec![],
                base_commit: None,
                branch: None,
                head_commit: None,
                diffstat: None,
                worktree_state: None,
                started_at: now,
                completed_at: None,
                parent_notified: true,
            },
            completed_at_from_target: false,
            created_at: now,
            updated_at: now,
        })
        .unwrap();
    t.end_parent_turn().await;

    // The child ends its turn while its remote agent still runs: the parent
    // hears nothing yet and the delegation stays running.
    agent.finish("waiting for the remote leaf").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(t.delegation(&result["task_id"]).delegation.unwrap().status, DelegationStatus::Running);
    assert!(t.queued_results().is_empty(), "no holding text reaches the parent");

    // The remote result lands and starts the next turn; that turn's text is
    // the result the parent gets.
    remote.state = RemoteChildState::Completed;
    remote.info.status = DelegationStatus::Completed;
    remote.info.result = Some("remote leaf done".into());
    assert!(t.fixture.store.remote_child_update(&remote).unwrap());
    t.fixture
        .orchestrator
        .enqueue(methods::QueuedMessage {
            id: Uuid::now_v7(),
            thread_id: child.id,
            message: UserMessage::text("remote leaf done"),
            paused: false,
        })
        .unwrap();
    eventually(|| async {
        let _ = t.fixture.orchestrator.drain_queues().await;
        agent.transcript().await.contains("remote leaf done").then_some(())
    })
    .await;
    agent.finish("final answer").await;
    let items = eventually(|| async { t.queued_results().into_iter().next() }).await;
    assert_eq!((items[0].status, items[0].result.as_deref()), (DelegationStatus::Completed, Some("final answer")));
}

#[tokio::test]
async fn failed_children_report_their_error_to_the_parent() {
    let t = Delegating::new().await;
    let result = t.delegate(json!({"task": "doomed job"})).await;
    t.end_parent_turn().await;
    let agent = t.agent("doomed job").await;
    agent.tx.send(DriverEvent::TurnFailed { error: "rate limited".into(), problem: None, accounting: None }).await.unwrap();
    let items = eventually(|| async { t.queued_results().into_iter().next() }).await;
    assert_eq!((items[0].status, items[0].error.as_deref()), (DelegationStatus::Failed, Some("rate limited")));
    assert_eq!(t.delegation(&result["task_id"]).delegation.unwrap().status, DelegationStatus::Failed);
    assert_eq!(t.fixture.store.delegation_active_count(t.parent.id).unwrap(), 0);
}

#[tokio::test]
async fn wait_mode_returns_the_result_and_is_not_repeated_in_a_batch() {
    let t = Delegating::new().await;
    let call = t.tool("koko_agent_delegate", json!({"task": "quick lookup", "mode": "wait", "timeout_ms": 5000}));
    let finishing = async {
        let agent = t.agent("quick lookup").await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        agent.finish("the answer is 42").await;
    };
    let (result, ()) = tokio::join!(call, finishing);
    let result = result.unwrap();
    assert_eq!((result["status"].as_str(), result["result"].as_str()), (Some("completed"), Some("the answer is 42")));
    assert!(result.get("wait_timed_out").is_none());
    t.end_parent_turn().await;
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert!(t.queued_results().is_empty(), "the result was already returned inline");
    let steered =
        t.parent_messages.lock().await.iter().any(|message| matches!(message.parts.as_slice(), [ContentPart::AgentResults { .. }]));
    assert!(!steered);
}

#[tokio::test]
async fn wait_timeout_leaves_the_child_running_and_its_result_still_arrives() {
    let t = Delegating::new().await;
    let result = t.delegate(json!({"task": "slow job", "mode": "wait", "timeout_ms": 120})).await;
    assert_eq!(result["wait_timed_out"], true);
    assert_eq!(result["status"], "running");
    assert_eq!(t.delegation(&result["task_id"]).delegation.unwrap().status, DelegationStatus::Running);

    let wait = t.tool("koko_agent_wait", json!({"timeout_ms": 100})).await.unwrap();
    assert_eq!(wait["wait_timed_out"], true);
    assert_eq!(wait["agents"][0]["status"], "running");

    t.end_parent_turn().await;
    t.agent("slow job").await.finish("finally").await;
    let items = eventually(|| async { t.queued_results().into_iter().next() }).await;
    assert_eq!(items[0].result.as_deref(), Some("finally"));
    // Waiting after the fact returns immediately with the result (in the parent's next turn).
    t.fixture.orchestrator.send(t.parent.id, UserMessage::text("what happened?")).await.unwrap();
    t.live.turn_ready.notified().await;
    let wait = t.tool("koko_agent_wait", json!({"task_ids": [result["task_id"]]})).await.unwrap();
    assert_eq!((wait["wait_timed_out"].as_bool(), wait["agents"][0]["result"].as_str()), (Some(false), Some("finally")));
    let status = t.tool("koko_agent_status", json!({})).await.unwrap();
    assert_eq!(status["agents"][0]["status"], "completed");
}

#[tokio::test]
async fn cancel_stops_the_child_and_its_grandchild_and_drops_their_queues() {
    let t = Delegating::new().await;
    let result = t.delegate(json!({"task": "mid-level job"})).await;
    let child = t.delegation(&result["task_id"]);
    let child_live = t.child_session(&child).await;
    let nested = t.fixture.tool(&child, &child_live, "nested", "koko_agent_delegate", json!({"task": "leaf job"})).await.unwrap();
    let mid_agent = t.agent("mid-level job").await;
    let leaf_agent = t.agent("leaf job").await;
    let grandchild = t.delegation(&nested["task_id"]);
    // Something is waiting in the grandchild's queue.
    t.fixture
        .orchestrator
        .enqueue(methods::QueuedMessage { id: Uuid::now_v7(), thread_id: grandchild.id, message: UserMessage::text("later"), paused: false })
        .unwrap();

    let cancelled = t.tool("koko_agent_cancel", json!({"task_id": result["task_id"]})).await.unwrap();
    assert_eq!(cancelled["status"], "cancelled");
    assert_eq!(t.delegation(&result["task_id"]).delegation.unwrap().status, DelegationStatus::Cancelled);
    assert_eq!(t.delegation(&nested["task_id"]).delegation.unwrap().status, DelegationStatus::Cancelled);
    assert_eq!((mid_agent.interrupts.load(Ordering::SeqCst), leaf_agent.interrupts.load(Ordering::SeqCst)), (1, 1));
    assert!(t.fixture.store.queue_list(Some(grandchild.id)).unwrap().is_empty());
    assert_eq!(t.fixture.store.delegation_active_count(t.parent.id).unwrap(), 0);

    // Idempotent, and the interrupted turns do not turn into results for the parent.
    let again = t.tool("koko_agent_cancel", json!({"task_id": result["task_id"]})).await.unwrap();
    assert_eq!(again["status"], "cancelled");
    t.end_parent_turn().await;
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert!(
        t.queued_results().is_empty()
            && !t.parent_messages.lock().await.iter().any(|m| matches!(m.parts.as_slice(), [ContentPart::AgentResults { .. }]))
    );
}

#[tokio::test]
async fn stopping_the_parent_cascades_and_lineage_stop_cancels_only_below_the_child() {
    let t = Delegating::new().await;
    let a = t.delegate(json!({"task": "branch a"})).await;
    let b = t.delegate(json!({"task": "branch b"})).await;
    let (agent_a, agent_b) = (t.agent("branch a").await, t.agent("branch b").await);
    let child_a = t.delegation(&a["task_id"]);
    let live_a = t.child_session(&child_a).await;
    let grand = t.fixture.tool(&child_a, &live_a, "g", "koko_agent_delegate", json!({"task": "grand a"})).await.unwrap();
    let grand_agent = t.agent("grand a").await;

    // Lineage Stop on a child (threads.interrupt on it) cancels it and what it launched, not its sibling.
    t.end_parent_turn().await;
    t.fixture.orchestrator.stop_thread(child_a.id, "test").await.unwrap();
    assert_eq!(t.delegation(&a["task_id"]).delegation.unwrap().status, DelegationStatus::Cancelled);
    assert_eq!(t.delegation(&grand["task_id"]).delegation.unwrap().status, DelegationStatus::Cancelled);
    assert_eq!(t.delegation(&b["task_id"]).delegation.unwrap().status, DelegationStatus::Running);
    assert_eq!(
        (
            agent_a.interrupts.load(Ordering::SeqCst),
            grand_agent.interrupts.load(Ordering::SeqCst),
            agent_b.interrupts.load(Ordering::SeqCst)
        ),
        (1, 1, 0)
    );
    // The user stopped a child, so its parent hears about it.
    let items = eventually(|| async { t.queued_results().into_iter().next() }).await;
    assert_eq!((items.len(), items[0].status), (1, DelegationStatus::Cancelled));

    // Stopping the parent stops what is left.
    t.fixture.orchestrator.stop_thread(t.parent.id, "test").await.ok();
    assert_eq!(t.delegation(&b["task_id"]).delegation.unwrap().status, DelegationStatus::Cancelled);
    assert_eq!(agent_b.interrupts.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn thread_interrupt_only_reaches_the_callers_delegated_descendants() {
    let t = Delegating::new().await;
    let result = t.delegate(json!({"task": "interruptible"})).await;
    let child = t.delegation(&result["task_id"]);
    let stopped = t.tool("koko_thread_interrupt", json!({"thread_id": child.id})).await.unwrap();
    assert_eq!(stopped["status"], "cancelled");
    let stranger = t.fixture.thread(ThreadStatus::Idle);
    let error = t.tool("koko_thread_interrupt", json!({"thread_id": stranger.id})).await.unwrap_err();
    assert!(error.to_string().contains("only works on threads you delegated work to"), "{error}");
    // A delegated child of someone else is off limits too.
    let mut foreign = t.fixture.thread(ThreadStatus::Running);
    foreign.parent_thread_id = Some(stranger.id);
    let mut info = child.delegation.clone().unwrap();
    info.task_id = Uuid::now_v7();
    info.operation_id = Uuid::now_v7();
    info.parent_thread_id = stranger.id;
    info.status = DelegationStatus::Running;
    foreign.delegation = Some(info);
    t.fixture.store.thread_upsert(&foreign).unwrap();
    let error = t.tool("koko_thread_interrupt", json!({"thread_id": foreign.id})).await.unwrap_err();
    assert!(error.to_string().contains("only stop agents you delegated"), "{error}");
}

#[tokio::test]
async fn archiving_the_parent_archives_children_and_removes_only_safe_worktrees() {
    let t = Delegating::new().await;
    let mut settings = t.fixture.orchestrator.inner.settings.get();
    settings.orchestration.max_active_children = 8;
    t.fixture.orchestrator.inner.settings.set(settings).unwrap();
    init_project_repo(&t.fixture.root);
    let clean = t.delegate(json!({"task": "reads only", "workspace": "worktree", "role": "research"})).await;
    let dirty = t.delegate(json!({"task": "leaves a mess", "workspace": "worktree"})).await;
    let merged = t.delegate(json!({"task": "lands its work", "workspace": "worktree"})).await;
    let unmerged = t.delegate(json!({"task": "keeps its commit", "workspace": "worktree"})).await;
    let shared = t.delegate(json!({"task": "shared helper"})).await;
    let path = |result: &serde_json::Value| PathBuf::from(t.delegation(&result["task_id"]).worktree.unwrap().path);
    let branch = |result: &serde_json::Value| t.delegation(&result["task_id"]).delegation.unwrap().branch.unwrap();

    std::fs::write(path(&dirty).join("scratch.txt"), "uncommitted\n").unwrap();
    std::fs::write(path(&merged).join("landed.txt"), "landed\n").unwrap();
    run_git(&path(&merged), &["add", "."]);
    run_git(&path(&merged), &["commit", "-q", "-m", "landed"]);
    std::fs::write(path(&unmerged).join("pending.txt"), "pending\n").unwrap();
    run_git(&path(&unmerged), &["add", "."]);
    run_git(&path(&unmerged), &["commit", "-q", "-m", "pending"]);
    // The parent integrates one branch.
    run_git(&t.fixture.root, &["merge", "-q", "--no-ff", "-m", "merge landed", &branch(&merged)]);

    for (needle, text) in [("reads only", "ok"), ("leaves a mess", "ok"), ("lands its work", "ok"), ("keeps its commit", "ok")] {
        t.agent(needle).await.finish(text).await;
    }
    for result in [&clean, &dirty, &merged, &unmerged] {
        eventually(|| async { (t.delegation(&result["task_id"]).delegation.unwrap().status == DelegationStatus::Completed).then_some(()) })
            .await;
    }
    let shared_agent = t.agent("shared helper").await;

    t.fixture.orchestrator.archive_thread(t.parent.id).await.unwrap();

    let state = |result: &serde_json::Value| t.delegation(&result["task_id"]).delegation.unwrap().worktree_state;
    assert_eq!(state(&clean), Some(WorktreeState::Removed));
    assert!(!path(&clean).exists());
    assert_eq!(state(&merged), Some(WorktreeState::Removed));
    assert!(!path(&merged).exists());
    let branches = run_git(&t.fixture.root, &["branch", "--format=%(refname:short)"]);
    assert!(!branches.contains(&branch(&merged)), "a merged branch is deleted: {branches}");
    assert!(!branches.contains(&branch(&clean)), "an empty branch is deleted: {branches}");
    assert_eq!(state(&dirty), Some(WorktreeState::Kept));
    assert!(path(&dirty).join("scratch.txt").exists());
    assert_eq!(state(&unmerged), Some(WorktreeState::Kept));
    assert!(branches.contains(&branch(&unmerged)) && branches.contains(&branch(&dirty)), "unmerged branches are never deleted: {branches}");
    for result in [&clean, &dirty, &merged, &unmerged] {
        assert_eq!(t.delegation(&result["task_id"]).status, ThreadStatus::Archived);
    }
    assert_eq!(t.fixture.store.thread_get(t.parent.id).unwrap().unwrap().status, ThreadStatus::Archived);
    // A person's archive leaves a running child running (#457); only a
    // cleanup archive stops it.
    assert_eq!(t.delegation(&shared["task_id"]).status, ThreadStatus::Running);
    assert_eq!(shared_agent.interrupts.load(Ordering::SeqCst), 0, "a running child is not stopped by archiving its parent");
    assert_eq!(t.delegation(&shared["task_id"]).delegation.unwrap().status, DelegationStatus::Running);
    assert!(t.delegation(&shared["task_id"]).delegation.unwrap().worktree_state.is_none());

    // A kept worktree is removed on request: not without force, then force discards it but keeps unmerged branches.
    let dirty_thread = t.delegation(&dirty["task_id"]);
    let error = t.fixture.orchestrator.delegation_worktree_remove(dirty_thread.id, false).await.unwrap_err();
    assert!(error.to_string().contains("uncommitted changes"), "{error}");
    let removed = t.fixture.orchestrator.delegation_worktree_remove(dirty_thread.id, true).await.unwrap();
    assert_eq!(removed.delegation.unwrap().worktree_state, Some(WorktreeState::Removed));
    assert!(!path(&dirty).exists());
    assert!(
        !run_git(&t.fixture.root, &["branch", "--format=%(refname:short)"]).contains(&branch(&dirty)),
        "a branch with no commits of its own goes with its worktree"
    );
    let unmerged_thread = t.delegation(&unmerged["task_id"]);
    let error = t.fixture.orchestrator.delegation_worktree_remove(unmerged_thread.id, false).await.unwrap_err();
    assert!(error.to_string().contains("not merged"), "{error}");
    t.fixture.orchestrator.delegation_worktree_remove(unmerged_thread.id, true).await.unwrap();
    assert!(!path(&unmerged).exists());
    assert!(
        run_git(&t.fixture.root, &["branch", "--format=%(refname:short)"]).contains(&branch(&unmerged)),
        "force never deletes an unmerged branch"
    );
    let error = t.fixture.orchestrator.delegation_worktree_remove(t.parent.id, false).await.unwrap_err();
    assert!(error.to_string().contains("not a delegated agent"), "{error}");
}

#[tokio::test]
async fn a_paused_git_operation_keeps_a_clean_delegated_worktree() {
    let t = Delegating::new().await;
    init_project_repo(&t.fixture.root);
    let result = t.delegate(json!({"task": "paused rebase", "workspace": "worktree"})).await;
    let child = t.delegation(&result["task_id"]);
    let dir = PathBuf::from(child.worktree.clone().unwrap().path);
    t.agent("paused rebase").await.finish("done").await;
    eventually(|| async { (t.delegation(&result["task_id"]).delegation.unwrap().status == DelegationStatus::Completed).then_some(()) }).await;

    // A paused rebase reports a clean tree, and this branch has no commits of
    // its own, but the rebase state lives only in the worktree registration.
    let git_dir = PathBuf::from(run_git(&dir, &["rev-parse", "--absolute-git-dir"]));
    std::fs::create_dir_all(git_dir.join("rebase-merge")).unwrap();
    assert!(run_git(&dir, &["status", "--porcelain"]).is_empty(), "the paused worktree reads clean");
    let error = t.fixture.orchestrator.delegation_worktree_remove(child.id, false).await.unwrap_err();
    assert!(error.to_string().contains("a paused rebase"), "the refusal names the operation: {error}");
    assert!(error.to_string().contains("autostash"), "force consent covers the autostash: {error}");
    assert!(!error.to_string().contains("uncommitted changes"), "a clean tree is not called dirty: {error}");
    assert!(dir.exists(), "cleanup must keep a worktree with a paused operation");

    // Explicit force is the informed discard: it removes the worktree and
    // its paused state, unlike the main, group, and folder blockers.
    let removed = t.fixture.orchestrator.delegation_worktree_remove(child.id, true).await.unwrap();
    assert_eq!(removed.delegation.unwrap().worktree_state, Some(WorktreeState::Removed));
    assert!(!dir.exists());
}

#[tokio::test]
async fn a_finished_parent_turn_cleans_up_children_whose_branch_was_merged() {
    let t = Delegating::new().await;
    init_project_repo(&t.fixture.root);
    let result = t.delegate(json!({"task": "ship a file", "workspace": "worktree"})).await;
    let child = t.delegation(&result["task_id"]);
    let dir = PathBuf::from(child.worktree.clone().unwrap().path);
    let branch = child.delegation.clone().unwrap().branch.unwrap();
    std::fs::write(dir.join("shipped.txt"), "shipped\n").unwrap();
    run_git(&dir, &["add", "."]);
    run_git(&dir, &["commit", "-q", "-m", "ship"]);
    t.agent("ship a file").await.finish("committed").await;
    eventually(|| async { (t.delegation(&result["task_id"]).delegation.unwrap().status == DelegationStatus::Completed).then_some(()) })
        .await;
    t.end_parent_turn().await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(dir.exists(), "unmerged work survives the parent's turn");
    assert_eq!(t.delegation(&result["task_id"]).delegation.unwrap().worktree_state, Some(WorktreeState::Active));

    // The parent merges and its next turn ends: now the worktree and branch go.
    run_git(&t.fixture.root, &["merge", "-q", "--no-ff", "-m", "merge ship", &branch]);
    t.fixture.orchestrator.send(t.parent.id, UserMessage::text("merged it")).await.unwrap();
    eventually(|| async {
        t.fixture
            .orchestrator
            .inner
            .sessions
            .lock()
            .await
            .get(&t.parent.id)
            .and_then(|live| live.turn.try_lock().ok().map(|turn| turn.is_some()).filter(|active| *active))
    })
    .await;
    t.end_parent_turn().await;
    eventually(|| async {
        (t.delegation(&result["task_id"]).delegation.unwrap().worktree_state == Some(WorktreeState::Removed)).then_some(())
    })
    .await;
    assert!(!dir.exists());
    assert!(!run_git(&t.fixture.root, &["branch", "--format=%(refname:short)"]).contains(&branch));
    // Following up with a child whose worktree is gone explains what to do.
    let error = t.fixture.orchestrator.send(child.id, UserMessage::text("one more thing")).await.unwrap_err();
    assert!(error.to_string().contains("worktree was removed") && error.to_string().contains("Delegate"), "{error}");
}

#[tokio::test]
async fn a_restart_interrupts_running_delegations_and_tells_the_parent() {
    let t = Delegating::new().await;
    let result = t.delegate(json!({"task": "long job"})).await;
    let child = t.delegation(&result["task_id"]);
    let agent = t.agent("long job").await;
    agent.finish("partial thought").await; // completes the turn quickly, so reopen it as running below
    eventually(|| async { (t.delegation(&result["task_id"]).delegation.unwrap().status == DelegationStatus::Completed).then_some(()) })
        .await;
    // Put the child back mid-turn, as a restart would find it.
    let mut stored = t.fixture.store.thread_get(child.id).unwrap().unwrap();
    stored.status = ThreadStatus::Running;
    let mut info = stored.delegation.clone().unwrap();
    info.status = DelegationStatus::Running;
    info.result = None;
    info.completed_at = None;
    stored.delegation = Some(info);
    t.fixture.store.thread_upsert(&stored).unwrap();
    t.end_parent_turn().await;
    // Drop whatever the first completion queued for the parent so only the recovery is observed.
    for queued in t.fixture.store.queue_list(Some(t.parent.id)).unwrap() {
        t.fixture.orchestrator.remove_queued(t.parent.id, queued.id).unwrap();
    }

    t.fixture.orchestrator.recover_after_restart().await.unwrap();

    let recovered = t.fixture.store.thread_get(child.id).unwrap().unwrap();
    assert_eq!(recovered.status, ThreadStatus::Idle, "interrupted threads go idle, not failed");
    let info = recovered.delegation.unwrap();
    assert_eq!((info.status, info.error.as_deref()), (DelegationStatus::Interrupted, Some("interrupted by a Koko restart")));
    let events = t.fixture.store.events_for_thread(child.id).unwrap();
    assert!(events.iter().any(|event| matches!(event.payload, EventPayload::TurnCompleted { stop_reason: StopReason::Interrupted, .. })));
    assert!(events.iter().any(|event| matches!(&event.payload, EventPayload::ProviderNotice { text, .. } if text.contains("Koko restarted while this turn was running"))));
    assert!(!events.iter().any(|event| matches!(event.payload, EventPayload::TurnFailed { .. })));
    let items = eventually(|| async { t.queued_results().into_iter().next() }).await;
    assert_eq!((items[0].status, items[0].error.as_deref()), (DelegationStatus::Interrupted, Some("interrupted by a Koko restart")));
}

#[tokio::test]
async fn a_stale_thread_write_cannot_roll_a_delegation_back() {
    let t = Delegating::new().await;
    let result = t.delegate(json!({"task": "racy job"})).await;
    let stale = t.delegation(&result["task_id"]);
    t.agent("racy job").await.finish("done").await;
    eventually(|| async { (t.delegation(&result["task_id"]).delegation.unwrap().status == DelegationStatus::Completed).then_some(()) })
        .await;
    let mut rename = stale.clone();
    rename.title = "Renamed".into();
    t.fixture.orchestrator.update_thread(rename).unwrap();
    let after = t.delegation(&result["task_id"]);
    assert_eq!(after.title, "Renamed");
    assert_eq!(after.delegation.unwrap().status, DelegationStatus::Completed);
}

#[tokio::test]
async fn capabilities_report_harnesses_limits_and_counts() {
    let t = Delegating::new().await;
    t.delegate(json!({"task": "counted"})).await;
    let caps = t.tool("koko_agent_capabilities", json!({})).await.unwrap();
    assert_eq!(caps["limits"]["max_active_children"], 4);
    assert_eq!(caps["limits"]["active_children"], 1);
    assert_eq!(caps["limits"]["caller_depth"], 0);
    assert_eq!(caps["limits"]["can_delegate"], true);
    let harnesses = caps["harnesses"].as_array().unwrap();
    let claude = harnesses.iter().find(|h| h["provider"] == "claude-code").expect("claude-code listed");
    assert_eq!(claude["supports_steer"], true);
    assert!(!harnesses.iter().any(|h| h["provider"] == "opencode" && h["supports_steer"] == true));
    assert_eq!(caps["you"]["provider"], "claude-code");
}

#[test]
fn delegation_tools_are_declared_and_bridge_sized() {
    let definitions = crate::app_tools::native_tool_definitions();
    for name in super::delegation::TOOL_NAMES {
        let tool = definitions.iter().find(|tool| tool.name == name).unwrap_or_else(|| panic!("{name} is declared"));
        assert!(tool.name.bytes().all(|byte| byte.is_ascii_lowercase() || byte == b'_'), "{name}");
    }
    let delegate = definitions.iter().find(|tool| tool.name == "koko_agent_delegate").unwrap();
    for phrase in ["end your turn instead of polling", "delegate again with the full brief", "worktree", "shared"] {
        assert!(delegate.description.contains(phrase), "{phrase}");
    }
    assert!(delegate.input_schema["properties"].get("request_key").is_some(), "retryable like the other mutating tools");
    assert_eq!(delegate.input_schema["required"], json!(["task"]));
    let optional = crate::computer::ComputerUse::tool_definitions().len() + crate::browser_use::BrowserUse::tool_definitions().len();
    assert!(definitions.len() + optional <= 64, "native bridges carry at most 64 tools");
    let source = include_str!("../../../koko-drivers/src/pi/extension.ts");
    for name in super::delegation::TOOL_NAMES {
        assert!(source.contains(&format!("\"{name}\"")), "{name} must be allow-listed in extension.ts");
    }
}

// ---- review fixes ----

fn branch_list(root: &std::path::Path) -> String {
    run_git(root, &["branch", "--format=%(refname:short)"])
}

#[tokio::test]
async fn a_missing_worktree_directory_never_deletes_an_unmerged_branch() {
    let t = Delegating::new().await;
    let mut settings = t.fixture.orchestrator.inner.settings.get();
    settings.orchestration.max_active_children = 8;
    t.fixture.orchestrator.inner.settings.set(settings).unwrap();
    init_project_repo(&t.fixture.root);
    let unmerged = t.delegate(json!({"task": "keeps a commit", "workspace": "worktree"})).await;
    let merged = t.delegate(json!({"task": "lands a commit", "workspace": "worktree"})).await;
    let empty = t.delegate(json!({"task": "does nothing", "workspace": "worktree"})).await;
    let path = |result: &serde_json::Value| PathBuf::from(t.delegation(&result["task_id"]).worktree.unwrap().path);
    let branch = |result: &serde_json::Value| t.delegation(&result["task_id"]).delegation.unwrap().branch.unwrap();
    for (result, file) in [(&unmerged, "pending.txt"), (&merged, "landed.txt")] {
        std::fs::write(path(result).join(file), "x\n").unwrap();
        run_git(&path(result), &["add", "."]);
        run_git(&path(result), &["commit", "-q", "-m", file]);
    }
    run_git(&t.fixture.root, &["merge", "-q", "--no-ff", "-m", "merge landed", &branch(&merged)]);
    // The directories vanish (the user deleted them, a cleanup tool ran).
    for result in [&unmerged, &merged, &empty] {
        std::fs::remove_dir_all(path(result)).unwrap();
    }

    t.fixture.orchestrator.archive_thread_for_cleanup(t.parent.id).await.unwrap();

    let state = |result: &serde_json::Value| t.delegation(&result["task_id"]).delegation.unwrap().worktree_state;
    let branches = branch_list(&t.fixture.root);
    assert_eq!(state(&unmerged), Some(WorktreeState::Kept), "unmerged work is kept even though its directory is gone");
    assert!(branches.contains(&branch(&unmerged)), "the unmerged branch survives: {branches}");
    assert_eq!(state(&merged), Some(WorktreeState::Removed));
    assert!(!branches.contains(&branch(&merged)), "a merged branch goes: {branches}");
    assert_eq!(state(&empty), Some(WorktreeState::Removed));
    assert!(!branches.contains(&branch(&empty)), "a branch with no work goes: {branches}");
    let worktrees = run_git(&t.fixture.root, &["worktree", "list", "--porcelain"]);
    assert!(!worktrees.contains(&branch(&unmerged)), "the dead worktree registration is pruned: {worktrees}");

    // Forcing the removal of a kept worktree still never deletes the unmerged branch.
    let kept = t.delegation(&unmerged["task_id"]);
    t.fixture.orchestrator.delegation_worktree_remove(kept.id, true).await.unwrap();
    assert!(branch_list(&t.fixture.root).contains(&branch(&unmerged)));
}

#[tokio::test]
async fn a_stopping_parent_cannot_delegate_and_the_flag_lifts_afterwards() {
    let t = Delegating::new().await;
    {
        let _flag = t.fixture.orchestrator.delegation_flag_stopping(t.parent.id);
        let error = t.tool("koko_agent_delegate", json!({"task": "too late"})).await.unwrap_err();
        assert!(error.to_string().contains("being stopped"), "{error}");
        assert_eq!(t.fixture.store.delegation_children(t.parent.id).unwrap().len(), 0);
    }
    assert!(!t.fixture.orchestrator.delegation_is_stopping(t.parent.id));
    t.delegate(json!({"task": "in time"})).await;

    // A real stop flags the thread while it runs and clears the flag when done.
    let child = t.fixture.store.delegation_children(t.parent.id).unwrap().remove(0);
    t.fixture.orchestrator.stop_thread(t.parent.id, "test").await.ok();
    assert!(!t.fixture.orchestrator.delegation_is_stopping(t.parent.id));
    assert_eq!(t.fixture.store.thread_get(child.id).unwrap().unwrap().delegation.unwrap().status, DelegationStatus::Cancelled);
}

#[tokio::test]
async fn a_cleanup_archive_cancels_a_whole_tree_and_interrupts_every_agent() {
    let t = Delegating::new().await;
    let a = t.delegate(json!({"task": "tree a"})).await;
    let b = t.delegate(json!({"task": "tree b"})).await;
    let (agent_a, agent_b) = (t.agent("tree a").await, t.agent("tree b").await);
    let child_a = t.delegation(&a["task_id"]);
    let live_a = t.child_session(&child_a).await;
    let grand = t.fixture.tool(&child_a, &live_a, "g", "koko_agent_delegate", json!({"task": "tree grand"})).await.unwrap();
    let grand_agent = t.agent("tree grand").await;

    t.fixture.orchestrator.archive_thread_for_cleanup(t.parent.id).await.unwrap();

    for result in [&a, &b, &grand] {
        let thread = t.delegation(&result["task_id"]);
        assert_eq!(thread.delegation.unwrap().status, DelegationStatus::Cancelled);
        assert_eq!(thread.status, ThreadStatus::Archived);
    }
    assert_eq!((agent_a.interrupts.load(Ordering::SeqCst), agent_b.interrupts.load(Ordering::SeqCst), grand_agent.interrupts.load(Ordering::SeqCst)), (1, 1, 1));
    assert!(!t.fixture.orchestrator.delegation_is_stopping(t.parent.id));
}

#[test]
fn delegate_waits_are_bounded_to_fit_the_tool_timeout() {
    let definitions = crate::app_tools::native_tool_definitions();
    let delegate = definitions.iter().find(|tool| tool.name == "koko_agent_delegate").unwrap();
    assert_eq!(delegate.input_schema["properties"]["timeout_ms"]["maximum"], json!(50000));
    assert!(delegate.input_schema["properties"]["timeout_ms"]["description"].as_str().unwrap().contains("default 45000"));
    assert!(delegate.description.contains("request_key"), "retries are safe with a request_key");
    assert!(delegate.description.contains("git apply --3way"));
}

#[tokio::test]
async fn a_clean_checkout_seeds_the_worktree_from_head_without_a_snapshot_commit() {
    let t = Delegating::new().await;
    init_project_repo(&t.fixture.root);
    assert_eq!(run_git(&t.fixture.root, &["status", "--porcelain"]), "", "the fixture checkout is clean");
    let head = run_git(&t.fixture.root, &["rev-parse", "HEAD"]);
    // Branch-reachable commits only: the child's own turn checkpoints land
    // under refs/koko/ while it runs, and those snapshot commits are not
    // the seeding snapshot this test is about.
    let commits_before = run_git(&t.fixture.root, &["rev-list", "--branches", "--count"]);

    let result = t.delegate(json!({"task": "Clean seed", "workspace": "worktree"})).await;
    let child = t.delegation(&result["task_id"]);
    let info = child.delegation.clone().unwrap();
    assert_eq!(info.base_commit.as_deref(), Some(head.as_str()), "based directly on HEAD");
    assert_eq!(run_git(&t.fixture.root, &["rev-list", "--branches", "--count"]), commits_before, "no snapshot commit was created");

    // The result carries the base commit and the integration guidance.
    let dir = PathBuf::from(child.worktree.clone().unwrap().path);
    std::fs::write(dir.join("feature.txt"), "a\n").unwrap();
    run_git(&dir, &["add", "."]);
    run_git(&dir, &["commit", "-q", "-m", "feature"]);
    t.end_parent_turn().await;
    t.agent("Clean seed").await.finish("done").await;
    let items = eventually(|| async { t.queued_results().into_iter().next() }).await;
    assert_eq!(items[0].base_commit.as_deref(), Some(head.as_str()));
    let text = agent_results_text(&items);
    assert!(text.contains(&format!("based on {head}")), "{text}");
    assert!(text.contains("If your checkout is clean, merge the branch"), "{text}");
    assert!(text.contains(&format!("git diff {head}..")) && text.contains("| git apply --3way"), "{text}");
}

#[tokio::test]
async fn an_outcome_that_never_reached_the_parent_is_resent_after_a_restart() {
    let t = Delegating::new().await;
    let result = t.delegate(json!({"task": "report me"})).await;
    t.end_parent_turn().await;
    t.agent("report me").await.finish("the findings").await;
    let child = t.delegation(&result["task_id"]);
    eventually(|| async { t.queued_results().into_iter().next() }).await;
    eventually(|| async { t.delegation(&result["task_id"]).delegation.unwrap().parent_notified.then_some(()) }).await;

    // Delivered once: a restart sends nothing more.
    let clear_queue = || {
        for queued in t.fixture.store.queue_list(Some(t.parent.id)).unwrap() {
            t.fixture.orchestrator.remove_queued(t.parent.id, queued.id).unwrap();
        }
    };
    clear_queue();
    t.fixture.orchestrator.recover_after_restart().await.unwrap();
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert!(t.queued_results().is_empty(), "a notified outcome is not repeated");

    // The daemon died inside the debounce window: parent_notified was still false.
    t.fixture.orchestrator.delegation_update(child.id, |info| {
        info.parent_notified = false;
        true
    })
    .unwrap();
    t.fixture.orchestrator.recover_after_restart().await.unwrap();
    let items = eventually(|| async { t.queued_results().into_iter().next() }).await;
    assert_eq!((items[0].task_id, items[0].status, items[0].result.as_deref()), (child.delegation.unwrap().task_id, DelegationStatus::Completed, Some("the findings")));
    eventually(|| async { t.delegation(&result["task_id"]).delegation.unwrap().parent_notified.then_some(()) }).await;
}

#[test]
fn delivery_retry_backoff_doubles_and_caps() {
    use super::delegation::delivery_retry_delay;
    let base = Duration::from_secs(1);
    assert_eq!(delivery_retry_delay(base, 1), Duration::from_secs(1));
    assert_eq!(delivery_retry_delay(base, 2), Duration::from_secs(2));
    assert_eq!(delivery_retry_delay(base, 3), Duration::from_secs(4));
    assert_eq!(delivery_retry_delay(base, 7), Duration::from_secs(60), "capped at sixty times the base");
    assert_eq!(delivery_retry_delay(base, 100), Duration::from_secs(60));
}

#[tokio::test]
async fn a_failed_delivery_is_retried_and_lands_exactly_once_without_a_restart() {
    let t = Delegating::new().await;
    t.fixture.orchestrator.set_delegation_retry_base(Duration::from_millis(30));
    t.fixture.orchestrator.fail_next_delegation_deliveries(2);
    let result = t.delegate(json!({"task": "flaky delivery"})).await;
    t.end_parent_turn().await;
    t.agent("flaky delivery").await.finish("the findings").await;

    let items = eventually(|| async { t.queued_results().into_iter().next() }).await;
    assert_eq!((items.len(), items[0].result.as_deref()), (1, Some("the findings")));
    eventually(|| async { t.delegation(&result["task_id"]).delegation.unwrap().parent_notified.then_some(()) }).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(t.queued_results().len(), 1, "the retry landed once, not once per attempt");
    let events = t.fixture.store.events_for_thread(t.parent.id).unwrap();
    assert_eq!(
        events
            .iter()
            .filter(|event| matches!(&event.payload, EventPayload::MessageQueued { message }
                if matches!(message.message.parts.as_slice(), [ContentPart::AgentResults { .. }])))
            .count(),
        1
    );
    assert!(
        !events.iter().any(|event| matches!(&event.payload, EventPayload::ProviderNotice { text, .. } if text.contains("could not deliver"))),
        "a delivery that eventually lands needs no failure notice"
    );
}

#[tokio::test]
async fn a_newer_result_merges_into_a_retrying_batch() {
    let t = Delegating::new().await;
    // A backoff far longer than the test: only merging with the newer
    // result can deliver the first one promptly.
    t.fixture.orchestrator.set_delegation_retry_base(Duration::from_secs(30));
    t.fixture.orchestrator.fail_next_delegation_deliveries(1);
    t.delegate(json!({"task": "first job"})).await;
    t.delegate(json!({"task": "second job"})).await;
    t.end_parent_turn().await;

    t.agent("first job").await.finish("first done").await;
    eventually(|| async { (t.fixture.orchestrator.delegation_delivery_failures_left() == 0).then_some(()) }).await;
    assert!(t.queued_results().is_empty(), "the first delivery failed and is waiting to retry");

    t.agent("second job").await.finish("second done").await;
    let merged = eventually(|| async { t.queued_results().first().filter(|items| items.len() == 2).cloned() }).await;
    assert_eq!(merged.iter().map(|item| item.result.clone().unwrap()).collect::<Vec<_>>(), vec!["first done", "second done"]);
    let events = t.fixture.store.events_for_thread(t.parent.id).unwrap();
    assert_eq!(
        events
            .iter()
            .filter(|event| matches!(&event.payload, EventPayload::MessageQueued { message }
                if matches!(message.message.parts.as_slice(), [ContentPart::AgentResults { .. }])))
            .count(),
        1,
        "one merged message, not the second result alone and then a merged replacement"
    );
}

#[tokio::test]
async fn a_wait_during_the_retry_window_still_suppresses_the_batch() {
    let t = Delegating::new().await;
    t.fixture.orchestrator.set_delegation_retry_base(Duration::from_millis(400));
    t.fixture.orchestrator.fail_next_delegation_deliveries(1);
    let result = t.delegate(json!({"task": "waited on"})).await;
    t.agent("waited on").await.finish("the answer").await;
    eventually(|| async { (t.fixture.orchestrator.delegation_delivery_failures_left() == 0).then_some(()) }).await;

    // The parent is still in its turn and takes the result inline while the
    // failed batch is waiting to retry.
    let wait = t.tool("koko_agent_wait", json!({"task_ids": [result["task_id"]]})).await.unwrap();
    assert_eq!(wait["agents"][0]["result"].as_str(), Some("the answer"));

    tokio::time::sleep(Duration::from_millis(900)).await;
    assert!(
        !t.parent_messages.lock().await.iter().any(|message| matches!(message.parts.as_slice(), [ContentPart::AgentResults { .. }])),
        "the inline result is not repeated by the retry"
    );
    assert!(t.queued_results().is_empty());
    assert!(t.delegation(&result["task_id"]).delegation.unwrap().parent_notified);
}

#[tokio::test]
async fn archiving_the_parent_during_the_retry_window_ends_delivery_quietly() {
    let t = Delegating::new().await;
    t.fixture.orchestrator.set_delegation_retry_base(Duration::from_millis(400));
    t.fixture.orchestrator.fail_next_delegation_deliveries(1);
    let result = t.delegate(json!({"task": "orphaned result"})).await;
    t.end_parent_turn().await;
    t.agent("orphaned result").await.finish("nobody is listening").await;
    eventually(|| async { (t.fixture.orchestrator.delegation_delivery_failures_left() == 0).then_some(()) }).await;

    t.fixture.orchestrator.archive_thread(t.parent.id).await.unwrap();
    tokio::time::sleep(Duration::from_millis(900)).await;
    assert!(t.queued_results().is_empty(), "nothing is queued for an archived parent");
    let events = t.fixture.store.events_for_thread(t.parent.id).unwrap();
    assert!(
        !events.iter().any(|event| matches!(&event.payload, EventPayload::ProviderNotice { text, .. } if text.contains("could not deliver"))),
        "an archived parent ends the retry quietly, with no failure notice"
    );
    assert!(t.delegation(&result["task_id"]).delegation.unwrap().parent_notified, "the retry stopped instead of spinning");
}

#[tokio::test]
async fn exhausted_delivery_retries_are_visible_on_the_parent_and_a_restart_still_recovers() {
    use super::delegation::DELIVERY_MAX_ATTEMPTS;
    let t = Delegating::new().await;
    t.fixture.orchestrator.set_delegation_retry_base(Duration::from_millis(20));
    t.fixture.orchestrator.fail_next_delegation_deliveries(u64::from(DELIVERY_MAX_ATTEMPTS));
    let result = t.delegate(json!({"task": "undeliverable"})).await;
    t.end_parent_turn().await;
    t.agent("undeliverable").await.finish("the findings").await;

    let notice = eventually(|| async {
        t.fixture.store.events_for_thread(t.parent.id).unwrap().into_iter().find_map(|event| match event.payload {
            EventPayload::ProviderNotice { level: NoticeLevel::Warning, text, .. } if text.contains("could not deliver") => Some(text),
            _ => None,
        })
    })
    .await;
    assert!(notice.contains("could not deliver delegated agent results"), "{notice}");
    assert!(t.queued_results().is_empty());
    assert!(
        !t.delegation(&result["task_id"]).delegation.unwrap().parent_notified,
        "giving up for this run leaves the outcome recoverable"
    );

    // Restart recovery is still the cure of last resort.
    t.fixture.orchestrator.recover_after_restart().await.unwrap();
    let items = eventually(|| async { t.queued_results().into_iter().next() }).await;
    assert_eq!(items[0].result.as_deref(), Some("the findings"));
    eventually(|| async { t.delegation(&result["task_id"]).delegation.unwrap().parent_notified.then_some(()) }).await;
}

#[tokio::test]
async fn restart_recovery_during_the_retry_window_merges_instead_of_double_delivering() {
    let t = Delegating::new().await;
    t.fixture.orchestrator.set_delegation_retry_base(Duration::from_secs(30));
    t.fixture.orchestrator.fail_next_delegation_deliveries(1);
    let result = t.delegate(json!({"task": "recover me once"})).await;
    t.end_parent_turn().await;
    t.agent("recover me once").await.finish("the findings").await;
    eventually(|| async { (t.fixture.orchestrator.delegation_delivery_failures_left() == 0).then_some(()) }).await;

    // Recovery re-pushes the unnotified outcome while its retry is pending.
    t.fixture.orchestrator.recover_after_restart().await.unwrap();
    let items = eventually(|| async { t.queued_results().into_iter().next() }).await;
    assert_eq!((items.len(), items[0].result.as_deref()), (1, Some("the findings")));
    eventually(|| async { t.delegation(&result["task_id"]).delegation.unwrap().parent_notified.then_some(()) }).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(t.queued_results().len(), 1, "recovery and the pending retry delivered one copy between them");
}

#[test]
fn delegation_rows_written_before_parent_notified_existed_read_as_notified() {
    let row = json!({
        "task_id": Uuid::now_v7(), "operation_id": Uuid::now_v7(), "parent_thread_id": Uuid::now_v7(),
        "depth": 1, "status": "completed", "started_at": chrono::Utc::now(),
    });
    let info: DelegationInfo = serde_json::from_value(row).unwrap();
    assert!(info.parent_notified, "old rows must not be re-sent");
}

#[test]
fn long_errors_and_result_batches_are_capped() {
    use super::delegation::{cap_batch, cap_error};
    let capped = cap_error("e".repeat(10_000));
    assert!(capped.len() <= 4096 + 16 && capped.ends_with("[truncated]"), "{}", capped.len());
    assert_eq!(cap_error("short"), "short");

    let item = |n: u128, result: String| AgentResultItem {
        task_id: Uuid::from_u128(n),
        thread_id: Uuid::from_u128(n + 100),
        title: format!("agent {n}"),
        provider: ProviderKind::Codex,
        model: None,
        role: DelegationRole::General,
        status: DelegationStatus::Completed,
        result: Some(result),
        error: None,
        terminal_reason: None,
        workspace: DelegationWorkspace::Shared,
        branch: None,
        head_commit: None,
        base_commit: None,
        diffstat: None,
        files_touched: Vec::new(),
        conflicts: Vec::new(),
    };
    let mut items = vec![item(1, "a".repeat(30_000)), item(2, "b".repeat(30_000)), item(3, "c".repeat(30_000))];
    cap_batch(&mut items);
    assert!(agent_results_text(&items).len() <= 64 * 1024 + 2048, "{}", agent_results_text(&items).len());
    assert!(items[0].result.as_ref().unwrap().contains("use koko_agent_status for the full result"), "the oldest shrinks first");
    assert!(items[0].result.as_ref().unwrap().chars().count() < 700);
    assert_eq!(items[2].result.as_ref().unwrap().len(), 30_000, "the newest stays whole while it fits");
    let mut small = vec![item(4, "fine".into())];
    cap_batch(&mut small);
    assert_eq!(small[0].result.as_deref(), Some("fine"));
}

#[tokio::test]
async fn a_failed_turn_error_is_capped_on_the_delegation() {
    let t = Delegating::new().await;
    let result = t.delegate(json!({"task": "noisy failure"})).await;
    t.agent("noisy failure").await.tx.send(DriverEvent::TurnFailed { error: "x".repeat(20_000), problem: None, accounting: None }).await.unwrap();
    let info = eventually(|| async {
        let info = t.delegation(&result["task_id"]).delegation.unwrap();
        (info.status == DelegationStatus::Failed).then_some(info)
    })
    .await;
    assert!(info.error.unwrap().len() <= 4096 + 16);
}

#[tokio::test]
async fn cancelling_drops_queues_only_for_descendants_that_were_running() {
    let t = Delegating::new().await;
    let result = t.delegate(json!({"task": "mid job"})).await;
    let child = t.delegation(&result["task_id"]);
    let child_live = t.child_session(&child).await;
    let running = t.fixture.tool(&child, &child_live, "n1", "koko_agent_delegate", json!({"task": "leaf running"})).await.unwrap();
    let finished = t.fixture.tool(&child, &child_live, "n2", "koko_agent_delegate", json!({"task": "leaf finished"})).await.unwrap();
    t.agent("leaf finished").await.finish("leaf done").await;
    eventually(|| async { (t.delegation(&finished["task_id"]).delegation.unwrap().status == DelegationStatus::Completed).then_some(()) }).await;
    let (running, finished) = (t.delegation(&running["task_id"]), t.delegation(&finished["task_id"]));
    for thread in [&running, &finished] {
        t.fixture
            .orchestrator
            .enqueue(methods::QueuedMessage { id: Uuid::now_v7(), thread_id: thread.id, message: UserMessage::text("queued later"), paused: false })
            .unwrap();
    }

    t.tool("koko_agent_cancel", json!({"task_id": result["task_id"]})).await.unwrap();

    assert!(t.fixture.store.queue_list(Some(running.id)).unwrap().is_empty(), "a cancelled agent's queue is dropped");
    assert_eq!(t.fixture.store.queue_list(Some(finished.id)).unwrap().len(), 1, "a finished agent keeps its queue");
}

#[tokio::test]
async fn a_group_parent_delegates_into_its_own_container_of_member_worktrees() {
    let mut t = Delegating::new().await;
    let folder = t.fixture.root.join("acme");
    for member in ["api", "web"] {
        let dir = folder.join(member);
        std::fs::create_dir_all(&dir).unwrap();
        run_git(&dir, &["init", "-q"]);
        run_git(&dir, &["config", "core.autocrlf", "false"]);
        run_git(&dir, &["config", "user.name", "Group"]);
        run_git(&dir, &["config", "user.email", "group@example.com"]);
        std::fs::write(dir.join("a.txt"), "one\n").unwrap();
        run_git(&dir, &["add", "."]);
        run_git(&dir, &["commit", "-q", "-m", "init"]);
    }
    // Upserts never move a thread between projects, so the parent keeps the
    // fixture's project; the members snapshot is what makes it a group thread.
    let mut project = t.fixture.project.clone();
    project.id = Uuid::now_v7();
    project.name = "acme".into();
    project.path = folder.to_string_lossy().into_owned();
    project.kind = ProjectKind::Group;
    project.members = ["api", "web"].iter().map(|p| ProjectMember { path: (*p).into(), name: (*p).into(), status: MemberStatus::Ok }).collect();
    t.fixture.store.project_insert(&project).unwrap();
    let project = t.fixture.store.project_get(project.id).unwrap().unwrap();
    t.parent.project_id = project.id;
    t.parent.cwd = project.path.clone();
    t.parent.members = super::group_git::snapshot_members(&project);
    t.fixture.store.thread_upsert(&t.parent).unwrap();
    // The parent has uncommitted work in api only.
    std::fs::write(folder.join("api/a.txt"), "one\nparent\n").unwrap();

    let result = t.delegate(json!({"task": "Change both", "workspace": "worktree"})).await;
    let child = t.delegation(&result["task_id"]);
    let container = std::path::PathBuf::from(&child.cwd);
    let branch = format!("koko/{}", child.id);
    assert_eq!(child.worktree.as_ref().map(|w| w.branch.as_str()), Some(branch.as_str()));
    assert_eq!(child.members.iter().map(|m| (m.path.as_str(), m.included, m.worktree.is_some())).collect::<Vec<_>>(), [
        ("api", true, true),
        ("web", true, true)
    ]);
    assert_eq!(std::fs::read_to_string(container.join("api/a.txt")).unwrap(), "one\nparent\n", "a dirty member is seeded from a snapshot");
    assert_eq!(run_git(&container.join("web"), &["rev-parse", "HEAD"]), run_git(&folder.join("web"), &["rev-parse", "HEAD"]));

    let agent = t.agent("Change both").await;
    assert_eq!(agent.cwd, container);
    std::fs::write(container.join("web/b.txt"), "b\n").unwrap();
    run_git(&container.join("web"), &["add", "."]);
    run_git(&container.join("web"), &["commit", "-q", "-m", "web change"]);
    agent.finish("Done.").await;
    let done = eventually(|| async {
        let thread = t.delegation(&result["task_id"]);
        (thread.delegation.as_ref().unwrap().status != DelegationStatus::Running).then_some(thread)
    })
    .await;
    let info = done.delegation.clone().unwrap();
    assert_eq!(info.diffstat, Some(DiffStat { files: 1, additions: 1, deletions: 0 }));
    assert_eq!(info.result.as_deref(), Some("Done."));
    let removed = t.fixture.orchestrator.delegation_worktree_remove(done.id, true).await.unwrap();
    assert_eq!(removed.delegation.unwrap().worktree_state, Some(WorktreeState::Removed));
    assert!(!container.exists());
    assert_eq!(run_git(&folder.join("api"), &["worktree", "list", "--porcelain"]).matches("worktree ").count(), 1);
}

#[tokio::test]
async fn a_group_child_s_files_outside_its_repositories_block_cleanup_and_survive_removal() {
    let mut t = Delegating::new().await;
    let folder = t.fixture.root.join("acme");
    for member in ["api", "web"] {
        let dir = folder.join(member);
        std::fs::create_dir_all(&dir).unwrap();
        run_git(&dir, &["init", "-q"]);
        run_git(&dir, &["config", "core.autocrlf", "false"]);
        run_git(&dir, &["config", "user.name", "Group"]);
        run_git(&dir, &["config", "user.email", "group@example.com"]);
        std::fs::write(dir.join("a.txt"), "one\n").unwrap();
        run_git(&dir, &["add", "."]);
        run_git(&dir, &["commit", "-q", "-m", "init"]);
    }
    // The stored parent keeps the fixture's project, so Koko copies from its folder.
    std::fs::write(std::path::Path::new(&t.fixture.project.path).join("AGENTS.md"), "# acme\n").unwrap();
    let mut project = t.fixture.project.clone();
    project.id = Uuid::now_v7();
    project.path = folder.to_string_lossy().into_owned();
    project.kind = ProjectKind::Group;
    project.members = ["api", "web"].iter().map(|p| ProjectMember { path: (*p).into(), name: (*p).into(), status: MemberStatus::Ok }).collect();
    t.fixture.store.project_insert(&project).unwrap();
    let project = t.fixture.store.project_get(project.id).unwrap().unwrap();
    t.parent.project_id = project.id;
    t.parent.cwd = project.path.clone();
    t.parent.members = super::group_git::snapshot_members(&project);
    t.fixture.store.thread_upsert(&t.parent).unwrap();

    let result = t.delegate(json!({"task": "Plan it", "workspace": "worktree"})).await;
    let child = t.delegation(&result["task_id"]);
    let container = std::path::PathBuf::from(&child.cwd);
    assert_eq!(std::fs::read_to_string(container.join("AGENTS.md")).unwrap(), "# acme\n");
    let agent = t.agent("Plan it").await;
    // The agent commits nothing, but writes at its cwd: the container root.
    std::fs::write(container.join("PLAN.md"), "the plan\n").unwrap();
    std::fs::write(container.join("AGENTS.md"), "# acme\nlearned\n").unwrap();
    agent.finish("Done.").await;
    let done = eventually(|| async {
        let thread = t.delegation(&result["task_id"]);
        (thread.delegation.as_ref().unwrap().status != DelegationStatus::Running).then_some(thread)
    })
    .await;

    t.fixture.orchestrator.delegation_cleanup_on_archive(done.id).await;
    let kept = t.delegation(&result["task_id"]);
    assert_eq!(kept.delegation.unwrap().worktree_state, Some(WorktreeState::Kept));
    assert!(container.join("PLAN.md").exists(), "automatic cleanup keeps files outside the repositories");
    let error = t.fixture.orchestrator.delegation_worktree_remove(done.id, false).await.unwrap_err();
    assert!(error.to_string().contains("remove it anyway"), "{error}");

    let removed = t.fixture.orchestrator.delegation_worktree_remove(done.id, true).await.unwrap();
    assert_eq!(removed.delegation.unwrap().worktree_state, Some(WorktreeState::Removed));
    assert!(!container.exists());
    let recovery = t.fixture.root.join("worktree-recovery").join(done.id.to_string());
    let saved = std::fs::read_dir(&recovery).unwrap().next().unwrap().unwrap().path();
    assert_eq!(std::fs::read_to_string(saved.join("PLAN.md")).unwrap(), "the plan\n");
    assert_eq!(std::fs::read_to_string(saved.join("AGENTS.md")).unwrap(), "# acme\nlearned\n");
    assert!(!saved.join("api").exists(), "member worktrees stay with git");
}

fn add_named_account(t: &Delegating, kind: ProviderKind, id: &str, name: &str) {
    let mut settings = t.fixture.orchestrator.inner.settings.get();
    let provider = settings.providers.entry(kind).or_default();
    // A scratch home: preparing accounts links into it, never into the real ~/.claude or ~/.codex.
    provider.env.insert("HOME".into(), t.fixture.root.join("home").to_string_lossy().into_owned());
    provider.binary = Some(t.fixture.root.join("missing-binary").to_string_lossy().into_owned());
    let directory = t.fixture.root.join("accounts").join(id);
    std::fs::create_dir_all(&directory).unwrap();
    provider.accounts.insert(
        id.into(),
        ProviderAccount {
            name: name.into(),
            directory: directory.to_string_lossy().into_owned(),
            email: Some(format!("{id}@example.com")),
            ..Default::default()
        },
    );
    t.fixture.orchestrator.inner.settings.set(settings).unwrap();
}

#[tokio::test]
async fn a_child_runs_on_the_account_the_parent_names_and_only_one_signed_in_here() {
    let t = Delegating::new().await;
    add_named_account(&t, ProviderKind::ClaudeCode, "work", "Work");
    let work = ProviderInstance { kind: ProviderKind::ClaudeCode, instance: "work".into() };

    // Capabilities list the accounts with name, key and default, and never a limit.
    let capabilities = t.tool("koko_agent_capabilities", json!({})).await.unwrap();
    let accounts = capabilities["accounts"].as_array().unwrap();
    let listed = accounts.iter().find(|account| account["instance"] == "work").unwrap();
    assert_eq!((listed["name"].as_str(), listed["key"].as_str()), (Some("Work"), Some("claude-code:work@example.com")));
    assert_eq!(listed["is_default"], false);
    assert!(accounts.iter().any(|account| account["instance"] == "default" && account["is_default"] == true));
    let text = capabilities["accounts"].to_string();
    assert!(!text.contains("percent") && !text.contains("limit"), "{text}");

    // By name or key: the child is pinned to it.
    for query in ["Work", "claude-code:work@example.com"] {
        let result = t.delegate(json!({"task": format!("job on {query}"), "account": query})).await;
        let child = t.delegation(&result["task_id"]);
        assert_eq!(t.fixture.store.meta_get(&format!("account_override:{}", child.id)).unwrap().as_deref(), Some("work"));
        assert_eq!(t.fixture.orchestrator.thread_target(child.id).unwrap().target.provider, work);
    }
    // Without one, the child follows the default account.
    let result = t.delegate(json!({"task": "job on the default"})).await;
    let child = t.delegation(&result["task_id"]);
    assert_eq!(t.fixture.orchestrator.thread_target(child.id).unwrap().target.provider.instance, "default");

    let unknown = t.tool("koko_agent_delegate", json!({"task": "x", "account": "Nope"})).await.unwrap_err().to_string();
    assert!(unknown.contains("no account \"Nope\"") && unknown.contains("Accounts here: Claude Code terminal login, Work"), "{unknown}");
    t.fixture.orchestrator.mark_account_signed_out(&work, true).unwrap();
    let signed_out = t.tool("koko_agent_delegate", json!({"task": "x", "account": "Work"})).await.unwrap_err().to_string();
    assert!(signed_out.contains("Work is signed out"), "{signed_out}");
}

#[tokio::test]
async fn a_child_out_of_limit_waits_for_its_own_reset_and_says_so() {
    let t = Delegating::new().await;
    add_named_account(&t, ProviderKind::Codex, "spare", "Spare");
    let result = t.delegate(json!({"task": "limited job", "provider": "codex"})).await;
    t.end_parent_turn().await;
    let child = t.delegation(&result["task_id"]);
    let default = ProviderInstance { kind: ProviderKind::Codex, instance: "default".into() };
    t.fixture.orchestrator.inner.usage.observe_account(
        &default,
        &[UsageLimit { name: "5 hours".into(), used_percent: 100.0, window_minutes: Some(300), resets_at: Some(chrono::Utc::now().timestamp() + 3600), resets_text: None }],
    );
    let agent = t.agent("limited job").await;
    agent.tx.send(DriverEvent::TurnFailed { error: "You've hit your usage limit for the 5-hour window.".into(), problem: None, accounting: None }).await.unwrap();
    let info = eventually(|| async {
        let info = t.fixture.store.thread_get(child.id).unwrap().unwrap().delegation.unwrap();
        info.error.as_deref().is_some_and(|error| error.contains("waits for its reset")).then_some(info)
    })
    .await;
    assert_eq!(info.status, DelegationStatus::Running, "it continues later on the same account");
    assert!(t.queued_results().is_empty(), "no failure was reported");
    let wait = eventually(|| async { t.fixture.orchestrator.pending_wait(child.id).unwrap() }).await;
    assert_eq!(wait.account, default, "never another account");
}


/// A delegated Codex child held by a quota recovery wait, with its wait armed.
async fn held_quota_child(task: &str) -> (Delegating, Thread, serde_json::Value) {
    let t = Delegating::new().await;
    add_named_account(&t, ProviderKind::Codex, "spare", "Spare");
    let result = t.delegate(json!({"task": task, "provider": "codex"})).await;
    t.end_parent_turn().await;
    let child = t.delegation(&result["task_id"]);
    let default = ProviderInstance { kind: ProviderKind::Codex, instance: "default".into() };
    t.fixture.orchestrator.inner.usage.observe_account(
        &default,
        &[UsageLimit { name: "5 hours".into(), used_percent: 100.0, window_minutes: Some(300), resets_at: Some(chrono::Utc::now().timestamp() + 3600), resets_text: None }],
    );
    let agent = t.agent(task).await;
    agent.tx.send(DriverEvent::TurnFailed { error: "You've hit your usage limit for the 5-hour window.".into(), problem: None, accounting: None }).await.unwrap();
    let info = eventually(|| async {
        let info = t.fixture.store.thread_get(child.id).unwrap().unwrap().delegation.unwrap();
        (info.terminal_reason == Some(DelegationTerminalReason::QuotaExhausted)).then_some(info)
    })
    .await;
    assert_eq!(info.status, DelegationStatus::Running, "the receipt is held, not delivered");
    eventually(|| async { t.fixture.orchestrator.pending_wait(child.id).unwrap() }).await;
    assert!(t.queued_results().is_empty(), "no receipt while recovery waits");
    (t, child, result)
}

#[tokio::test]
async fn model_unavailable_and_quota_endings_receipt_their_reason_once() {
    let t = Delegating::new().await;
    let model = t.delegate(json!({"task": "model job"})).await;
    let quota = t.delegate(json!({"task": "quota job"})).await;
    t.end_parent_turn().await;
    // A model-not-found failure first rebuilds the process and resends,
    // bounded; only the last attempt's failure is terminal.
    for attempt in 0..super::SPAWN_ATTEMPTS {
        t.agent_attempt("model job", attempt)
            .await
            .tx
            .send(DriverEvent::TurnFailed { error: "API Error: 404 model not found: gpt-9".into(), problem: None, accounting: None })
            .await
            .unwrap();
    }
    t.agent("quota job")
        .await
        .tx
        .send(DriverEvent::TurnFailed { error: "Quota exhausted for this model.".into(), problem: None, accounting: None })
        .await
        .unwrap();
    let items = eventually(|| async {
        let batches = t.queued_results();
        let items: Vec<AgentResultItem> = batches.into_iter().flatten().collect();
        (items.len() == 2).then_some(items)
    })
    .await;
    let by_task = |result: &serde_json::Value| {
        let task_id = Uuid::parse_str(result["task_id"].as_str().unwrap()).unwrap();
        items.iter().find(|item| item.task_id == task_id).unwrap().clone()
    };
    assert_eq!(by_task(&model).terminal_reason, Some(DelegationTerminalReason::ModelUnavailable));
    assert_eq!(by_task(&quota).terminal_reason, Some(DelegationTerminalReason::QuotaExhausted));
    assert!(agent_results_text(&items).contains("Terminal reason: model unavailable (model_unavailable)"));
    assert!(agent_results_text(&items).contains("Terminal reason: quota exhausted (quota_exhausted)"));
    // The stored records carry the same classification the status view reads.
    assert_eq!(t.delegation(&model["task_id"]).delegation.unwrap().terminal_reason, Some(DelegationTerminalReason::ModelUnavailable));
    assert_eq!(t.delegation(&quota["task_id"]).delegation.unwrap().terminal_reason, Some(DelegationTerminalReason::QuotaExhausted));
    // Settling again delivers nothing more.
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert_eq!(t.queued_results().into_iter().flatten().count(), 2);
}

#[tokio::test]
async fn a_classified_problem_names_the_receipt_reason_over_generic_text() {
    let t = Delegating::new().await;
    let quota = t.delegate(json!({"task": "coded quota job"})).await;
    let model = t.delegate(json!({"task": "coded model job"})).await;
    t.end_parent_turn().await;
    // Structured harness codes name these endings; the text says neither.
    t.agent("coded quota job")
        .await
        .tx
        .send(DriverEvent::TurnFailed {
            error: "Request failed".into(),
            problem: koko_drivers::failure::classify_codex(Some(&json!("usageLimitExceeded")), "Request failed"),
            accounting: None,
        })
        .await
        .unwrap();
    for attempt in 0..super::SPAWN_ATTEMPTS {
        t.agent_attempt("coded model job", attempt)
            .await
            .tx
            .send(DriverEvent::TurnFailed {
                error: "Request failed".into(),
                problem: Some(koko_drivers::failure::model_catalog_problem(ProviderKind::ClaudeCode, "Request failed")),
                accounting: None,
            })
            .await
            .unwrap();
    }
    let items = eventually(|| async {
        let items: Vec<AgentResultItem> = t.queued_results().into_iter().flatten().collect();
        (items.len() == 2).then_some(items)
    })
    .await;
    let by_task = |result: &serde_json::Value| {
        let task_id = Uuid::parse_str(result["task_id"].as_str().unwrap()).unwrap();
        items.iter().find(|item| item.task_id == task_id).unwrap().clone()
    };
    assert_eq!(by_task(&quota).terminal_reason, Some(DelegationTerminalReason::QuotaExhausted));
    assert_eq!(by_task(&model).terminal_reason, Some(DelegationTerminalReason::ModelUnavailable));
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert_eq!(t.queued_results().into_iter().flatten().count(), 2, "each receipt lands once");
}

#[tokio::test]
async fn stopping_a_child_in_its_quota_wait_delivers_the_held_receipt_once() {
    let (t, child, _result) = held_quota_child("stopped limited job").await;
    t.fixture.orchestrator.stop_thread(child.id, "test").await.unwrap();
    assert!(t.fixture.orchestrator.pending_wait(child.id).unwrap().is_none(), "the wait is cancelled");
    let info = t.fixture.store.thread_get(child.id).unwrap().unwrap().delegation.unwrap();
    assert_eq!(info.status, DelegationStatus::Cancelled);
    assert_eq!(info.terminal_reason, Some(DelegationTerminalReason::QuotaExhausted), "the classification survives the cancel");
    let items = eventually(|| async { t.queued_results().into_iter().next() }).await;
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].status, DelegationStatus::Cancelled);
    assert_eq!(items[0].terminal_reason, Some(DelegationTerminalReason::QuotaExhausted));
    // A late recovery failure or timer cannot duplicate the receipt.
    assert!(!t.fixture.orchestrator.delegation_settle_recovery_failure(child.id, "late recovery"));
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert_eq!(t.queued_results().into_iter().flatten().count(), 1);
}

#[tokio::test]
async fn a_quota_recovery_that_cannot_schedule_delivers_the_held_receipt_once() {
    let (t, child, _result) = held_quota_child("unschedulable limited job").await;
    // Recovery resolves by failing: the wait is gone and no reset is known.
    assert!(t.fixture.orchestrator.cancel_account_wait(child.id, "test").unwrap());
    let default = ProviderInstance { kind: ProviderKind::Codex, instance: "default".into() };
    // A second full window with no known reset: observing a reset-less
    // reading of the first window would keep its known reset.
    t.fixture.orchestrator.inner.usage.observe_account(
        &default,
        &[UsageLimit { name: "weekly".into(), used_percent: 100.0, window_minutes: Some(10080), resets_at: None, resets_text: None }],
    );
    t.fixture.orchestrator.recover_limited_turn(child.id).await.unwrap();
    // A recovery pass spawned earlier may be the one that settles it.
    let info = eventually(|| async {
        let info = t.fixture.store.thread_get(child.id).unwrap().unwrap().delegation.unwrap();
        (info.status == DelegationStatus::Failed).then_some(info)
    })
    .await;
    assert_eq!(info.terminal_reason, Some(DelegationTerminalReason::QuotaExhausted));
    assert!(info.error.as_deref().is_some_and(|error| error.starts_with("Quota exhausted.")), "{info:?}");
    let items = eventually(|| async { t.queued_results().into_iter().next() }).await;
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].terminal_reason, Some(DelegationTerminalReason::QuotaExhausted));
    // Deciding again does not duplicate it.
    t.fixture.orchestrator.recover_limited_turn(child.id).await.unwrap();
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert_eq!(t.queued_results().into_iter().flatten().count(), 1);
}

#[tokio::test]
async fn a_resumed_quota_child_completes_with_one_unclassified_receipt() {
    let (t, child, _result) = held_quota_child("resumed limited job").await;
    assert!(t.fixture.orchestrator.continue_account_wait_now(child.id).await.unwrap());
    let agent = t.agent("resumed limited job").await;
    eventually(|| async { agent.transcript().await.contains("Continue the interrupted task").then_some(()) }).await;
    agent.finish("resumed and done").await;
    let items = eventually(|| async { t.queued_results().into_iter().next() }).await;
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].status, DelegationStatus::Completed, "{items:?}");
    assert_eq!(items[0].result.as_deref(), Some("resumed and done"));
    assert_eq!(items[0].terminal_reason, None, "a recovered child does not keep the quota ending");
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert_eq!(t.queued_results().into_iter().flatten().count(), 1);
}

/// A driver whose first `failures` starts die before a session exists, or
/// fail deterministically when `deterministic` is set.
struct FlakyStartDriver {
    failures: Arc<AtomicUsize>,
    attempts: Arc<AtomicUsize>,
    deterministic: bool,
    spawned: Arc<std::sync::Mutex<Vec<ScriptedChild>>>,
}

#[async_trait::async_trait]
impl koko_drivers::AgentDriver for FlakyStartDriver {
    fn kind(&self) -> ProviderKind {
        ProviderKind::ClaudeCode
    }

    async fn probe(&self, _binary: Option<&PathBuf>) -> ProviderStatus {
        ScriptedDriver { kind: ProviderKind::ClaudeCode, spawned: self.spawned.clone() }.probe(None).await
    }

    async fn spawn(&self, config: koko_drivers::SessionConfig) -> koko_drivers::Result<koko_drivers::SpawnedSession> {
        self.attempts.fetch_add(1, Ordering::SeqCst);
        if self.failures.load(Ordering::SeqCst) > 0 {
            self.failures.fetch_sub(1, Ordering::SeqCst);
            return Err(if self.deterministic {
                koko_drivers::DriverError::BinaryNotFound("agent".into())
            } else {
                koko_drivers::DriverError::ProcessExited("died at startup".into())
            });
        }
        ScriptedDriver { kind: ProviderKind::ClaudeCode, spawned: self.spawned.clone() }.spawn(config).await
    }
}

#[tokio::test]
async fn a_provider_that_fails_to_start_retries_and_the_next_send_is_clean() {
    let spawned = Arc::new(std::sync::Mutex::new(Vec::new()));
    let attempts = Arc::new(AtomicUsize::new(0));
    let mut drivers = DriverRegistry::default();
    drivers.register(Arc::new(FlakyStartDriver {
        failures: Arc::new(AtomicUsize::new(2)),
        attempts: attempts.clone(),
        deterministic: false,
        spawned: spawned.clone(),
    }));
    let fixture = Fixture::with_drivers(drivers);
    std::fs::create_dir_all(&fixture.root).unwrap();
    let thread = fixture.thread(ThreadStatus::Idle);
    // Two transient start failures back off and retry; the third start lands
    // and the thread is not quarantined behind the failures.
    let (live, reused) = fixture.orchestrator.ensure_session(&thread).await.unwrap();
    assert!(!reused);
    assert_eq!(attempts.load(Ordering::SeqCst), 3);
    assert_eq!(spawned.lock().unwrap().len(), 1);
    assert!(fixture.has_session(&thread).await);
    drop(live);
}

#[tokio::test]
async fn a_deterministic_start_failure_surfaces_without_retrying() {
    let spawned = Arc::new(std::sync::Mutex::new(Vec::new()));
    let attempts = Arc::new(AtomicUsize::new(0));
    let mut drivers = DriverRegistry::default();
    drivers.register(Arc::new(FlakyStartDriver {
        failures: Arc::new(AtomicUsize::new(5)),
        attempts: attempts.clone(),
        deterministic: true,
        spawned,
    }));
    let fixture = Fixture::with_drivers(drivers);
    std::fs::create_dir_all(&fixture.root).unwrap();
    let thread = fixture.thread(ThreadStatus::Idle);
    let error = fixture.orchestrator.ensure_session(&thread).await.err().unwrap();
    assert!(error.to_string().contains("isn’t installed"), "{error}");
    assert_eq!(attempts.load(Ordering::SeqCst), 1, "a missing binary is not retried");
    assert!(!fixture.has_session(&thread).await);
}

#[tokio::test]
async fn retrying_a_delegate_after_a_cancelled_worktree_create_reuses_the_identity() {
    let t = Delegating::new().await;
    init_project_repo(&t.fixture.root);
    let operation_id = Uuid::now_v7();
    let child_id = super::derived_operation_id(operation_id, 0x7b);
    // What a cancelled first attempt leaves behind: its worktree folder and
    // branch, with no child thread committed.
    let dir = t.fixture.orchestrator.worktree_dir(&t.fixture.project, &child_id.to_string());
    std::fs::create_dir_all(dir.parent().unwrap()).unwrap();
    run_git(&t.fixture.root, &["worktree", "add", "-b", &format!("koko/{child_id}"), &dir.to_string_lossy()]);

    let args = json!({"task": "Implement the feature", "workspace": "worktree", "operation_id": operation_id});
    let result = t.delegate(args.clone()).await;
    assert_eq!(result["thread_id"], json!(child_id), "the retry reuses the cancelled attempt's identity");
    let child = t.delegation(&result["task_id"]);
    assert_eq!(child.id, child_id);
    assert_eq!(child.worktree.as_ref().map(|worktree| worktree.path.as_str()), Some(dir.to_string_lossy().as_ref()));
    assert_eq!(t.fixture.store.delegation_children(t.parent.id).unwrap().len(), 1, "exactly one child");

    let retry = t.delegate(args).await;
    assert_eq!(retry["thread_id"], result["thread_id"]);
    assert_eq!(retry["task_id"], result["task_id"]);
    assert_eq!(t.fixture.store.delegation_children(t.parent.id).unwrap().len(), 1, "a further retry is the same child");
}


#[test]
fn limit_signals_name_their_retry_time() {
    let now = chrono::DateTime::from_timestamp(1_800_000_000, 0).unwrap();
    let at = |text: &str| super::delegation::limit_retry_at(text, now).map(|at| at.timestamp() - now.timestamp());
    assert_eq!(at("API Error: 429 rate_limit_error, retry after 60 seconds"), Some(60));
    assert_eq!(at("The API is overloaded. Retrying in 13 s (attempt 3 of 10)."), Some(13));
    assert_eq!(at("You've hit your usage limit, resets in 2 hours"), Some(7200));
    assert_eq!(at("quota exhausted, try again in 5 minutes"), Some(300));
    assert_eq!(at("Error 429 RESOURCE_EXHAUSTED retryDelay:42s"), Some(42));
    assert_eq!(at("Error 429 quotaResetDelay:1h30m"), Some(5400));
    assert_eq!(
        super::delegation::limit_retry_at("rate limit will reset at 2027-01-15T12:30:00Z", now).map(|at| at.to_rfc3339()),
        Some("2027-01-15T12:30:00+00:00".to_string())
    );
    assert_eq!(at("You've hit your usage limit. Upgrade to Pro or try again in 4 days."), Some(4 * 86_400));
    assert_eq!(
        super::delegation::limit_retry_at("Claude AI usage limit reached|1800003600", now).map(|at| at.timestamp() - now.timestamp()),
        Some(3600)
    );
    assert_eq!(at("usage limit reached, no time named"), None);
    assert!(super::delegation::is_limit_signal("API overloaded, retrying", None));
    // Warning retry notices carry no classified problem, so their wording
    // alone must pause delegate launches.
    for text in [
        "quota exhausted, try again in 5 minutes",
        "You've hit your limit, resets in 2 hours",
        "weekly limit reached, retrying",
        "API Error: 429, retrying in 30 seconds",
        "insufficient_quota, retry after 60 seconds",
    ] {
        assert!(super::delegation::is_limit_signal(text, None), "{text}");
    }
    assert!(!super::delegation::is_limit_signal("the parser failed", None));
    assert!(!super::delegation::is_limit_signal("quota at 80 percent for this week", None));
}

#[tokio::test]
async fn a_limit_pause_holds_delegate_launches_but_not_other_providers() {
    let t = Delegating::new().await;
    // The parent's own account and model are paused, as a limit signal
    // from another turn would leave them.
    t.fixture.orchestrator.pause_delegate_launches_for_test(
        &t.parent.provider,
        t.parent.model.as_deref(),
        chrono::Utc::now() + chrono::TimeDelta::milliseconds(600),
    );
    let held = t.delegate(json!({"task": "held job"})).await;
    assert_eq!(held["status"], "running", "the child exists while it waits: {held}");
    let child = t.delegation(&held["task_id"]);
    // It says why it waits, in its own thread, and has not started.
    let notices: Vec<String> = t
        .fixture
        .store
        .events_for_thread(child.id)
        .unwrap()
        .into_iter()
        .filter_map(|event| match event.payload {
            EventPayload::ProviderNotice { text, .. } => Some(text),
            _ => None,
        })
        .collect();
    assert!(notices.iter().any(|text| text.contains("Waiting to start")), "{notices:?}");
    let spawned = t.spawned.lock().unwrap().clone();
    for agent in spawned {
        assert!(!agent.transcript().await.contains("held job"), "the held brief was sent early");
    }
    // Another provider is not stalled by this pause.
    let other = t.delegate(json!({"task": "other provider job", "provider": "codex"})).await;
    assert_eq!(other["status"], "running");
    t.agent("other provider job").await;
    // Once the pause lifts the held delegate starts on its own.
    t.agent("held job").await;
}

#[tokio::test]
async fn launches_stagger_after_a_pause_lifts_with_no_claims_since() {
    let t = Delegating::new().await;
    // The pause lifted five minutes ago, inside the ramp window, and no
    // delegate claimed a slot while it held.
    t.fixture.orchestrator.pause_delegate_launches_for_test(
        &t.parent.provider,
        t.parent.model.as_deref(),
        chrono::Utc::now() - chrono::TimeDelta::minutes(5),
    );
    let claim = || t.fixture.orchestrator.claim_delegate_launch(&t.parent.provider, t.parent.model.as_deref());
    // The first launch goes now, the next ones stagger instead of every
    // slot landing in the past and the whole burst firing at once.
    assert_eq!(claim(), None, "the first launch after the lift starts now");
    let second = claim().expect("the second launch waits for its slot");
    let third = claim().expect("the third launch waits for its slot");
    assert!(second > chrono::Utc::now(), "the second slot is in the future: {second}");
    assert_eq!((third - second).num_seconds(), 2, "slots keep the ramp gap");
}

#[tokio::test]
async fn a_limit_pause_keys_on_the_account_the_delegate_will_run_on() {
    let t = Delegating::new().await;
    add_named_account(&t, ProviderKind::ClaudeCode, "work", "Work");
    // Unpinned children follow the default account, here Work, while their
    // rows store the parent's account. The pause must follow the account
    // the child will run on, not the row (#918).
    let mut settings = t.fixture.orchestrator.inner.settings.get();
    settings.providers.entry(ProviderKind::ClaudeCode).or_default().default_account = Some("work".into());
    t.fixture.orchestrator.inner.settings.set(settings).unwrap();
    let work = ProviderInstance { kind: ProviderKind::ClaudeCode, instance: "work".into() };

    // A limit on the parent's account does not hold a child running on Work.
    t.fixture.orchestrator.pause_delegate_launches_for_test(
        &t.parent.provider,
        t.parent.model.as_deref(),
        chrono::Utc::now() + chrono::TimeDelta::seconds(60),
    );
    let free = t.delegate(json!({"task": "runs on work"})).await;
    assert!(free.get("waiting_until").is_none(), "held by the wrong account: {free}");
    t.agent("runs on work").await;

    // A limit on Work holds the next unpinned child until it lifts.
    t.fixture.orchestrator.pause_delegate_launches_for_test(
        &work,
        t.parent.model.as_deref(),
        chrono::Utc::now() + chrono::TimeDelta::milliseconds(1_200),
    );
    let held = t.delegate(json!({"task": "waits for work"})).await;
    assert!(held.get("waiting_until").is_some(), "not held by its own account: {held}");
    let spawned = t.spawned.lock().unwrap().clone();
    for agent in spawned {
        assert!(!agent.transcript().await.contains("waits for work"), "the held brief was sent early");
    }
    t.agent("waits for work").await;
}

#[tokio::test]
async fn a_waiting_delegate_can_be_cancelled_before_it_starts() {
    let t = Delegating::new().await;
    t.fixture.orchestrator.pause_delegate_launches_for_test(
        &t.parent.provider,
        t.parent.model.as_deref(),
        chrono::Utc::now() + chrono::TimeDelta::seconds(3600),
    );
    let held = t.delegate(json!({"task": "never starts"})).await;
    let cancelled = t.tool("koko_agent_cancel", json!({"task_id": held["task_id"]})).await.unwrap();
    assert_eq!(cancelled["status"], "cancelled");
    assert_eq!(t.delegation(&held["task_id"]).delegation.unwrap().status, DelegationStatus::Cancelled);
    tokio::time::sleep(Duration::from_millis(150)).await;
    let spawned = t.spawned.lock().unwrap().clone();
    for agent in spawned {
        assert!(!agent.transcript().await.contains("never starts"), "a cancelled waiting delegate started");
    }
}

#[tokio::test]
async fn a_full_all_models_window_holds_every_model_on_the_account() {
    let t = Delegating::new().await;
    // The reporting thread names no model, but the window covers the whole
    // account, so a delegate on a named model waits too (#918).
    t.fixture.orchestrator.note_usage_limit(
        &t.parent,
        &[UsageLimit {
            name: "This week".into(),
            used_percent: 100.0,
            window_minutes: Some(10080),
            resets_at: Some(chrono::Utc::now().timestamp() + 3600),
            resets_text: None,
        }],
    );
    let held = t.delegate(json!({"task": "held opus job", "model": "claude-opus-5-5"})).await;
    assert!(held.get("waiting_until").is_some(), "the delegate waits for the reset: {held}");
    let spawned = t.spawned.lock().unwrap().clone();
    for agent in spawned {
        assert!(!agent.transcript().await.contains("held opus job"), "the held brief was sent early");
    }
    let cancelled = t.tool("koko_agent_cancel", json!({"task_id": held["task_id"]})).await.unwrap();
    assert_eq!(cancelled["status"], "cancelled");
}

#[tokio::test]
async fn a_full_model_window_holds_only_that_model_family() {
    let t = Delegating::new().await;
    t.fixture.orchestrator.note_usage_limit(
        &t.parent,
        &[UsageLimit {
            name: "Opus this week".into(),
            used_percent: 100.0,
            window_minutes: None,
            resets_at: Some(chrono::Utc::now().timestamp() + 3600),
            resets_text: None,
        }],
    );
    // Another family on the same account keeps running.
    let sonnet = t.delegate(json!({"task": "sonnet job", "model": "claude-sonnet-4-5"})).await;
    assert!(sonnet.get("waiting_until").is_none(), "sonnet is not held by the opus window: {sonnet}");
    t.agent("sonnet job").await;
    // The covered family waits, named by its canonical id or its alias.
    let held = t.delegate(json!({"task": "held opus job", "model": "opus"})).await;
    assert!(held.get("waiting_until").is_some(), "the opus delegate waits for the reset: {held}");
    let spawned = t.spawned.lock().unwrap().clone();
    for agent in spawned {
        assert!(!agent.transcript().await.contains("held opus job"), "the held brief was sent early");
    }
}

#[tokio::test]
async fn a_full_usage_window_without_a_reset_time_still_holds_launches() {
    let t = Delegating::new().await;
    // The window is full, but its reset is only named in words, so no reset
    // time is known. Launches still pause instead of piling into the full
    // window (#918).
    t.fixture.orchestrator.note_usage_limit(
        &t.parent,
        &[UsageLimit {
            name: "weekly".into(),
            used_percent: 100.0,
            window_minutes: Some(10080),
            resets_at: None,
            resets_text: Some("Dec 25, 4pm".into()),
        }],
    );
    let held = t.delegate(json!({"task": "held by a full window"})).await;
    assert!(held.get("waiting_until").is_some(), "the delegate waits out the full window: {held}");
    let spawned = t.spawned.lock().unwrap().clone();
    for agent in spawned {
        assert!(!agent.transcript().await.contains("held by a full window"), "the held brief was sent early");
    }
}

#[tokio::test]
async fn a_limit_in_a_provider_exit_pauses_the_next_delegate_launch() {
    let t = Delegating::new().await;
    let first = t.delegate(json!({"task": "exits on a limit"})).await;
    let agent = t.agent("exits on a limit").await;
    agent
        .tx
        .send(DriverEvent::Exited {
            code: Some(1),
            error: Some("API Error: 429 rate_limit_error, retry after 3600 seconds".into()),
        })
        .await
        .unwrap();
    // The exit fails the first delegate, and its limit words pause new
    // launches for the same account and model (#918).
    eventually(|| async {
        (t.delegation(&first["task_id"]).delegation.unwrap().status == DelegationStatus::Failed).then_some(())
    })
    .await;
    let held = t.delegate(json!({"task": "held after the exit"})).await;
    assert!(held.get("waiting_until").is_some(), "the next delegate waits out the limit: {held}");
    let spawned = t.spawned.lock().unwrap().clone();
    for agent in spawned {
        assert!(!agent.transcript().await.contains("held after the exit"), "the held brief was sent early");
    }
    let cancelled = t.tool("koko_agent_cancel", json!({"task_id": held["task_id"]})).await.unwrap();
    assert_eq!(cancelled["status"], "cancelled");
}

#[tokio::test]
async fn status_and_wait_name_a_waiting_delegate_until_it_is_cancelled() {
    let t = Delegating::new().await;
    t.fixture.orchestrator.pause_delegate_launches_for_test(
        &t.parent.provider,
        t.parent.model.as_deref(),
        chrono::Utc::now() + chrono::TimeDelta::seconds(3600),
    );
    let held = t.delegate(json!({"task": "waits in status"})).await;
    assert!(held.get("waiting_until").is_some(), "the delegate call names the wait: {held}");

    // Status and a timed out wait say the same, instead of reading as
    // plain running work the parent might cancel as stuck (#918).
    let status = t.tool("koko_agent_status", json!({"task_ids": [held["task_id"]]})).await.unwrap();
    let agent = &status["agents"][0];
    assert_eq!(agent["waiting_until"], held["waiting_until"], "{agent}");
    assert!(agent["note"].as_str().is_some_and(|note| note.contains("waiting to start")), "{agent}");
    let wait = t.tool("koko_agent_wait", json!({"task_ids": [held["task_id"]], "timeout_ms": 100})).await.unwrap();
    assert_eq!(wait["agents"][0]["waiting_until"], held["waiting_until"], "{wait}");

    // Once cancelled it no longer waits, and the view drops the claim.
    let cancelled = t.tool("koko_agent_cancel", json!({"task_id": held["task_id"]})).await.unwrap();
    assert_eq!(cancelled["status"], "cancelled");
    assert!(cancelled.get("waiting_until").is_none(), "{cancelled}");
    let status = t.tool("koko_agent_status", json!({"task_ids": [held["task_id"]]})).await.unwrap();
    assert!(status["agents"][0].get("waiting_until").is_none(), "{status}");
}

#[test]
fn a_limit_problem_hint_names_the_reset_time_once() {
    let until = chrono::DateTime::from_timestamp(1_800_003_600, 0).unwrap();
    let mut problem = koko_protocol::rpc::Problem::new(koko_protocol::rpc::ProblemKind::Permission, "429")
        .with_subject("rate_limit")
        .with_copy("Usage limit reached", "Wait for the limit to reset.");
    super::delegation::name_limit_reset(&mut problem, until);
    let hint = problem.hint.clone().unwrap();
    assert!(hint.starts_with("Your limit resets at "), "{hint}");
    // A hint already naming a reset, and a problem about something else,
    // both stay untouched.
    super::delegation::name_limit_reset(&mut problem, until + chrono::TimeDelta::hours(2));
    assert_eq!(problem.hint.as_deref(), Some(hint.as_str()));
    let mut other = koko_protocol::rpc::Problem::new(koko_protocol::rpc::ProblemKind::Offline, "down")
        .with_copy("Offline", "Check the connection.");
    super::delegation::name_limit_reset(&mut other, until);
    assert_eq!(other.hint.as_deref(), Some("Check the connection."));
}
