use koko_git::Repo;
// Included into the parent fixture module: no real user worktrees or daemons.
async fn ordinary_worktree_fixture() -> (Fixture, Thread) {
    let mut fixture = Fixture::new();
    init_project_repo(&fixture.root);
    fixture.project.is_git = true;
    fixture.store.project_update(&fixture.project).unwrap();
    let mut thread = fixture.thread(ThreadStatus::Idle);
    let wt = fixture.orchestrator.create_worktree(&fixture.project, thread.id, None, None).await.unwrap();
    thread.cwd = wt.path.clone();
    thread.worktree = Some(wt);
    fixture.store.thread_upsert(&thread).unwrap();
    (fixture, thread)
}

// Successful cleanup requires the lsof or /proc process-ownership backend.
#[cfg(unix)]
#[tokio::test]
async fn ordinary_cleanup_requires_confirmation_and_restores_dirty_source_on_its_branch() {
    let (fixture, thread) = ordinary_worktree_fixture().await;
    let path = PathBuf::from(&thread.cwd);
    std::fs::write(path.join("tracked.txt"), "source to recover\n").unwrap();
    std::fs::write(path.join("deliverable.txt"), "untracked deliverable\n").unwrap();
    let params = methods::WorktreeRemoveParams { thread_id: thread.id, force: false, delete_branch: false };
    assert!(fixture.orchestrator.worktree_remove(params.clone()).await.is_err());
    assert!(path.exists());
    let removed = fixture.orchestrator.worktree_remove(methods::WorktreeRemoveParams { force: true, ..params }).await.unwrap();
    assert!(!removed.exists);
    assert!(!path.exists());
    let retained = fixture.store.thread_get(thread.id).unwrap().unwrap();
    assert_eq!(retained.cwd, thread.cwd);
    assert_eq!(retained.worktree.as_ref().unwrap().branch, thread.worktree.as_ref().unwrap().branch);
    assert!(Repo::new(&fixture.project.path).rev_parse(&retained.worktree.as_ref().unwrap().branch).await.is_ok());
    fixture.orchestrator.restore_worktree_if_cleaned(&retained).await.unwrap();
    assert_eq!(std::fs::read_to_string(path.join("tracked.txt")).unwrap(), "source to recover\n");
    assert_eq!(std::fs::read_to_string(path.join("deliverable.txt")).unwrap(), "untracked deliverable\n");
    assert_eq!(Repo::new(&path).current_branch().await, Some(retained.worktree.unwrap().branch));
    assert!(fixture.store.events_for_thread(thread.id).unwrap().iter().any(|e| matches!(e.payload, EventPayload::WorktreeRestored { .. })));
}

// Successful cleanup requires the lsof or /proc process-ownership backend.
#[cfg(unix)]
#[tokio::test]
async fn a_removal_cut_short_is_restored_whole_before_the_next_message() {
    let (fixture, thread) = ordinary_worktree_fixture().await;
    let path = PathBuf::from(&thread.cwd);
    std::fs::write(path.join("tracked.txt"), "source to recover\n").unwrap();
    std::fs::write(path.join("deliverable.txt"), "untracked deliverable\n").unwrap();
    // What a daemon stop mid-removal leaves: recovery refs saved, the marker
    // written, and the folder half deleted with no finished record.
    let repo = Repo::new(&path);
    let head = repo.rev_parse("HEAD").await.unwrap();
    let commit = repo.snapshot("Koko worktree cleanup recovery").await.unwrap();
    let source = Repo::new(&fixture.project.path);
    source.update_ref(&format!("refs/koko/worktree-recovery/{}/head", thread.id), &head).await.unwrap();
    source.update_ref(&format!("refs/koko/worktree-recovery/{}/source", thread.id), &commit).await.unwrap();
    fixture.store.meta_set(&format!("worktree_removal_started:{}", thread.id), &commit).unwrap();
    std::fs::remove_file(path.join("tracked.txt")).unwrap();
    std::fs::remove_file(path.join("deliverable.txt")).unwrap();
    assert!(path.exists(), "the half-deleted folder is still there");

    fixture.orchestrator.restore_worktree_if_cleaned(&thread).await.unwrap();

    assert_eq!(std::fs::read_to_string(path.join("tracked.txt")).unwrap(), "source to recover\n");
    assert_eq!(std::fs::read_to_string(path.join("deliverable.txt")).unwrap(), "untracked deliverable\n");
    assert_eq!(Repo::new(&path).current_branch().await, Some(thread.worktree.as_ref().unwrap().branch.clone()));
    assert!(fixture.store.meta_get(&format!("worktree_removal_started:{}", thread.id)).unwrap().is_none(), "the marker is cleared");
    let events = fixture.store.events_for_thread(thread.id).unwrap();
    assert!(events.iter().any(|e| matches!(e.payload, EventPayload::WorktreeCleaned { .. })), "the removal is recorded finished");
    assert!(events.iter().any(|e| matches!(e.payload, EventPayload::WorktreeRestored { .. })));
    assert!(
        events.iter().any(|e| matches!(&e.payload, EventPayload::ProviderNotice { text, .. } if text.contains("cut short") && text.contains("restored"))),
        "the user can tell the checkout was restored"
    );

    // A removal that finishes normally leaves no marker, and the next
    // message restores exactly as before.
    fixture
        .orchestrator
        .worktree_remove(methods::WorktreeRemoveParams { thread_id: thread.id, force: true, delete_branch: false })
        .await
        .unwrap();
    assert!(!path.exists());
    assert!(fixture.store.meta_get(&format!("worktree_removal_started:{}", thread.id)).unwrap().is_none(), "no marker on a finished removal");
    fixture.orchestrator.restore_worktree_if_cleaned(&thread).await.unwrap();
    assert_eq!(std::fs::read_to_string(path.join("tracked.txt")).unwrap(), "source to recover\n");
}

// Successful cleanup requires the lsof or /proc process-ownership backend.
#[cfg(unix)]
#[tokio::test]
async fn ordinary_cleanup_keeps_unmerged_branch_and_only_deletes_merged_branch() {
    let (fixture, thread) = ordinary_worktree_fixture().await;
    let path = PathBuf::from(&thread.cwd);
    std::fs::write(path.join("tracked.txt"), "committed work\n").unwrap();
    run_git(&path, &["add", "."]);
    run_git(&path, &["commit", "-qm", "unmerged work"]);
    let inspected = fixture.orchestrator.worktree_inspect(thread.id).await.unwrap();
    assert!(inspected.clean);
    assert!(!inspected.merged);
    let params = methods::WorktreeRemoveParams { thread_id: thread.id, force: true, delete_branch: true };
    assert!(fixture.orchestrator.worktree_remove(params.clone()).await.is_err());
    assert!(path.exists());
    fixture.orchestrator.worktree_remove(methods::WorktreeRemoveParams { delete_branch: false, ..params }).await.unwrap();
    fixture.orchestrator.restore_worktree_if_cleaned(&thread).await.unwrap();
    assert_eq!(std::fs::read_to_string(path.join("tracked.txt")).unwrap(), "committed work\n");
    run_git(&fixture.root, &["merge", "--ff-only", &thread.worktree.as_ref().unwrap().branch]);
    fixture
        .orchestrator
        .worktree_remove(methods::WorktreeRemoveParams { thread_id: thread.id, force: false, delete_branch: true })
        .await
        .unwrap();
    assert!(Repo::new(&fixture.root).rev_parse(&thread.worktree.as_ref().unwrap().branch).await.is_err());
    fixture.orchestrator.restore_worktree_if_cleaned(&thread).await.unwrap();
    assert_eq!(std::fs::read_to_string(path.join("tracked.txt")).unwrap(), "committed work\n");
}

