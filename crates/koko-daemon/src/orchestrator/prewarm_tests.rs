// First-turn prewarm tests (#116). Included into `orchestrator::tests` so
// they can use its fixture and test sessions.

/// One session the prewarm driver started.
struct PrewarmLaunch {
    config_model: Option<String>,
    closes: Arc<AtomicUsize>,
    messages: Arc<Mutex<Vec<UserMessage>>>,
}

/// A driver that records launches, binds a session id at spawn (the event a
/// real provider sends while warming, buffered until adoption), and can be
/// told to fail spawns.
struct PrewarmDriver {
    launches: Arc<std::sync::Mutex<Vec<PrewarmLaunch>>>,
    senders: std::sync::Mutex<Vec<tokio::sync::mpsc::Sender<DriverEvent>>>,
    fail: Arc<AtomicBool>,
}

#[async_trait::async_trait]
impl koko_drivers::AgentDriver for PrewarmDriver {
    fn kind(&self) -> ProviderKind {
        ProviderKind::Codex
    }

    async fn probe(&self, _binary: Option<&PathBuf>) -> ProviderStatus {
        ProviderStatus {
            kind: ProviderKind::Codex,
            display_name: "Prewarm".into(),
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
            instances: vec!["default".into()],
        }
    }

    async fn spawn(&self, config: koko_drivers::SessionConfig) -> koko_drivers::Result<koko_drivers::SpawnedSession> {
        if self.fail.load(Ordering::SeqCst) {
            return Err(koko_drivers::DriverError::Unsupported("fixture spawn failure".into()));
        }
        let closes = Arc::new(AtomicUsize::new(0));
        let messages = Arc::new(Mutex::new(Vec::new()));
        self.launches.lock().unwrap().push(PrewarmLaunch {
            config_model: config.model.clone(),
            closes: closes.clone(),
            messages: messages.clone(),
        });
        let (tx, events) = tokio::sync::mpsc::channel(8);
        let _ = tx.try_send(DriverEvent::SessionBound { session_id: "prewarmed-session".into(), model: None });
        self.senders.lock().unwrap().push(tx);
        Ok(koko_drivers::SpawnedSession { session: Box::new(TestSession { closes, messages, ..Default::default() }), events })
    }
}

struct PrewarmFixture {
    fixture: Fixture,
    launches: Arc<std::sync::Mutex<Vec<PrewarmLaunch>>>,
    fail: Arc<AtomicBool>,
}

fn prewarm_fixture() -> PrewarmFixture {
    let launches = Arc::new(std::sync::Mutex::new(Vec::new()));
    let fail = Arc::new(AtomicBool::new(false));
    let mut drivers = DriverRegistry::default();
    drivers.register(Arc::new(PrewarmDriver { launches: launches.clone(), senders: Default::default(), fail: fail.clone() }));
    PrewarmFixture { fixture: Fixture::with_drivers(drivers), launches, fail }
}

impl PrewarmFixture {
    fn spawns(&self) -> usize {
        self.launches.lock().unwrap().len()
    }

    fn closes(&self, index: usize) -> usize {
        self.launches.lock().unwrap()[index].closes.load(Ordering::SeqCst)
    }

    async fn messages(&self, index: usize) -> usize {
        let messages = self.launches.lock().unwrap()[index].messages.clone();
        messages.lock().await.len()
    }

    fn params(&self, thread_id: ThreadId, model: &str) -> methods::ThreadsPrewarmParams {
        methods::ThreadsPrewarmParams {
            thread_id,
            pin_account: false,
            project_id: Some(self.fixture.project.id),
            provider: ProviderInstance::default_for(ProviderKind::Codex),
            model: Some(model.into()),
            effort: None,
            permission_mode: Some(PermissionMode::Supervised),
            use_worktree: Some(false),
            base_branch: None,
        }
    }

