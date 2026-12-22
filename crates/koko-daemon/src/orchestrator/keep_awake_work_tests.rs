// Keep-awake background work (#469): awaited tasks count, detached commands
// and deleted threads do not. Included into `orchestrator::tests`.

#[tokio::test]
async fn awaited_background_work_counts_only_work_the_agent_waits_on() {
    let (fixture, _launches) = scripted_claude(None, false);
    let thread = fixture.thread(ThreadStatus::Idle);
    let (live, _) = fixture.orchestrator.ensure_session(&thread).await.unwrap();
    let agent = background_agent(&thread);
    let mut detached = background_agent(&thread);
    detached.id = "dev-server".into();
    detached.kind = RuntimeTaskKind::Process;
    let mut awaited_process = detached.clone();
    awaited_process.id = "test-run".into();
    awaited_process.backgrounded = false;
    let mut settled_agent = agent.clone();
    settled_agent.id = "settled-reviewer".into();
    settled_agent.status = RuntimeTaskStatus::Completed;
    {
        let mut tasks = live.tasks.lock().await;
        for task in [agent, detached, awaited_process, settled_agent] {
            tasks.insert(task.id.clone(), task);
        }
    }
    assert_eq!(
        fixture.orchestrator.awaited_background_work().await,
        2,
        "the background subagent and the awaited process hold; the detached command and settled work do not"
    );

    // Deleting the thread releases its hold even while the session and its
    // task records have not caught up: stale work never holds forever.
    assert!(fixture.store.thread_delete(thread.id).unwrap());
    assert_eq!(fixture.orchestrator.awaited_background_work().await, 0, "a deleted thread never holds");
}