// Successful cleanup requires the lsof or /proc process-ownership backend.
#[cfg(unix)]
#[tokio::test]
async fn ordinary_cleanup_recognizes_squash_landed_branch() {
    let (fixture, thread) = ordinary_worktree_fixture().await;
    let path = PathBuf::from(&thread.cwd);
    let branch = thread.worktree.as_ref().unwrap().branch.clone();
    std::fs::write(path.join("tracked.txt"), "squashed work\n").unwrap();
    run_git(&path, &["add", "."]);
    run_git(&path, &["commit", "-qm", "work one"]);
    std::fs::write(path.join("second.txt"), "more work\n").unwrap();
    run_git(&path, &["add", "."]);
    run_git(&path, &["commit", "-qm", "work two"]);
    // Land the branch by squash: new hashes, so the tip is not an ancestor.
    run_git(&fixture.root, &["merge", "--squash", &branch]);
    run_git(&fixture.root, &["commit", "-qm", "squashed"]);
    let inspected = fixture.orchestrator.worktree_inspect(thread.id).await.unwrap();
    assert!(inspected.clean);
    assert!(inspected.merged, "squash-landed branch counts as merged");
    assert!(inspected.merged_explanation.is_some(), "the dialog can say which landing was recognized");
    assert!(inspected.eligible);
    fixture
        .orchestrator
        .worktree_remove(methods::WorktreeRemoveParams { thread_id: thread.id, force: false, delete_branch: true })
        .await
        .unwrap();
    assert!(!path.exists());
    assert!(Repo::new(&fixture.root).rev_parse(&branch).await.is_err(), "squash-landed branch was deleted");
}

// Inspection requires the lsof or /proc process-ownership backend.
#[cfg(unix)]
#[tokio::test]
async fn ordinary_cleanup_protects_shared_owners_running_turns_and_ignored_files_even_with_force() {
    let (fixture, mut thread) = ordinary_worktree_fixture().await;
    let params = methods::WorktreeRemoveParams { thread_id: thread.id, force: true, delete_branch: false };
    thread.status = ThreadStatus::Running;
    fixture.store.thread_upsert(&thread).unwrap();
    assert!(fixture.orchestrator.worktree_remove(params.clone()).await.is_err());
    thread.status = ThreadStatus::Idle;
    fixture.store.thread_upsert(&thread).unwrap();
    let mut owner = fixture.thread(ThreadStatus::Archived);
    owner.cwd = thread.cwd.clone();
    fixture.store.thread_upsert(&owner).unwrap();
    assert!(fixture.orchestrator.worktree_remove(params.clone()).await.is_err());
    owner.cwd = fixture.project.path.clone();
    fixture.store.thread_upsert(&owner).unwrap();
    let path = PathBuf::from(&thread.cwd);
    std::fs::write(path.join(".gitignore"), "important-ignored.txt\n").unwrap();
    std::fs::write(path.join("important-ignored.txt"), "must not disappear").unwrap();
    let inspected = fixture.orchestrator.worktree_inspect(thread.id).await.unwrap();
    assert_eq!(inspected.ignored_files, 1);
    assert!(fixture.orchestrator.worktree_remove(params).await.is_err());
    assert_eq!(std::fs::read_to_string(path.join("important-ignored.txt")).unwrap(), "must not disappear");
}

// Inspection requires the lsof or /proc process-ownership backend.
#[cfg(unix)]
#[tokio::test]
async fn a_paused_operation_blocks_main_and_folder_cleanup_without_dirtying_the_source() {
    let (fixture, mut thread) = ordinary_worktree_fixture().await;
    let path = PathBuf::from(&thread.cwd);
    let params = methods::WorktreeRemoveParams { thread_id: thread.id, force: true, delete_branch: false };

    // Main worktree: a paused rebase on a clean tree is a blocker only, so
    // the dialog reads clean and force cannot bypass it.
    let git_dir = PathBuf::from(run_git(&path, &["rev-parse", "--absolute-git-dir"]));
    std::fs::create_dir_all(git_dir.join("rebase-merge")).unwrap();
    let inspected = fixture.orchestrator.worktree_inspect(thread.id).await.unwrap();
    assert!(inspected.clean, "the source is clean: {:?}", inspected.blockers);
    assert!(
        inspected.blockers.iter().any(|b| b.contains("finish or abort the rebase")),
        "{:?}",
        inspected.blockers
    );
    assert!(!inspected.eligible);
    let error = fixture.orchestrator.worktree_remove(params.clone()).await.unwrap_err();
    assert!(error.to_string().contains("finish or abort the rebase"), "{error}");
    assert!(path.exists(), "force does not bypass the blocker");
    std::fs::remove_dir_all(git_dir.join("rebase-merge")).unwrap();

    // Additional folder worktree: same blocker-only shape, and a bisect is
    // ended with reset, never finish or abort.
    let folder_source = fixture.root.join("folder-source");
    init_project_repo(&folder_source);
    let folder_tree = fixture.root.join("folder-tree");
    run_git(&folder_source, &["worktree", "add", "-q", "-b", "folder-work", folder_tree.to_str().unwrap()]);
    thread.roots = vec![koko_protocol::ThreadRoot {
        root_id: Uuid::new_v4(),
        alias: "docs".into(),
        source_path: folder_source.to_string_lossy().into_owned(),
        effective_path: folder_tree.to_string_lossy().into_owned(),
        access: koko_protocol::RootAccess::ReadWrite,
        is_git: true,
        worktree: Some(WorktreeInfo { path: folder_tree.to_string_lossy().into_owned(), branch: "folder-work".into() }),
        base_branch: None,
    }];
    fixture.store.thread_upsert(&thread).unwrap();
    let folder_git_dir = PathBuf::from(run_git(&folder_tree, &["rev-parse", "--absolute-git-dir"]));
    std::fs::write(folder_git_dir.join("BISECT_LOG"), "").unwrap();
    let inspected = fixture.orchestrator.worktree_inspect(thread.id).await.unwrap();
    assert!(inspected.clean, "both sources are clean: {:?}", inspected.blockers);
    assert!(
        inspected.blockers.iter().any(|b| b.contains("docs: reset the bisect")),
        "{:?}",
        inspected.blockers
    );
    assert!(!inspected.blockers.iter().any(|b| b.contains("finish or abort the bisect")), "{:?}", inspected.blockers);
    let error = fixture.orchestrator.worktree_remove(params).await.unwrap_err();
    assert!(error.to_string().contains("reset the bisect"), "{error}");
    assert!(path.exists() && folder_tree.exists(), "force does not bypass the folder blocker");

    std::fs::remove_file(folder_git_dir.join("BISECT_LOG")).unwrap();
    assert!(fixture.orchestrator.worktree_inspect(thread.id).await.unwrap().eligible);
}

