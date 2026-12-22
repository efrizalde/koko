// `/clear` and the model/effort change markers (issue #297). Included into `orchestrator::tests`; uses the
// scripted Claude driver of `claude_session_tests.rs`, which records every spawn's resume id.

fn git_fixture(fixture: &Fixture) {
    std::fs::create_dir_all(&fixture.root).unwrap();
    let git = |args: &[&str]| {
        assert!(std::process::Command::new("git").arg("-C").arg(&fixture.root).args(args).status().unwrap().success());
    };
    git(&["init", "-q"]);
    git(&["config", "core.autocrlf", "false"]);
    git(&["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"]);
}

async fn settled_turn(fixture: &Fixture, thread: &Thread, text: &str) -> TurnId {
    let (turn, _) = fixture.orchestrator.send(thread.id, UserMessage::text(text)).await.unwrap();
    settled(fixture, thread).await;
    wait_for_after_checkpoint(fixture, thread.id, turn).await;
    turn
}

fn settings_changes(fixture: &Fixture, thread: &Thread) -> Vec<(Option<String>, Option<String>)> {
    fixture
        .store
        .events_for_thread(thread.id)
        .unwrap()
        .into_iter()
        .filter_map(|event| match event.payload {
            EventPayload::TurnSettingsChanged { model, previous_model, .. } => Some((previous_model, model)),
            _ => None,
        })
        .collect()
}

#[tokio::test]
async fn clear_starts_the_next_turn_fresh_and_a_rewind_before_it_resumes_the_old_session() {
    let (fixture, launches) = scripted_claude(None, false);
    git_fixture(&fixture);
    let thread = fixture.thread(ThreadStatus::Idle);
    let t1 = settled_turn(&fixture, &thread, "one").await;
    let t2 = settled_turn(&fixture, &thread, "two").await;
    // Name the session the first two turns ran in.
    let mut before = fixture.store.thread_get(thread.id).unwrap().unwrap();
    before.provider_session_id = Some("session-a".into());
    fixture.store.thread_upsert(&before).unwrap();
    let closes = launches.lock().unwrap().last().unwrap().closes.clone();

    fixture.orchestrator.clear_session(thread.id).await.unwrap();
    assert_eq!(closes.load(Ordering::SeqCst), 1, "the agent process is closed");
    assert!(!fixture.has_session(&thread).await);
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().provider_session_id, None);
    let cleared: Vec<_> = fixture
        .store
        .events_for_thread(thread.id)
        .unwrap()
        .into_iter()
        .filter_map(|event| match event.payload {
            EventPayload::SessionCleared { previous_session_id, .. } => Some(previous_session_id),
            _ => None,
        })
        .collect();
    assert_eq!(cleared, [Some("session-a".to_string())]);

    let spawned = launches.lock().unwrap().len();
    let t3 = settled_turn(&fixture, &thread, "three").await;
    {
        let launches_now = launches.lock().unwrap();
        assert_eq!(launches_now.len(), spawned + 1, "the next turn spawns a new process");
        assert_eq!(launches_now.last().unwrap().config.resume_session_id, None, "and resumes nothing");
        let sent = launches_now.last().unwrap().messages.try_lock().unwrap().last().unwrap().plain_text();
        assert!(!sent.contains("one") && !sent.contains("two"), "no earlier context reaches the fresh session: {sent}");
    }

    // The first turn after the clear: rewinding to it starts fresh again.
    fixture.orchestrator.revert(thread.id, t3, true).await.unwrap();
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().provider_session_id, None);
    // A turn before the clear: its session comes back.
    fixture.orchestrator.revert(thread.id, t2, true).await.unwrap();
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().provider_session_id.as_deref(), Some("session-a"));
    let _ = t1;
}

#[tokio::test]
async fn clear_is_refused_while_a_turn_runs() {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Idle);
    let (_running, ..) = running_turn(&fixture, &thread, "working");
    let error = fixture.orchestrator.clear_session(thread.id).await.unwrap_err();
    let problem = crate::problem::typed(&error).expect("an actionable problem");
    assert_eq!(problem.subject.as_deref(), Some("turn_running"));
    assert_eq!(problem.title.as_deref(), Some("Stop the current turn first"));
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().provider_session_id.as_deref(), Some("provider-session"));
}

