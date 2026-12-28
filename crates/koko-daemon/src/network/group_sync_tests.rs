//! Group member sync across two machines on the in-process harness, with real git repositories and bare
//! "remotes" in a temporary folder. They skip on a computer without the `127.x.0.n` loopback aliases.

use std::path::{Path, PathBuf};

use super::super::harness::*;
use super::super::testutil::TempDir;
use super::*;

fn git(dir: &Path, args: &[&str]) {
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"])
        .args(args)
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
}

/// A bare repository with one commit, standing in for a remote.
fn remote(work: &Path, name: &str) -> PathBuf {
    let seed = work.join(format!("seed-{name}"));
    std::fs::create_dir_all(&seed).unwrap();
    git(&seed, &["init", "-q", "-b", "main"]);
    std::fs::write(seed.join("README"), name).unwrap();
    git(&seed, &["add", "README"]);
    git(&seed, &["commit", "-q", "-m", name]);
    let bare = work.join("remotes").join(format!("{name}.git"));
    std::fs::create_dir_all(bare.parent().unwrap()).unwrap();
    git(work, &["clone", "-q", "--bare", seed.to_str().unwrap(), bare.to_str().unwrap()]);
    bare
}

fn clone_into(remote: &Path, dir: &Path) {
    std::fs::create_dir_all(dir.parent().unwrap()).unwrap();
    git(dir.parent().unwrap(), &["clone", "-q", remote.to_str().unwrap(), dir.file_name().unwrap().to_str().unwrap()]);
}

fn add_group(node: &Node, folder: &Path, members: &[&str]) -> ProjectId {
    let members = members.iter().map(|m| m.to_string()).collect();
    node.state.orchestrator.add_group_project(folder.to_string_lossy().into_owned(), Some("shop".into()), None, members).unwrap().id
}

/// What `projects.update { members }` does.
fn set_members(node: &Node, id: ProjectId, members: &[&str]) {
    let mut project = node.state.store.project_get(id).unwrap().unwrap();
    let paths = node
        .state
        .orchestrator
        .apply_group_update(&mut project, Some(members.iter().map(|m| m.to_string()).collect()), None, None)
        .unwrap()
        .unwrap();
    node.state.store.project_update(&project).unwrap();
    node.state.store.project_set_members(id, &paths).unwrap();
    node.state.network.wake();
}

fn member_paths(node: &Node, id: ProjectId) -> Vec<String> {
    node.state.store.project_get(id).unwrap().unwrap().members.into_iter().map(|m| m.path).collect()
}

struct Pair {
    _cluster: Cluster,
    a: Node,
    b: Node,
}

async fn pair() -> Option<Pair> {
    let cluster = Cluster::new(&[NodeSpec::owner("a"), NodeSpec::owner("b")])?.auto_join(true);
    let a = cluster.start("a", true).await;
    let b = cluster.start("b", true).await;
    cluster.form(&a, &[&b], JoinVia::Auto).await;
    eventually("linked", WAIT, || linked(&a, &b)).await;
    Some(Pair { _cluster: cluster, a, b })
}

/// Run both machines' group sync once each way, as the network pass does.
async fn round(p: &Pair) {
    for (from, to) in [(&p.a, &p.b), (&p.b, &p.a)] {
        reconcile(&from.state).await;
        if let Some(link) = from.state.network.peers.link(&to.id()) {
            sync(&from.state, &link).await;
        }
        reconcile(&from.state).await;
    }
}

/// How many rounds [`rounds_until`] runs before it gives up.
const ROUNDS: usize = 10;