// Successful cleanup requires the lsof or /proc process-ownership backend.
#[cfg(unix)]
#[tokio::test]
async fn ordinary_cleanup_automatic_is_opt_in_and_missing_external_folders_do_not_switch_to_main() {
    let (fixture, mut thread) = ordinary_worktree_fixture().await;
    thread.status = ThreadStatus::Archived;
    fixture.store.thread_upsert(&thread).unwrap();
    fixture.orchestrator.cleanup_eligible_worktrees().await;
    assert!(PathBuf::from(&thread.cwd).exists(), "automatic removal defaults off");
    let mut settings = fixture.orchestrator.inner.settings.get();
    settings.automatic_worktree_cleanup = true;
    fixture.orchestrator.inner.settings.set(settings).unwrap();
    fixture.orchestrator.cleanup_eligible_worktrees().await;
    assert!(!PathBuf::from(&thread.cwd).exists());
    fixture.orchestrator.restore_worktree_if_cleaned(&thread).await.unwrap();
    let mut external = fixture.thread(ThreadStatus::Idle);
    external.cwd = fixture.root.join("missing-external-tree").to_string_lossy().into_owned();
    external.worktree = Some(WorktreeInfo { path: external.cwd.clone(), branch: "external".into() });
    assert!(fixture.orchestrator.restore_worktree_if_cleaned(&external).await.is_err());
    assert!(!PathBuf::from(external.cwd).exists());
}

// Inspection requires the lsof or /proc process-ownership backend.
#[cfg(unix)]
#[tokio::test]
async fn ordinary_cleanup_protects_live_terminals_and_os_processes() {
    let (mut fixture, thread) = ordinary_worktree_fixture().await;
    let terminals = crate::terminal::TerminalManager::default();
    let terminal = terminals
        .create(None, Some(thread.id), thread.cwd.clone(), 80, 24, Some(vec!["sh".into(), "-c".into(), "sleep 30".into()]))
        .unwrap();
    Arc::get_mut(&mut fixture.orchestrator.inner).unwrap().app_tools =
        crate::app_tools::AppTools::new(fixture.store.clone(), terminals.clone());
    let orchestrator = &fixture.orchestrator;
    let inspected = orchestrator.worktree_inspect(thread.id).await.unwrap();
    assert!(!inspected.eligible);
    assert!(inspected.blockers.iter().any(|b| b.contains("terminals")));
    assert!(
        orchestrator
            .worktree_remove(methods::WorktreeRemoveParams { thread_id: thread.id, force: true, delete_branch: false })
            .await
            .is_err()
    );
    terminals.close(terminal.info().id).unwrap();
    let mut process = tokio::process::Command::new("sleep").arg("30").current_dir(&thread.cwd).kill_on_drop(true).spawn().unwrap();
    let inspected = fixture.orchestrator.worktree_inspect(thread.id).await.unwrap();
    assert!(inspected.blockers.iter().any(|b| b.contains("process is using")));
    process.kill().await.unwrap();
    process.wait().await.unwrap();
}

#[test]
fn checkout_transition_is_bounded_provider_only_context_and_retries_until_delivery() {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Idle);
    fixture
        .orchestrator
        .emit(
            thread.id,
            None,
            EventPayload::ProviderNotice {
                level: NoticeLevel::Info,
                text: "Changed checkout".into(),
                data: Some(serde_json::json!({"workspace_transition":{"number":7,"branch":"review-branch","head":"review-head"}})),
                problem: None,
            },
        )
        .unwrap();
    let human = UserMessage::text("Continue repairing");
    let (provider, sequence) = fixture.orchestrator.workspace_transition_message(&thread, &human).unwrap();
    assert!(sequence.is_some());
    assert_eq!(human.parts.len(), 1, "the retained human message is untouched");
    assert!(serde_json::to_string(&provider).unwrap().contains("review-branch"));
    let (_, retry) = fixture.orchestrator.workspace_transition_message(&thread, &human).unwrap();
    assert_eq!(retry, sequence, "a failure before delivery does not consume context");
    fixture.orchestrator.workspace_transition_delivered(thread.id, sequence.unwrap()).unwrap();
    let (next, cleared) = fixture.orchestrator.workspace_transition_message(&thread, &human).unwrap();
    assert_eq!(next, human);
    assert!(cleared.is_none());
}

// Successful cleanup requires the lsof or /proc process-ownership backend.
#[cfg(unix)]
#[tokio::test]
async fn cleanup_closes_an_idle_agent_before_rechecking_external_process_ownership() {
    let (fixture, thread) = ordinary_worktree_fixture().await;
    let (_, closes) = fixture.park(&thread, Instant::now()).await;
    let mut external = tokio::process::Command::new("sleep").arg("30").current_dir(&thread.cwd).kill_on_drop(true).spawn().unwrap();
    // Inspection permits the explicit close/recheck operation, without stopping
    // a process from a read-only request or assuming the external cwd is safe.
    assert!(fixture.orchestrator.worktree_inspect(thread.id).await.unwrap().eligible);
    assert_eq!(closes.load(Ordering::Relaxed), 0);
    assert!(
        fixture
            .orchestrator
            .worktree_remove(methods::WorktreeRemoveParams { thread_id: thread.id, force: false, delete_branch: false })
            .await
            .is_err()
    );
    assert_eq!(closes.load(Ordering::Relaxed), 1);
    assert!(PathBuf::from(&thread.cwd).exists());
    assert!(fixture.orchestrator.worktree_inspect(thread.id).await.unwrap().blockers.iter().any(|b| b.contains("process is using")));
    external.kill().await.unwrap();
    external.wait().await.unwrap();
    fixture
        .orchestrator
        .worktree_remove(methods::WorktreeRemoveParams { thread_id: thread.id, force: false, delete_branch: false })
        .await
        .unwrap();
    assert!(!PathBuf::from(&thread.cwd).exists());
}

fn repair_checkout_params(thread: &Thread, number: u64, head: &str) -> methods::PrActionParams {
    serde_json::from_value(serde_json::json!({
        "project_id":thread.project_id,"thread_id":thread.id,"number":number,
        "action":"checkout","head_sha":head,"for_repair":true,
    }))
    .unwrap()
}

fn record_pr_receipt(fixture: &Fixture, thread: &Thread, number: u64, head: &str, verified: bool) {
    fixture
        .orchestrator
        .emit(
            thread.id,
            None,
            EventPayload::ProviderNotice {
                level: NoticeLevel::Info,
                text: "PR checkout receipt".into(),
                data: Some(serde_json::json!({"workspace_transition":{
                    "number":number,"branch":thread.worktree.as_ref().unwrap().branch,"head":head,"verified":verified,
                }})),
                problem: None,
            },
        )
        .unwrap();
}

