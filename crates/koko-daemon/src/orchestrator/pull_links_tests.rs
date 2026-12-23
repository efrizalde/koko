// Pull request cards (#297 §6): what a turn's shell calls link. Included into
// `orchestrator::tests` for its fixture and the `git_in` helper.

/// A finished shell call in `turn`, the way any harness's tool events record it.
fn shell_call(fixture: &Fixture, thread: &Thread, turn: TurnId, id: &str, input: serde_json::Value, output: serde_json::Value) {
    let call = ToolCall { id: id.into(), name: "Bash".into(), input, parent_id: None };
    fixture.orchestrator.emit(thread.id, Some(turn), EventPayload::ToolCallStarted { call, origin: EventOrigin::Root }).unwrap();
    fixture
        .orchestrator
        .emit(
            thread.id,
            Some(turn),
            EventPayload::ToolCallCompleted { tool_call_id: id.into(), output, output_omitted: false, stream_recoverable: false, is_error: false, result_unknown: false },
        )
        .unwrap();
}

fn pull_links(fixture: &Fixture, thread: &Thread) -> Vec<(Option<TurnId>, u64, PullRequestLinkReason)> {
    fixture
        .store
        .events_for_thread(thread.id)
        .unwrap()
        .into_iter()
        .filter_map(|event| match event.payload {
            EventPayload::PullRequestLinked { link } => Some((event.turn_id, link.number, link.reason)),
            _ => None,
        })
        .collect()
}

#[tokio::test]
async fn gh_pr_create_output_links_its_pull_request_once_per_turn() {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Idle);
    let turn = Uuid::now_v7();
    // Codex's argv through `bash -lc`, with stdout in an object; then the same URL again from `gh pr view`.
    shell_call(
        &fixture,
        &thread,
        turn,
        "create",
        json!({"command": ["bash", "-lc", "git push -u origin feat && gh pr create --fill"]}),
        json!({"stdout": "Creating pull request for feat into main in acme/app\n\nhttps://github.com/acme/app/pull/42\n", "exit_code": 0}),
    );
    shell_call(
        &fixture,
        &thread,
        turn,
        "again",
        json!({"command": "gh pr create --title Retry"}),
        json!("a pull request for branch \"feat\" into branch \"main\" already exists:\nhttps://github.com/acme/app/pull/42"),
    );
    // `gh` is missing here: the printed URL is enough, and the push finds nothing more.
    let missing = fixture.root.join("no-gh");
    fixture.orchestrator.link_turn_pull_requests(&thread, turn, &missing.to_string_lossy()).await;
    fixture.orchestrator.link_turn_pull_requests(&thread, turn, &missing.to_string_lossy()).await;
    assert_eq!(pull_links(&fixture, &thread), [(Some(turn), 42, PullRequestLinkReason::Created)]);
}

#[cfg(unix)]
#[tokio::test]
async fn a_push_to_a_branch_with_an_open_pull_request_links_it() {
    let fixture = Fixture::new();
    let remote = fixture.root.join("remote.git");
    let clone = fixture.root.join("app");
    std::fs::create_dir_all(&clone).unwrap();
    git_in(&fixture.root, &["init", "-q", "--bare", &remote.to_string_lossy()]);
    for args in [
        &["init", "-q"][..],
        &["symbolic-ref", "HEAD", "refs/heads/main"],
        &["config", "user.name", "T"],
        &["config", "user.email", "t@example.com"],
        &["config", "commit.gpgsign", "false"],
        &["config", "tag.gpgsign", "false"],
        &["commit", "-q", "--allow-empty", "-m", "one"],
        &["remote", "add", "origin", &remote.to_string_lossy()],
        &["push", "-q", "-u", "origin", "main"],
        &["switch", "-q", "-c", "feat"],
        &["push", "-q", "-u", "origin", "feat"],
    ] {
        git_in(&clone, args);
    }
    // `gh pr list --head <branch>` matches the name in every fork: `main` has only a fork's pull request
    // (#304's shape), `feat` has a fork's and our own.
    let gh = fixture.root.join("gh");
    let script = r#"#!/bin/sh
row() { echo "{\"number\":$1,\"url\":\"https://github.com/acme/app/pull/$1\",\"headRefName\":\"$2\",\"isCrossRepository\":$3,\"headRepositoryOwner\":{\"login\":\"$4\"},\"headRepository\":{\"name\":\"app\"}}"; }
case "$1 $2 $3 $4" in
  "pr list --head main") echo "[$(row 304 main true someone)]" ;;
  "pr list --head feat") echo "[$(row 9 feat true someone),$(row 5 feat false acme)]" ;;
  *) exit 1 ;;
esac
"#;
    koko_protocol::process::write_executable(&gh, script).unwrap();
    let gh = gh.to_string_lossy().into_owned();
    let mut thread = fixture.thread(ThreadStatus::Idle);
    thread.cwd = clone.to_string_lossy().into_owned();
    fixture.store.thread_upsert(&thread).unwrap();
    // The agent typed `git push` on the feature branch.
    let typed = Uuid::now_v7();
    fixture.orchestrator.record_upstream(&thread, typed).await;
    git_in(&clone, &["commit", "-q", "--allow-empty", "-m", "two"]);
    git_in(&clone, &["push", "-q"]);
    shell_call(&fixture, &thread, typed, "push", json!({"command": "git push"}), json!("To remote.git\n   1111111..2222222  feat -> feat"));
    fixture.orchestrator.link_turn_pull_requests(&thread, typed, &gh).await;

    // A script pushed: no `git push` in any command, but the upstream moved to HEAD by a push.
    let scripted = Uuid::now_v7();
    fixture.orchestrator.record_upstream(&thread, scripted).await;
    git_in(&clone, &["commit", "-q", "--allow-empty", "-m", "three"]);
    git_in(&clone, &["push", "-q"]);
    shell_call(&fixture, &thread, scripted, "ship", json!({"command": "./ship.sh"}), json!("shipped"));
    fixture.orchestrator.link_turn_pull_requests(&thread, scripted, &gh).await;

    // Turns that link nothing: a commit with "push" in its message, a tag push, deleting a branch,
    // and work on the default branch, where `gh` would answer with the fork's `main`.
    for (name, command, run) in [
        ("commit", "git commit -m 'push later'", &[&["commit", "-q", "--allow-empty", "-m", "push later"][..]][..]),
        ("tag", "git tag v0.28.1 && git push origin v0.28.1", &[&["tag", "v0.28.1"][..], &["push", "-q", "origin", "v0.28.1"]][..]),
        ("delete", "git push -q origin --delete old", &[&["push", "-q", "origin", "feat:old"][..], &["push", "-q", "origin", "--delete", "old"]][..]),
        ("main", "git switch main && git commit --allow-empty -m x && git push", &[&["switch", "-q", "main"][..], &["commit", "-q", "--allow-empty", "-m", "x"], &["push", "-q"]][..]),
    ] {
        let id = Uuid::now_v7();
        fixture.orchestrator.record_upstream(&thread, id).await;
        for args in run {
            git_in(&clone, args);
        }
        shell_call(&fixture, &thread, id, name, json!({"command": command}), json!("done"));
        fixture.orchestrator.link_turn_pull_requests(&thread, id, &gh).await;
    }

    assert_eq!(
        pull_links(&fixture, &thread),
        [(Some(typed), 5, PullRequestLinkReason::Pushed), (Some(scripted), 5, PullRequestLinkReason::Pushed)]
    );
}