#[tokio::test]
async fn a_settings_line_marks_only_a_real_model_or_effort_change() {
    let (fixture, _launches) = scripted_claude(None, false);
    git_fixture(&fixture);
    let thread = fixture.thread(ThreadStatus::Idle);
    settled_turn(&fixture, &thread, "first").await;
    settled_turn(&fixture, &thread, "same settings").await;
    assert!(settings_changes(&fixture, &thread).is_empty(), "no line for the first turn or an unchanged one");

    let target = |model: &str| methods::ThreadTargetParams {
        thread_id: thread.id,
        target: SessionTarget { provider: ProviderInstance::default_for(ProviderKind::ClaudeCode), model: Some(model.into()), effort: None },
        inherit_account: true,
    };
    fixture.orchestrator.set_thread_target(target("sonnet")).await.unwrap();
    settled_turn(&fixture, &thread, "on sonnet").await;
    settled_turn(&fixture, &thread, "still sonnet").await;
    assert_eq!(settings_changes(&fixture, &thread), [(None, Some("sonnet".to_string()))]);
}

#[tokio::test]
async fn the_model_a_session_reports_for_its_selection_is_not_a_change() {
    let (fixture, _launches) = scripted_claude(None, false);
    git_fixture(&fixture);
    let thread = fixture.thread(ThreadStatus::Idle);
    let first = settled_turn(&fixture, &thread, "first").await;
    // Claude Code names the model the selection resolved to, as it does for `opus`.
    let current = fixture.store.thread_get(thread.id).unwrap().unwrap();
    let (live, _) = fixture.orchestrator.ensure_session(&current).await.unwrap();
    let bound = DriverEvent::SessionBound { session_id: "fresh-session".into(), model: Some("claude-opus-5-5".into()) };
    fixture.orchestrator.handle_driver_event(thread.id, &live, bound).await.unwrap();
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().model.as_deref(), Some("claude-opus-5-5"));
    settled_turn(&fixture, &thread, "same model").await;
    assert!(settings_changes(&fixture, &thread).is_empty(), "{:?}", settings_changes(&fixture, &thread));
    // A rewind to the first turn compares with the name it was corrected to.
    let saved = fixture.store.meta_get(&format!("turn_settings:{first}")).unwrap().unwrap();
    assert!(saved.contains("claude-opus-5-5"), "{saved}");
}

type ContextChange = (Option<PermissionMode>, Option<PermissionMode>, Option<String>, Option<String>);

fn context_changes(fixture: &Fixture, thread: &Thread) -> Vec<ContextChange> {
    fixture
        .store
        .events_for_thread(thread.id)
        .unwrap()
        .into_iter()
        .filter_map(|event| match event.payload {
            EventPayload::TurnContextChanged { permission_mode, previous_permission_mode, branch, previous_branch } => {
                Some((previous_permission_mode, permission_mode, previous_branch, branch))
            }
            _ => None,
        })
        .collect()
}

#[tokio::test]
async fn a_context_line_marks_only_a_real_permission_or_branch_change() {
    let (fixture, _launches) = scripted_claude(None, false);
    git_fixture(&fixture);
    let thread = fixture.thread(ThreadStatus::Idle);
    settled_turn(&fixture, &thread, "first").await;
    settled_turn(&fixture, &thread, "same context").await;
    assert!(context_changes(&fixture, &thread).is_empty(), "no line for the first turn or an unchanged one");

    let mut stored = fixture.store.thread_get(thread.id).unwrap().unwrap();
    stored.permission_mode = PermissionMode::FullAccess;
    fixture.store.thread_upsert(&stored).unwrap();
    settled_turn(&fixture, &thread, "with full access").await;
    assert!(std::process::Command::new("git").arg("-C").arg(&fixture.root).args(["checkout", "-q", "-b", "feat/login"]).status().unwrap().success());
    settled_turn(&fixture, &thread, "on a branch").await;
    settled_turn(&fixture, &thread, "still on it").await;

    let changes = context_changes(&fixture, &thread);
    assert_eq!(changes.len(), 2, "one line per change: {changes:?}");
    assert_eq!(changes[0], (Some(PermissionMode::Supervised), Some(PermissionMode::FullAccess), None, None));
    assert_eq!((changes[1].0, changes[1].1), (None, None), "the branch line leaves the unchanged mode out");
    assert!(changes[1].2.is_some(), "it names the branch it left");
    assert_eq!(changes[1].3.as_deref(), Some("feat/login"));
}