#[tokio::test]
async fn a_checkout_is_prepended_until_delivered_and_a_stale_receipt_hides_no_newer_checkout() {
    let (fixture, thread) = ordinary_worktree_fixture().await;
    let head = Repo::new(&thread.cwd).rev_parse("HEAD").await.unwrap();
    let message = UserMessage::text("Inspect the checkout");
    let checked_through = |fixture: &Fixture| fixture.store.thread_get(thread.id).unwrap().unwrap().last_seq;

    // An undelivered checkout is prepended on every send until delivery.
    record_pr_receipt(&fixture, &thread, 7, &head, true);
    let (context, pending) = fixture.orchestrator.workspace_transition_message(&thread, &message).unwrap();
    assert!(serde_json::to_string(&context).unwrap().contains("pull request #7"));
    let pending = pending.expect("the checkout is pending");
    let (_, again) = fixture.orchestrator.workspace_transition_message(&thread, &message).unwrap();
    assert_eq!(again, Some(pending), "still pending before its delivery receipt");

    // After delivery it stops being prepended, and a successful send may
    // then mark the thread checked through its pre-delivery snapshot.
    fixture.orchestrator.workspace_transition_delivered(thread.id, pending).unwrap();
    let (context, pending) = fixture.orchestrator.workspace_transition_message(&thread, &message).unwrap();
    assert_eq!(pending, None);
    assert!(!serde_json::to_string(&context).unwrap().contains("pull request #7"));
    fixture.orchestrator.mark_workspace_transition_checked(thread.id, checked_through(&fixture)).unwrap();

    // Repair still matches the delivered checkout after later sends
    // checked past it.
    let params = repair_checkout_params(&thread, 7, &head);
    assert!(fixture.orchestrator.pr_repair_receipt_matches(&thread, &params).await.unwrap());

    // A newer checkout above the checked position is not hidden by the
    // stale receipt for the older one.
    record_pr_receipt(&fixture, &thread, 8, &head, true);
    let (context, pending) = fixture.orchestrator.workspace_transition_message(&thread, &message).unwrap();
    assert!(pending.is_some(), "the newer checkout is pending");
    assert!(serde_json::to_string(&context).unwrap().contains("pull request #8"));
}

#[tokio::test]
async fn a_delivery_receipt_separated_from_its_checkout_by_a_scan_batch_is_honored() {
    let (fixture, thread) = ordinary_worktree_fixture().await;
    let head = Repo::new(&thread.cwd).rev_parse("HEAD").await.unwrap();
    record_pr_receipt(&fixture, &thread, 7, &head, true);
    let message = UserMessage::text("Inspect the checkout");
    let (_, pending) = fixture.orchestrator.workspace_transition_message(&thread, &message).unwrap();
    let pending = pending.expect("the checkout is pending");

    // More events than one scan batch holds land between the checkout and
    // its delivery receipt, so the receipt is read in an earlier batch
    // than the checkout it covers.
    for _ in 0..1100 {
        fixture
            .store
            .event_append(
                thread.id,
                None,
                EventPayload::ProviderNotice { level: NoticeLevel::Info, text: "filler".into(), data: None, problem: None },
            )
            .unwrap();
    }
    fixture.orchestrator.workspace_transition_delivered(thread.id, pending).unwrap();
    let (_, pending) = fixture.orchestrator.workspace_transition_message(&thread, &message).unwrap();
    assert_eq!(pending, None, "the receipt across the batch boundary is honored");
}

#[cfg(unix)]
fn emit_persisted_task(
    fixture: &Fixture,
    thread: &Thread,
    id: &str,
    kind: RuntimeTaskKind,
    status: RuntimeTaskStatus,
    backgrounded: bool,
) {
    let now = chrono::Utc::now();
    let task = RuntimeTask {
        id: id.into(),
        thread_id: thread.id,
        origin_turn_id: Uuid::now_v7(),
        started_seq: 0,
        updated_seq: 0,
        kind,
        status,
        title: id.into(),
        detail: None,
        provider_type: None,
        parent_id: None,
        tool_call_id: None,
        provider_thread_id: None,
        model: None,
        effort: None,
        backgrounded,
        last_tool_name: None,
        usage: None,
        stats: RuntimeTaskStats::default(),
        capabilities: RuntimeTaskCapabilities::default(),
        started_at: now,
        updated_at: now,
        completed_at: (!status.is_active()).then_some(now),
    };
    let payload = if status.is_active() {
        EventPayload::RuntimeTaskStarted { task }
    } else {
        EventPayload::RuntimeTaskCompleted { task }
    };
    fixture.orchestrator.emit(thread.id, None, payload).unwrap();
}

// Inspection and repair preparation require the lsof or /proc process-ownership backend.
#[cfg(unix)]
#[tokio::test]
async fn persisted_tasks_block_worktree_inspection_but_backgrounded_processes_do_not_block_repair() {
    let (fixture, thread) = ordinary_worktree_fixture().await;
    let head = Repo::new(&thread.cwd).rev_parse("HEAD").await.unwrap();
    record_pr_receipt(&fixture, &thread, 7, &head, true);
    let params = repair_checkout_params(&thread, 7, &head);
    let task_blocker = |blockers: &[String]| blockers.iter().any(|b| b.contains("Stop agents and background processes"));

    // A finished task blocks neither check.
    emit_persisted_task(&fixture, &thread, "finished", RuntimeTaskKind::Agent, RuntimeTaskStatus::Running, false);
    emit_persisted_task(&fixture, &thread, "finished", RuntimeTaskKind::Agent, RuntimeTaskStatus::Completed, false);
    assert!(!task_blocker(&fixture.orchestrator.worktree_inspect(thread.id).await.unwrap().blockers));
    fixture.orchestrator.pr_checkout_at_head(&params, &head, thread.clone()).await.unwrap();

    // A backgrounded process blocks inspection, but repair preparation exempts it.
    emit_persisted_task(&fixture, &thread, "bg-process", RuntimeTaskKind::Process, RuntimeTaskStatus::Running, true);
    assert!(task_blocker(&fixture.orchestrator.worktree_inspect(thread.id).await.unwrap().blockers));
    fixture.orchestrator.pr_checkout_at_head(&params, &head, thread.clone()).await.unwrap();

    // A backgrounded monitor is exempt too; a foreground agent is not.
    emit_persisted_task(&fixture, &thread, "bg-monitor", RuntimeTaskKind::Monitor, RuntimeTaskStatus::Waiting, true);
    fixture.orchestrator.pr_checkout_at_head(&params, &head, thread.clone()).await.unwrap();
    emit_persisted_task(&fixture, &thread, "agent", RuntimeTaskKind::Agent, RuntimeTaskStatus::Running, true);
    let error = fixture.orchestrator.pr_checkout_at_head(&params, &head, thread.clone()).await.unwrap_err();
    assert!(error.to_string().contains("Finish foreground tasks"), "{error}");
}

