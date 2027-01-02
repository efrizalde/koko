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
    diff_git(&repo, &["branch", "other"]);
    // Uncommitted: a modified tracked file and an untracked one.
    std::fs::write(repo.join("a.txt"), "one edited\n").unwrap();
    std::fs::write(repo.join("c.txt"), "three\n").unwrap();

    let mut thread = fixture.thread(ThreadStatus::Idle);
    thread.cwd = repo.to_string_lossy().into_owned();
    fixture.store.thread_upsert(&thread).unwrap();

    let log = fixture
        .orchestrator
        .git_log(methods::GitLogParams { thread_id: thread.id, limit: None, offset: None, all_branches: false, query: None, root_id: None })
        .await
        .unwrap();
    assert_eq!(log.commits.iter().map(|c| c.subject.as_str()).collect::<Vec<_>>(), ["add b", "init"]);
    assert_eq!(log.branch.as_deref(), Some("feature"));

    let paths = |diff: &Diff| diff.files.iter().map(|f| f.path.clone()).collect::<Vec<_>>();
    let uncommitted = fixture.orchestrator.diff(thread.id, DiffSource::Uncommitted, true, None).await.unwrap();
    assert_eq!(paths(&uncommitted), ["a.txt", "c.txt"], "working tree against HEAD, untracked included");
    assert!(uncommitted.patch.contains("one edited"));

    let branch = fixture.orchestrator.diff(thread.id, DiffSource::Branch { base: None }, false, None).await.unwrap();
    assert_eq!(branch.base.as_deref(), Some("main"));
    assert_eq!(paths(&branch), ["a.txt", "b.txt", "c.txt"], "merge-base with main to the working tree");

    // A chosen compare base re-reads against that branch: `other` sits on the
    // feature tip, so only the working-tree edits remain.
    let chosen = fixture.orchestrator.diff(thread.id, DiffSource::Branch { base: Some("other".into()) }, false, None).await.unwrap();
    assert_eq!(chosen.base.as_deref(), Some("other"));
    assert_eq!(paths(&chosen), ["a.txt", "c.txt"], "merge-base with the chosen base to the working tree");

    // Staged is the index only: stage a.txt, then edit it again unstaged.
    // The staged source carries the staged text, never the later edit or the
    // untracked file.
    diff_git(&repo, &["add", "a.txt"]);
    std::fs::write(repo.join("a.txt"), "one edited twice\n").unwrap();
    let staged = fixture.orchestrator.diff(thread.id, DiffSource::Staged, true, None).await.unwrap();
    assert_eq!(paths(&staged), ["a.txt"], "index against HEAD, unstaged and untracked excluded");
    assert!(staged.patch.contains("one edited") && !staged.patch.contains("twice"), "{}", staged.patch);
    assert!(!staged.patch_truncated);

    // The staged patch applies cleanly to the same base in a scratch checkout.
    let scratch = fixture.root.join("scratch");
    diff_git(&fixture.root, &["clone", "-q", "-c", "core.autocrlf=false", repo.to_str().unwrap(), scratch.to_str().unwrap()]);
    diff_git(&scratch, &["checkout", "-q", "feature"]);
    let patch_file = fixture.root.join("staged.patch");
    // As copied: the daemon trims the patch's trailing newline, copy restores it.
    std::fs::write(&patch_file, format!("{}\n", staged.patch.trim_end())).unwrap();
    diff_git(&scratch, &["apply", patch_file.to_str().unwrap()]);
    assert_eq!(std::fs::read_to_string(scratch.join("a.txt")).unwrap(), "one edited\n");

    let commit = fixture.orchestrator.diff(thread.id, DiffSource::Commit { commit: feature_commit }, false, None).await.unwrap();
    assert_eq!(paths(&commit), ["b.txt"], "one commit against its parent");

    let root = fixture.orchestrator.diff(thread.id, DiffSource::Commit { commit: root_commit }, false, None).await.unwrap();
    assert_eq!(paths(&root), ["a.txt"], "a root commit against the empty tree");

    let missing =
        fixture.orchestrator.diff(thread.id, DiffSource::Commit { commit: "deadbeef".into() }, false, None).await.unwrap_err().to_string();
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

#[tokio::test]
async fn diff_sources_use_the_empty_tree_of_a_sha256_repository() {
    let fixture = Fixture::new();
    let repo = fixture.root.join("repo-sha256");
    std::fs::create_dir_all(&repo).unwrap();
    // Older Git cannot create a SHA-256 repository; skip with the reason
    // instead of failing on a platform limit.
    let init = std::process::Command::new("git").arg("-C").arg(&repo).args(["init", "-q", "--object-format=sha256"]).output().unwrap();
    if !init.status.success() {
        eprintln!("skipping SHA-256 diff test: git init --object-format=sha256 failed: {}", String::from_utf8_lossy(&init.stderr).trim());
        let _ = std::fs::remove_dir_all(&fixture.root);
        return;
    }
    diff_git(&repo, &["config", "core.autocrlf", "false"]);
    diff_git(&repo, &["symbolic-ref", "HEAD", "refs/heads/main"]);
    diff_git(&repo, &["config", "user.name", "Diff Test"]);
    diff_git(&repo, &["config", "user.email", "diff@example.com"]);
    std::fs::write(repo.join("a.txt"), "one\n").unwrap();
    diff_git(&repo, &["add", "a.txt"]);
    std::fs::write(repo.join("b.txt"), "two\n").unwrap();

    let mut thread = fixture.thread(ThreadStatus::Idle);
    thread.cwd = repo.to_string_lossy().into_owned();
    fixture.store.thread_upsert(&thread).unwrap();
    let paths = |diff: &Diff| diff.files.iter().map(|f| f.path.clone()).collect::<Vec<_>>();

    // No commits yet: both sources compare against the SHA-256 empty tree.
    let staged = fixture.orchestrator.diff(thread.id, DiffSource::Staged, true, None).await.unwrap();
    assert_eq!(paths(&staged), ["a.txt"], "staged before the first commit");
    assert!(staged.patch.contains("one"));
    let uncommitted = fixture.orchestrator.diff(thread.id, DiffSource::Uncommitted, false, None).await.unwrap();
    assert_eq!(paths(&uncommitted), ["a.txt", "b.txt"], "uncommitted before the first commit");

    std::fs::remove_file(repo.join("b.txt")).unwrap();
    diff_git(&repo, &["commit", "-q", "-m", "init"]);
    let root_commit = diff_git(&repo, &["rev-parse", "HEAD"]);
    assert_eq!(root_commit.len(), 64, "a SHA-256 object id: {root_commit}");
    let root = fixture.orchestrator.diff(thread.id, DiffSource::Commit { commit: root_commit }, false, None).await.unwrap();
    assert_eq!(paths(&root), ["a.txt"], "a root commit against the SHA-256 empty tree");

    // After the first commit the same sources compare against HEAD.
    std::fs::write(repo.join("a.txt"), "one edited\n").unwrap();
    std::fs::write(repo.join("c.txt"), "three\n").unwrap();
    let uncommitted = fixture.orchestrator.diff(thread.id, DiffSource::Uncommitted, false, None).await.unwrap();
    assert_eq!(paths(&uncommitted), ["a.txt", "c.txt"], "uncommitted after the first commit");
    diff_git(&repo, &["add", "a.txt"]);
    let staged = fixture.orchestrator.diff(thread.id, DiffSource::Staged, false, None).await.unwrap();
    assert_eq!(paths(&staged), ["a.txt"], "staged after the first commit");

    let _ = std::fs::remove_dir_all(&fixture.root);
}
