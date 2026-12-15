// Included into the parent fixture module: the branch a local thread last
// ran on (#199), recorded at creation and again when a send resumes it.

fn branch_git(root: &std::path::Path, args: &[&str]) {
    let status = std::process::Command::new("git").arg("-C").arg(root).args(args).status().unwrap();
    assert!(status.success(), "git {args:?}");
}

#[tokio::test]
async fn a_local_thread_records_its_branch_at_creation_and_on_send() {
    let fixture = Fixture::new();
    branch_git(&fixture.root, &["init", "-q"]);
    branch_git(&fixture.root, &["symbolic-ref", "HEAD", "refs/heads/main"]);

    let params: methods::ThreadsCreateParams = serde_json::from_value(serde_json::json!({
        "project_id": fixture.project.id,
        "provider": {"kind": "claude-code", "instance": "default"},
        "use_worktree": false,
    }))
    .unwrap();
    let created = fixture.orchestrator.create_thread(params).await.unwrap();
    assert_eq!(created.branch.as_deref(), Some("main"), "creation records the checkout's branch");
    assert_eq!(fixture.store.thread_get(created.id).unwrap().unwrap().branch.as_deref(), Some("main"));

    // The checkout switches branches outside Koko; the next send resumes the
    // thread there and the recorded branch follows.
    let thread = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Omp);
    fixture.store.thread_set_branch(thread.id, Some("feat/reading-position")).unwrap();
    branch_git(&fixture.root, &["symbolic-ref", "HEAD", "refs/heads/feat/next"]);
    let (live, _) = fixture.park(&thread, Instant::now()).await;
    fixture.orchestrator.send(thread.id, UserMessage::text("keep going")).await.unwrap();
    live.turn_ready.notified().await;
    assert_eq!(
        fixture.store.thread_get(thread.id).unwrap().unwrap().branch.as_deref(),
        Some("feat/next"),
        "sending resumes on the current branch and records it"
    );
    assert!(
        fixture.store.events_for_thread(thread.id).unwrap().iter().any(|event| matches!(
            &event.payload,
            EventPayload::ThreadUpdated { thread } if thread.branch.as_deref() == Some("feat/next")
        )),
        "clients hear the recorded branch"
    );

    // A stale copy written by another path cannot roll the record back.
    let mut stale = thread.clone();
    stale.title = "Renamed".into();
    fixture.orchestrator.update_thread(stale).unwrap();
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().branch.as_deref(), Some("feat/next"));
}