// Repair preparation requires the lsof or /proc process-ownership backend.
#[cfg(unix)]
#[tokio::test]
async fn repair_preparation_keeps_proven_local_commits_staged_dirty_and_ignored_source() {
    let (fixture, thread) = ordinary_worktree_fixture().await;
    let path = PathBuf::from(&thread.cwd);
    let repo = Repo::new(&path);
    let original = repo.rev_parse("HEAD").await.unwrap();
    record_pr_receipt(&fixture, &thread, 7, &original, true);
    std::fs::write(path.join("tracked.txt"), "local committed repair\n").unwrap();
    run_git(&path, &["add", "."]);
    run_git(&path, &["commit", "-qm", "local repair"]);
    let local_head = repo.rev_parse("HEAD").await.unwrap();
    std::fs::write(path.join("tracked.txt"), "staged repair\n").unwrap();
    run_git(&path, &["add", "tracked.txt"]);
    std::fs::write(path.join("tracked.txt"), "unfinished repair\n").unwrap();
    std::fs::write(path.join("deliverable.txt"), "untracked source\n").unwrap();
    std::fs::write(path.join(".gitignore"), "build-output\n").unwrap();
    std::fs::write(path.join("build-output"), "retained build output\n").unwrap();
    let before = crate::github::run(&path, "git", &["status", "--porcelain=v1"]).await.unwrap();
    let staged = crate::github::run(&path, "git", &["show", ":tracked.txt"]).await.unwrap();
    let (_, closes) = fixture.park(&thread, Instant::now()).await;
    let params = repair_checkout_params(&thread, 7, &original);
    fixture.orchestrator.pr_checkout_at_head(&params, &original, thread.clone()).await.unwrap();
    assert_eq!(repo.rev_parse("HEAD").await.unwrap(), local_head);
    assert_eq!(crate::github::run(&path, "git", &["status", "--porcelain=v1"]).await.unwrap(), before);
    assert_eq!(crate::github::run(&path, "git", &["show", ":tracked.txt"]).await.unwrap(), staged);
    assert_eq!(std::fs::read_to_string(path.join("tracked.txt")).unwrap(), "unfinished repair\n");
    assert_eq!(std::fs::read_to_string(path.join("build-output")).unwrap(), "retained build output\n");
    assert_eq!(closes.load(Ordering::Relaxed), 0, "verified reuse keeps the native session");
}

#[tokio::test]
async fn same_branch_name_does_not_prove_a_different_pr_or_head_owns_dirty_repair_source() {
    let (fixture, thread) = ordinary_worktree_fixture().await;
    let path = PathBuf::from(&thread.cwd);
    let head = Repo::new(&path).rev_parse("HEAD").await.unwrap();
    record_pr_receipt(&fixture, &thread, 7, &head, true);
    std::fs::write(path.join("tracked.txt"), "must remain on this PR\n").unwrap();
    for params in [repair_checkout_params(&thread, 8, &head), repair_checkout_params(&thread, 7, "different-head")] {
        assert!(!fixture.orchestrator.pr_repair_receipt_matches(&thread, &params).await.unwrap());
        assert!(fixture.orchestrator.pr_checkout_at_head(&params, &params.head_sha, thread.clone()).await.is_err());
        assert_eq!(Repo::new(&path).rev_parse("HEAD").await.unwrap(), head);
        assert_eq!(std::fs::read_to_string(path.join("tracked.txt")).unwrap(), "must remain on this PR\n");
    }
}

#[tokio::test]
async fn changed_remote_head_rejects_preparation_before_git_or_native_mutations() {
    let (fixture, thread) = ordinary_worktree_fixture().await;
    let path = PathBuf::from(&thread.cwd);
    let head = Repo::new(&path).rev_parse("HEAD").await.unwrap();
    let (_, closes) = fixture.park(&thread, Instant::now()).await;
    let params = repair_checkout_params(&thread, 7, &head);
    let before = fixture.store.events_for_thread(thread.id).unwrap().len();
    assert!(fixture.orchestrator.pr_checkout_at_head(&params, "new-remote-head", thread.clone()).await.is_err());
    assert_eq!(Repo::new(&path).rev_parse("HEAD").await.unwrap(), head);
    assert_eq!(fixture.store.events_for_thread(thread.id).unwrap().len(), before);
    assert_eq!(closes.load(Ordering::Relaxed), 0);
}

#[tokio::test]
async fn newest_failed_checkout_receipt_prevents_reuse_and_running_foreground_blocks_known_repair() {
    let (fixture, mut thread) = ordinary_worktree_fixture().await;
    let head = Repo::new(&thread.cwd).rev_parse("HEAD").await.unwrap();
    let params = repair_checkout_params(&thread, 7, &head);
    record_pr_receipt(&fixture, &thread, 7, &head, true);
    assert!(fixture.orchestrator.pr_repair_receipt_matches(&thread, &params).await.unwrap());
    record_pr_receipt(&fixture, &thread, 7, &head, false);
    assert!(!fixture.orchestrator.pr_repair_receipt_matches(&thread, &params).await.unwrap());
    record_pr_receipt(&fixture, &thread, 7, &head, true);
    thread.status = ThreadStatus::Running;
    fixture.store.thread_upsert(&thread).unwrap();
    assert!(fixture.orchestrator.pr_checkout_at_head(&params, &head, thread.clone()).await.is_err());
    assert_eq!(Repo::new(&thread.cwd).rev_parse("HEAD").await.unwrap(), head);
}

#[tokio::test]
async fn partial_checkout_receipt_saves_actual_branch_and_head_but_cannot_authorize_repair() {
    let (fixture, mut thread) = ordinary_worktree_fixture().await;
    let path = PathBuf::from(&thread.cwd);
    let expected = Repo::new(&path).rev_parse("HEAD").await.unwrap();
    let params = repair_checkout_params(&thread, 7, &expected);
    record_pr_receipt(&fixture, &thread, 7, &expected, true);
    run_git(&path, &["checkout", "-qb", "partially-changed-checkout"]);
    std::fs::write(path.join("tracked.txt"), "changed during checkout\n").unwrap();
    run_git(&path, &["add", "."]);
    run_git(&path, &["commit", "-qm", "unexpected fetched head"]);
    let actual = Repo::new(&path).rev_parse("HEAD").await.unwrap();
    fixture.orchestrator.record_pr_checkout_state(&mut thread, &params, Some("partially-changed-checkout"), &actual, false).unwrap();
    let saved = fixture.store.thread_get(thread.id).unwrap().unwrap();
    assert_eq!(saved.worktree.as_ref().unwrap().branch, "partially-changed-checkout");
    let events = fixture.store.events_for_thread(thread.id).unwrap();
    let marker = events
        .iter()
        .rev()
        .find_map(|event| match &event.payload {
            EventPayload::ProviderNotice { data: Some(data), .. } => data.get("workspace_transition"),
            _ => None,
        })
        .unwrap();
    assert_eq!(marker["head"].as_str(), Some(actual.as_str()));
    assert_eq!(marker["verified"].as_bool(), Some(false));
    assert!(!fixture.orchestrator.pr_repair_receipt_matches(&saved, &params).await.unwrap());
    let (context, _) = fixture.orchestrator.workspace_transition_message(&saved, &UserMessage::text("Inspect the checkout")).unwrap();
    assert!(serde_json::to_string(&context).unwrap().contains("PR identity was not verified"));
}

// Successful cleanup requires the lsof or /proc process-ownership backend.
#[cfg(unix)]
#[tokio::test]
async fn worktree_removal_waits_for_a_running_after_snapshot() {
    let (fixture, thread) = ordinary_worktree_fixture().await;
    let path = PathBuf::from(&thread.cwd);
    // The after snapshot of a finished turn is still reading the worktree.
    let slow = fixture.orchestrator.checkpoint_lock(thread.id).lock_owned().await;
    let removing = {
        let orchestrator = fixture.orchestrator.clone();
        let params = methods::WorktreeRemoveParams { thread_id: thread.id, force: false, delete_branch: false };
        tokio::spawn(async move { orchestrator.worktree_remove(params).await })
    };
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(!removing.is_finished() && path.exists(), "removal must not start under a running snapshot");
    drop(slow);
    let removed = tokio::time::timeout(Duration::from_secs(10), removing).await.unwrap().unwrap().unwrap();
    assert!(!removed.exists && !path.exists());
}