    fn create(&self, thread_id: ThreadId, model: &str) -> methods::ThreadsCreateParams {
        methods::ThreadsCreateParams {
            pin_account: false,
            project_id: Some(self.fixture.project.id),
            provider: ProviderInstance::default_for(ProviderKind::Codex),
            model: Some(model.into()),
            effort: None,
            permission_mode: Some(PermissionMode::Supervised),
            use_worktree: Some(false),
            base_branch: None,
            title: None,
            message: Some(UserMessage::text("hello")),
            thread_id: Some(thread_id),
            message_id: Some(Uuid::now_v7()),
            members: None,
            base_branches: None,
            roots: None,
            quoted_from: None,
            comparison_group_id: None,
            fresh_base: false,
            interaction_mode: None,
        }
    }
}

async fn prewarm_wait(what: &str, mut condition: impl FnMut() -> bool) {
    for _ in 0..300 {
        if condition() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out waiting for {what}");
}

#[tokio::test]
async fn a_prewarmed_session_is_adopted_by_the_identical_first_turn() {
    let fx = prewarm_fixture();
    let thread_id = Uuid::now_v7();
    let result = fx.fixture.orchestrator.prewarm_thread(fx.params(thread_id, "model-a")).await;
    assert!(result.prewarmed, "{result:?}");
    prewarm_wait("the prewarm spawn", || fx.spawns() == 1).await;
    assert!(fx.fixture.store.thread_get(thread_id).unwrap().is_none(), "no thread row before send");
    assert_eq!(fx.launches.lock().unwrap()[0].config_model.as_deref(), Some("model-a"));

    // Refreshing the same prediction spawns nothing.
    let again = fx.fixture.orchestrator.prewarm_thread(fx.params(thread_id, "model-a")).await;
    assert!(again.prewarmed);
    assert_eq!(fx.spawns(), 1);

    let thread = fx.fixture.orchestrator.create_thread(fx.create(thread_id, "model-a")).await.unwrap();
    assert_eq!(thread.id, thread_id);
    let messages = fx.launches.lock().unwrap()[0].messages.clone();
    prewarm_wait("the first message on the prewarmed session", || !messages.try_lock().map(|m| m.is_empty()).unwrap_or(true)).await;
    assert_eq!(fx.spawns(), 1, "the first turn adopted the prewarm instead of spawning");
    assert_eq!(fx.closes(0), 0);
    // The session binding the provider sent while warming was buffered and
    // lands on the thread after adoption.
    prewarm_wait("the buffered session binding", || {
        fx.fixture.store.thread_get(thread_id).unwrap().is_some_and(|t| t.provider_session_id.as_deref() == Some("prewarmed-session"))
    })
    .await;
}

#[tokio::test]
async fn a_changed_first_turn_discards_the_prewarm_and_starts_normally() {
    let fx = prewarm_fixture();
    let thread_id = Uuid::now_v7();
    assert!(fx.fixture.orchestrator.prewarm_thread(fx.params(thread_id, "model-a")).await.prewarmed);
    prewarm_wait("the prewarm spawn", || fx.spawns() == 1).await;

    fx.fixture.orchestrator.create_thread(fx.create(thread_id, "model-b")).await.unwrap();
    prewarm_wait("a fresh spawn for the changed model", || fx.spawns() == 2).await;
    assert_eq!(fx.closes(0), 1, "the stale prewarm was released");
    let messages = fx.launches.lock().unwrap()[1].messages.clone();
    prewarm_wait("the first message on the fresh session", || !messages.try_lock().map(|m| m.is_empty()).unwrap_or(true)).await;
    assert_eq!(fx.messages(0).await, 0, "the discarded session never saw the message");
}

#[tokio::test]
async fn changing_the_draft_replaces_the_prewarm_and_cancel_releases_it() {
    let fx = prewarm_fixture();
    let thread_id = Uuid::now_v7();
    assert!(fx.fixture.orchestrator.prewarm_thread(fx.params(thread_id, "model-a")).await.prewarmed);
    prewarm_wait("the first spawn", || fx.spawns() == 1).await;
    assert!(fx.fixture.orchestrator.prewarm_thread(fx.params(thread_id, "model-b")).await.prewarmed);
    prewarm_wait("the replacement spawn", || fx.spawns() == 2).await;
    assert_eq!(fx.closes(0), 1, "at most one prewarm per draft");
    assert!(fx.fixture.orchestrator.cancel_prewarm(thread_id).await);
    assert_eq!(fx.closes(1), 1);
    assert!(!fx.fixture.orchestrator.cancel_prewarm(thread_id).await, "nothing left to release");
    assert_eq!(fx.fixture.orchestrator.prewarm_count().await, 0);
}

#[tokio::test]
async fn prewarms_count_against_the_warm_cap_and_expire_when_abandoned() {
    let fx = prewarm_fixture();
    let mut settings = fx.fixture.orchestrator.inner.settings.get();
    settings.background.max_idle_sessions = 1;
    fx.fixture.orchestrator.inner.settings.set(settings).unwrap();

    let first = Uuid::now_v7();
    assert!(fx.fixture.orchestrator.prewarm_thread(fx.params(first, "model-a")).await.prewarmed);
    prewarm_wait("the prewarm spawn", || fx.spawns() == 1).await;
    let second = fx.fixture.orchestrator.prewarm_thread(fx.params(Uuid::now_v7(), "model-a")).await;
    assert!(!second.prewarmed, "the warm cap is already full: {second:?}");
    assert_eq!(fx.spawns(), 1);

    // The sweep past the expiry releases the abandoned draft's session.
    let later = Instant::now() + super::prewarm::PREWARM_TTL + Duration::from_secs(1);
    fx.fixture.orchestrator.release_idle_sessions_at(&policy(10, 1), false, later, SystemTime::now()).await.unwrap();
    assert_eq!(fx.fixture.orchestrator.prewarm_count().await, 0);
    assert_eq!(fx.closes(0), 1);
}

#[tokio::test]
async fn a_parked_thread_session_is_never_evicted_for_a_draft() {
    let fx = prewarm_fixture();
    let mut settings = fx.fixture.orchestrator.inner.settings.get();
    settings.background.max_idle_sessions = 1;
    fx.fixture.orchestrator.inner.settings.set(settings).unwrap();
    let thread = fx.fixture.thread(ThreadStatus::Idle);
    let (_live, closes) = fx.fixture.park(&thread, Instant::now()).await;

    let result = fx.fixture.orchestrator.prewarm_thread(fx.params(Uuid::now_v7(), "model-a")).await;
    assert!(!result.prewarmed, "{result:?}");
    assert_eq!(fx.spawns(), 0);
    assert_eq!(closes.load(Ordering::SeqCst), 0, "the parked session stays");
}

#[tokio::test]
async fn refused_and_unpredictable_starts_prewarm_nothing() {
    let fx = prewarm_fixture();
    // A worktree chat's folder does not exist until the create makes it.
    let mut worktree = fx.params(Uuid::now_v7(), "model-a");
    worktree.use_worktree = Some(true);
    let result = fx.fixture.orchestrator.prewarm_thread(worktree).await;
    assert!(!result.prewarmed && result.reason.as_deref().is_some_and(|r| r.contains("worktree")), "{result:?}");
    // A branch the checkout is not on would be switched to first.
    let mut branch = fx.params(Uuid::now_v7(), "model-a");
    branch.base_branch = Some("some-branch".into());
    assert!(!fx.fixture.orchestrator.prewarm_thread(branch).await.prewarmed);
    // A project with additional folders: the draft may narrow them, and
    // the prewarm params do not carry that choice.
    add_root(&fx.fixture, "docs", koko_protocol::RootAccess::ReadOnly);
    let result = fx.fixture.orchestrator.prewarm_thread(fx.params(Uuid::now_v7(), "model-a")).await;
    assert!(!result.prewarmed && result.reason.as_deref().is_some_and(|r| r.contains("additional folders")), "{result:?}");
    // A disabled provider's first turn would be refused.
    let mut settings = fx.fixture.orchestrator.inner.settings.get();
    settings.disabled_providers.insert(ProviderKind::Codex);
    fx.fixture.orchestrator.inner.settings.set(settings).unwrap();
    assert!(!fx.fixture.orchestrator.prewarm_thread(fx.params(Uuid::now_v7(), "model-a")).await.prewarmed);
    // And with the setting off, nothing starts either.
    let mut settings = fx.fixture.orchestrator.inner.settings.get();
    settings.disabled_providers.clear();
    settings.background.prewarm_first_turn = false;
    fx.fixture.orchestrator.inner.settings.set(settings).unwrap();
    let result = fx.fixture.orchestrator.prewarm_thread(fx.params(Uuid::now_v7(), "model-a")).await;
    assert!(!result.prewarmed && result.reason.as_deref().is_some_and(|r| r.contains("off")), "{result:?}");
    assert_eq!(fx.spawns(), 0);
}

#[tokio::test]
async fn a_free_chat_prewarm_uses_its_own_folder_and_cancel_removes_it() {
    let fx = prewarm_fixture();
    let thread_id = Uuid::now_v7();
    let mut params = fx.params(thread_id, "model-a");
    params.project_id = None;
    params.use_worktree = None;
    assert!(fx.fixture.orchestrator.prewarm_thread(params).await.prewarmed);
    prewarm_wait("the prewarm spawn", || fx.spawns() == 1).await;
    let folder = fx.fixture.root.join("free-chat").join(thread_id.to_string());
    assert!(folder.is_dir(), "the predicted folder is where the session started");
    assert!(fx.fixture.orchestrator.cancel_prewarm(thread_id).await);
    assert!(!folder.exists(), "an abandoned draft leaves no folder behind");
}

#[tokio::test]
async fn a_failed_prewarm_never_fails_the_first_turn() {
    let fx = prewarm_fixture();
    fx.fail.store(true, Ordering::SeqCst);
    let thread_id = Uuid::now_v7();
    assert!(fx.fixture.orchestrator.prewarm_thread(fx.params(thread_id, "model-a")).await.prewarmed);
    // The failed spawn removes its entry, freeing the cap for a retry.
    let orchestrator = fx.fixture.orchestrator.clone();
    let mut gone = false;
    for _ in 0..300 {
        if orchestrator.prewarm_count().await == 0 {
            gone = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(gone, "the failed prewarm released its slot");
    fx.fail.store(false, Ordering::SeqCst);
    fx.fixture.orchestrator.create_thread(fx.create(thread_id, "model-a")).await.unwrap();
    prewarm_wait("the cold spawn", || fx.spawns() == 1).await;
    let messages = fx.launches.lock().unwrap()[0].messages.clone();
    prewarm_wait("the first message", || !messages.try_lock().map(|m| m.is_empty()).unwrap_or(true)).await;
}

#[tokio::test]
async fn a_settings_change_during_composition_discards_the_prewarm() {
    let fx = prewarm_fixture();
    let thread_id = Uuid::now_v7();
    assert!(fx.fixture.orchestrator.prewarm_thread(fx.params(thread_id, "model-a")).await.prewarmed);
    prewarm_wait("the prewarm spawn", || fx.spawns() == 1).await;
    // The guide a new session receives changed under the draft: the
    // prewarmed session carries the old one, so it is not identical.
    let mut settings = fx.fixture.orchestrator.inner.settings.get();
    settings.tell_agents_about_koko = false;
    fx.fixture.orchestrator.inner.settings.set(settings).unwrap();
    fx.fixture.orchestrator.create_thread(fx.create(thread_id, "model-a")).await.unwrap();
    prewarm_wait("a fresh spawn", || fx.spawns() == 2).await;
    assert_eq!(fx.closes(0), 1);
}
