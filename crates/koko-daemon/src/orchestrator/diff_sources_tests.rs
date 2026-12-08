// Diff source tests: thread, turn, uncommitted, branch, and commit sources
// each compare exactly what their label says. Included into
// `orchestrator::tests` so they can use its fixture.

fn diff_git(dir: &std::path::Path, args: &[&str]) -> String {
    let out = std::process::Command::new("git").arg("-C").arg(dir).args(args).output().unwrap();
    assert!(out.status.success(), "git {}: {}", args.join(" "), String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

#[tokio::test]
async fn diff_sources_compare_what_their_labels_say() {
    let fixture = Fixture::new();
    let repo = fixture.root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    diff_git(&repo, &["init", "-q"]);
    diff_git(&repo, &["config", "core.autocrlf", "false"]);
    diff_git(&repo, &["symbolic-ref", "HEAD", "refs/heads/main"]);
    diff_git(&repo, &["config", "user.name", "Diff Test"]);
    diff_git(&repo, &["config", "user.email", "diff@example.com"]);
    std::fs::write(repo.join("a.txt"), "one\n").unwrap();
    diff_git(&repo, &["add", "."]);
    diff_git(&repo, &["commit", "-q", "-m", "init"]);
    let root_commit = diff_git(&repo, &["rev-parse", "HEAD"]);
    diff_git(&repo, &["checkout", "-q", "-b", "feature"]);
    std::fs::write(repo.join("b.txt"), "two\n").unwrap();
    diff_git(&repo, &["add", "."]);
    diff_git(&repo, &["commit", "-q", "-m", "add b"]);
    let feature_commit = diff_git(&repo, &["rev-parse", "HEAD"]);
    // Uncommitted: a modified tracked file and an untracked one.
    std::fs::write(repo.join("a.txt"), "one edited\n").unwrap();
    std::fs::write(repo.join("c.txt"), "three\n").unwrap();

    let mut thread = fixture.thread(ThreadStatus::Idle);
    thread.cwd = repo.to_string_lossy().into_owned();
    fixture.store.thread_upsert(&thread).unwrap();

    let log = fixture.orchestrator.git_log(thread.id, None).await.unwrap();
    assert_eq!(log.commits.iter().map(|c| c.subject.as_str()).collect::<Vec<_>>(), ["add b", "init"]);
    assert_eq!(log.branch.as_deref(), Some("feature"));

    let paths = |diff: &Diff| diff.files.iter().map(|f| f.path.clone()).collect::<Vec<_>>();
    let uncommitted = fixture.orchestrator.diff(thread.id, DiffSource::Uncommitted, true, None).await.unwrap();
    assert_eq!(paths(&uncommitted), ["a.txt", "c.txt"], "working tree against HEAD, untracked included");
    assert!(uncommitted.patch.contains("one edited"));

    let branch = fixture.orchestrator.diff(thread.id, DiffSource::Branch { base: None }, false, None).await.unwrap();
    assert_eq!(branch.base.as_deref(), Some("main"));
    assert_eq!(paths(&branch), ["a.txt", "b.txt", "c.txt"], "merge-base with main to the working tree");

    let commit = fixture.orchestrator.diff(thread.id, DiffSource::Commit { commit: feature_commit }, false, None).await.unwrap();
    assert_eq!(paths(&commit), ["b.txt"], "one commit against its parent");

    let root = fixture.orchestrator.diff(thread.id, DiffSource::Commit { commit: root_commit }, false, None).await.unwrap();
    assert_eq!(paths(&root), ["a.txt"], "a root commit against the empty tree");

    let missing = fixture.orchestrator.diff(thread.id, DiffSource::Commit { commit: "deadbeef".into() }, false, None).await.unwrap_err().to_string();
    assert!(missing.contains("not found"), "{missing}");

    // A turn sees only its own edit; the thread sees everything since its first checkpoint.
    let turn = Uuid::now_v7();
    fixture.orchestrator.checkpoint(&thread, turn, "before").await;
    std::fs::write(repo.join("d.txt"), "four\n").unwrap();
    fixture.orchestrator.checkpoint(&thread, turn, "after").await;
    let turn_diff = fixture.orchestrator.diff(thread.id, DiffSource::Turn { turn_id: turn }, false, None).await.unwrap();
    assert_eq!(paths(&turn_diff), ["d.txt"]);
    let thread_diff = fixture.orchestrator.diff(thread.id, DiffSource::Thread, false, None).await.unwrap();
    assert_eq!(paths(&thread_diff), ["d.txt"], "the committed b.txt predates the first checkpoint");

    let _ = std::fs::remove_dir_all(&fixture.root);
}