// Successful cleanup requires the lsof or /proc process-ownership backend.
#[cfg(unix)]
#[tokio::test]
async fn renaming_the_project_keeps_its_worktrees_removable_and_restorable() {
    let (mut fixture, thread) = ordinary_worktree_fixture().await;
    fixture.project.name = "Renamed / ../project".into();
    fixture.store.project_update(&fixture.project).unwrap();
    assert!(fixture.orchestrator.worktree_inspect(thread.id).await.unwrap().eligible);
    let params = methods::WorktreeRemoveParams { thread_id: thread.id, force: true, delete_branch: false };
    fixture.orchestrator.worktree_remove(params).await.unwrap();
    fixture.orchestrator.restore_worktree_if_cleaned(&thread).await.unwrap();
    assert!(PathBuf::from(&thread.cwd).exists());
    // New worktrees stay one folder under the managed root whatever the name holds.
    let dir = fixture.orchestrator.worktree_dir(&fixture.project, "abc");
    assert_eq!(dir.parent().and_then(std::path::Path::parent), Some(fixture.orchestrator.inner.paths.worktrees.as_path()));
    assert!(fixture.orchestrator.is_managed_worktree(&dir, "abc"));
}

#[test]
fn worktree_labels_are_valid_folder_names_on_every_platform() {
    use super::worktree_label as label;
    assert_eq!(label("API v2?"), "API v2-");
    assert_eq!(label("\"web\""), "-web-");
    assert_eq!(label("a|b<c>*d"), "a-b-c--d");
    assert_eq!(label("acme. "), "acme");
    assert_eq!(label("CON"), "_CON");
    assert_eq!(label("nul.txt"), "_nul.txt");
    assert_eq!(label("com1"), "_com1");
    assert_eq!(label("Console"), "Console");
    assert_eq!(label(".."), "project");
    assert_eq!(label("  "), "project");
    assert_eq!(label(&"x".repeat(80)).len(), 64);
}

#[cfg(unix)]
#[tokio::test]
async fn a_worktree_that_fails_half_way_can_be_created_again_with_the_same_id() {
    let mut fixture = Fixture::new();
    init_project_repo(&fixture.root);
    fixture.project.is_git = true;
    fixture.store.project_update(&fixture.project).unwrap();
    // A failing post-checkout hook: git has made the branch and the folder when it reports the error.
    let hooks = fixture.root.join("hooks");
    std::fs::create_dir_all(&hooks).unwrap();
    koko_protocol::process::write_executable(&hooks.join("post-checkout"), "#!/bin/sh\nexit 1\n").unwrap();
    run_git(&fixture.root, &["config", "core.hooksPath", &hooks.to_string_lossy()]);
    let thread = fixture.thread(ThreadStatus::Idle);
    assert!(fixture.orchestrator.create_worktree(&fixture.project, thread.id, None, None).await.is_err());
    let repo = Repo::new(&fixture.project.path);
    assert!(repo.rev_parse(&format!("refs/heads/koko/{}", thread.id)).await.is_err(), "the half-made branch is gone");

    run_git(&fixture.root, &["config", "--unset", "core.hooksPath"]);
    let wt = fixture.orchestrator.create_worktree(&fixture.project, thread.id, None, None).await.unwrap();
    assert_eq!(Repo::new(&wt.path).current_branch().await, Some(format!("koko/{}", thread.id)));
}

/// Workspace creation and the first checkpoint snapshot (the first send's
/// preparation) succeed on an empty commit, on a sparse checkout that
/// excludes every tracked file, and in a fresh repository with no commit
/// yet, instead of bouncing the first message.
#[tokio::test]
async fn empty_sparse_and_unborn_worktrees_accept_the_first_snapshot() {
    // Empty commit.
    let mut fixture = Fixture::new();
    std::fs::create_dir_all(&fixture.root).unwrap();
    run_git(&fixture.root, &["init", "-q"]);
    run_git(&fixture.root, &["config", "core.autocrlf", "false"]);
    run_git(&fixture.root, &["commit", "-q", "--allow-empty", "-m", "empty"]);
    fixture.project.is_git = true;
    fixture.store.project_update(&fixture.project).unwrap();
    let thread = fixture.thread(ThreadStatus::Idle);
    let wt = fixture.orchestrator.create_worktree(&fixture.project, thread.id, None, None).await.unwrap();
    Repo::new(&wt.path).snapshot("first").await.unwrap();

    // Sparse checkout excluding every tracked file.
    let mut fixture = Fixture::new();
    init_project_repo(&fixture.root);
    run_git(&fixture.root, &["config", "core.sparseCheckout", "true"]);
    std::fs::write(fixture.root.join(".git/info/sparse-checkout"), "/*\n!/*\n").unwrap();
    run_git(&fixture.root, &["read-tree", "-mu", "HEAD"]);
    fixture.project.is_git = true;
    fixture.store.project_update(&fixture.project).unwrap();
    let thread = fixture.thread(ThreadStatus::Idle);
    let wt = fixture.orchestrator.create_worktree(&fixture.project, thread.id, None, None).await.unwrap();
    assert!(!PathBuf::from(&wt.path).join("tracked.txt").exists(), "the sparse scope holds no file");
    Repo::new(&wt.path).snapshot("first").await.unwrap();

    // Fresh repository, no commit yet: HEAD is unborn and has no paths
    // to check out, so creation starts orphaned instead of failing.
    let mut fixture = Fixture::new();
    std::fs::create_dir_all(&fixture.root).unwrap();
    run_git(&fixture.root, &["init", "-q"]);
    run_git(&fixture.root, &["config", "core.autocrlf", "false"]);
    fixture.project.is_git = true;
    fixture.store.project_update(&fixture.project).unwrap();
    let thread = fixture.thread(ThreadStatus::Idle);
    let wt = fixture.orchestrator.create_worktree(&fixture.project, thread.id, None, None).await.unwrap();
    assert_eq!(Repo::new(&wt.path).current_branch().await, Some(format!("koko/{}", thread.id)));
    Repo::new(&wt.path).snapshot("first").await.unwrap();
}

#[cfg(windows)]
#[tokio::test]
async fn worktree_cleanup_refuses_removal_without_process_ownership_support() {
    let (fixture, mut thread) = ordinary_worktree_fixture().await;
    let error = fixture.orchestrator.worktree_remove(methods::WorktreeRemoveParams {
        thread_id: thread.id, force: true, delete_branch: false,
    }).await.unwrap_err();
    assert!(error.to_string().contains("process ownership checks"), "{error}");
    assert!(PathBuf::from(&thread.cwd).exists());
    thread.status = ThreadStatus::Archived;
    fixture.store.thread_upsert(&thread).unwrap();
    let mut settings = fixture.orchestrator.inner.settings.get();
    settings.automatic_worktree_cleanup = true;
    fixture.orchestrator.inner.settings.set(settings).unwrap();
    fixture.orchestrator.cleanup_eligible_worktrees().await;
    assert!(PathBuf::from(&thread.cwd).exists());
}

fn worktree_create_params(fixture: &Fixture, thread_id: ThreadId) -> methods::ThreadsCreateParams {
    let mut params = client_create(fixture, thread_id, None, "hello");
    params.use_worktree = Some(true);
    params.message = None;
    params
}