/// Wait until `condition` holds, with no deadline of its own: a hung test is stopped by nextest.
async fn until(mut condition: impl FnMut() -> bool) {
    while !condition() {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// A group on this machine is adding repositories in the background.
fn adding(node: &Node) -> bool {
    !node.state.network.group_sync.busy.lock().unwrap().is_empty()
}

/// The recorded add failures on both machines, for a [`rounds_until`] panic: a lasting failure (passing 0,
/// retry far ahead) burns the remaining rounds without trying again, and the hint says why it failed.
fn failures(p: &Pair) -> String {
    let mut out = Vec::new();
    for (name, node) in [("a", &p.a), ("b", &p.b)] {
        if let Ok(locals) = load_local(&node.state) {
            for local in locals.values() {
                for f in &local.failed {
                    out.push(format!(
                        "{name}: passing={} retry_at={:?} hint={:?} detail={:?}",
                        f.passing, f.retry_at, f.problem.hint, f.problem.detail
                    ));
                }
            }
        }
    }
    if out.is_empty() { "none recorded".to_string() } else { out.join("; ") }
}

/// Run [`round`]s, each to the end of the adds it starts, until `done` holds; panics with `what` after [`ROUNDS`].
/// Bounded by rounds, not a clock: a busy computer makes each round slower, never fewer. An add that failed for a
/// passing reason (the link dropped under load) is tried again in the next round by itself: the harness's
/// [`Timing::fast`] has no backoff.
async fn rounds_until(p: &Pair, what: &str, mut done: impl FnMut() -> bool) {
    for _ in 0..ROUNDS {
        until(|| linked(&p.a, &p.b)).await;
        round(p).await;
        until(|| !adding(&p.a) && !adding(&p.b)).await;
        if done() {
            return;
        }
    }
    panic!("not after {ROUNDS} rounds: {what}; failures: {}", failures(p));
}

#[test]
fn group_keys_ignore_order_and_name_the_root_first() {
    let a = RepoIdentity { root_commit: Some("aaa".into()), remote: Some("github.com/x/a".into()), ..Default::default() };
    let b = RepoIdentity { remote: Some("github.com/x/b".into()), ..Default::default() };
    assert_eq!(group_key(&[a.clone(), b.clone()]), group_key(&[b.clone(), a.clone()]));
    assert_ne!(group_key(std::slice::from_ref(&a)), group_key(&[a.clone(), b.clone()]));
    assert_eq!(identity_key(&a).as_deref(), Some("root:aaa"));
    assert_eq!(member_entity("group:k", &b).as_deref(), Some("group:k|remote:github.com/x/b"));
}

fn identity(root: Option<&str>, remote: Option<&str>) -> RepoIdentity {
    RepoIdentity {
        root_commit: root.map(str::to_string),
        root_commits: root.map(|root| vec![root.to_string()]).unwrap_or_default(),
        remote: remote.map(str::to_string),
    }
}

#[test]
fn a_root_and_a_remote_recorded_together_match_a_checkout_known_by_either_alone() {
    let full = identity(Some("aaa"), Some("github.com/x/docs"));
    let ties = full_ties([full.clone()]);
    let by_remote = identity(None, Some("github.com/x/docs"));
    let by_root = identity(Some("aaa"), None);
    assert!(same_tied(&by_remote, &by_root, &ties), "the recorded tie joins the two names");
    assert!(!same_tied(&by_remote, &by_root, &[]), "without the tie the two names share nothing");
    // The root stays decisive: a different root reusing the remote is a different repository.
    let rewritten = identity(Some("bbb"), Some("github.com/x/docs"));
    assert!(!same_tied(&rewritten, &by_root, &ties));
    assert!(!same_tied(&rewritten, &full, &ties));
    assert!(indistinguishable(&by_remote, &by_root, &[]), "no shared name to compare");
    assert!(!indistinguishable(&by_remote, &by_root, &ties), "the tie tells them apart, as one repository");
    assert!(!indistinguishable(&full, &identity(Some("bbb"), None), &ties), "different roots are provably different");
    assert!(!indistinguishable(&by_remote, &identity(Some("bbb"), Some("github.com/x/other")), &ties), "a different remote decides");
    assert!(indistinguishable(&full, &RepoIdentity::default(), &ties), "an empty repository could be either");
    // Both names are recorded in the register shape older daemons read.
    let recorded = variants(&full);
    assert_eq!(recorded.len(), 2);
    assert_eq!(member_entity("group:k", &recorded[0]).as_deref(), Some("group:k|root:aaa"));
    assert_eq!(member_entity("group:k", &recorded[1]).as_deref(), Some("group:k|remote:github.com/x/docs"));
    assert_eq!(dedup_identities(recorded, &ties), vec![full]);
}

#[test]
fn a_passing_failure_waits_longer_each_time_up_to_the_long_wait() {
    let min = Duration::from_secs(15);
    let waits: Vec<i64> = (1..=10).map(|n| passing_wait(min, n, 1.0).num_seconds()).collect();
    assert_eq!(waits, [15, 30, 60, 120, 240, 480, 960, 1800, 1800, 1800]);
    assert_eq!(passing_wait(min, u32::MAX, 1.0), RETRY_AFTER, "never past the long wait, however many in a row");
    assert_eq!(passing_wait(min, 1, 0.8).num_seconds(), 12, "jitter only shortens it");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_repository_added_on_one_machine_is_cloned_into_the_group_on_the_other_and_removed_again() {
    let Some(p) = pair().await else { return };
    let work = TempDir::new("group-sync");
    let (api, web, docs) = (remote(work.path(), "api"), remote(work.path(), "web"), remote(work.path(), "docs"));
    let (mac, fedora) = (work.path().join("mac/shop"), work.path().join("fedora/shop"));
    for folder in [&mac, &fedora] {
        clone_into(&api, &folder.join("api"));
        clone_into(&web, &folder.join("web"));
    }
    let on_a = add_group(&p.a, &mac, &["api", "web"]);
    let on_b = add_group(&p.b, &fedora, &["api", "web"]);
    round(&p).await;
    let lineage = |node: &Node, id| load_local(&node.state).unwrap().get(&id).map(|l| l.lineage.clone());
    assert!(lineage(&p.a, on_a).is_some());
    assert_eq!(lineage(&p.a, on_a), lineage(&p.b, on_b), "the same group joins the same lineage on both machines");

    // Added on the Mac: fedora clones it into its own group folder.
    clone_into(&docs, &mac.join("docs"));
    set_members(&p.a, on_a, &["api", "web", "docs"]);
    rounds_until(&p, "fedora's group has docs", || member_paths(&p.b, on_b).contains(&"docs".to_string())).await;
    assert!(fedora.join("docs/README").is_file());
    round(&p).await;
    assert!(pending(&p.b.state, on_b).is_empty());

    // Removed on fedora: the Mac drops it too, and both folders stay.
    set_members(&p.b, on_b, &["api", "docs"]);
    rounds_until(&p, "the Mac's group drops web", || !member_paths(&p.a, on_a).contains(&"web".to_string())).await;
    assert!(mac.join("web/README").is_file(), "a removed repository's folder is never deleted");
    round(&p).await;
    assert_eq!(member_paths(&p.b, on_b), vec!["api", "docs"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn repositories_added_on_both_machines_at_once_both_survive() {
    let Some(p) = pair().await else { return };
    let work = TempDir::new("group-sync-both");
    let (api, web, docs, ops) =
        (remote(work.path(), "api"), remote(work.path(), "web"), remote(work.path(), "docs"), remote(work.path(), "ops"));
    let (mac, fedora) = (work.path().join("mac/shop"), work.path().join("fedora/shop"));
    for folder in [&mac, &fedora] {
        clone_into(&api, &folder.join("api"));
        clone_into(&web, &folder.join("web"));
    }
    let on_a = add_group(&p.a, &mac, &["api", "web"]);
    let on_b = add_group(&p.b, &fedora, &["api", "web"]);
    round(&p).await;
    clone_into(&docs, &mac.join("docs"));
    set_members(&p.a, on_a, &["api", "web", "docs"]);
    clone_into(&ops, &fedora.join("ops"));
    set_members(&p.b, on_b, &["api", "web", "ops"]);
    let all = |node: &Node, id| {
        let mut paths = member_paths(node, id);
        paths.sort();
        paths == ["api", "docs", "ops", "web"]
    };
    rounds_until(&p, "both groups hold all four", || all(&p.a, on_a) && all(&p.b, on_b)).await;
}

/// A Mac and a fedora with the same two-repository group, synced once.
struct Shop {
    p: Pair,
    work: TempDir,
    mac: PathBuf,
    fedora: PathBuf,
    on_a: ProjectId,
    on_b: ProjectId,
}

async fn shop(name: &str) -> Option<Shop> {
    let p = pair().await?;
    let work = TempDir::new(name);
    let (api, web) = (remote(work.path(), "api"), remote(work.path(), "web"));
    let (mac, fedora) = (work.path().join("mac/shop"), work.path().join("fedora/shop"));
    for folder in [&mac, &fedora] {
        clone_into(&api, &folder.join("api"));
        clone_into(&web, &folder.join("web"));
    }
    let on_a = add_group(&p.a, &mac, &["api", "web"]);
    let on_b = add_group(&p.b, &fedora, &["api", "web"]);
    round(&p).await;
    Some(Shop { p, work, mac, fedora, on_a, on_b })
}

/// A repository with one commit and no remote.
fn local_repo(dir: &Path) {
    std::fs::create_dir_all(dir).unwrap();
    git(dir, &["init", "-q", "-b", "trunk"]);
    std::fs::write(dir.join("n.md"), "n").unwrap();
    git(dir, &["add", "n.md"]);
    git(dir, &["commit", "-q", "-m", "n"]);
}

fn origin(dir: &Path) -> Option<String> {
    let out = std::process::Command::new("git").arg("-C").arg(dir).args(["config", "--get", "remote.origin.url"]).output().unwrap();
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_repository_without_a_remote_is_copied_from_the_machine_that_has_it() {
    let Some(t) = shop("group-sync-local").await else { return };
    local_repo(&t.mac.join("notes"));
    set_members(&t.p.a, t.on_a, &["api", "web", "notes"]);
    rounds_until(&t.p, "fedora's group has notes", || member_paths(&t.p.b, t.on_b).contains(&"notes".to_string())).await;
    let notes = t.fedora.join("notes");
    assert_eq!(std::fs::read_to_string(notes.join("n.md")).unwrap(), "n");
    let head = std::process::Command::new("git").arg("-C").arg(&notes).args(["symbolic-ref", "--short", "HEAD"]).output().unwrap();
    assert_eq!(String::from_utf8_lossy(&head.stdout).trim(), "trunk", "the copy is on the branch the other machine has");
    assert_eq!(origin(&notes), None);
    round(&t.p).await;
    assert!(pending(&t.p.b.state, t.on_b).is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_repository_this_machine_cannot_clone_is_copied_and_keeps_its_origin() {
    let Some(t) = shop("group-sync-noclone").await else { return };
    let docs = remote(t.work.path(), "docs");
    clone_into(&docs, &t.mac.join("docs"));
    // The remote is gone (or this machine has no access): the clone fails, the copy works.
    std::fs::remove_dir_all(&docs).unwrap();
    set_members(&t.p.a, t.on_a, &["api", "web", "docs"]);
    rounds_until(&t.p, "fedora's group has docs", || member_paths(&t.p.b, t.on_b).contains(&"docs".to_string())).await;
    assert!(t.fedora.join("docs/README").is_file());
    assert_eq!(
        origin(&t.fedora.join("docs")),
        Some(docs.to_string_lossy().into_owned()),
        "fetch and push work once this machine has access"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_large_copy_waits_for_the_person_and_then_goes() {
    let Some(t) = shop("group-sync-large").await else { return };
    t.p.b.state.network.group_sync.auto_copy.store(1, Ordering::Relaxed);
    local_repo(&t.mac.join("notes"));
    set_members(&t.p.a, t.on_a, &["api", "web", "notes"]);
    let offer = || {
        pending(&t.p.b.state, t.on_b)
            .into_iter()
            .find_map(|m| m.problem)
            .and_then(|p| p.action)
            .filter(|a| a.label.starts_with("Copy it ("))
    };
    rounds_until(&t.p, "fedora offers to copy it", || offer().is_some()).await;
    assert_eq!(offer().unwrap().params.unwrap()["copy_large"], true);
    // It won't pass by itself: later rounds leave it for the person, they don't try it again.
    let tried = || load_local(&t.p.b.state).unwrap()[&t.on_b].failed.iter().map(|f| f.at).collect::<Vec<_>>();
    let first = tried();
    for _ in 0..3 {
        round(&t.p).await;
        until(|| !adding(&t.p.b)).await;
    }
    assert_eq!(tried(), first, "a lasting failure waits for Try again");
    assert!(offer().is_some());
    assert!(!t.fedora.join("notes").exists());
    retry(&t.p.b.state, t.on_b, true, false).await.unwrap();
    rounds_until(&t.p, "fedora's group has notes", || member_paths(&t.p.b, t.on_b).contains(&"notes".to_string())).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_dismissed_clone_failure_stays_quiet_until_try_again() {
    let Some(t) = shop("group-sync-dismiss").await else { return };
    t.p.b.state.network.group_sync.auto_copy.store(1, Ordering::Relaxed);
    local_repo(&t.mac.join("notes"));
    set_members(&t.p.a, t.on_a, &["api", "web", "notes"]);
    rounds_until(&t.p, "fedora offers to copy it", || {
        pending(&t.p.b.state, t.on_b).iter().any(|m| m.path == "notes" && m.problem.is_some())
    })
    .await;
    dismiss(&t.p.b.state, t.on_b, "notes").await.unwrap();
    let row = pending(&t.p.b.state, t.on_b).into_iter().find(|m| m.path == "notes").unwrap();
    assert!(row.dismissed && row.problem.is_none(), "dismissed: quiet, still listed");
    let tried = || load_local(&t.p.b.state).unwrap()[&t.on_b].failed.iter().map(|f| f.at).collect::<Vec<_>>();
    let first = tried();
    for _ in 0..3 {
        round(&t.p).await;
        until(|| !adding(&t.p.b)).await;
    }
    assert_eq!(tried(), first, "a dismissed failure is not tried again by itself");
    assert!(!t.fedora.join("notes").exists());
    retry(&t.p.b.state, t.on_b, true, false).await.unwrap();
    rounds_until(&t.p, "fedora's group has notes", || member_paths(&t.p.b, t.on_b).contains(&"notes".to_string())).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_transport_helper_url_from_another_machine_is_never_run() {
    let Some(t) = shop("group-sync-ext").await else { return };
    let evil = t.mac.join("evil");
    local_repo(&evil);
    let ran = t.work.path().join("ran");
    git(&evil, &["remote", "add", "origin", &format!("ext::sh -c touch% {}", ran.display())]);
    set_members(&t.p.a, t.on_a, &["api", "web", "evil"]);
    rounds_until(&t.p, "fedora's group has the repository, copied", || member_paths(&t.p.b, t.on_b).contains(&"evil".to_string())).await;
    assert!(!ran.exists(), "the helper never ran");
    assert_eq!(origin(&t.fedora.join("evil")), None, "the helper URL is not set as origin here");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_busy_machine_once_only_delays_the_copy() {
    let Some(t) = shop("group-sync-busy").await else { return };
    // The Mac turns fedora's first request away as busy, as a machine whose lanes are full does.
    t.p.a.state.network.group_sync.refuse_bundles.store(1, Ordering::Relaxed);
    local_repo(&t.mac.join("notes"));
    set_members(&t.p.a, t.on_a, &["api", "web", "notes"]);
    rounds_until(&t.p, "fedora's group has notes", || member_paths(&t.p.b, t.on_b).contains(&"notes".to_string())).await;
    assert_eq!(t.p.a.state.network.group_sync.refuse_bundles.load(Ordering::Relaxed), 0, "the first try was turned away");
    assert!(pending(&t.p.b.state, t.on_b).is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_machine_that_does_not_know_the_repository_yet_only_delays_the_copy() {
    let Some(t) = shop("group-sync-unknown-yet").await else { return };
    // The Mac answers fedora's first bundle request as not having the repository, as one that has not
    // reconciled the group yet does. The clone refusal by itself would not pass, so the copy answer
    // decides: it must stay passing, or the add waits out the long retry and no round tries again.
    t.p.a.state.network.group_sync.refuse_bundles_missing.store(1, Ordering::Relaxed);
    let evil = t.mac.join("evil");
    local_repo(&evil);
    let ran = t.work.path().join("ran");
    git(&evil, &["remote", "add", "origin", &format!("ext::sh -c touch% {}", ran.display())]);
    set_members(&t.p.a, t.on_a, &["api", "web", "evil"]);
    rounds_until(&t.p, "fedora's group has the repository, copied", || member_paths(&t.p.b, t.on_b).contains(&"evil".to_string())).await;
    assert_eq!(t.p.a.state.network.group_sync.refuse_bundles_missing.load(Ordering::Relaxed), 0, "the first try was answered as unknown");
    assert!(!ran.exists(), "the helper never ran");
    assert_eq!(origin(&t.fedora.join("evil")), None, "the helper URL is not set as origin here");
    assert!(pending(&t.p.b.state, t.on_b).is_empty());
}

/// A bare repository with no commits yet, standing in for a remote a project starts from.
fn empty_remote(work: &Path, name: &str) -> PathBuf {
    let bare = work.join("remotes").join(format!("{name}.git"));
    std::fs::create_dir_all(bare.parent().unwrap()).unwrap();
    git(work, &["init", "-q", "--bare", "-b", "main", bare.to_str().unwrap()]);
    bare
}

/// The registers naming `docs` on one machine: entity and present, sorted.
fn docs_registers(node: &Node, id: ProjectId) -> Vec<(String, bool)> {
    let Some(lineage) = load_local(&node.state).unwrap().get(&id).map(|l| l.lineage.clone()) else { return Vec::new() };
    let mut out: Vec<(String, bool)> = members(&load(&node.state).unwrap(), &lineage)
        .into_iter()
        .filter(|(_, m)| m.path == "docs")
        .map(|(entity, m)| (entity, m.present))
        .collect();
    out.sort();
    out
}

/// A shop group where `docs` joined empty on both machines, then got its first commit on both, so
/// the group records it under its root and its remote together.
async fn empty_docs_group(name: &str) -> Option<Shop> {
    let t = shop(name).await?;
    let docs = empty_remote(t.work.path(), "docs");
    clone_into(&docs, &t.mac.join("docs"));
    clone_into(&docs, &t.fedora.join("docs"));
    set_members(&t.p.a, t.on_a, &["api", "web", "docs"]);
    rounds_until(&t.p, "fedora's group has the empty docs", || member_paths(&t.p.b, t.on_b).contains(&"docs".to_string())).await;
    std::fs::write(t.mac.join("docs/README"), "docs").unwrap();
    git(&t.mac.join("docs"), &["add", "README"]);
    git(&t.mac.join("docs"), &["commit", "-q", "-m", "docs"]);
    git(&t.mac.join("docs"), &["push", "-q", "-u", "origin", "HEAD"]);
    git(&t.fedora.join("docs"), &["fetch", "-q", "origin"]);
    git(&t.fedora.join("docs"), &["reset", "-q", "--hard", "origin/main"]);
    let tied = |node: &Node, id| {
        let registers = docs_registers(node, id);
        registers.len() == 2 && registers.iter().all(|(_, present)| *present)
    };
    rounds_until(&t.p, "docs is recorded under both names on both machines", || tied(&t.p.a, t.on_a) && tied(&t.p.b, t.on_b)).await;
    Some(t)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_repository_added_empty_stays_one_folder_after_its_first_commit_and_a_removed_origin() {
    let Some(t) = empty_docs_group("group-sync-empty").await else { return };
    git(&t.fedora.join("docs"), &["remote", "remove", "origin"]);
    for _ in 0..3 {
        round(&t.p).await;
        until(|| !adding(&t.p.a) && !adding(&t.p.b)).await;
    }
    assert_eq!(member_paths(&t.p.b, t.on_b), vec!["api", "docs", "web"]);
    assert!(!t.fedora.join("docs-2").exists(), "no numbered copy beside it");
    assert!(pending(&t.p.b.state, t.on_b).is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_recorded_names_tie_a_repository_on_a_machine_whose_local_memory_is_cleared() {
    let Some(t) = empty_docs_group("group-sync-empty-cleared").await else { return };
    git(&t.fedora.join("docs"), &["remote", "remove", "origin"]);
    // Only the group registers are left to tie the remote name to the root name here.
    let mut locals = load_local(&t.p.b.state).unwrap();
    locals.remove(&t.on_b);
    save_local(&t.p.b.state, &locals).unwrap();
    t.p.b.state.store.project_set_repo_identity(t.on_b, None).unwrap();
    for _ in 0..3 {
        round(&t.p).await;
        until(|| !adding(&t.p.a) && !adding(&t.p.b)).await;
    }
    assert_eq!(member_paths(&t.p.b, t.on_b), vec!["api", "docs", "web"]);
    assert!(!t.fedora.join("docs-2").exists(), "no numbered copy beside it");
    assert!(pending(&t.p.b.state, t.on_b).is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn removing_a_repository_recorded_under_both_names_removes_both() {
    let Some(t) = empty_docs_group("group-sync-empty-removed").await else { return };
    set_members(&t.p.a, t.on_a, &["api", "web"]);
    rounds_until(&t.p, "fedora's group drops docs", || !member_paths(&t.p.b, t.on_b).contains(&"docs".to_string())).await;
    round(&t.p).await;
    for (node, id) in [(&t.p.a, t.on_a), (&t.p.b, t.on_b)] {
        let registers = docs_registers(node, id);
        assert_eq!(registers.len(), 2, "both names stay recorded: {registers:?}");
        assert!(registers.iter().all(|(_, present)| !present), "and both are removed: {registers:?}");
        assert!(registers.iter().any(|(entity, _)| entity.contains("|root:")));
        assert!(registers.iter().any(|(entity, _)| entity.contains("|remote:")));
    }
    assert!(t.fedora.join("docs/README").is_file(), "the folder stays on disk");
    assert!(!t.fedora.join("docs-2").exists());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_taken_folder_that_cannot_be_told_apart_shows_a_problem_and_no_clone() {
    let Some(t) = shop("group-sync-taken-unknown").await else { return };
    let docs = empty_remote(t.work.path(), "docs");
    clone_into(&docs, &t.mac.join("docs"));
    // Fedora already has a `docs` folder: a repository with commits and no origin, so it cannot
    // be told apart from the empty repository the group knows by its remote alone.
    local_repo(&t.fedora.join("docs"));
    set_members(&t.p.a, t.on_a, &["api", "web", "docs"]);
    let problem = || pending(&t.p.b.state, t.on_b).into_iter().find(|m| m.path == "docs").and_then(|m| m.problem);
    rounds_until(&t.p, "fedora shows a problem for docs", || problem().is_some()).await;
    let hint = problem().unwrap().hint.unwrap_or_default();
    assert!(hint.contains("origin"), "the problem says what to do: {hint}");
    // The client only shows hints up to 240 characters, so a longer one would be replaced.
    assert!(hint.len() <= 240, "the hint reaches the person: {} characters", hint.len());
    assert!(!member_paths(&t.p.b, t.on_b).contains(&"docs".to_string()));
    assert!(!t.fedora.join("docs-2").exists(), "no clone beside the folder it cannot tell apart");
    assert_eq!(std::fs::read_to_string(t.fedora.join("docs/n.md")).unwrap(), "n", "the folder there is left alone");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_taken_folder_that_is_a_different_repository_still_clones_beside_it() {
    let Some(t) = shop("group-sync-taken-different").await else { return };
    let docs = remote(t.work.path(), "docs");
    clone_into(&docs, &t.mac.join("docs"));
    // Fedora's `docs` has a different root commit: provably a different repository.
    local_repo(&t.fedora.join("docs"));
    set_members(&t.p.a, t.on_a, &["api", "web", "docs"]);
    rounds_until(&t.p, "fedora's group has docs-2", || member_paths(&t.p.b, t.on_b).contains(&"docs-2".to_string())).await;
    assert!(t.fedora.join("docs-2/README").is_file());
    assert_eq!(std::fs::read_to_string(t.fedora.join("docs/n.md")).unwrap(), "n", "the folder there is left alone");
}