#[cfg(unix)]
#[tokio::test]
async fn cancelling_a_slow_worktree_create_leaves_nothing_and_the_retry_creates_once() {
    let mut fixture = Fixture::new();
    init_project_repo(&fixture.root);
    fixture.project.is_git = true;
    fixture.store.project_update(&fixture.project).unwrap();
    // A slow checkout: the hook marks that git is mid-create, then sleeps.
    let hooks = fixture.root.join("hooks");
    std::fs::create_dir_all(&hooks).unwrap();
    let marker = fixture.root.join("checkout-started");
    koko_protocol::process::write_executable(
        &hooks.join("post-checkout"),
        format!("#!/bin/sh\ntouch {}\nsleep 30\n", marker.display()),
    )
    .unwrap();
    run_git(&fixture.root, &["config", "core.hooksPath", &hooks.to_string_lossy()]);

    let thread_id = Uuid::now_v7();
    let orchestrator = fixture.orchestrator.clone();
    let params = worktree_create_params(&fixture, thread_id);
    let creating = tokio::spawn(async move { orchestrator.create_thread(params).await });
    eventually(|| async { marker.exists().then_some(()) }).await;
    creating.abort();
    let _ = creating.await;

    // The cancelled attempt settles by removing its worktree and branch;
    // no thread row was ever committed.
    let dir = fixture.orchestrator.worktree_dir(&fixture.project, &thread_id.to_string());
    let repo = Repo::new(&fixture.project.path);
    eventually(|| async { (!dir.exists()).then_some(()) }).await;
    eventually(|| async {
        repo.rev_parse(&format!("refs/heads/koko/{thread_id}")).await.is_err().then_some(())
    })
    .await;
    assert!(fixture.store.thread_get(thread_id).unwrap().is_none(), "no thread from the cancelled create");
    assert_eq!(fixture.store.threads_list(None, true).unwrap().len(), 0);

    // The retry with the same id creates exactly one thread and worktree.
    run_git(&fixture.root, &["config", "--unset", "core.hooksPath"]);
    let thread = fixture.orchestrator.create_thread(worktree_create_params(&fixture, thread_id)).await.unwrap();
    assert_eq!(thread.id, thread_id);
    assert!(dir.exists(), "the retry's worktree exists");
    assert_eq!(fixture.store.threads_list(None, true).unwrap().len(), 1, "exactly one thread");
    let again = fixture.orchestrator.create_thread(worktree_create_params(&fixture, thread_id)).await.unwrap();
    assert_eq!(again.id, thread_id);
    assert_eq!(fixture.store.threads_list(None, true).unwrap().len(), 1, "a further retry is the same thread");
}

#[tokio::test]
async fn an_unresolvable_base_branch_fails_plainly_and_creates_nothing() {
    let mut fixture = Fixture::new();
    init_project_repo(&fixture.root);
    fixture.project.is_git = true;
    fixture.store.project_update(&fixture.project).unwrap();
    let thread_id = Uuid::now_v7();
    let mut params = worktree_create_params(&fixture, thread_id);
    params.base_branch = Some("no-such-branch-597".into());
    let error = fixture.orchestrator.create_thread(params).await.unwrap_err().to_string();
    assert!(error.contains("no-such-branch-597") && error.contains("could not be resolved"), "{error}");
    assert!(fixture.store.thread_get(thread_id).unwrap().is_none(), "no thread on a substituted branch");
    let dir = fixture.orchestrator.worktree_dir(&fixture.project, &thread_id.to_string());
    assert!(!dir.exists(), "no worktree left behind");
    assert!(
        Repo::new(&fixture.project.path).rev_parse(&format!("refs/heads/koko/{thread_id}")).await.is_err(),
        "no branch left behind"
    );
}

#[tokio::test]
async fn a_local_chat_that_cannot_switch_says_why_and_leaves_the_checkout_alone() {
    let mut fixture = Fixture::new();
    init_project_repo(&fixture.root);
    fixture.project.is_git = true;
    fixture.store.project_update(&fixture.project).unwrap();
    let main = run_git(&fixture.root, &["branch", "--show-current"]);
    run_git(&fixture.root, &["checkout", "-q", "-b", "dev"]);
    std::fs::write(fixture.root.join("tracked.txt"), "committed on dev\n").unwrap();
    run_git(&fixture.root, &["commit", "-qam", "dev work"]);
    std::fs::write(fixture.root.join("tracked.txt"), "not committed\n").unwrap();
    let thread_id = Uuid::now_v7();
    let mut params = worktree_create_params(&fixture, thread_id);
    params.use_worktree = Some(false);
    params.base_branch = Some(main.clone());

    let error = fixture.orchestrator.create_thread(params).await.unwrap_err();

    let rpc = crate::problem::rpc_error(koko_protocol::rpc::codes::CONFLICT, &error);
    let project = &fixture.project.name;
    assert_eq!(
        rpc.message,
        format!("{project} has uncommitted changes, so Koko couldn't switch it to {main}. Choose New worktree, or commit or stash them first.")
    );
    assert!(rpc.problem().unwrap().detail.unwrap().contains("tracked.txt"), "git names the files");
    assert!(fixture.store.thread_get(thread_id).unwrap().is_none(), "no thread on the wrong branch");
    assert_eq!(run_git(&fixture.root, &["branch", "--show-current"]), "dev");
    assert_eq!(std::fs::read_to_string(fixture.root.join("tracked.txt")).unwrap(), "not committed\n");
}

#[tokio::test]
async fn a_retry_reclaims_the_worktree_an_uncommitted_attempt_left_behind() {
    let mut fixture = Fixture::new();
    init_project_repo(&fixture.root);
    fixture.project.is_git = true;
    fixture.store.project_update(&fixture.project).unwrap();
    let thread_id = Uuid::now_v7();
    // What a daemon stop mid-create leaves: the folder and branch for this
    // id, with no thread row referencing them.
    let dir = fixture.orchestrator.worktree_dir(&fixture.project, &thread_id.to_string());
    std::fs::create_dir_all(dir.parent().unwrap()).unwrap();
    run_git(&fixture.root, &["worktree", "add", "-b", &format!("koko/{thread_id}"), &dir.to_string_lossy()]);
    assert!(dir.exists());

    let thread = fixture.orchestrator.create_thread(worktree_create_params(&fixture, thread_id)).await.unwrap();
    assert_eq!(thread.id, thread_id);
    assert_eq!(thread.worktree.as_ref().map(|worktree| worktree.path.as_str()), Some(dir.to_string_lossy().as_ref()));
    assert_eq!(fixture.store.threads_list(None, true).unwrap().len(), 1, "exactly one thread");
}

#[tokio::test]
async fn a_picked_base_branch_is_remembered_for_later_composer_chats_only() {
    let mut fixture = Fixture::new();
    init_project_repo(&fixture.root);
    fixture.project.is_git = true;
    fixture.store.project_update(&fixture.project).unwrap();
    let main = run_git(&fixture.root, &["branch", "--show-current"]);
    run_git(&fixture.root, &["checkout", "-q", "-b", "dev"]);
    std::fs::write(fixture.root.join("dev.txt"), "dev only\n").unwrap();
    run_git(&fixture.root, &["add", "."]);
    run_git(&fixture.root, &["commit", "-q", "-m", "dev work"]);
    run_git(&fixture.root, &["checkout", "-q", &main]);

    let create = |base_branch: Option<&str>, fresh_base: bool| methods::ThreadsCreateParams {
        roots: None,
        pin_account: false,
        project_id: Some(fixture.project.id),
        provider: ProviderInstance::default_for(ProviderKind::Codex),
        model: None,
        effort: None,
        permission_mode: None,
        use_worktree: Some(true),
        base_branch: base_branch.map(str::to_string),
        title: None,
        message: None,
        thread_id: None,
        message_id: None,
        members: None,
        base_branches: None,
        quoted_from: None,
        comparison_group_id: None,
        fresh_base,
        interaction_mode: None,
    };
    let has_dev = |thread: &Thread| PathBuf::from(&thread.cwd).join("dev.txt").exists();

    // Picking dev once remembers it for the project on this machine.
    let picked = fixture.orchestrator.create_thread(create(Some("dev"), true)).await.unwrap();
    assert!(has_dev(&picked));
    assert_eq!(
        fixture.orchestrator.remembered_base(&fixture.project, None, &fixture.root).await.as_deref(),
        Some("dev")
    );
    let listed = fixture.orchestrator.branches_with_remembered(&fixture.project, None, false, false).await.unwrap();
    assert_eq!(listed.remembered.as_deref(), Some("dev"));

    // A later composer chat with no pick opens on the remembered branch,
    // even though the project folder is checked out on the other one.
    let later = fixture.orchestrator.create_thread(create(None, true)).await.unwrap();
    assert!(has_dev(&later), "the remembered base is the fork point");

    // A create that does not ask (agents, schedules, handoffs) still forks
    // from the checked-out branch and does not touch the memory.
    let plain = fixture.orchestrator.create_thread(create(None, false)).await.unwrap();
    assert!(!has_dev(&plain));
    assert_eq!(
        fixture.orchestrator.remembered_base(&fixture.project, None, &fixture.root).await.as_deref(),
        Some("dev")
    );

    // Deleting the remembered branch forgets it: later chats fall back to
    // the checked-out branch.
    run_git(&fixture.root, &["branch", "-q", "-D", "dev"]);
    assert_eq!(fixture.orchestrator.remembered_base(&fixture.project, None, &fixture.root).await, None);
    let listed = fixture.orchestrator.branches_with_remembered(&fixture.project, None, false, false).await.unwrap();
    assert_eq!(listed.remembered, None);
    let fallback = fixture.orchestrator.create_thread(create(None, true)).await.unwrap();
    assert!(!has_dev(&fallback));
}

#[cfg(unix)]
#[tokio::test]
async fn worktree_merge_previews_fast_forwards_and_refuses_dirty_diverged_and_stale() {
    use methods::{WorktreeMergeParams, WorktreeMergePreviewParams, WorktreeMergeVerdict};
    let (fixture, thread) = ordinary_worktree_fixture().await;
    let path = PathBuf::from(&thread.cwd);
    // The fixture root is also the daemon data folder. Exclude its files
    // locally so the project checkout reads clean, as a real checkout does.
    std::fs::write(fixture.root.join(".git/info/exclude"), "*\n").unwrap();
    let project_branch = Repo::new(&fixture.root).current_branch().await.unwrap();
    std::fs::write(path.join("tracked.txt"), "committed work\n").unwrap();
    run_git(&path, &["add", "."]);
    run_git(&path, &["commit", "-qm", "task work"]);
    run_git(&fixture.root, &["branch", "side"]);
    let preview = |target: Option<&str>| WorktreeMergePreviewParams { thread_id: thread.id, target_branch: target.map(str::to_string) };
    let merge_params = |p: &methods::WorktreeMergePreviewResult| WorktreeMergeParams {
        thread_id: thread.id,
        target_branch: p.target_branch.clone().unwrap(),
        expected_source_head: p.source_head.clone(),
        expected_target_head: p.target_head.clone().unwrap(),
    };

    // Project checkout branch first, one commit would land, fast-forward.
    let clean = fixture.orchestrator.worktree_merge_preview(preview(None)).await.unwrap();
    assert_eq!(clean.targets.first().map(String::as_str), Some(project_branch.as_str()));
    assert_eq!(clean.verdict, WorktreeMergeVerdict::FastForward);
    assert_eq!(clean.commit_count, 1);
    assert_eq!(clean.commits[0].subject, "task work");

    // Dirty worktree refuses and changes nothing.
    std::fs::write(path.join("tracked.txt"), "dirty\n").unwrap();
    let dirty = fixture.orchestrator.worktree_merge_preview(preview(None)).await.unwrap();
    assert_eq!(dirty.verdict, WorktreeMergeVerdict::DirtyWorktree);
    assert!(fixture.orchestrator.worktree_merge(merge_params(&dirty)).await.is_err());
    run_git(&path, &["checkout", "--", "tracked.txt"]);

    // Dirty target checkout refuses.
    std::fs::write(fixture.root.join("tracked.txt"), "dirty target\n").unwrap();
    let dirty_target = fixture.orchestrator.worktree_merge_preview(preview(None)).await.unwrap();
    assert_eq!(dirty_target.verdict, WorktreeMergeVerdict::DirtyTarget);
    assert!(fixture.orchestrator.worktree_merge(merge_params(&dirty_target)).await.is_err());
    run_git(&fixture.root, &["checkout", "--", "tracked.txt"]);

    // Diverged target refuses: move `side` to a commit off the base.
    let tree = run_git(&fixture.root, &["rev-parse", "side^{tree}"]);
    let moved = run_git(&fixture.root, &["commit-tree", &tree, "-p", "side", "-m", "side work"]);
    run_git(&fixture.root, &["update-ref", "refs/heads/side", &moved]);
    let diverged = fixture.orchestrator.worktree_merge_preview(preview(Some("side"))).await.unwrap();
    assert_eq!(diverged.verdict, WorktreeMergeVerdict::Diverged);
    assert!(fixture.orchestrator.worktree_merge(merge_params(&diverged)).await.is_err());
    assert_eq!(Repo::new(&fixture.root).rev_parse("side").await.unwrap(), moved);

    // Stale preview refuses: expected heads no longer match.
    let mut stale = merge_params(&clean);
    stale.expected_target_head = moved.clone();
    assert!(fixture.orchestrator.worktree_merge(stale).await.is_err());

    // Clean fast-forward into the project branch, then already merged.
    let merged = fixture.orchestrator.worktree_merge(merge_params(&clean)).await.unwrap();
    assert!(!merged.already_merged);
    assert_eq!(merged.head, clean.source_head);
    assert_eq!(std::fs::read_to_string(fixture.root.join("tracked.txt")).unwrap(), "committed work\n");
    assert!(merged.inspect.merged, "cleanup sees the merged branch");
    let again = fixture.orchestrator.worktree_merge_preview(preview(None)).await.unwrap();
    assert_eq!(again.verdict, WorktreeMergeVerdict::AlreadyMerged);
    let again_merged = fixture.orchestrator.worktree_merge(merge_params(&again)).await.unwrap();
    assert!(again_merged.already_merged);
    assert_eq!(again_merged.head, clean.source_head);
}
