// End-to-end boundaries: real HTTP, WebSocket authentication, replay and revocation.
use axum::{Router, routing::get};
use futures::{SinkExt, StreamExt};
use koko_client::{Client, Endpoint};
use koko_protocol::{methods::*, *};
use serde_json::{Value, json};
use std::{path::PathBuf, time::Duration};
use tokio_tungstenite::{connect_async, tungstenite::Message};
use uuid::Uuid;

/// Where tests that need a folder the previews may grant create it: the build's `target` folder, not the system temp
/// folder (macOS's `/private/var` is a system folder that previews refuse to grant). A Windows temp folder is
/// an ordinary user folder, and a checkout inside a hidden folder such as `~/.koko/worktrees` is never grantable.
fn scratch_base() -> PathBuf {
    if cfg!(windows) { std::env::temp_dir() } else { PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../target") }
}

pub(crate) struct Host {
    pub(crate) state: crate::state::AppState,
    pub(crate) url: String,
    pub(crate) root: PathBuf,
    /// The server side runs on the stack the daemon's own runtime gives its threads: an
    /// unoptimized build's RPC frames do not fit the 2 MiB of a test thread, and a test must not
    /// depend on how close to the edge the dispatch happens to be.
    server: Option<tokio::runtime::Runtime>,
}
impl Host {
    pub(crate) async fn start() -> Self {
        let root = std::env::temp_dir().join(format!("koko-remote-test-{}", Uuid::now_v7()));
        let paths = crate::config::Paths::resolve(Some(root.clone())).unwrap();
        let state = crate::state::AppState::initialize(&paths).unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new().merge(crate::http::routes()).route("/ws", get(crate::ws::upgrade)).with_state(state.clone());
        let server = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .thread_stack_size(crate::RUNTIME_THREAD_STACK)
            .build()
            .unwrap();
        server.spawn(async move {
            let listener = tokio::net::TcpListener::from_std(listener).unwrap();
            axum::serve(listener, app).await.unwrap()
        });
        Self { state, url, root, server: Some(server) }
    }
    pub(crate) async fn client(&self) -> Client {
        let client = Client::connect(&Endpoint {
            url: format!("{}/ws", self.url.replace("http:", "ws:")),
            token: self.state.bootstrap_token.clone(),
        })
        .await
        .unwrap();
        // The WebSocket upgrade can finish before run() installs its notification receivers.
        // A round trip makes this client ready before another client changes shared state.
        client.call::<DaemonInfoMethod>(Empty {}).await.unwrap();
        client
    }
    pub(crate) fn thread(&self) -> Thread {
        let project = self.state.orchestrator.add_project(self.root.to_string_lossy().into_owned(), Some("Fixture".into()), None).unwrap();
        let now = chrono::Utc::now();
        let thread = Thread {
            roots: Vec::new(),
            id: Uuid::now_v7(),
            project_id: project.id,
            title: "Test".into(),
            provider: ProviderInstance::default_for(ProviderKind::ClaudeCode),
            model: None,
            effort: None,
            permission_mode: PermissionMode::Supervised,
            status: ThreadStatus::Idle,
            worktree: None,
            cwd: project.path,
            provider_session_id: None,
            pinned: false,
            created_at: now,
            updated_at: now,
            last_seq: 0,
            parent_thread_id: None,
            coordinator_project_id: None,
            origin: None,
            inbound: None,
            moved: None,
            older_at: None,
            keep_out_of_older: false,
            snoozed_until: None,
            snoozed_indefinitely: false,
            snooze_woke_at: None,
            last_turn_attention: None,
            recap: None,
            problem: None,
            archived_with: None,
            diff_layout: None,
            interaction_mode: Default::default(),
            branch: None,
            tags: Vec::new(),
            latest_reply_preview: None,
            next_turn_target: None,
            quoted_from: None,
            comparison_group_id: None,
            read_only: false,
            subagent: None,
            delegation: None,
            members: Vec::new(),
            forked_from: None,
        };
        self.state.store.thread_upsert(&thread).unwrap();
        thread
    }
}
impl Drop for Host {
    fn drop(&mut self) {
        if let Some(server) = self.server.take() {
            server.shutdown_background();
        }
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

#[tokio::test]
async fn a_device_token_that_starts_like_a_machine_grant_still_connects() {
    let host = Host::start().await;
    // One device token in 4096 begins `kyb_m_`, the machine-grant prefix.
    let token = format!("kyb_m_{}", "q".repeat(37));
    host.state.store.token_insert(Uuid::now_v7(), &crate::auth::hash(&token), "lookalike", &Scope::ALL).unwrap();
    let endpoint = Endpoint { url: format!("{}/ws", host.url.replace("http:", "ws:")), token };
    let client = Client::connect(&endpoint).await.unwrap();
    client.call::<ThreadsList>(ThreadsListParams::default()).await.unwrap();
}

#[tokio::test]
async fn a_device_named_bootstrap_cannot_pair_or_act_as_the_local_app() {
    let host = Host::start().await;
    let http = reqwest::Client::new();
    // Pairing refuses the bootstrap token's name in any case, and leaves the code for a retry.
    let (code, _) = host.state.pairing.create(None).unwrap();
    for name in ["bootstrap", " BootStrap "] {
        let response = http
            .post(format!("{}/pair", host.url))
            .json(&PairRequest { code: code.clone(), device_name: Some(name.into()) })
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::BAD_REQUEST, "{name}");
    }
    assert!(host.state.pairing.create(Some("Bootstrap".into())).is_err());
    let paired: PairResponse = http
        .post(format!("{}/pair", host.url))
        .json(&PairRequest { code, device_name: Some("Phone".into()) })
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(!paired.token.is_empty());

    // A token that is labelled "bootstrap" (paired before names were checked) with every scope is
    // still not the local app: the check is by the bootstrap token's id.
    let token = crate::auth::generate();
    host.state.store.token_insert(Uuid::now_v7(), &crate::auth::hash(&token), "bootstrap", &Scope::ALL).unwrap();
    let impostor = Client::connect(&Endpoint { url: format!("{}/ws", host.url.replace("http:", "ws:")), token }).await.unwrap();
    let attach = AppUpdaterAttachParams { version: "0.0.1".into(), can_install: true, reason: None };
    let refused = impostor.call::<AppUpdaterAttach>(attach.clone()).await.unwrap_err().to_string();
    assert!(refused.contains("Only the Koko app on this machine"), "{refused}");
    let report =
        AppUpdaterReportParams { download_percent: None, phase: AppUpdatePhase::Restarting, version: Some("0.0.1".into()), message: None };
    let refused = impostor.call::<AppUpdaterReport>(report).await.unwrap_err().to_string();
    assert!(refused.contains("Only the Koko app on this machine"), "{refused}");
    let refused = impostor.call::<DaemonShutdown>(Empty {}).await.unwrap_err().to_string();
    assert!(refused.contains("bootstrap client"), "{refused}");
    assert!(!host.state.shutdown.is_cancelled());

    // The real bootstrap token may attach.
    host.client().await.call::<AppUpdaterAttach>(attach).await.unwrap();
}

#[tokio::test]
async fn skill_picker_explicit_account_overrides_project_and_provider_defaults() {
    let host = Host::start().await;
    let thread = host.thread();
    let shared = host.root.join("home/.claude");
    std::fs::create_dir_all(shared.join("skills/review")).unwrap();
    std::fs::write(shared.join("skills/review/SKILL.md"), "---\nname: review\ndescription: Review fixture\n---\nReview").unwrap();
    let account = host.root.join("second");
    let mut settings = host.state.settings.get();
    let provider = settings.providers.entry(ProviderKind::ClaudeCode).or_default();
    provider.env.insert("HOME".into(), host.root.join("home").to_string_lossy().into_owned());
    provider.env.insert("CLAUDE_CONFIG_DIR".into(), shared.to_string_lossy().into_owned());
    provider.binary = Some(host.root.join("no-agent-binary").to_string_lossy().into_owned());
    provider.accounts.insert(
        "second".into(),
        ProviderAccount { name: "Second".into(), directory: account.to_string_lossy().into_owned(), ..Default::default() },
    );
    provider.default_account = Some("second".into());
    provider.project_accounts.insert(thread.cwd.clone(), "second".into());
    host.state.settings.set(settings).unwrap();
    let client = host.client().await;
    // An unavailable named folder must not silently discover the CLI account's
    // skills. This distinguishes explicit CLI selection from following defaults.
    for instance in [Some("default"), Some("second"), None] {
        let result = client
            .call::<SkillsList>(SkillsListParams {
                project_id: thread.project_id,
                provider: ProviderKind::ClaudeCode,
                instance: instance.map(str::to_string),
                include_other_agents: false,
                skills_only: false,
            })
            .await
            .unwrap();
        assert_eq!(result.skills.iter().any(|skill| skill.name == "review"), instance == Some("default"), "{instance:?}");
    }
    // Once available, all accounts discover the same canonical shared asset.
    std::fs::create_dir_all(&account).unwrap();
    for instance in [Some("default"), Some("second"), None] {
        let result = client
            .call::<SkillsList>(SkillsListParams {
                project_id: thread.project_id,
                provider: ProviderKind::ClaudeCode,
                instance: instance.map(str::to_string),
                include_other_agents: false,
                skills_only: false,
            })
            .await
            .unwrap();
        let skill = result.skills.iter().find(|skill| skill.name == "review").unwrap();
        assert!(PathBuf::from(&skill.path).starts_with(shared.canonicalize().unwrap()));
    }
    assert!(
        client
            .call::<SkillsList>(SkillsListParams {
                project_id: thread.project_id,
                provider: ProviderKind::ClaudeCode,
                instance: Some("missing".into()),
                include_other_agents: false,
                skills_only: false,
            })
            .await
            .is_err()
    );
}

#[tokio::test]
async fn skills_list_adds_other_agents_homes_only_when_asked() {
    let host = Host::start().await;
    let thread = host.thread();
    let home = host.root.join("home");
    for (folder, name) in [(".claude/skills", "from-claude"), (".agents/skills", "shared")] {
        let skill = home.join(folder).join(name);
        std::fs::create_dir_all(&skill).unwrap();
        std::fs::write(skill.join("SKILL.md"), format!("---\nname: {name}\ndescription: Fixture\n---\nBody")).unwrap();
    }
    host.state.skill_homes.set(Default::default(), home.clone());
    let mut settings = host.state.settings.get();
    let provider = settings.providers.entry(ProviderKind::Pi).or_default();
    provider.env.insert("HOME".into(), home.to_string_lossy().into_owned());
    provider.binary = Some(host.root.join("no-agent-binary").to_string_lossy().into_owned());
    host.state.settings.set(settings).unwrap();
    let client = host.client().await;
    let list = |include_other_agents| {
        let client = &client;
        async move {
            client
                .call::<SkillsList>(SkillsListParams {
                    project_id: thread.project_id,
                    provider: ProviderKind::Pi,
                    instance: None,
                    include_other_agents,
                    skills_only: true,
                })
                .await
                .unwrap()
                .skills
        }
    };
    // Today's call: only what pi loads itself, which is neither folder.
    assert!(list(false).await.iter().all(|skill| skill.home.is_none() && skill.name != "from-claude"));
    // Opt in: the other agents' folders, each skill tagged with its home.
    let all = list(true).await;
    let tagged: Vec<_> = all.iter().filter(|skill| skill.home.is_some()).map(|skill| (skill.name.as_str(), skill.home.unwrap())).collect();
    assert_eq!(tagged, [("from-claude", koko_protocol::SkillHome::Claude), ("shared", koko_protocol::SkillHome::Agents)]);
    // A new free chat on a machine that has never had one: its project is made on first use, and the same skills list.
    let free = client
        .call::<SkillsList>(SkillsListParams {
            project_id: FREE_CHAT_PROJECT_ID,
            provider: ProviderKind::Pi,
            instance: None,
            include_other_agents: true,
            skills_only: false,
        })
        .await
        .unwrap();
    assert!(free.skills.iter().any(|skill| skill.name == "from-claude"));
}

#[tokio::test]
async fn skills_read_opens_only_listed_skills_and_their_own_files() {
    let host = Host::start().await;
    let thread = host.thread();
    let home = host.root.join("home");
    let skill = home.join(".agents/skills/review");
    std::fs::create_dir_all(skill.join("references")).unwrap();
    std::fs::write(skill.join("SKILL.md"), "---\nname: review\ndescription: Reviews a change\n---\n# Review\nBody").unwrap();
    std::fs::write(skill.join("references/checklist.md"), "- tests pass").unwrap();
    std::fs::write(home.join("private.txt"), "not a skill").unwrap();
    host.state.skill_homes.set(Default::default(), home.clone());
    let mut settings = host.state.settings.get();
    let provider = settings.providers.entry(ProviderKind::Pi).or_default();
    provider.env.insert("HOME".into(), home.to_string_lossy().into_owned());
    provider.binary = Some(host.root.join("no-agent-binary").to_string_lossy().into_owned());
    host.state.settings.set(settings).unwrap();
    let client = host.client().await;
    let read = |path: PathBuf, file: Option<&str>, project: bool| {
        let client = &client;
        let file = file.map(str::to_string);
        async move {
            client
                .call::<SkillsRead>(SkillsReadParams {
                    path: path.to_string_lossy().into_owned(),
                    file,
                    project_id: project.then_some(thread.project_id),
                    provider: project.then_some(ProviderKind::Pi),
                    instance: None,
                    max_bytes: 64 * 1024,
                })
                .await
        }
    };
    // From a thread's project (the agent's own skills and other agents' folders) and from Settings (user folders).
    for project in [true, false] {
        let page = read(skill.join("SKILL.md"), None, project).await.unwrap();
        assert_eq!((page.skill.name.as_str(), page.file.as_str()), ("review", "SKILL.md"));
        assert!(page.read.content.contains("# Review"));
        assert_eq!(page.files.iter().map(|file| file.path.as_str()).collect::<Vec<_>>(), ["SKILL.md", "references/checklist.md"]);
        let reference = read(skill.clone(), Some("references/checklist.md"), project).await.unwrap();
        assert_eq!(reference.read.content, "- tests pass");
    }
    // Nothing that is not a listed skill, and nothing outside the skill's folder.
    assert!(read(home.join("private.txt"), None, true).await.is_err());
    assert!(read(skill.join("references/checklist.md"), None, false).await.is_err());
    assert!(read(skill.join("SKILL.md"), Some("../../../private.txt"), true).await.is_err());
}

// Successful cleanup requires the lsof or /proc process-ownership backend.
#[cfg(unix)]
#[tokio::test]
async fn ordinary_worktree_cleanup_rpc_retains_thread_and_source_association() {
    let host = Host::start().await;
    let repo = host.root.join("repository");
    std::fs::create_dir(&repo).unwrap();
    for args in [vec!["init", "-q", "-b", "main"], vec!["commit", "--allow-empty", "-qm", "initial"]] {
        let output = std::process::Command::new("git")
            .arg("-C")
            .arg(&repo)
            .args(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test"])
            .args(args)
            .output()
            .unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    }
    let project = host.state.orchestrator.add_project(repo.to_string_lossy().into_owned(), Some("Worktree fixture".into()), None).unwrap();
    let client = host.client().await;
    let thread = client
        .call::<ThreadsCreate>(ThreadsCreateParams {
            roots: None,
            pin_account: false,
            project_id: Some(project.id),
            provider: ProviderInstance::default_for(ProviderKind::Codex),
            model: None,
            effort: None,
            permission_mode: None,
            use_worktree: Some(true),
            base_branch: None,
            title: Some("Cleanup fixture".into()),
            message: None,
            thread_id: None,
            message_id: None,
            members: None,
            base_branches: None,
            quoted_from: None,
            comparison_group_id: None,
            fresh_base: false,
            interaction_mode: None,
        })
        .await
        .unwrap();
    let inspected = client.call::<WorktreeInspect>(WorktreeInspectParams { thread_id: thread.id }).await.unwrap();
    assert!(inspected.eligible);
    let removed =
        client.call::<WorktreeRemove>(WorktreeRemoveParams { thread_id: thread.id, force: false, delete_branch: false }).await.unwrap();
    assert!(!removed.exists);
    let retained = host.state.store.thread_get(thread.id).unwrap().unwrap();
    assert_eq!(retained.cwd, thread.cwd);
    assert_eq!(retained.worktree.as_ref().unwrap().branch, thread.worktree.as_ref().unwrap().branch);
    let events = host.state.store.events_for_thread(thread.id).unwrap();
    assert!(events.iter().any(|event| matches!(&event.payload, EventPayload::WorktreeCleaned { branch, recovery_commit } if branch == &inspected.branch && !recovery_commit.is_empty())));
    let source = koko_git::Repo::new(&repo);
    assert!(source.rev_parse(&inspected.branch).await.is_ok(), "the branch is kept by default");
}

#[tokio::test]
async fn storage_free_up_removes_only_safe_worktrees_and_reports_the_rest() {
    let host = Host::start().await;
    let repo = host.root.join("storage-repository");
    std::fs::create_dir(&repo).unwrap();
    std::fs::write(repo.join(".gitignore"), "node_modules/\n.env\n").unwrap();
    for args in [vec!["init", "-q", "-b", "main"], vec!["add", ".gitignore"], vec!["commit", "-qm", "initial"]] {
        let output = std::process::Command::new("git")
            .arg("-C")
            .arg(&repo)
            .args(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test"])
            .args(args)
            .output()
            .unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    }
    let project = host.state.orchestrator.add_project(repo.to_string_lossy().into_owned(), Some("Storage fixture".into()), None).unwrap();
    let client = host.client().await;
    let mut threads = Vec::new();
    for title in ["build output only", "local settings", "uncommitted", "brand new"] {
        let thread = client
            .call::<ThreadsCreate>(ThreadsCreateParams {
                roots: None,
                pin_account: false,
                project_id: Some(project.id),
                provider: ProviderInstance::default_for(ProviderKind::Codex),
                model: None,
                effort: None,
                permission_mode: None,
                use_worktree: Some(true),
                base_branch: None,
                title: Some(title.into()),
                message: None,
                thread_id: None,
                message_id: None,
                members: None,
                base_branches: None,
                quoted_from: None,
                comparison_group_id: None,
                fresh_base: false,
                interaction_mode: None,
            })
            .await
            .unwrap();
        threads.push(thread);
    }
    let path = |i: usize| threads[i].worktree.as_ref().unwrap().path.clone();
    std::fs::create_dir_all(std::path::Path::new(&path(0)).join("node_modules/pkg")).unwrap();
    std::fs::write(std::path::Path::new(&path(0)).join("node_modules/pkg/index.js"), "x").unwrap();
    std::fs::write(std::path::Path::new(&path(1)).join(".env"), "TOKEN=1").unwrap();
    std::fs::write(std::path::Path::new(&path(2)).join("notes.txt"), "draft").unwrap();
    for thread in &threads[..3] {
        host.state.orchestrator.archive_thread(thread.id).await.unwrap();
    }

    let listed = client.call::<StorageWorktrees>(StorageWorktreesParams { project_id: Some(project.id) }).await.unwrap();
    let health = |p: &str| listed.worktrees.iter().find(|row| row.path == p).map(|row| row.health);
    assert_eq!(listed.worktrees.len(), 4);
    assert_eq!(health(&path(0)), Some(WorktreeHealth::Safe));
    assert_eq!(health(&path(1)), Some(WorktreeHealth::IgnoredFiles));
    assert_eq!(health(&path(2)), Some(WorktreeHealth::Dirty));
    assert_eq!(health(&path(3)), Some(WorktreeHealth::New));

    // Free up re-checks each path: the first turns unsafe after the list, and a path outside the list is refused.
    std::fs::write(std::path::Path::new(&path(0)).join("late.txt"), "changed after the list").unwrap();
    let outside = host.root.join("not-a-worktree").to_string_lossy().into_owned();
    let freed = client
        .call::<StorageWorktreesFree>(StorageWorktreesFreeParams {
            paths: vec![path(0), path(1), outside.clone()],
            project_id: Some(project.id),
        })
        .await
        .unwrap();
    assert!(freed.removed.is_empty());
    assert_eq!(
        freed.kept.iter().map(|kept| (kept.path.clone(), kept.health)).collect::<Vec<_>>(),
        vec![(path(0), WorktreeHealth::Dirty), (path(1), WorktreeHealth::IgnoredFiles), (outside, WorktreeHealth::Blocked),]
    );
    std::fs::remove_file(std::path::Path::new(&path(0)).join("late.txt")).unwrap();
    let freed = client
        .call::<StorageWorktreesFree>(StorageWorktreesFreeParams { paths: vec![path(0)], project_id: Some(project.id) })
        .await
        .unwrap();
    assert_eq!(freed.removed.iter().map(|row| row.path.clone()).collect::<Vec<_>>(), vec![path(0)]);
    assert!(!std::path::Path::new(&path(0)).exists());
    for i in 1..4 {
        assert!(std::path::Path::new(&path(i)).exists(), "worktree {i} stays");
    }
    let source = koko_git::Repo::new(&repo);
    assert!(source.rev_parse(&threads[0].worktree.as_ref().unwrap().branch).await.is_ok(), "the branch is kept");
    assert!(host.state.store.thread_get(threads[0].id).unwrap().is_some(), "the conversation is kept");
}

fn storage_git_repo(dir: &std::path::Path) {
    std::fs::create_dir_all(dir).unwrap();
    std::fs::write(dir.join(".gitignore"), "node_modules/\n.env\n").unwrap();
    std::fs::write(dir.join("file.txt"), "one\n").unwrap();
    for args in [vec!["init", "-q", "-b", "main"], vec!["add", "."], vec!["commit", "-qm", "initial"]] {
        let output = std::process::Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test"])
            .args(args)
            .output()
            .unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    }
}

async fn storage_thread(client: &Client, project_id: ProjectId, title: &str, members: Option<Vec<String>>) -> Thread {
    client
        .call::<ThreadsCreate>(ThreadsCreateParams {
            roots: None,
            pin_account: false,
            project_id: Some(project_id),
            provider: ProviderInstance::default_for(ProviderKind::Codex),
            model: None,
            effort: None,
            permission_mode: None,
            use_worktree: Some(true),
            base_branch: None,
            title: Some(title.into()),
            message: None,
            thread_id: None,
            message_id: None,
            members,
            base_branches: None,
            quoted_from: None,
            comparison_group_id: None,
            fresh_base: false,
            interaction_mode: None,
        })
        .await
        .unwrap()
}

#[tokio::test]
async fn storage_free_up_keeps_an_additional_folder_worktree_with_ignored_files() {
    let host = Host::start().await;
    let repo = host.root.join("storage-main-repository");
    let extra = host.root.join("storage-extra-repository");
    storage_git_repo(&repo);
    storage_git_repo(&extra);
    let project = host.state.orchestrator.add_project(repo.to_string_lossy().into_owned(), Some("Storage roots".into()), None).unwrap();
    let client = host.client().await;
    let thread = storage_thread(&client, project.id, "additional folder", None).await;
    let main_path = thread.worktree.as_ref().unwrap().path.clone();
    // The additional folder's worktree, beside the main one as Koko makes it.
    let root_id = Uuid::now_v7();
    let main_dir = std::path::Path::new(&main_path);
    let folder_dir =
        main_dir.with_file_name(format!("{}.folders", main_dir.file_name().unwrap().to_string_lossy())).join(root_id.to_string());
    std::fs::create_dir_all(folder_dir.parent().unwrap()).unwrap();
    let branch = format!("koko/{}", thread.id);
    let output = std::process::Command::new("git")
        .arg("-C")
        .arg(&extra)
        .args(["worktree", "add", "-q", "-b", &branch])
        .arg(&folder_dir)
        .output()
        .unwrap();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    host.state.orchestrator.archive_thread(thread.id).await.unwrap();
    let mut stored = host.state.store.thread_get(thread.id).unwrap().unwrap();
    stored.roots = vec![ThreadRoot {
        root_id,
        alias: "extra".into(),
        source_path: extra.to_string_lossy().into_owned(),
        effective_path: folder_dir.to_string_lossy().into_owned(),
        access: RootAccess::ReadWrite,
        is_git: true,
        worktree: Some(WorktreeInfo { path: folder_dir.to_string_lossy().into_owned(), branch }),
        base_branch: Some("main".into()),
    }];
    host.state.store.thread_upsert(&stored).unwrap();

    // A local settings file in the additional folder keeps the whole row.
    std::fs::write(folder_dir.join(".env"), "local").unwrap();
    let listed = client.call::<StorageWorktrees>(StorageWorktreesParams { project_id: Some(project.id) }).await.unwrap();
    assert_eq!(listed.worktrees.len(), 1);
    assert_eq!(listed.worktrees[0].health, WorktreeHealth::IgnoredFiles, "{:?}", listed.worktrees[0].reasons);
    let freed = client
        .call::<StorageWorktreesFree>(StorageWorktreesFreeParams { paths: vec![main_path.clone()], project_id: Some(project.id) })
        .await
        .unwrap();
    assert!(freed.removed.is_empty());
    assert_eq!(freed.kept[0].health, WorktreeHealth::IgnoredFiles);
    assert!(folder_dir.join(".env").exists(), "the ignored file stays");
    assert!(main_dir.exists());

    // Build output there is cleaned, then both worktrees go.
    std::fs::remove_file(folder_dir.join(".env")).unwrap();
    std::fs::create_dir_all(folder_dir.join("node_modules/pkg")).unwrap();
    std::fs::write(folder_dir.join("node_modules/pkg/index.js"), "x").unwrap();
    let listed = client.call::<StorageWorktrees>(StorageWorktreesParams { project_id: Some(project.id) }).await.unwrap();
    assert_eq!(listed.worktrees[0].health, WorktreeHealth::Safe, "{:?}", listed.worktrees[0].reasons);
    let freed = client
        .call::<StorageWorktreesFree>(StorageWorktreesFreeParams { paths: vec![main_path.clone()], project_id: Some(project.id) })
        .await
        .unwrap();
    assert_eq!(freed.removed.len(), 1, "{:?}", freed.kept);
    assert!(!main_dir.exists() && !folder_dir.exists(), "both worktrees are removed");
}

#[tokio::test]
async fn storage_free_up_checks_group_member_ignored_files() {
    let host = Host::start().await;
    let folder = host.root.join("storage-group");
    storage_git_repo(&folder.join("api"));
    storage_git_repo(&folder.join("web"));
    let now = chrono::Utc::now();
    let project = Project {
        repo: None,
        repos: Vec::new(),
        id: Uuid::now_v7(),
        name: "storage group".into(),
        path: folder.to_string_lossy().into_owned(),
        is_git: false,
        worktrees_default: None,
        task_prefix: None,
        brief_in_all_threads: false,
        coordinator: None,
        space_id: None,
        created_at: now,
        updated_at: now,
        kind: ProjectKind::Group,
        members: ["api", "web"]
            .iter()
            .map(|path| ProjectMember { path: (*path).into(), name: String::new(), status: MemberStatus::Ok })
            .collect(),
        worktree_copy: Vec::new(),
        roots: Vec::new(),
        roots_revision: 0,
        worktree_seed: true,
        instructions_offer_dismissed: false,
    };
    host.state.store.project_insert(&project).unwrap();
    let client = host.client().await;
    let members = Some(vec!["api".to_string(), "web".to_string()]);
    let build_only = storage_thread(&client, project.id, "member build output", members.clone()).await;
    let local_file = storage_thread(&client, project.id, "member local file", members).await;
    let path = |thread: &Thread| thread.worktree.as_ref().unwrap().path.clone();
    std::fs::create_dir_all(std::path::Path::new(&path(&build_only)).join("api/node_modules/pkg")).unwrap();
    std::fs::write(std::path::Path::new(&path(&build_only)).join("api/node_modules/pkg/index.js"), "x").unwrap();
    std::fs::write(std::path::Path::new(&path(&local_file)).join("web/.env"), "local").unwrap();
    for thread in [&build_only, &local_file] {
        host.state.orchestrator.archive_thread(thread.id).await.unwrap();
    }

    let listed = client.call::<StorageWorktrees>(StorageWorktreesParams { project_id: Some(project.id) }).await.unwrap();
    let health = |p: &str| listed.worktrees.iter().find(|row| row.path == p).map(|row| row.health);
    assert_eq!(health(&path(&build_only)), Some(WorktreeHealth::Safe), "{:?}", listed.worktrees);
    assert_eq!(health(&path(&local_file)), Some(WorktreeHealth::IgnoredFiles), "{:?}", listed.worktrees);

    let freed = client
        .call::<StorageWorktreesFree>(StorageWorktreesFreeParams {
            paths: vec![path(&build_only), path(&local_file)],
            project_id: Some(project.id),
        })
        .await
        .unwrap();
    assert_eq!(freed.removed.iter().map(|row| row.path.clone()).collect::<Vec<_>>(), vec![path(&build_only)]);
    assert_eq!(freed.kept.iter().map(|kept| kept.health).collect::<Vec<_>>(), vec![WorktreeHealth::IgnoredFiles]);
    assert!(!std::path::Path::new(&path(&build_only)).exists(), "the container is removed");
    assert!(std::path::Path::new(&path(&local_file)).join("web/.env").exists(), "the member local file stays");
}

#[tokio::test]
async fn git_status_refreshes_a_project_registered_before_git_init() {
    let host = Host::start().await;
    let thread = host.thread();
    let client = host.client().await;
    assert!(!host.state.store.project_get(thread.project_id).unwrap().unwrap().is_git);
    let mut changes = host.state.orchestrator.subscribe_projects();

    let initialized =
        tokio::process::Command::new("git").args(["init", "-q", "-b", "main"]).current_dir(&thread.cwd).output().await.unwrap();
    assert!(initialized.status.success());
    let status = client.call::<GitStatusMethod>(GitStatusParams { thread_id: thread.id, root_id: None }).await.unwrap();
    assert!(status.is_git, "the environment panel discovers the repository");
    assert_eq!(status.branch.as_deref(), Some("main"));
    assert!(
        host.state.store.project_get(thread.project_id).unwrap().unwrap().is_git,
        "a live Git read must repair the flag used by project and composer controls"
    );
    let update = changes.try_recv().expect("connected clients must receive the repaired project");
    assert!(update.projects.iter().find(|project| project.id == thread.project_id).unwrap().is_git);
    let announced = next_projects_changed(&client).await;
    assert!(announced.projects.iter().find(|project| project.id == thread.project_id).unwrap().is_git);
    let projects = client.call::<ProjectsList>(ProjectsListParams::default()).await.unwrap();
    assert!(projects.projects.iter().find(|project| project.id == thread.project_id).unwrap().is_git);
    client.call::<GitStatusMethod>(GitStatusParams { thread_id: thread.id, root_id: None }).await.unwrap();
    assert!(matches!(changes.try_recv(), Err(tokio::sync::broadcast::error::TryRecvError::Empty)), "unchanged Git reads stay quiet");
}

#[tokio::test]
async fn projects_list_refreshes_git_without_an_existing_thread() {
    let host = Host::start().await;
    let project = host.state.orchestrator.add_project(host.root.to_string_lossy().into_owned(), None, None).unwrap();
    assert!(!project.is_git);
    let client = host.client().await;
    let initialized =
        tokio::process::Command::new("git").args(["init", "-q", "-b", "main"]).current_dir(&project.path).output().await.unwrap();
    assert!(initialized.status.success());

    let cached = client.call::<ProjectsList>(ProjectsListParams { refresh_git: Some(false) }).await.unwrap();
    assert!(!cached.projects.iter().find(|item| item.id == project.id).unwrap().is_git, "cached boot read does not wait for Git refresh");
    let list = client.call::<ProjectsList>(ProjectsListParams::default()).await.unwrap();
    assert!(list.projects.iter().find(|item| item.id == project.id).unwrap().is_git, "boot must discover repositories without a thread");
    assert!(next_projects_changed(&client).await.projects.iter().find(|item| item.id == project.id).unwrap().is_git);
}

#[tokio::test]
async fn connected_project_git_refresh_detects_init_and_removal_without_a_git_request() {
    let host = Host::start().await;
    let project = host.state.orchestrator.add_project(host.root.to_string_lossy().into_owned(), None, None).unwrap();
    let client = host.client().await;
    let initialized =
        tokio::process::Command::new("git").args(["init", "-q", "-b", "main"]).current_dir(&project.path).output().await.unwrap();
    assert!(initialized.status.success());

    let policy = host.state.settings.get().background;
    crate::maintenance::sweep(&host.state, &policy, false).await.unwrap();
    assert!(next_projects_changed(&client).await.projects.iter().find(|item| item.id == project.id).unwrap().is_git);
    std::fs::remove_dir_all(host.root.join(".git")).unwrap();
    crate::maintenance::sweep(&host.state, &policy, false).await.unwrap();
    assert!(!next_projects_changed(&client).await.projects.iter().find(|item| item.id == project.id).unwrap().is_git);
}

#[tokio::test]
async fn git_status_of_an_independent_thread_checkout_does_not_mark_the_project_as_git() {
    let host = Host::start().await;
    let mut thread = host.thread();
    let checkout = host.root.join("checkout");
    std::fs::create_dir_all(&checkout).unwrap();
    let initialized = tokio::process::Command::new("git").args(["init", "-q", "-b", "main"]).current_dir(&checkout).output().await.unwrap();
    assert!(initialized.status.success());
    thread.cwd = checkout.to_string_lossy().into_owned();
    host.state.store.thread_upsert(&thread).unwrap();
    let client = host.client().await;
    assert!(client.call::<GitStatusMethod>(GitStatusParams { thread_id: thread.id, root_id: None }).await.unwrap().is_git);
    assert!(!host.state.store.project_get(thread.project_id).unwrap().unwrap().is_git, "probe the project path, not the thread's checkout");
}

#[tokio::test]
async fn environments_keep_projects_and_identity_separate() {
    let a = Host::start().await;
    let b = Host::start().await;
    a.thread();
    let ca = a.client().await;
    let cb = b.client().await;
    let ia = ca.call::<DaemonInfoMethod>(Empty {}).await.unwrap();
    let ib = cb.call::<DaemonInfoMethod>(Empty {}).await.unwrap();
    assert_ne!(ia.environment_id, ib.environment_id);
    assert_eq!(ca.call::<ProjectsList>(ProjectsListParams::default()).await.unwrap().projects.len(), 1);
    assert!(cb.call::<ProjectsList>(ProjectsListParams::default()).await.unwrap().projects.is_empty());
    let reopened = koko_store::Store::open(&a.state.paths.db).unwrap();
    assert_eq!(reopened.meta_get("environment_id").unwrap().unwrap(), ia.environment_id);
    let browsed = ca.call::<ProjectsBrowse>(ProjectsBrowseParams { path: Some(a.root.to_string_lossy().into_owned()) }).await.unwrap();
    assert_eq!(PathBuf::from(browsed.path), a.root.canonicalize().unwrap());
}

#[tokio::test]
async fn browser_ticket_is_single_use_and_revocation_closes_an_existing_socket() {
    let host = Host::start().await;
    let (code, _) = host.state.pairing.create(None).unwrap();
    let http = reqwest::Client::new();
    let paired: PairResponse = http
        .post(format!("{}/pair", host.url))
        .json(&PairRequest { code: code.clone(), device_name: Some("Test phone".into()) })
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(!paired.scopes.contains(&Scope::AccessWrite));
    assert!(
        http.post(format!("{}/pair", host.url))
            .json(&PairRequest { code, device_name: None })
            .send()
            .await
            .unwrap()
            .status()
            .is_client_error()
    );
    let session: serde_json::Value = http
        .post(format!("{}/session", host.url))
        .bearer_auth(&paired.token)
        .header("Origin", "tauri://localhost")
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let url = format!("{}/ws?ticket={}", host.url.replace("http:", "ws:"), session["ticket"].as_str().unwrap());
    let (mut socket, _) = connect_async(&url).await.unwrap();
    assert!(connect_async(&url).await.is_err());
    socket.send(Message::Text(json!({"jsonrpc":"2.0","id":1,"method":"daemon.info","params":{}}).to_string().into())).await.unwrap();
    let message = socket.next().await.unwrap().unwrap().into_text().unwrap();
    assert!(message.contains(&host.state.environment_id));
    let token = host.state.store.tokens_list().unwrap().into_iter().find(|token| token.label == "Test phone").unwrap();
    host.client().await.call::<TokensRevoke>(TokensRevokeParams { token_id: token.id }).await.unwrap();
    let closed = tokio::time::timeout(Duration::from_secs(3), socket.next()).await.unwrap();
    assert!(closed.is_none() || closed.is_some_and(|frame| matches!(frame, Err(_) | Ok(Message::Close(_)))));
    assert_eq!(
        http.post(format!("{}/session", host.url)).bearer_auth(paired.token).send().await.unwrap().status(),
        reqwest::StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn subscription_ack_precedes_all_replayed_events() {
    let host = Host::start().await;
    let thread = host.thread();
    for _ in 0..600 {
        host.state.store.event_append(thread.id, None, EventPayload::ThreadUpdated { thread: thread.clone() }).unwrap();
    }
    let principal = crate::auth::authenticate(&host.state.store, &host.state.bootstrap_token).unwrap().unwrap();
    let ticket = host.state.tickets.create(principal).unwrap();
    let (mut socket, _) = connect_async(format!("{}/ws?ticket={ticket}", host.url.replace("http:", "ws:"))).await.unwrap();
    socket
        .send(Message::Text(json!({"jsonrpc":"2.0","id":7,"method":"events.subscribe","params":{"after_seq":0}}).to_string().into()))
        .await
        .unwrap();
    let first: serde_json::Value = serde_json::from_str(&socket.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
    assert_eq!(first["id"], 7);
    let subscription = first["result"]["subscription_id"].clone();
    let live = host.state.store.event_append(thread.id, None, EventPayload::ThreadUpdated { thread }).unwrap();
    host.state.events.send(live).unwrap();
    assert_eq!(first["result"]["replay_ready"], true);
    for seq in 1..=601 {
        if seq == 601 {
            let message = tokio::time::timeout(Duration::from_secs(3), socket.next()).await.unwrap().unwrap().unwrap().into_text().unwrap();
            let ready: serde_json::Value = serde_json::from_str(&message).unwrap();
            assert_eq!(ready["method"], EVENTS_READY_NOTIFICATION);
            assert_eq!(ready["params"]["subscription_id"], subscription);
            assert_eq!(ready["params"]["head_seq"], 600);
        }
        let message = tokio::time::timeout(Duration::from_secs(3), socket.next()).await.unwrap().unwrap().unwrap().into_text().unwrap();
        let frame: serde_json::Value = serde_json::from_str(&message).unwrap();
        assert_eq!(frame["params"]["subscription_id"], subscription);
        assert_eq!(frame["params"]["event"]["seq"], seq);
    }
}

/// Event notification params in arrival order, skipping `events.ready` and other traffic.
async fn next_event_notifications(client: &Client, count: usize) -> Vec<(Value, EventNotification)> {
    let mut notifications = client.notifications.lock().await;
    let mut frames = Vec::with_capacity(count);
    while frames.len() < count {
        let notification = tokio::time::timeout(Duration::from_secs(10), notifications.next())
            .await
            .expect("event notification in time")
            .expect("notification stream open");
        if notification.method != EVENT_NOTIFICATION {
            continue;
        }
        let raw = notification.params.clone();
        let parsed: EventNotification = serde_json::from_value(notification.params).expect("event notification shape");
        frames.push((raw, parsed));
    }
    frames
}

#[tokio::test]
async fn live_tool_output_deltas_group_only_opted_in_tool_subscriptions() {
    let host = Host::start().await;
    let thread = host.thread();
    let client = host.client().await;
    let shared_global = client
        .call::<EventsSubscribe>(EventsSubscribeParams {
            include_tool_output: Some(false),
            shared_live_tool_output_deltas: Some(true),
            ..Default::default()
        })
        .await
        .unwrap();
    let shared_thread = client
        .call::<EventsSubscribe>(EventsSubscribeParams {
            thread_id: Some(thread.id),
            include_tool_output: Some(false),
            shared_live_tool_output_deltas: Some(true),
            ..Default::default()
        })
        .await
        .unwrap();
    let legacy = client
        .call::<EventsSubscribe>(EventsSubscribeParams {
            thread_id: Some(thread.id),
            include_tool_output: Some(false),
            ..Default::default()
        })
        .await
        .unwrap();

    let event = host
        .state
        .store
        .event_append(thread.id, None, EventPayload::ToolCallOutputDelta { tool_call_id: "call".into(), delta: "chunk".into() })
        .unwrap();
    host.state.events.send(event.clone()).unwrap();
    // One shared frame for the two opted-in subscriptions plus the legacy subscription's own frame.
    let frames = next_event_notifications(&client, 2).await;
    let (grouped_raw, grouped) =
        frames.iter().find(|(raw, _)| raw.get("additional_subscription_ids").is_some()).expect("one grouped frame for the opted-in pair");
    let (_, legacy_frame) =
        frames.iter().find(|(raw, _)| raw.get("additional_subscription_ids").is_none()).expect("legacy frame without the extension");
    assert_eq!(legacy_frame.subscription_id, legacy.subscription_id);
    assert!(legacy_frame.additional_subscription_ids.is_empty());
    let mut grouped_ids = vec![grouped.subscription_id];
    grouped_ids.extend(grouped.additional_subscription_ids.iter().copied());
    grouped_ids.sort();
    let mut wanted = vec![shared_global.subscription_id, shared_thread.subscription_id];
    wanted.sort();
    assert_eq!(grouped_ids, wanted);
    assert_eq!(grouped_raw["additional_subscription_ids"].as_array().unwrap().len(), 1);
    assert_eq!(grouped.event.seq, event.seq);
    assert!(matches!(
        &grouped.event.payload,
        EventPayload::ToolCallOutputDelta { tool_call_id, delta } if tool_call_id == "call" && delta == "chunk"
    ));

    // Every non-delta event still travels one frame per subscription, without the extension.
    let other = host
        .state
        .store
        .event_append(
            thread.id,
            None,
            EventPayload::AssistantTextDelta { message_id: Uuid::now_v7(), origin: Default::default(), delta: "text".into() },
        )
        .unwrap();
    host.state.events.send(other.clone()).unwrap();
    let frames = next_event_notifications(&client, 3).await;
    let mut ids: Vec<_> = frames.iter().map(|(_, frame)| frame.subscription_id).collect();
    ids.sort();
    let mut wanted = vec![shared_global.subscription_id, shared_thread.subscription_id, legacy.subscription_id];
    wanted.sort();
    assert_eq!(ids, wanted, "one frame for each of the three subscriptions");
    for (raw, frame) in frames {
        assert!(frame.additional_subscription_ids.is_empty());
        assert!(raw.get("additional_subscription_ids").is_none());
        assert_eq!(frame.event.seq, other.seq);
    }
}

#[tokio::test]
async fn shared_live_deltas_respect_floor_mixed_opt_in_and_single_target_wire() {
    let host = Host::start().await;
    let thread = host.thread();
    let client = host.client().await;
    let a = client
        .call::<EventsSubscribe>(EventsSubscribeParams {
            include_tool_output: Some(false),
            shared_live_tool_output_deltas: Some(true),
            ..Default::default()
        })
        .await
        .unwrap();
    let one = host
        .state
        .store
        .event_append(thread.id, None, EventPayload::ToolCallOutputDelta { tool_call_id: "call".into(), delta: "one".into() })
        .unwrap();
    host.state.events.send(one.clone()).unwrap();
    let frames = next_event_notifications(&client, 1).await;
    assert_eq!(frames[0].1.subscription_id, a.subscription_id);
    assert!(frames[0].1.additional_subscription_ids.is_empty(), "one target keeps the legacy single frame");
    assert!(frames[0].0.get("additional_subscription_ids").is_none());

    // B subscribes after `two` is persisted, so its floor covers `two`: broadcasting
    // that earlier seq must reach only A, while the next seq groups A and B.
    let two = host
        .state
        .store
        .event_append(thread.id, None, EventPayload::ToolCallOutputDelta { tool_call_id: "call".into(), delta: "two".into() })
        .unwrap();
    let b = client
        .call::<EventsSubscribe>(EventsSubscribeParams {
            thread_id: Some(thread.id),
            include_tool_output: Some(false),
            shared_live_tool_output_deltas: Some(true),
            ..Default::default()
        })
        .await
        .unwrap();
    let three = host
        .state
        .store
        .event_append(thread.id, None, EventPayload::ToolCallOutputDelta { tool_call_id: "call".into(), delta: "three".into() })
        .unwrap();
    host.state.events.send(two.clone()).unwrap();
    host.state.events.send(three.clone()).unwrap();
    let frames = next_event_notifications(&client, 2).await;
    assert_eq!(frames[0].1.event.seq, two.seq);
    assert_eq!(frames[0].1.subscription_id, a.subscription_id);
    assert!(frames[0].1.additional_subscription_ids.is_empty(), "B's floor excludes the earlier event");
    assert_eq!(frames[1].1.event.seq, three.seq);
    let mut ids = vec![frames[1].1.subscription_id];
    ids.extend(frames[1].1.additional_subscription_ids.iter().copied());
    ids.sort();
    let mut wanted = vec![a.subscription_id, b.subscription_id];
    wanted.sort();
    assert_eq!(ids, wanted);

    // A subscription that did not opt in keeps its own frame beside the shared pair.
    let c = client
        .call::<EventsSubscribe>(EventsSubscribeParams {
            thread_id: Some(thread.id),
            include_tool_output: Some(false),
            shared_live_tool_output_deltas: Some(false),
            ..Default::default()
        })
        .await
        .unwrap();
    let four = host
        .state
        .store
        .event_append(thread.id, None, EventPayload::ToolCallOutputDelta { tool_call_id: "call".into(), delta: "four".into() })
        .unwrap();
    host.state.events.send(four.clone()).unwrap();
    let frames = next_event_notifications(&client, 2).await;
    let (single_raw, single) = frames.iter().find(|(_, frame)| frame.additional_subscription_ids.is_empty()).expect("legacy single frame");
    assert_eq!(single.subscription_id, c.subscription_id);
    assert!(single_raw.get("additional_subscription_ids").is_none());
    let (_, grouped) = frames.iter().find(|(_, frame)| !frame.additional_subscription_ids.is_empty()).expect("shared frame for A and B");
    let mut ids = vec![grouped.subscription_id];
    ids.extend(grouped.additional_subscription_ids.iter().copied());
    ids.sort();
    let mut wanted = vec![a.subscription_id, b.subscription_id];
    wanted.sort();
    assert_eq!(ids, wanted);
    assert!(frames.iter().all(|(_, frame)| frame.event.seq == four.seq));
}

#[tokio::test]
async fn shared_live_deltas_never_group_replayed_events() {
    let host = Host::start().await;
    let thread = host.thread();
    let first = host
        .state
        .store
        .event_append(thread.id, None, EventPayload::ToolCallOutputDelta { tool_call_id: "call".into(), delta: "one".into() })
        .unwrap();
    let second = host
        .state
        .store
        .event_append(thread.id, None, EventPayload::ToolCallOutputDelta { tool_call_id: "call".into(), delta: "two".into() })
        .unwrap();
    let client = host.client().await;
    let global = client
        .call::<EventsSubscribe>(EventsSubscribeParams {
            after_seq: Some(0),
            include_tool_output: Some(false),
            shared_live_tool_output_deltas: Some(true),
            ..Default::default()
        })
        .await
        .unwrap();
    let thread_sub = client
        .call::<EventsSubscribe>(EventsSubscribeParams {
            thread_id: Some(thread.id),
            after_seq: Some(0),
            include_tool_output: Some(false),
            shared_live_tool_output_deltas: Some(true),
            ..Default::default()
        })
        .await
        .unwrap();
    let mut events = Vec::new();
    let mut ready = 0;
    let mut notifications = client.notifications.lock().await;
    while ready < 2 {
        let notification = tokio::time::timeout(Duration::from_secs(10), notifications.next())
            .await
            .expect("replay in time")
            .expect("notification stream open");
        if notification.method == EVENT_NOTIFICATION {
            let raw = notification.params.clone();
            let parsed: EventNotification = serde_json::from_value(notification.params).expect("event notification shape");
            events.push((raw, parsed));
        } else if notification.method == EVENTS_READY_NOTIFICATION {
            ready += 1;
        }
    }
    assert_eq!(events.len(), 4, "each subscription replays both events separately");
    for (raw, frame) in &events {
        assert!(frame.additional_subscription_ids.is_empty());
        assert!(raw.get("additional_subscription_ids").is_none());
        assert!(frame.subscription_id == global.subscription_id || frame.subscription_id == thread_sub.subscription_id);
    }
    for (id, seqs) in [(global.subscription_id, vec![first.seq, second.seq]), (thread_sub.subscription_id, vec![first.seq, second.seq])] {
        let seen: Vec<_> = events.iter().filter(|(_, frame)| frame.subscription_id == id).map(|(_, frame)| frame.event.seq).collect();
        assert_eq!(seen, seqs);
    }
}

type RawTestSocket = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn raw_rpc(socket: &mut RawTestSocket, id: i64, method: &str, params: Value) -> Value {
    socket.send(Message::Text(json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}).to_string().into())).await.unwrap();
    loop {
        let message = tokio::time::timeout(Duration::from_secs(10), socket.next())
            .await
            .expect("RPC answer in time")
            .expect("socket open")
            .expect("frame");
        let Message::Text(text) = message else { continue };
        let value: Value = serde_json::from_str(text.as_str()).unwrap();
        if value.get("id").and_then(Value::as_i64) == Some(id) {
            return value;
        }
    }
}

async fn measure_3500_live_deltas(shared: bool) -> (usize, usize, Duration) {
    let host = Host::start().await;
    let thread = host.thread();
    let principal = crate::auth::authenticate(&host.state.store, &host.state.bootstrap_token).unwrap().unwrap();
    let ticket = host.state.tickets.create(principal).unwrap();
    let (mut socket, _) = connect_async(format!("{}/ws?ticket={ticket}", host.url.replace("http:", "ws:"))).await.unwrap();
    raw_rpc(&mut socket, 0, "daemon.info", json!({})).await;
    let global =
        raw_rpc(&mut socket, 1, "events.subscribe", json!({"include_tool_output": false, "shared_live_tool_output_deltas": shared})).await;
    assert!(global["error"].is_null(), "{global}");
    let thread_sub = raw_rpc(
        &mut socket,
        2,
        "events.subscribe",
        json!({"thread_id": thread.id, "include_tool_output": false, "shared_live_tool_output_deltas": shared}),
    )
    .await;
    assert!(thread_sub["error"].is_null(), "{thread_sub}");
    let at: chrono::DateTime<chrono::Utc> = "2026-12-20T00:00:00Z".parse().unwrap();
    // Start above the store head so every live seq is above the subscriptions' floor,
    // and keep the batch inside the broadcast queue's 8192-event / 8 MiB retention bounds.
    let base = host.state.store.events_head_seq().unwrap();
    let started = std::time::Instant::now();
    for offset in 1..=3500i64 {
        let event = ThreadEvent {
            seq: base + offset,
            thread_id: thread.id,
            turn_id: None,
            at,
            payload: EventPayload::ToolCallOutputDelta { tool_call_id: "call".into(), delta: "0123456789abcdef0123456789abcdef".into() },
        };
        host.state.events.send(event).unwrap();
    }
    let expected_per_seq = if shared { 1u8 } else { 2u8 };
    let mut counts = vec![0u8; 3501];
    let mut frames = 0usize;
    let mut bytes = 0usize;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
    loop {
        if counts[3500] >= expected_per_seq {
            break;
        }
        let message =
            tokio::time::timeout_at(deadline, socket.next()).await.expect("all live deltas in time").expect("socket open").expect("frame");
        let Message::Text(text) = message else { continue };
        let frame: Value = serde_json::from_str(text.as_str()).unwrap();
        if frame.get("method").and_then(Value::as_str) != Some(EVENT_NOTIFICATION) {
            continue;
        }
        frames += 1;
        bytes += text.len();
        let params = &frame["params"];
        let offset = (params["event"]["seq"].as_i64().unwrap() - base) as usize;
        counts[offset] += 1;
        if shared {
            let additional = params["additional_subscription_ids"].as_array().expect("grouped frame extension");
            assert_eq!(additional.len(), 1);
        } else {
            assert!(params.get("additional_subscription_ids").is_none(), "legacy frames stay unchanged");
        }
        assert_eq!(params["event"]["kind"], "tool_call_output_delta");
    }
    let elapsed = started.elapsed();
    assert!(counts[1..].iter().all(|&count| count == expected_per_seq), "every delta reached every subscription");
    assert_eq!(frames, 3500 * expected_per_seq as usize);
    (frames, bytes, elapsed)
}

#[tokio::test]
async fn shared_live_deltas_halve_3500_frame_count_and_wire_bytes() {
    let (legacy_frames, legacy_bytes, legacy_time) = measure_3500_live_deltas(false).await;
    let (shared_frames, shared_bytes, shared_time) = measure_3500_live_deltas(true).await;
    assert_eq!(legacy_frames, 7000);
    assert_eq!(shared_frames, 3500);
    assert!(shared_bytes < legacy_bytes, "grouped frames save wire bytes: {shared_bytes} vs {legacy_bytes}");
    eprintln!(
        "3500 live deltas: legacy {legacy_frames} frames / {legacy_bytes} bytes / {legacy_time:?}; shared {shared_frames} frames / {shared_bytes} bytes / {shared_time:?}"
    );
}

#[tokio::test]
async fn compact_event_subscription_defers_large_tool_output_to_exact_rpc() {
    let host = Host::start().await;
    let thread = host.thread();
    let turn = Uuid::now_v7();
    let tool_call_id = "compact:é😀";
    let start = host
        .state
        .store
        .event_append(
            thread.id,
            Some(turn),
            EventPayload::ToolCallStarted {
                call: ToolCall { id: tool_call_id.into(), name: "Read".into(), input: json!({}), parent_id: None },
                origin: EventOrigin::Root,
            },
        )
        .unwrap();
    host.state
        .store
        .event_append(
            thread.id,
            Some(turn),
            EventPayload::ToolCallOutputDelta { tool_call_id: tool_call_id.into(), delta: "stream é😀\n".repeat(4) },
        )
        .unwrap();
    let output = json!({ "stdout": "exact é😀\n".repeat(1000) });
    let completion = host
        .state
        .store
        .event_append(
            thread.id,
            Some(turn),
            EventPayload::ToolCallCompleted {
                tool_call_id: tool_call_id.into(),
                output: output.clone(),
                output_omitted: false,
                stream_recoverable: false,
                is_error: true,
                result_unknown: false,
            },
        )
        .unwrap();
    let late_delta = host
        .state
        .store
        .event_append(
            thread.id,
            Some(turn),
            EventPayload::ToolCallOutputDelta { tool_call_id: tool_call_id.into(), delta: "late stream\n".into() },
        )
        .unwrap();

    let compact = host.client().await;
    compact
        .call::<EventsSubscribe>(EventsSubscribeParams {
            thread_id: Some(thread.id),
            after_seq: Some(0),
            include_tool_output: Some(false),
            ..Default::default()
        })
        .await
        .unwrap();
    let compact_event = {
        let mut notifications = compact.notifications.lock().await;
        loop {
            let notification = notifications.next().await.expect("compact replay notification");
            if notification.method != EVENT_NOTIFICATION {
                continue;
            }
            let event: EventNotification = serde_json::from_value(notification.params).unwrap();
            if event.event.seq == completion.seq {
                break event.event;
            }
        }
    };
    match compact_event.payload {
        EventPayload::ToolCallCompleted { output: received, output_omitted, is_error, .. } => {
            assert_eq!(received, Value::Null);
            assert!(output_omitted);
            assert!(is_error);
        }
        other => panic!("unexpected compact payload: {other:?}"),
    }
    let exact = compact
        .call::<ThreadsToolOutput>(ThreadsToolOutputParams {
            thread_id: thread.id,
            tool_call_id: tool_call_id.into(),
            start_seq: Some(start.seq),
            through_seq: Some(late_delta.seq),
            include_tool_stream: Some(true),
        })
        .await
        .unwrap();
    assert_eq!(exact.output, output);
    assert_eq!(exact.stream.as_deref(), Some("stream é😀\nstream é😀\nstream é😀\nstream é😀\nlate stream\n"));
    assert!(!exact.stream_omitted);
    assert!(exact.is_error);

    let full = host.client().await;
    full.call::<EventsSubscribe>(EventsSubscribeParams { thread_id: Some(thread.id), after_seq: Some(0), ..Default::default() })
        .await
        .unwrap();
    let full_event = {
        let mut notifications = full.notifications.lock().await;
        loop {
            let notification = notifications.next().await.expect("full replay notification");
            if notification.method != EVENT_NOTIFICATION {
                continue;
            }
            let event: EventNotification = serde_json::from_value(notification.params).unwrap();
            if event.event.seq == completion.seq {
                break event.event;
            }
        }
    };
    match full_event.payload {
        EventPayload::ToolCallCompleted { output: received, output_omitted, .. } => {
            assert_eq!(received, output);
            assert!(!output_omitted);
        }
        other => panic!("unexpected full payload: {other:?}"),
    }
}

#[tokio::test]
async fn queue_survives_restart_and_consumption_is_atomic_with_turn_started() {
    let host = Host::start().await;
    let thread = host.thread();
    let queued = QueuedMessage { id: Uuid::now_v7(), thread_id: thread.id, message: UserMessage::text("follow-up"), paused: false };
    host.state.orchestrator.enqueue(queued.clone()).unwrap();
    host.state.orchestrator.enqueue(queued.clone()).unwrap();
    let reopened = koko_store::Store::open(&host.state.paths.db).unwrap();
    assert_eq!(reopened.queue_list(None).unwrap().len(), 1);
    assert_eq!(reopened.events_for_thread(thread.id).unwrap().len(), 1);
    reopened
        .event_append(
            thread.id,
            Some(Uuid::now_v7()),
            EventPayload::TurnStarted { message_id: queued.id, message: queued.message.clone(), interaction_mode: Default::default() },
        )
        .unwrap();
    assert!(reopened.queue_list(None).unwrap().is_empty());
    host.state.orchestrator.enqueue(queued.clone()).unwrap();
    assert!(reopened.queue_list(None).unwrap().is_empty());
    assert!(host.state.orchestrator.remove_queued(thread.id, queued.id).is_err());
    let canceled = QueuedMessage { id: Uuid::now_v7(), ..queued };
    host.state.orchestrator.enqueue(canceled.clone()).unwrap();
    host.state.orchestrator.remove_queued(thread.id, canceled.id).unwrap();
    host.state.orchestrator.enqueue(canceled).unwrap();
    assert!(reopened.queue_list(None).unwrap().is_empty());
}

#[tokio::test]
async fn notes_sync_between_clients_and_survive_reopening_the_store() {
    let host = Host::start().await;
    let thread = host.thread();
    let desktop = host.client().await;
    let phone = host.client().await;
    let empty = phone.call::<ThreadNotesGet>(ThreadsInterruptParams { thread_id: thread.id }).await.unwrap();
    assert_eq!(empty, ThreadNotes::default());
    let notes = desktop
        .call::<ThreadNotesSet>(ThreadNotesSetParams {
            thread_id: thread.id,
            text: "Desktop note\n☑ Test phone".into(),
            expected_revision: 0,
        })
        .await
        .unwrap();
    assert_eq!(phone.call::<ThreadNotesGet>(ThreadsInterruptParams { thread_id: thread.id }).await.unwrap(), notes);
    assert!(
        phone
            .call::<ThreadNotesSet>(ThreadNotesSetParams { thread_id: thread.id, text: "Stale phone edit".into(), expected_revision: 0 })
            .await
            .is_err()
    );
    let snapshot = phone
        .call::<ThreadsGet>(ThreadsGetParams { thread_id: thread.id, transcript_limit: Some(60), ..Default::default() })
        .await
        .unwrap();
    assert_eq!(snapshot.notes, notes);
    assert!(snapshot.transcript.is_empty());
    let reopened = koko_store::Store::open(&host.state.paths.db).unwrap();
    assert_eq!(reopened.thread_notes(thread.id).unwrap(), notes);
    assert!(reopened.events_for_thread(thread.id).unwrap().is_empty(), "notes no longer write thread events");
    assert_eq!(reopened.note_for_thread(thread.id).unwrap().unwrap().body, "Desktop note\n☑ Test phone");
}

async fn next_notes_changed(client: &Client) -> NotesChangedNotification {
    let mut notifications = client.notifications.lock().await;
    loop {
        let notification =
            tokio::time::timeout(Duration::from_secs(3), futures::StreamExt::next(&mut *notifications)).await.unwrap().unwrap();
        if notification.method == NOTES_CHANGED_NOTIFICATION {
            return serde_json::from_value(notification.params).unwrap();
        }
    }
}

#[tokio::test]
async fn notes_round_trip_over_rpc_and_conflicts_use_the_conflict_code() {
    let host = Host::start().await;
    let thread = host.thread();
    let desktop = host.client().await;
    let phone = host.client().await;
    let created = desktop
        .call::<NotesCreate>(NotesCreateParams {
            scope: NoteScope::Project,
            project_id: Some(thread.project_id),
            title: Some("Release plan".into()),
            body: Some("# Plan\n- [x] tag\n- [ ] ship".into()),
            project_role: None,
            category: None,
        })
        .await
        .unwrap();
    assert_eq!((created.summary.revision, created.summary.preview.as_str()), (1, "Plan tag ship"));
    assert_eq!(created.summary.checklist, NoteChecklist { done: 1, total: 2 });

    let announced = next_notes_changed(&phone).await;
    assert_eq!(announced.note.as_ref().map(|note| note.id), Some(created.summary.id));
    assert_eq!(phone.call::<NotesList>(NotesListParams::default()).await.unwrap().notes, vec![created.summary.clone()]);
    let fetched = phone.call::<NotesGet>(NotesGetParams { id: Some(created.summary.id), thread_id: None }).await.unwrap();
    assert_eq!(fetched.note, Some(created.clone()));
    assert!(phone.call::<NotesGet>(NotesGetParams { id: None, thread_id: Some(thread.id) }).await.unwrap().note.is_none());

    let update = |body: &str, expected_revision| NotesUpdateParams {
        id: Some(created.summary.id),
        thread_id: None,
        expected_revision,
        title: None,
        body: Some(body.into()),
        category: None,
        clear_category: false,
    };
    let edited = desktop.call::<NotesUpdate>(update("desktop edit", 1)).await.unwrap();
    assert_eq!(edited.summary.revision, 2);
    assert_eq!(next_notes_changed(&phone).await.note.unwrap().revision, 2);

    // The phone still holds revision 1: the daemon answers with the CONFLICT code.
    let conflict = phone.call_raw(NotesUpdate::NAME, serde_json::to_value(update("phone edit", 1)).unwrap()).await.unwrap_err().to_string();
    assert_eq!(conflict, format!("This note changed on another device. Choose which version to keep. (code {})", codes::CONFLICT));
    assert_eq!(
        desktop.call::<NotesGet>(NotesGetParams { id: Some(created.summary.id), thread_id: None }).await.unwrap().note.unwrap().body,
        "desktop edit"
    );

    let pinned = desktop.call::<NotesPin>(NotesPinParams { id: created.summary.id, pinned: true }).await.unwrap();
    assert!(pinned.pinned);
    assert!(next_notes_changed(&phone).await.note.unwrap().pinned);
    let moved =
        desktop.call::<NotesMove>(NotesMoveParams { id: created.summary.id, scope: NoteScope::Global, project_id: None }).await.unwrap();
    assert_eq!((moved.scope, moved.project_id), (NoteScope::Global, None));
    next_notes_changed(&phone).await;

    let hits = phone.call::<NotesSearch>(NotesSearchParams { query: "DESKTOP".into(), limit: None, machine: None }).await.unwrap().results;
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].id, created.summary.id);

    let deleted = desktop.call::<NotesDelete>(NotesIdParams { id: created.summary.id }).await.unwrap();
    assert!(deleted.deleted_at.is_some());
    assert!(next_notes_changed(&phone).await.note.unwrap().deleted_at.is_some());
    let edit_deleted = phone.call_raw(NotesUpdate::NAME, serde_json::to_value(update("late", 2)).unwrap()).await.unwrap_err().to_string();
    assert!(edit_deleted.contains("Restore this note before editing it."), "{edit_deleted}");
    assert!(
        phone
            .call::<NotesSearch>(NotesSearchParams { query: "desktop".into(), limit: None, machine: None })
            .await
            .unwrap()
            .results
            .is_empty()
    );
    assert!(phone.call_raw(NotesPurge::NAME, json!({"id": Uuid::now_v7()})).await.unwrap_err().to_string().contains("code -32003"));
    desktop.call::<NotesRestore>(NotesIdParams { id: created.summary.id }).await.unwrap();
    assert!(next_notes_changed(&phone).await.note.unwrap().deleted_at.is_none());
    desktop.call::<NotesDelete>(NotesIdParams { id: created.summary.id }).await.unwrap();
    next_notes_changed(&phone).await;
    desktop.call::<NotesPurge>(NotesIdParams { id: created.summary.id }).await.unwrap();
    assert_eq!(next_notes_changed(&phone).await.purged_id, Some(created.summary.id));
    assert!(phone.call::<NotesList>(NotesListParams::default()).await.unwrap().notes.is_empty());

    // The same thread note through both APIs, and the legacy field on threads.get.
    let thread_note = desktop
        .call::<NotesUpdate>(NotesUpdateParams {
            id: None,
            thread_id: Some(thread.id),
            expected_revision: 0,
            title: None,
            body: Some("on the thread".into()),
            category: None,
            clear_category: false,
        })
        .await
        .unwrap();
    assert_eq!((thread_note.summary.scope, thread_note.summary.title.as_str()), (NoteScope::Thread, "Test"));
    assert_eq!(
        phone.call::<ThreadNotesGet>(ThreadsInterruptParams { thread_id: thread.id }).await.unwrap(),
        ThreadNotes { text: "on the thread".into(), revision: 1 }
    );
    let legacy = phone
        .call::<ThreadNotesSet>(ThreadNotesSetParams { thread_id: thread.id, text: "from an old client".into(), expected_revision: 1 })
        .await
        .unwrap();
    assert_eq!(legacy.revision, 2);
    assert_eq!(
        desktop.call::<NotesGet>(NotesGetParams { id: None, thread_id: Some(thread.id) }).await.unwrap().note.unwrap().body,
        "from an old client"
    );
    let snapshot = phone
        .call::<ThreadsGet>(ThreadsGetParams { thread_id: thread.id, transcript_limit: Some(10), ..Default::default() })
        .await
        .unwrap();
    assert_eq!(snapshot.notes, legacy);
}

#[tokio::test]
async fn removing_a_project_over_rpc_keeps_its_notes_in_recently_deleted() {
    let host = Host::start().await;
    let thread = host.thread();
    let client = host.client().await;
    let watcher = host.client().await;
    let page = client
        .call::<NotesCreate>(NotesCreateParams {
            scope: NoteScope::Project,
            project_id: Some(thread.project_id),
            title: Some("Plan".into()),
            body: None,
            project_role: None,
            category: None,
        })
        .await
        .unwrap();
    next_notes_changed(&watcher).await;
    client
        .call::<NotesUpdate>(NotesUpdateParams {
            id: None,
            thread_id: Some(thread.id),
            expected_revision: 0,
            title: None,
            body: Some("remember".into()),
            category: None,
            clear_category: false,
        })
        .await
        .unwrap();
    next_notes_changed(&watcher).await;

    client.call::<ProjectsRemove>(ProjectsRemoveParams { project_id: thread.project_id }).await.unwrap();
    let first = next_notes_changed(&watcher).await.note.unwrap();
    let second = next_notes_changed(&watcher).await.note.unwrap();
    assert!(first.deleted_at.is_some() && second.deleted_at.is_some());
    let listed = client.call::<NotesList>(NotesListParams::default()).await.unwrap().notes;
    assert_eq!(listed.len(), 2);
    assert!(
        listed.iter().all(|note| note.deleted_at.is_some() && note.origin.as_deref().is_some_and(|origin| origin.starts_with("Fixture")))
    );
    let thread_note = listed.iter().find(|note| note.scope == NoteScope::Thread).unwrap();
    assert_eq!(thread_note.origin.as_deref(), Some("Fixture › Test"));
    assert_eq!(thread_note.title, "Test");

    let restored = client.call::<NotesRestore>(NotesIdParams { id: page.summary.id }).await.unwrap();
    assert_eq!((restored.scope, restored.project_id), (NoteScope::Global, None), "the project is gone, so the note becomes global");
}

#[tokio::test]
async fn note_notifications_reach_only_clients_that_can_read_orchestration() {
    let host = Host::start().await;
    let connect_with = |scopes: &[Scope]| {
        let token = crate::auth::generate();
        host.state.store.token_insert(Uuid::now_v7(), &crate::auth::hash(&token), "scoped", scopes).unwrap();
        async { Client::connect(&Endpoint { url: format!("{}/ws", host.url.replace("http:", "ws:")), token }).await.unwrap() }
    };
    let reader = connect_with(&[Scope::OrchestrationRead]).await;
    let blind = connect_with(&[Scope::ReviewWrite]).await;
    let writer = host.client().await;
    writer
        .call::<NotesCreate>(NotesCreateParams {
            scope: NoteScope::Global,
            project_id: None,
            title: Some("Hello".into()),
            body: None,
            project_role: None,
            category: None,
        })
        .await
        .unwrap();
    assert_eq!(next_notes_changed(&reader).await.note.unwrap().title, "Hello");
    // A client without the read scope must not hear about notes, and cannot list or write them.
    let mut notifications = blind.notifications.lock().await;
    assert!(tokio::time::timeout(Duration::from_millis(300), futures::StreamExt::next(&mut *notifications)).await.is_err());
    drop(notifications);
    assert!(blind.call::<NotesList>(NotesListParams::default()).await.unwrap_err().to_string().contains("missing scope"));
    assert!(reader.call::<NotesList>(NotesListParams::default()).await.is_ok());
    assert!(
        reader
            .call::<NotesCreate>(NotesCreateParams {
                scope: NoteScope::Global,
                project_id: None,
                title: None,
                body: None,
                project_role: None,
                category: None,
            })
            .await
            .unwrap_err()
            .to_string()
            .contains("missing scope"),
        "writing needs the operate scope"
    );
}

async fn next_tasks_changed(client: &Client) -> TaskItemsChangedNotification {
    let mut notifications = client.notifications.lock().await;
    loop {
        let notification =
            tokio::time::timeout(Duration::from_secs(3), futures::StreamExt::next(&mut *notifications)).await.unwrap().unwrap();
        if notification.method == TASK_ITEMS_CHANGED_NOTIFICATION {
            return serde_json::from_value(notification.params).unwrap();
        }
    }
}

async fn next_projects_changed(client: &Client) -> ProjectsChangedNotification {
    let mut notifications = client.notifications.lock().await;
    loop {
        let notification =
            tokio::time::timeout(Duration::from_secs(3), futures::StreamExt::next(&mut *notifications)).await.unwrap().unwrap();
        if notification.method == PROJECTS_CHANGED_NOTIFICATION {
            return serde_json::from_value(notification.params).unwrap();
        }
    }
}

#[tokio::test]
async fn project_changes_reach_every_client() {
    let host = Host::start().await;
    let desktop = host.client().await;
    let phone = host.client().await;
    let folder = host.root.join("shop");
    std::fs::create_dir_all(&folder).unwrap();

    let added = desktop
        .call::<ProjectsAdd>(ProjectsAddParams {
            path: folder.to_string_lossy().into_owned(),
            name: Some("Shop".into()),
            space_id: None,
            kind: None,
            members: None,
        })
        .await
        .unwrap();
    let announced = next_projects_changed(&phone).await;
    assert!(announced.projects.iter().any(|project| project.id == added.id && project.name == "Shop"), "the new project is announced");
    // Adding the same folder again changes nothing, so nothing is announced for it.
    desktop
        .call::<ProjectsAdd>(ProjectsAddParams {
            path: folder.to_string_lossy().into_owned(),
            name: None,
            space_id: None,
            kind: None,
            members: None,
        })
        .await
        .unwrap();

    desktop
        .call::<ProjectsUpdate>(ProjectsUpdateParams {
            project_id: added.id,
            name: Some("Storefront".into()),
            worktrees_default: None,
            task_prefix: None,
            brief_in_all_threads: None,
            coordinator: None,
            space_id: None,
            members: None,
            worktree_copy: None,
            instructions_offer_dismissed: None,
            worktree_seed: None,
        })
        .await
        .unwrap();
    let renamed = next_projects_changed(&phone).await;
    assert_eq!(renamed.projects.iter().find(|project| project.id == added.id).map(|project| project.name.as_str()), Some("Storefront"));

    desktop.call::<ProjectsRemove>(ProjectsRemoveParams { project_id: added.id }).await.unwrap();
    let removed = next_projects_changed(&phone).await;
    assert!(removed.projects.iter().all(|project| project.id != added.id), "the removed project is gone from the list");
    // The acting client hears about its own changes too, so every window stays in step.
    assert!(next_projects_changed(&desktop).await.projects.iter().any(|project| project.id == added.id));
}

fn task_create(project_id: Option<ProjectId>, title: &str) -> TaskItemsCreateParams {
    TaskItemsCreateParams {
        scope: if project_id.is_some() { TaskScope::Project } else { TaskScope::Global },
        project_id,
        title: title.into(),
        body: None,
        status: None,
        priority: None,
        note_ids: None,
        source: None,
    }
}

fn task_update(id: TaskItemId) -> TaskItemsUpdateParams {
    TaskItemsUpdateParams {
        id,
        expected_revision: None,
        title: None,
        body: None,
        status: None,
        priority: None,
        scope: None,
        project_id: None,
        note_ids: None,
        pending_followup: None,
        before_id: None,
    }
}

#[tokio::test]
async fn tasks_round_trip_over_rpc_with_notifications_and_error_codes() {
    let host = Host::start().await;
    host.thread();
    let desktop = host.client().await;
    let phone = host.client().await;

    let project = desktop.call::<ProjectsList>(ProjectsListParams::default()).await.unwrap().projects.remove(0);
    assert_eq!(project.task_prefix.as_deref(), Some("FIX"), "derived from the project name when it was added");
    let created = desktop.call::<TaskItemsCreate>(task_create(Some(project.id), "Fix login")).await.unwrap();
    assert_eq!(
        (created.key.as_str(), created.status, created.revision, created.scope),
        ("FIX-1", TaskStatus::Inbox, 1, TaskScope::Project)
    );
    assert_eq!(next_tasks_changed(&phone).await.task, Some(created.clone()));
    let global = desktop.call::<TaskItemsCreate>(task_create(None, "Loose end")).await.unwrap();
    assert_eq!(global.key, "TSK-1");
    next_tasks_changed(&phone).await;

    let listed = phone.call::<TaskItemsList>(TaskItemsListParams::default()).await.unwrap().tasks;
    assert_eq!(listed.iter().map(|task| task.key.as_str()).collect::<Vec<_>>(), ["FIX-1", "TSK-1"]);
    let by_key = phone.call::<TaskItemsGet>(TaskItemsGetParams { id: None, key: Some("fix-1".into()) }).await.unwrap();
    assert_eq!(by_key.task, Some(created.clone()));
    assert!(phone.call::<TaskItemsGet>(TaskItemsGetParams { id: Some(Uuid::now_v7()), key: None }).await.unwrap().task.is_none());

    let edited = desktop
        .call::<TaskItemsUpdate>(TaskItemsUpdateParams {
            body: Some("details".into()),
            expected_revision: Some(1),
            ..task_update(created.id)
        })
        .await
        .unwrap();
    assert_eq!(edited.revision, 2);
    assert_eq!(next_tasks_changed(&phone).await.task.unwrap().body, "details");
    let stale = TaskItemsUpdateParams { body: Some("phone edit".into()), expected_revision: Some(1), ..task_update(created.id) };
    let conflict = phone.call_raw(TaskItemsUpdate::NAME, serde_json::to_value(stale).unwrap()).await.unwrap_err().to_string();
    assert_eq!(conflict, format!("This task changed on another device. Choose which version to keep. (code {})", codes::CONFLICT));

    let todo = phone
        .call::<TaskItemsUpdate>(TaskItemsUpdateParams { status: Some(TaskStatus::Todo), priority: Some(2), ..task_update(created.id) })
        .await
        .unwrap();
    assert_eq!((todo.status, todo.priority, todo.revision), (TaskStatus::Todo, 2, 2));
    assert_eq!(next_tasks_changed(&phone).await.task.unwrap().status, TaskStatus::Todo);
    let running = phone.call_raw(TaskItemsUpdate::NAME, json!({"id": created.id, "status": "running"})).await.unwrap_err().to_string();
    assert!(running.contains(&format!("code {}", codes::INVALID_PARAMS)), "{running}");
    let unknown = phone.call_raw(TaskItemsUpdate::NAME, json!({"id": Uuid::now_v7(), "priority": 1})).await.unwrap_err().to_string();
    assert!(unknown.contains(&format!("code {}", codes::NOT_FOUND)), "{unknown}");

    // Sending validates before starting anything; a follow-up with no run is saved for the next one.
    let empty_prompt = TaskItemsSendParams {
        id: created.id,
        provider: ProviderInstance::default_for(ProviderKind::ClaudeCode),
        model: None,
        effort: None,
        permission_mode: None,
        use_worktree: None,
        base_branch: None,
        project_id: None,
        prompt: Some(" ".into()),
        message: None,
        note_ids: None,
        thread_id: None,
        message_id: None,
    };
    let rejected = phone.call_raw(TaskItemsSend::NAME, serde_json::to_value(empty_prompt).unwrap()).await.unwrap_err().to_string();
    assert!(rejected.contains(&format!("code {}", codes::INVALID_PARAMS)), "{rejected}");
    let saved = phone.call::<TaskItemsFollowup>(TaskItemsFollowupParams::text(created.id, "also tests")).await.unwrap();
    assert_eq!((saved.sent_to, saved.task.pending_followup.as_deref()), (None, Some("also tests")));
    assert_eq!(next_tasks_changed(&phone).await.task.unwrap().pending_followup.as_deref(), Some("also tests"));

    desktop.call::<TaskItemsDelete>(TaskItemsIdParams { id: created.id }).await.unwrap();
    assert_eq!(next_tasks_changed(&phone).await.deleted_id, Some(created.id));
    assert_eq!(phone.call::<TaskItemsList>(TaskItemsListParams::default()).await.unwrap().tasks.len(), 1);
    let restored = desktop.call::<TaskItemsRestore>(TaskItemsIdParams { id: created.id }).await.unwrap();
    assert_eq!((restored.key.as_str(), restored.pending_followup.as_deref()), ("FIX-1", Some("also tests")));
    assert_eq!(next_tasks_changed(&phone).await.task.map(|task| task.id), Some(created.id));
}

#[tokio::test]
async fn a_follow_up_over_rpc_reopens_the_run_and_every_broadcast_keeps_task_and_run_in_step() {
    let host = Host::start().await;
    let mut thread = host.thread();
    let desktop = host.client().await;
    let phone = host.client().await;
    let task = desktop.call::<TaskItemsCreate>(task_create(Some(thread.project_id), "Talk")).await.unwrap();
    next_tasks_changed(&phone).await;

    // Before any run, follow-ups are saved: trimmed, one blank line apart.
    let call = |text: &str| desktop.call::<TaskItemsFollowup>(TaskItemsFollowupParams::text(task.id, text));
    assert_eq!(call("  first \n").await.unwrap().task.pending_followup.as_deref(), Some("first"));
    assert_eq!(call("\nsecond\n\n").await.unwrap().task.pending_followup.as_deref(), Some("first\n\nsecond"));
    next_tasks_changed(&phone).await;
    next_tasks_changed(&phone).await;

    // A run on the thread, driven by hand: the agent is out of the picture.
    host.state.store.task_run_start(task.id, thread.id, &thread.provider, None, &[]).unwrap();
    host.state.orchestrator.track_task_thread(thread.id);
    thread.status = ThreadStatus::Running;
    host.state.store.thread_upsert(&thread).unwrap();
    let emit = |payload| host.state.orchestrator.emit(thread.id, Some(Uuid::nil()), payload).unwrap();
    let completed = || EventPayload::TurnCompleted {
        stop_reason: StopReason::Completed,
        usage: Usage::default(),
        cost_usd: None,
        duration_ms: 1,
        terminal_message_id: None,
        quiet: false,
    };
    let started =
        || EventPayload::TurnStarted { message_id: Uuid::now_v7(), message: UserMessage::text("go"), interaction_mode: Default::default() };
    let in_step = |task: &TaskItem| match task.status {
        TaskStatus::Running => assert!(task.runs[0].state.is_live(), "running next to {:?}", task.runs[0].state),
        TaskStatus::NeedsReview => assert!(!task.runs[0].state.is_live(), "in review next to {:?}", task.runs[0].state),
        _ => {}
    };

    emit(completed());
    let reviewed = next_tasks_changed(&phone).await.task.unwrap();
    in_step(&reviewed);
    assert_eq!((reviewed.status, reviewed.runs[0].state), (TaskStatus::NeedsReview, TaskRunState::Completed));
    let first_end = reviewed.runs[0].ended_at.expect("ended");
    tokio::time::sleep(Duration::from_millis(5)).await;

    // The thread is busy, so the follow-up is queued on it; when the queued turn starts, the run reopens.
    let queued = desktop.call::<TaskItemsFollowup>(TaskItemsFollowupParams::text(task.id, "while you work")).await.unwrap();
    assert_eq!(queued.sent_to, Some(thread.id));
    assert_eq!(host.state.store.queue_list(Some(thread.id)).unwrap().len(), 1);
    emit(started());
    let reopened = next_tasks_changed(&phone).await.task.unwrap();
    in_step(&reopened);
    assert_eq!((reopened.status, reopened.runs[0].state, reopened.runs[0].ended_at), (TaskStatus::Running, TaskRunState::Running, None));
    assert_eq!(phone.call::<TaskItemsGet>(TaskItemsGetParams { id: Some(task.id), key: None }).await.unwrap().task, Some(reopened));

    emit(completed());
    let again = next_tasks_changed(&phone).await.task.unwrap();
    in_step(&again);
    assert_eq!((again.status, again.runs[0].state), (TaskStatus::NeedsReview, TaskRunState::Completed));
    assert!(again.runs[0].ended_at.unwrap() > first_end, "the end time moves to the new turn");
}

#[tokio::test]
async fn project_task_prefixes_are_assigned_edited_and_validated_over_rpc() {
    let host = Host::start().await;
    let client = host.client().await;
    let one = host.root.join("one");
    let two = host.root.join("two");
    std::fs::create_dir_all(&one).unwrap();
    std::fs::create_dir_all(&two).unwrap();
    let a = client
        .call::<ProjectsAdd>(ProjectsAddParams {
            path: one.to_string_lossy().into_owned(),
            name: Some("koko-mobile".into()),
            space_id: None,
            kind: None,
            members: None,
        })
        .await
        .unwrap();
    let b = client
        .call::<ProjectsAdd>(ProjectsAddParams {
            path: two.to_string_lossy().into_owned(),
            name: Some("koko-mobile".into()),
            space_id: None,
            kind: None,
            members: None,
        })
        .await
        .unwrap();
    assert_eq!((a.task_prefix.as_deref(), b.task_prefix.as_deref()), (Some("KOM"), Some("KOMA")));

    let update = |project_id, prefix: &str| ProjectsUpdateParams {
        project_id,
        name: None,
        worktrees_default: None,
        task_prefix: Some(prefix.into()),
        brief_in_all_threads: None,
        coordinator: None,
        space_id: None,
        members: None,
        worktree_copy: None,
        instructions_offer_dismissed: None,
        worktree_seed: None,
    };
    let renamed = client.call::<ProjectsUpdate>(update(a.id, "mob")).await.unwrap();
    assert_eq!(renamed.task_prefix.as_deref(), Some("MOB"));
    let key = client.call::<TaskItemsCreate>(task_create(Some(a.id), "First")).await.unwrap().key;
    assert_eq!(key, "MOB-1");
    for bad in ["x", "TOOLONG", "A1B", "TSK"] {
        let error = client.call_raw(ProjectsUpdate::NAME, serde_json::to_value(update(a.id, bad)).unwrap()).await.unwrap_err().to_string();
        assert!(error.contains(&format!("code {}", codes::INVALID_PARAMS)), "{bad}: {error}");
    }
    let taken = client.call_raw(ProjectsUpdate::NAME, serde_json::to_value(update(b.id, "MOB")).unwrap()).await.unwrap_err().to_string();
    assert!(taken.contains("Another project already uses MOB"), "{taken}");
    let untouched = client
        .call::<ProjectsUpdate>(ProjectsUpdateParams {
            project_id: b.id,
            name: Some("Renamed".into()),
            worktrees_default: None,
            task_prefix: None,
            brief_in_all_threads: None,
            coordinator: None,
            space_id: None,
            members: None,
            worktree_copy: None,
            instructions_offer_dismissed: None,
            worktree_seed: None,
        })
        .await
        .unwrap();
    assert_eq!((untouched.name.as_str(), untouched.task_prefix.as_deref()), ("Renamed", Some("KOMA")), "a rename leaves the prefix alone");
    assert!(
        client
            .call::<ProjectsList>(ProjectsListParams::default())
            .await
            .unwrap()
            .projects
            .iter()
            .all(|project| project.task_prefix.is_some())
    );
}

#[tokio::test]
async fn removing_a_project_over_rpc_hides_its_tasks_and_task_notifications_respect_scopes() {
    let host = Host::start().await;
    let thread = host.thread();
    let client = host.client().await;
    let watcher = host.client().await;
    let task = client.call::<TaskItemsCreate>(task_create(Some(thread.project_id), "Project work")).await.unwrap();
    let global = client.call::<TaskItemsCreate>(task_create(None, "Global work")).await.unwrap();
    next_tasks_changed(&watcher).await;
    next_tasks_changed(&watcher).await;

    client.call::<ProjectsRemove>(ProjectsRemoveParams { project_id: thread.project_id }).await.unwrap();
    assert_eq!(next_tasks_changed(&watcher).await.deleted_id, Some(task.id));
    let remaining = client.call::<TaskItemsList>(TaskItemsListParams::default()).await.unwrap().tasks;
    assert_eq!(remaining.iter().map(|task| task.id).collect::<Vec<_>>(), vec![global.id]);
    let restored = client.call::<TaskItemsRestore>(TaskItemsIdParams { id: task.id }).await.unwrap();
    assert_eq!((restored.scope, restored.project_id, restored.key.as_str()), (TaskScope::Global, None, "FIX-1"));

    let connect_with = |scopes: &[Scope]| {
        let token = crate::auth::generate();
        host.state.store.token_insert(Uuid::now_v7(), &crate::auth::hash(&token), "scoped", scopes).unwrap();
        async { Client::connect(&Endpoint { url: format!("{}/ws", host.url.replace("http:", "ws:")), token }).await.unwrap() }
    };
    let reader = connect_with(&[Scope::OrchestrationRead]).await;
    let blind = connect_with(&[Scope::ReviewWrite]).await;
    client.call::<TaskItemsCreate>(task_create(None, "Hello")).await.unwrap();
    assert_eq!(next_tasks_changed(&reader).await.task.unwrap().title, "Hello");
    let mut notifications = blind.notifications.lock().await;
    assert!(tokio::time::timeout(Duration::from_millis(300), futures::StreamExt::next(&mut *notifications)).await.is_err());
    drop(notifications);
    assert!(blind.call::<TaskItemsList>(TaskItemsListParams::default()).await.unwrap_err().to_string().contains("missing scope"));
    assert!(reader.call::<TaskItemsList>(TaskItemsListParams::default()).await.is_ok());
    assert!(reader.call::<TaskItemsCreate>(task_create(None, "No")).await.unwrap_err().to_string().contains("missing scope"));
}

#[cfg(unix)]
#[tokio::test]
async fn reconnect_reattaches_terminal_and_closed_identity_cannot_spawn_again() {
    let host = Host::start().await;
    let id = Uuid::now_v7();
    let cwd = host.root.to_string_lossy().into_owned();
    let create = || host.state.terminals.create(Some(id), None, cwd.clone(), 80, 24, Some(vec!["/bin/sh".into()])).unwrap();
    let first = create();
    let second = create();
    assert!(std::sync::Arc::ptr_eq(&first, &second));
    first.write(b"printf 'reconnected-terminal\\n'\n").unwrap();
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let (_, bytes) = second.subscribe_output(true);
            if String::from_utf8_lossy(&bytes).contains("reconnected-terminal") {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    host.state.terminals.close(id).unwrap();
    assert!(host.state.terminals.create(Some(id), None, cwd, 80, 24, Some(vec!["/bin/sh".into()])).is_err());
}

#[tokio::test]
async fn interrupted_host_recovery_ends_the_turn_as_interrupted_and_drains_follow_ups() {
    let host = Host::start().await;
    let mut thread = host.thread();
    thread.status = ThreadStatus::Running;
    host.state.store.thread_upsert(&thread).unwrap();
    host.state
        .orchestrator
        .enqueue(QueuedMessage {
            id: Uuid::now_v7(),
            thread_id: thread.id,
            message: UserMessage::text("wait for the interrupted turn"),
            paused: false,
        })
        .unwrap();
    host.state.orchestrator.recover_after_restart().await.unwrap();
    // The cut-off turn is interrupted (not failed) and the thread is idle, so
    // the follow-up is dispatched instead of waiting for the user.
    let events = host.state.store.events_for_thread(thread.id).unwrap();
    assert!(events.iter().any(|event| matches!(event.payload, EventPayload::TurnCompleted { stop_reason: StopReason::Interrupted, .. })));
    assert!(!events.iter().any(|event| matches!(event.payload, EventPayload::TurnFailed { .. })));
    host.state.orchestrator.drain_queues().await.unwrap();
    assert!(host.state.store.queue_list(Some(thread.id)).unwrap().is_empty());
    assert!(
        host.state
            .store
            .events_for_thread(thread.id)
            .unwrap()
            .iter()
            .any(|event| matches!(&event.payload, EventPayload::TurnStarted { message, .. } if message == &UserMessage::text("wait for the interrupted turn")))
    );
}

#[tokio::test]
async fn response_images_require_auth_and_stay_on_the_owning_host() {
    let host = Host::start().await;
    let other = Host::start().await;
    let thread = host.thread();
    let http = reqwest::Client::new();
    let url = format!("{}/threads/{}/image", host.url, thread.id);
    let png = b"\x89PNG\r\n\x1a\nfixture";
    std::fs::write(host.root.join("image with spaces.png"), png).unwrap();
    std::fs::write(host.root.join("not-an-image.png"), b"<html>no</html>").unwrap();
    assert_eq!(
        http.get(&url).query(&[("path", "image with spaces.png")]).send().await.unwrap().status(),
        reqwest::StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        http.get(&url).bearer_auth(&other.state.bootstrap_token).query(&[("path", "image with spaces.png")]).send().await.unwrap().status(),
        reqwest::StatusCode::FORBIDDEN
    );
    let response =
        http.get(&url).bearer_auth(&host.state.bootstrap_token).query(&[("path", "image with spaces.png")]).send().await.unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    assert_eq!(response.headers()["content-type"], "image/png");
    assert_eq!(response.bytes().await.unwrap().as_ref(), png);
    let response = http.get(&url).bearer_auth(&host.state.bootstrap_token).query(&[("path", "not-an-image.png")]).send().await.unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::UNSUPPORTED_MEDIA_TYPE);
    // Another daemon's token still reads nothing, wherever the image is.
    let outside = outside_folder().join("outside.png");
    std::fs::write(&outside, png).unwrap();
    let outside = outside.to_string_lossy().to_string();
    assert_eq!(
        http.get(&url).bearer_auth(&other.state.bootstrap_token).query(&[("path", outside.as_str())]).send().await.unwrap().status(),
        reqwest::StatusCode::FORBIDDEN
    );
    assert_eq!(http.get(&url).query(&[("path", outside.as_str())]).send().await.unwrap().status(), reqwest::StatusCode::UNAUTHORIZED);
    let response = http.get(&url).bearer_auth(&host.state.bootstrap_token).query(&[("path", outside.as_str())]).send().await.unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    assert_eq!(response.headers()["x-content-type-options"], "nosniff");
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside, host.root.join("linked.png")).unwrap();
        assert_eq!(
            http.get(&url).bearer_auth(&host.state.bootstrap_token).query(&[("path", "linked.png")]).send().await.unwrap().status(),
            reqwest::StatusCode::OK
        );
    }
}

/// A folder outside the test daemon's own folders.
fn outside_folder() -> std::path::PathBuf {
    let folder = std::env::temp_dir().join(format!("koko-outside-test-{}", Uuid::now_v7()));
    std::fs::create_dir_all(&folder).unwrap();
    folder
}

#[tokio::test]
async fn response_images_render_from_any_folder_and_only_real_images_are_served() {
    let host = Host::start().await;
    let other = Host::start().await;
    let thread = host.thread();
    let http = reqwest::Client::new();
    let url = format!("{}/threads/{}/image", host.url, thread.id);
    let get = |path: String| {
        let request = http.get(&url).bearer_auth(&host.state.bootstrap_token).query(&[("path", path)]);
        async move { request.send().await.unwrap().status() }
    };
    let png = b"\x89PNG\r\n\x1a\nfixture";
    // Agents and tools such as Playwright write screenshots into dot-folders of the workspace.
    std::fs::create_dir_all(host.root.join(".screenshots/times")).unwrap();
    std::fs::write(host.root.join(".screenshots/times/trip-1280.png"), png).unwrap();
    std::fs::write(host.root.join(".screenshots/times/Buchungsformular 7 h spät.png"), png).unwrap();
    assert_eq!(get(".screenshots/times/trip-1280.png".into()).await, reqwest::StatusCode::OK);
    assert_eq!(get("./.screenshots/times/trip-1280.png".into()).await, reqwest::StatusCode::OK);
    assert_eq!(get(".screenshots/times/Buchungsformular%207%20h%20sp%C3%A4t.png".into()).await, reqwest::StatusCode::OK);
    assert_eq!(get(host.root.join(".screenshots/times/trip-1280.png").to_string_lossy().into()).await, reqwest::StatusCode::OK);
    assert_eq!(get(".screenshots/missing.png".into()).await, reqwest::StatusCode::NOT_FOUND);
    // Any folder serves its images; a file that is not an image by its content never is, whatever its name.
    std::fs::create_dir_all(host.root.join(".git")).unwrap();
    std::fs::write(host.root.join(".git/shot.png"), png).unwrap();
    assert_eq!(get(".git/shot.png".into()).await, reqwest::StatusCode::OK);
    std::fs::write(host.root.join(".env"), b"SECRET=1").unwrap();
    assert_eq!(get(".env".into()).await, reqwest::StatusCode::UNSUPPORTED_MEDIA_TYPE);
    std::fs::write(host.root.join(".screenshots/env.png"), b"SECRET=1").unwrap();
    assert_eq!(get(".screenshots/env.png".into()).await, reqwest::StatusCode::UNSUPPORTED_MEDIA_TYPE);
    // Outside the folder (another checkout, a worktree, another daemon's folder): served without being named first.
    let elsewhere = outside_folder();
    let shot = elsewhere.join("outside shot.png");
    std::fs::write(&shot, png).unwrap();
    assert_eq!(get(shot.to_string_lossy().into()).await, reqwest::StatusCode::OK);
    #[cfg(unix)]
    assert_eq!(get(format!("file://{}", shot.to_string_lossy().replace(' ', "%20"))).await, reqwest::StatusCode::OK);
    let data = other.root.join("data.png");
    std::fs::write(&data, png).unwrap();
    assert_eq!(get(data.to_string_lossy().into()).await, reqwest::StatusCode::OK);
    assert_eq!(get(elsewhere.join("missing.png").to_string_lossy().into()).await, reqwest::StatusCode::NOT_FOUND);
    assert_eq!(get(thread.cwd.clone()).await, reqwest::StatusCode::NOT_FOUND, "a folder is no image");
}

#[tokio::test]
async fn harness_updates_wait_for_turns_and_block_new_sends_during_installation() {
    let host = Host::start().await;
    let mut thread = host.thread();
    for status in [ThreadStatus::Running, ThreadStatus::AwaitingApproval] {
        thread.status = status;
        host.state.store.thread_upsert(&thread).unwrap();
        assert!(host.state.orchestrator.idle_harness_for_update(thread.provider.kind).await.unwrap().is_none());
        assert_eq!(host.state.orchestrator.running_chats(thread.provider.kind).unwrap(), 1);
    }
    thread.status = ThreadStatus::Idle;
    host.state.store.thread_upsert(&thread).unwrap();
    let guard = host.state.orchestrator.idle_harness_for_update(thread.provider.kind).await.unwrap().unwrap();
    // A send during installation waits for the update; shrink its budget so the refusal arrives.
    host.state.orchestrator.set_harness_wait_for_test(150);
    let error = host.state.orchestrator.send(thread.id, UserMessage::text("do not launch a real CLI")).await.unwrap_err();
    assert!(error.to_string().contains("still updating"), "{error}");
    let events = host.state.store.events_for_thread(thread.id).unwrap();
    assert_eq!(events.len(), 2, "only the typed waiting pair lands: {events:?}");
    assert!(
        matches!(&events[0].payload, EventPayload::SendWaitingForAgentUpdate { text, .. } if text.contains("will send when the update finishes"))
    );
    assert!(matches!(
        &events[1].payload,
        EventPayload::SendAgentUpdateWaitEnded { outcome: koko_protocol::AgentUpdateWaitOutcome::TimedOut, .. }
    ));
    assert!(host.state.orchestrator.idle_harness_for_update(thread.provider.kind).await.unwrap().is_none());
    drop(guard);
    let now = chrono::Utc::now();
    let turn_id = Uuid::now_v7();
    let mut task = RuntimeTask {
        id: "background".into(),
        thread_id: thread.id,
        origin_turn_id: turn_id,
        started_seq: 1,
        updated_seq: 1,
        kind: RuntimeTaskKind::Agent,
        status: RuntimeTaskStatus::Running,
        title: "Background agent".into(),
        detail: None,
        provider_type: None,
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
        started_at: now,
        updated_at: now,
        completed_at: None,
    };
    host.state.store.event_append(thread.id, Some(turn_id), EventPayload::RuntimeTaskStarted { task: task.clone() }).unwrap();
    assert!(host.state.orchestrator.idle_harness_for_update(thread.provider.kind).await.unwrap().is_none());
    task.status = RuntimeTaskStatus::Completed;
    host.state.store.event_append(thread.id, Some(turn_id), EventPayload::RuntimeTaskCompleted { task }).unwrap();
    assert!(host.state.orchestrator.idle_harness_for_update(thread.provider.kind).await.unwrap().is_some());
}

#[tokio::test]
async fn custom_harnesses_are_not_mutated_and_update_results_survive_reconnect() {
    let host = Host::start().await;
    let mut settings = host.state.settings.get();
    settings
        .providers
        .insert(ProviderKind::ClaudeCode, ProviderSettings { binary: Some("/custom/pinned-claude".into()), ..Default::default() });
    host.state.settings.set(settings).unwrap();
    let client = host.client().await;
    client.call::<HarnessUpdatesRun>(HarnessUpdateParams { kind: ProviderKind::ClaudeCode }).await.unwrap();
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let records = client.call::<HarnessUpdatesList>(Empty {}).await.unwrap().updates;
            if records.iter().any(|record| record.kind == ProviderKind::ClaudeCode && record.status == HarnessUpdateStatus::Unsupported) {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    let reloaded = crate::harness_updates::HarnessUpdates::new(&host.state.store).unwrap().list();
    let record = reloaded.iter().find(|record| record.kind == ProviderKind::ClaudeCode).unwrap();
    assert_eq!(record.status, HarnessUpdateStatus::Unsupported);
    assert!(record.message.contains("Custom executable"));
}

#[tokio::test]
async fn byte_lag_can_replay_every_durable_event_including_oversized_payload() {
    let host = Host::start().await;
    let thread = host.thread();
    let mut slow = host.state.events.subscribe();
    let event = host
        .state
        .store
        .event_append(
            thread.id,
            None,
            EventPayload::AssistantTextDelta { message_id: Uuid::now_v7(), origin: Default::default(), delta: "x".repeat(9 * 1024 * 1024) },
        )
        .unwrap();
    host.state.events.send(event.clone()).unwrap();
    assert!(matches!(slow.recv().await, Err(tokio::sync::broadcast::error::RecvError::Lagged(_))));
    let replay = host.state.store.events_after_bounded(Some(thread.id), 0, 500, 1024).unwrap();
    assert_eq!(replay.len(), 1);
    assert_eq!(replay[0].seq, event.seq);
    assert_eq!(serde_json::to_value(&replay[0]).unwrap(), serde_json::to_value(&event).unwrap());
    for n in 0..5 {
        host.state
            .store
            .event_append(
                thread.id,
                None,
                EventPayload::AssistantTextDelta {
                    message_id: Uuid::now_v7(),
                    origin: Default::default(),
                    delta: format!("{n}{}", "y".repeat(900)),
                },
            )
            .unwrap();
    }
    let mut cursor = event.seq;
    let mut recovered = 0;
    loop {
        let batch = host.state.store.events_after_bounded(Some(thread.id), cursor, 500, 1200).unwrap();
        if batch.is_empty() {
            break;
        }
        assert_eq!(batch.len(), 1);
        cursor = batch[0].seq;
        recovered += 1;
    }
    assert_eq!(recovered, 5);
}

// Shared unchanged with the before worktree. vmmap samples THIS test process only.
#[tokio::test]
#[ignore = "manual native memory comparison"]
async fn memory_broadcast_fixture() {
    fn sample(stage: &str) {
        let result = std::process::Command::new("/usr/bin/vmmap").args(["-summary", &std::process::id().to_string()]).output().unwrap();
        let output = String::from_utf8_lossy(&result.stdout);
        let footprint = output.lines().find(|line| line.starts_with("Physical footprint:")).unwrap_or("unavailable");
        println!("{}", serde_json::json!({"sample": stage, "footprint": footprint}));
    }
    let host = Host::start().await;
    let thread = host.thread();
    let mut slow = host.state.events.subscribe();
    sample("startup");
    for n in 0..2048 {
        let event = host
            .state
            .store
            .event_append(
                thread.id,
                None,
                EventPayload::AssistantTextDelta {
                    message_id: Uuid::now_v7(),
                    origin: Default::default(),
                    delta: format!("{n:08}{}", "x".repeat(32760)),
                },
            )
            .unwrap();
        host.state.events.send(event).unwrap();
    }
    sample("slow-subscriber");
    let mut retained = 0;
    loop {
        match slow.try_recv() {
            Ok(_) => retained += 1,
            Err(tokio::sync::broadcast::error::TryRecvError::Lagged(_)) => continue,
            Err(_) => break,
        }
    }
    let mut cursor = 0;
    let mut recovered = 0;
    loop {
        let batch = host.state.store.events_after(Some(thread.id), cursor, 32).unwrap();
        if batch.is_empty() {
            break;
        }
        for event in batch {
            assert!(event.seq > cursor);
            cursor = event.seq;
            recovered += 1;
        }
    }
    assert_eq!(recovered, 2048);
    println!("{}", serde_json::json!({"retainedEvents": retained, "recoveredEvents": recovered}));
    sample("recovered");
}

#[tokio::test]
async fn previews_share_auth_and_path_checks_and_originals_remain_exact() {
    let host = Host::start().await;
    let thread = host.thread();
    let http = reqwest::Client::new();
    let url = format!("{}/threads/{}/image", host.url, thread.id);
    for format in [image::ImageFormat::Png, image::ImageFormat::Jpeg, image::ImageFormat::Gif, image::ImageFormat::WebP] {
        let image = image::DynamicImage::new_rgb8(1800, 600);
        let mut bytes = std::io::Cursor::new(Vec::new());
        image.write_to(&mut bytes, format).unwrap();
        let name = format!("preview.{}", format.extensions_str()[0]);
        std::fs::write(host.root.join(&name), bytes.get_ref()).unwrap();
        let query = [("path", name.as_str()), ("preview", "true")];
        assert_eq!(http.get(&url).query(&query).send().await.unwrap().status(), reqwest::StatusCode::UNAUTHORIZED);
        let response = http.get(&url).bearer_auth(&host.state.bootstrap_token).query(&query).send().await.unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::OK);
        assert_eq!(response.headers()["content-type"], "image/png");
        let preview = image::load_from_memory(&response.bytes().await.unwrap()).unwrap();
        assert_eq!(preview.width(), 560);
        assert!(preview.height() <= 352);
        let original = http.get(&url).bearer_auth(&host.state.bootstrap_token).query(&[("path", name.as_str())]).send().await.unwrap();
        assert_eq!(original.bytes().await.unwrap().as_ref(), bytes.get_ref());
        // Desktop builds up to 0.1.9 spell the flag `1`; `0` is the original.
        let numeric = http
            .get(&url)
            .bearer_auth(&host.state.bootstrap_token)
            .query(&[("path", name.as_str()), ("preview", "1")])
            .send()
            .await
            .unwrap();
        assert_eq!(numeric.status(), reqwest::StatusCode::OK);
        assert_eq!(image::load_from_memory(&numeric.bytes().await.unwrap()).unwrap().width(), 560);
        let off = http
            .get(&url)
            .bearer_auth(&host.state.bootstrap_token)
            .query(&[("path", name.as_str()), ("preview", "0")])
            .send()
            .await
            .unwrap();
        assert_eq!(off.bytes().await.unwrap().as_ref(), bytes.get_ref());
    }
    let unknown =
        http.get(&url).bearer_auth(&host.state.bootstrap_token).query(&[("path", "preview.png"), ("preview", "yes")]).send().await.unwrap();
    assert_eq!(unknown.status(), reqwest::StatusCode::BAD_REQUEST);
    // A file outside is judged by its content like any other: this one is not an image.
    let outside = outside_folder().join("outside.png");
    std::fs::write(&outside, b"image").unwrap();
    let refused = http
        .get(&url)
        .bearer_auth(&host.state.bootstrap_token)
        .query(&[("path", outside.to_str().unwrap()), ("preview", "true")])
        .send()
        .await
        .unwrap();
    assert_eq!(refused.status(), reqwest::StatusCode::UNSUPPORTED_MEDIA_TYPE);
}

#[tokio::test]
async fn artifacts_paginate_receipts_and_confine_isolated_previews() {
    let host = Host::start().await;
    let thread = host.thread();
    let client = host.client().await;
    let file = host.root.join("demo.html");
    std::fs::write(&file, "<button onclick=\"this.textContent='Clicked'\">Click</button>").unwrap();
    let mut seqs = Vec::new();
    for index in 0..3 {
        let id = format!("artifact-{index}");
        let event = host
            .state
            .store
            .event_append(
                thread.id,
                None,
                EventPayload::ToolCallStarted {
                    call: ToolCall { id: id.clone(), name: "Artifact".into(), input: json!({"file_path":"demo.html"}), parent_id: None },
                    origin: EventOrigin::Root,
                },
            )
            .unwrap();
        seqs.push(event.seq);
        if index != 2 {
            host.state
                .store
                .event_append(
                    thread.id,
                    None,
                    EventPayload::ToolCallCompleted {
                        tool_call_id: id,
                        output: json!({"url":"https://claude.ai/public/artifacts/example"}),
                        output_omitted: false,
                        stream_recoverable: false,
                        is_error: index == 1,
                        result_unknown: false,
                    },
                )
                .unwrap();
        }
    }
    // Replayed completion receipts must not duplicate gallery rows or consume its page limit.
    host.state
        .store
        .event_append(
            thread.id,
            None,
            EventPayload::ToolCallCompleted {
                tool_call_id: "artifact-1".into(),
                output: json!({"url":"https://claude.ai/public/artifacts/example"}),
                output_omitted: false,
                stream_recoverable: false,
                is_error: true,
                result_unknown: false,
            },
        )
        .unwrap();
    let page = client.call::<ArtifactsList>(ArtifactsListParams { thread_id: thread.id, before_seq: None, limit: 2 }).await.unwrap();
    assert_eq!(page.artifacts.len(), 2);
    assert_eq!(page.artifacts[0].seq, seqs[2]);
    assert!(page.artifacts[0].output.is_none());
    assert!(page.artifacts[1].is_error);
    let older = client
        .call::<ArtifactsList>(ArtifactsListParams { thread_id: thread.id, before_seq: page.next_before_seq, limit: 2 })
        .await
        .unwrap();
    assert_eq!(older.artifacts.len(), 1);
    assert_eq!(older.artifacts[0].seq, seqs[0]);
    assert!(older.next_before_seq.is_none());
    let source =
        client.call::<ArtifactRead>(ArtifactReadParams { thread_id: thread.id, path: file.to_string_lossy().into_owned() }).await.unwrap();
    assert!(source.content.contains("Clicked"));
    for path in ["../outside.html", "/etc/passwd", "state.sqlite"] {
        assert!(client.call::<ArtifactRead>(ArtifactReadParams { thread_id: thread.id, path: path.into() }).await.is_err());
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink("/etc/passwd", host.root.join("escape.html")).unwrap();
        assert!(client.call::<ArtifactRead>(ArtifactReadParams { thread_id: thread.id, path: "escape.html".into() }).await.is_err());
    }
    let preview = client.call::<ArtifactPreview>(ArtifactReadParams { thread_id: thread.id, path: "demo.html".into() }).await.unwrap();
    let url = format!("{}/artifact-preview/{}", host.url, preview.ticket);
    let http = reqwest::Client::new();
    let response = http.get(&url).send().await.unwrap();
    assert_eq!(response.status(), 200);
    let policy = response.headers()["content-security-policy"].to_str().unwrap();
    assert!(policy.contains("sandbox allow-scripts"));
    assert!(policy.contains("connect-src 'none'"));
    assert!(!policy.contains("allow-same-origin"));
    assert_eq!(response.headers()["cache-control"], "no-store");
    assert!(response.text().await.unwrap().contains("Clicked"));
    assert_eq!(http.get(url).send().await.unwrap().status(), 404);
}

#[tokio::test]
async fn integration_mutations_require_operation_scopes_before_provider_execution() {
    let host = Host::start().await;
    let thread = host.thread();
    let token = "read-only-fixture-token";
    host.state.store.token_insert(Uuid::now_v7(), &crate::auth::hash(token), "read-only", &[Scope::OrchestrationRead]).unwrap();
    let client = Client::connect(&Endpoint { url: format!("{}/ws", host.url.replace("http:", "ws:")), token: token.into() }).await.unwrap();
    let change = client
        .call::<IntegrationChange>(IntegrationChangeParams {
            project_id: thread.project_id,
            provider: ProviderKind::ClaudeCode,
            id: "fixture@mock".into(),
            kind: IntegrationKind::Plugin,
            scope: None,
            action: IntegrationAction::Install,
        })
        .await
        .unwrap_err();
    assert!(change.to_string().contains("scope"), "{change}");
    let login = client.call::<IntegrationLogin>(IntegrationLoginParams { thread_id: thread.id, name: "fixture".into() }).await.unwrap_err();
    assert!(login.to_string().contains("scope"), "{login}");
}

#[tokio::test]
async fn cached_history_pages_match_full_history_and_keep_their_sequence_barrier() {
    let host = Host::start().await;
    let thread = host.thread();
    for index in 0..240 {
        host.state
            .store
            .event_append(
                thread.id,
                Some(thread.id),
                EventPayload::ProviderNotice {
                    data: None,
                    level: NoticeLevel::Info,
                    text: format!("Entry {index}: {}", "readable tool output ".repeat(100)),
                    problem: None,
                },
            )
            .unwrap();
    }
    let client = host.client().await;
    let params = ThreadsGetParams { thread_id: thread.id, transcript_limit: Some(60), ..Default::default() };
    let recent = client.call::<ThreadsGet>(params.clone()).await.unwrap();
    assert_eq!(recent.transcript.len(), 60);
    let barrier = recent.thread.last_seq;
    let full =
        client.call::<ThreadsGet>(ThreadsGetParams { transcript_limit: None, through_seq: Some(barrier), ..params.clone() }).await.unwrap();
    host.state
        .store
        .event_append(
            thread.id,
            Some(thread.id),
            EventPayload::ProviderNotice { data: None, level: NoticeLevel::Info, text: "New live entry".into(), problem: None },
        )
        .unwrap();
    let mut collected = recent.transcript;
    let mut cursor = recent.next_before_seq;
    while let Some(before_seq) = cursor {
        let older = client
            .call::<ThreadsGet>(ThreadsGetParams { before_seq: Some(before_seq), through_seq: Some(barrier), ..params.clone() })
            .await
            .unwrap();
        assert_eq!(older.thread.last_seq, barrier);
        cursor = older.next_before_seq;
        let mut entries = older.transcript;
        entries.append(&mut collected);
        collected = entries;
    }
    assert_eq!(serde_json::to_value(collected).unwrap(), serde_json::to_value(full.transcript).unwrap());
    let current = client.call::<ThreadsGet>(params).await.unwrap();
    assert!(current.thread.last_seq > barrier);
    assert!(matches!(current.transcript.last(), Some(TranscriptEntry::Notice { text, .. }) if text == "New live entry"));
}

/// Shaped like a delegating thread: a prompt, then hundreds of subagent tool
/// rows in the same turn. Row pages of 120 ended inside the turn and added
/// nothing a reader could see; whole-turn pages bring each prompt with its work.
#[tokio::test]
async fn whole_turn_history_pages_add_whole_turns_and_leave_thread_state_out() {
    let host = Host::start().await;
    let thread = host.thread();
    let notice = |turn: Uuid, text: String| {
        host.state
            .store
            .event_append(thread.id, Some(turn), EventPayload::ProviderNotice { data: None, level: NoticeLevel::Info, text, problem: None })
            .unwrap();
    };
    let turns: Vec<Uuid> = (0..3).map(|_| Uuid::now_v7()).collect();
    for (index, turn) in turns.iter().enumerate() {
        let rows = if index == 1 { 900 } else { 5 };
        for row in 0..rows {
            notice(*turn, format!("turn {index} row {row}"));
        }
    }
    host.state
        .store
        .event_append(
            thread.id,
            Some(turns[2]),
            EventPayload::ProviderCommandsUpdated {
                commands: vec![ProviderCommand { name: "review".into(), description: "Review the change".into(), ..Default::default() }],
            },
        )
        .unwrap();
    let client = host.client().await;
    let params =
        ThreadsGetParams { thread_id: thread.id, transcript_limit: Some(3), include_tool_output: Some(false), ..Default::default() };
    let recent = client.call::<ThreadsGet>(params.clone()).await.unwrap();
    assert_eq!(recent.transcript.len(), 3);
    assert_eq!(recent.provider_commands.len(), 1);
    let barrier = recent.thread.last_seq;
    let full =
        client.call::<ThreadsGet>(ThreadsGetParams { transcript_limit: None, through_seq: Some(barrier), ..params.clone() }).await.unwrap();

    let page_turns = |page: &[TranscriptEntry]| {
        let mut ids: Vec<Uuid> = page
            .iter()
            .map(|entry| match entry {
                TranscriptEntry::Notice { turn_id, .. } => *turn_id,
                other => panic!("unexpected row {other:?}"),
            })
            .collect();
        ids.dedup();
        ids
    };
    let mut collected = recent.transcript;
    let mut cursor = recent.next_before_seq;
    let mut pages = Vec::new();
    while let Some(before_seq) = cursor {
        let older = client
            .call::<ThreadsGet>(ThreadsGetParams {
                before_seq: Some(before_seq),
                through_seq: Some(barrier),
                whole_turns: Some(true),
                transcript_only: Some(true),
                ..params.clone()
            })
            .await
            .unwrap();
        assert_eq!(older.thread.last_seq, barrier);
        assert!(older.provider_commands.is_empty() && older.runtime_tasks.is_empty() && older.pending_approvals.is_empty());
        pages.push(page_turns(&older.transcript));
        cursor = older.next_before_seq;
        let mut entries = older.transcript;
        entries.append(&mut collected);
        collected = entries;
    }
    // The first older page finishes the newest turn and reaches into the
    // 900-row turn, so it brings that whole turn too; then the oldest turn.
    assert_eq!(pages, [vec![turns[1], turns[2]], vec![turns[0]]]);
    assert_eq!(serde_json::to_value(collected).unwrap(), serde_json::to_value(full.transcript).unwrap());

    // Without the new fields an older page keeps the legacy shape.
    let legacy = client
        .call::<ThreadsGet>(ThreadsGetParams { before_seq: recent.next_before_seq, through_seq: Some(barrier), ..params })
        .await
        .unwrap();
    assert_eq!(legacy.transcript.len(), 3);
    assert_eq!(legacy.provider_commands.len(), 1);
}

/// Measure a search followed by opening the matching message over an
/// authenticated WebSocket. Both phases use the same events and connection.
#[tokio::test]
#[ignore]
async fn measure_history_search_and_open() {
    let host = Host::start().await;
    let template = host.thread();
    let store = &host.state.store;
    let mut expected = None;
    for index in 0..64 {
        let thread = Thread { id: Uuid::now_v7(), ..template.clone() };
        store.thread_upsert(&thread).unwrap();
        for position in 0..32 {
            let target = index == 10 && position == 4;
            let text = if target { "retry with backoff".to_owned() } else { "ordinary message ".repeat(40) };
            let event = store
                .event_append(
                    thread.id,
                    Some(Uuid::now_v7()),
                    EventPayload::TurnStarted {
                        message_id: Uuid::now_v7(),
                        message: UserMessage::text(text),
                        interaction_mode: Default::default(),
                    },
                )
                .unwrap();
            if target {
                expected = Some((thread.id, event.seq));
            }
        }
    }
    let client = host.client().await;
    for phase in ["pending", "indexed"] {
        if phase == "indexed" {
            while store.index_history_step().unwrap() {}
        }
        let mut samples = vec![];
        for _ in 0..21 {
            let start = std::time::Instant::now();
            let result = client
                .call::<ThreadsSearch>(ThreadsSearchParams {
                    all_projects: true,
                    query: Some("backoff".into()),
                    limit: 40,
                    ..Default::default()
                })
                .await
                .unwrap();
            let [hit] = result.threads.as_slice() else { panic!("expected one matching thread") };
            assert_eq!(Some((hit.thread.id, hit.matched_seq.unwrap())), expected);
            let page = client
                .call::<ThreadsRead>(ThreadsReadParams {
                    thread_id: hit.thread.id,
                    through_seq: hit.matched_seq,
                    message_seq: hit.matched_seq,
                    limit: 1,
                    before_seq: None,
                    text_offset: None,
                })
                .await
                .unwrap();
            samples.push(start.elapsed().as_secs_f64() * 1000.);
            assert_eq!(page.messages[0].text, "retry with backoff");
        }
        samples.sort_by(f64::total_cmp);
        eprintln!("{}", json!({"phase": phase, "runs": samples.len(), "median_ms": samples[10], "p95_ms": samples[19]}));
    }
}

/// Local wire workload; not a physical-device, WAN, CPU or energy benchmark.
#[tokio::test]
#[ignore]
async fn measure_remote_history_pages() {
    let host = Host::start().await;
    let thread = host.thread();
    for index in 0..2000 {
        host.state
            .store
            .event_append(
                thread.id,
                Some(thread.id),
                EventPayload::ProviderNotice {
                    data: None,
                    level: NoticeLevel::Info,
                    text: format!("Entry {index}: {}", "readable output ".repeat(400)),
                    problem: None,
                },
            )
            .unwrap();
    }
    let client = host.client().await;
    for (name, limit) in [
        ("recent-cold", Some(60)),
        ("recent-warm", Some(60)),
        ("earlier-warm", Some(120)),
        ("full-warm", None),
        ("recent-warm-repeat", Some(60)),
    ] {
        let start = std::time::Instant::now();
        let result = client
            .call::<ThreadsGet>(ThreadsGetParams { thread_id: thread.id, transcript_limit: limit, ..Default::default() })
            .await
            .unwrap();
        let elapsed = start.elapsed();
        eprintln!(
            "{}",
            json!({"workload": name, "rpc_ms": elapsed.as_secs_f64() * 1000.0, "response_bytes": serde_json::to_vec(&result).unwrap().len(), "entries": result.transcript.len()})
        );
    }
}

#[tokio::test]
async fn chat_file_links_read_the_connected_thread_workspace() {
    let host = Host::start().await;
    let mut thread = host.thread();
    let worktree = host.root.join("worktree");
    std::fs::create_dir_all(worktree.join("docs")).unwrap();
    std::fs::write(host.root.join("2026-09-10-hermes-prompt.md"), "wrong project copy").unwrap();
    let content = "# Hermes prompt\n\nRead this from the conversation workspace.";
    std::fs::write(worktree.join("2026-09-10-hermes-prompt.md"), content).unwrap();
    std::fs::write(worktree.join("docs/My File.ts"), "const connected = true;\n").unwrap();
    std::fs::write(worktree.join("binary.bin"), b"\0binary").unwrap();
    std::fs::write(worktree.join(".env"), "PRIVATE=fixture").unwrap();
    thread.cwd = worktree.to_string_lossy().into_owned();
    host.state.store.thread_upsert(&thread).unwrap();
    let client = host.client().await;
    for path in [
        "2026-09-10-hermes-prompt.md".to_string(),
        "./docs/../2026-09-10-hermes-prompt.md".into(),
        worktree.join("2026-09-10-hermes-prompt.md").to_string_lossy().into_owned(),
    ] {
        let file = client
            .call::<ThreadFileRead>(ThreadFileReadParams {
                thread_id: thread.id,
                path,
                max_bytes: 128000,
                if_version: None,
                encoding: None,
            })
            .await
            .unwrap();
        assert_eq!(file.content, content);
        assert!(!file.truncated);
    }
    let code = client
        .call::<ThreadFileRead>(ThreadFileReadParams {
            thread_id: thread.id,
            path: "docs/My File.ts".into(),
            max_bytes: 5,
            if_version: None,
            encoding: None,
        })
        .await
        .unwrap();
    assert_eq!(code.content, "const");
    assert!(code.truncated);
    assert!(
        client
            .call::<ThreadFileRead>(ThreadFileReadParams {
                thread_id: thread.id,
                path: "binary.bin".into(),
                max_bytes: 128000,
                if_version: None,
                encoding: None
            })
            .await
            .unwrap()
            .binary
    );
    for path in ["../2026-09-10-hermes-prompt.md", ".env", "missing.md"] {
        assert!(
            client
                .call::<ThreadFileRead>(ThreadFileReadParams {
                    thread_id: thread.id,
                    path: path.into(),
                    max_bytes: 128000,
                    if_version: None,
                    encoding: None
                })
                .await
                .is_err()
        );
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(host.root.join("2026-09-10-hermes-prompt.md"), worktree.join("escape.md")).unwrap();
        assert!(
            client
                .call::<ThreadFileRead>(ThreadFileReadParams {
                    thread_id: thread.id,
                    path: "escape.md".into(),
                    max_bytes: 128000,
                    if_version: None,
                    encoding: None
                })
                .await
                .is_err()
        );
    }
    // Saving goes through the same workspace; a stale version is a conflict.
    let code = client
        .call::<ThreadFileRead>(ThreadFileReadParams {
            thread_id: thread.id,
            path: "docs/My File.ts".into(),
            max_bytes: 128000,
            if_version: None,
            encoding: None,
        })
        .await
        .unwrap();
    let saved = client
        .call::<ThreadFileWrite>(ThreadFileWriteParams {
            thread_id: thread.id,
            path: "docs/My File.ts".into(),
            content: "const connected = false;\n".into(),
            expected_version: code.version.clone(),
            encoding: None,
            convert_to_utf8: false,
        })
        .await
        .unwrap();
    assert_eq!(std::fs::read_to_string(worktree.join("docs/My File.ts")).unwrap(), "const connected = false;\n");
    let stale = client
        .call::<ThreadFileWrite>(ThreadFileWriteParams {
            thread_id: thread.id,
            path: "docs/My File.ts".into(),
            content: "lost".into(),
            expected_version: code.version,
            encoding: None,
            convert_to_utf8: false,
        })
        .await
        .unwrap_err()
        .to_string();
    assert!(stale.contains(&format!("code {}", codes::CONFLICT)), "{stale}");
    for path in [".env", "../2026-09-10-hermes-prompt.md"] {
        assert!(
            client
                .call::<ThreadFileWrite>(ThreadFileWriteParams {
                    thread_id: thread.id,
                    path: path.into(),
                    content: "x".into(),
                    expected_version: None,
                    encoding: None,
                    convert_to_utf8: false
                })
                .await
                .is_err()
        );
    }
    let unchanged = client
        .call::<ThreadFileRead>(ThreadFileReadParams {
            thread_id: thread.id,
            path: "docs/My File.ts".into(),
            max_bytes: 128000,
            if_version: Some(saved.version),
            encoding: None,
        })
        .await
        .unwrap();
    assert!(unchanged.unchanged);
    let other = Host::start().await;
    assert!(
        other
            .client()
            .await
            .call::<ThreadFileRead>(ThreadFileReadParams {
                thread_id: thread.id,
                path: "2026-09-10-hermes-prompt.md".into(),
                max_bytes: 128000,
                if_version: None,
                encoding: None,
            })
            .await
            .is_err()
    );
}

#[tokio::test]
async fn tool_hydration_preserves_snapshot_and_reused_call_identity_over_real_rpc() {
    let host = Host::start().await;
    let thread = host.thread();
    let store = &host.state.store;
    let turn = TurnId::new_v4();
    let append = |payload| store.event_append(thread.id, Some(turn), payload).unwrap();
    append(EventPayload::TurnStarted {
        message_id: MessageId::new_v4(),
        message: UserMessage::text("fixture"),
        interaction_mode: Default::default(),
    });
    let start = || EventPayload::ToolCallStarted {
        call: ToolCall { id: "reused:é😀".into(), name: "Read".into(), input: json!({}), parent_id: None },
        origin: EventOrigin::Root,
    };
    let first = append(start()).seq;
    let a = json!({"stdout": "first é😀\n".repeat(1000)});
    let barrier = append(EventPayload::ToolCallCompleted {
        tool_call_id: "reused:é😀".into(),
        output: a.clone(),
        output_omitted: false,
        stream_recoverable: false,
        is_error: true,
        result_unknown: false,
    })
    .seq;
    let corrected = json!({"stdout": "corrected é😀\n".repeat(1000)});
    append(EventPayload::ToolCallCompleted {
        tool_call_id: "reused:é😀".into(),
        output: corrected.clone(),
        output_omitted: false,
        stream_recoverable: false,
        is_error: false,
        result_unknown: false,
    });
    let second = append(start()).seq;
    let b = json!({"stdout": "second é😀\n".repeat(1000)});
    append(EventPayload::ToolCallCompleted {
        tool_call_id: "reused:é😀".into(),
        output: b.clone(),
        output_omitted: false,
        stream_recoverable: false,
        is_error: false,
        result_unknown: false,
    });
    let client = host.client().await;
    let params = ThreadsGetParams { thread_id: thread.id, transcript_limit: Some(60), through_seq: Some(barrier), ..Default::default() };
    let historical = client.call::<ThreadsGet>(params.clone()).await.unwrap();
    assert!(
        matches!(historical.transcript.last(), Some(TranscriptEntry::ToolCall { output: Some(value), is_error: true, output_omitted: false, .. }) if value == &a)
    );
    let omitted = client.call::<ThreadsGet>(ThreadsGetParams { include_tool_output: Some(false), ..params }).await.unwrap();
    assert!(matches!(omitted.transcript.last(), Some(TranscriptEntry::ToolCall { output: None, output_omitted: true, .. })));
    let exact = ThreadsToolOutputParams {
        thread_id: thread.id,
        tool_call_id: "reused:é😀".into(),
        start_seq: Some(first),
        through_seq: Some(barrier),
        include_tool_stream: None,
    };
    let result = client.call::<ThreadsToolOutput>(exact.clone()).await.unwrap();
    assert_eq!(result.output, a);
    assert!(result.is_error);
    let current = client.call::<ThreadsGet>(ThreadsGetParams { thread_id: thread.id, ..Default::default() }).await.unwrap();
    let outputs: Vec<_> = current
        .transcript
        .iter()
        .filter_map(|row| match row {
            TranscriptEntry::ToolCall { output, .. } => output.clone(),
            _ => None,
        })
        .collect();
    assert_eq!(outputs, [corrected, b]);
    assert!(client.call::<ThreadsToolOutput>(ThreadsToolOutputParams { start_seq: Some(second), ..exact.clone() }).await.is_err());
    assert!(client.call::<ThreadsToolOutput>(ThreadsToolOutputParams { start_seq: Some(-1), ..exact.clone() }).await.is_err());
    assert!(client.call::<ThreadsToolOutput>(ThreadsToolOutputParams { thread_id: host.thread().id, ..exact.clone() }).await.is_err());
    // Reopening the real migrated database preserves lookup semantics.
    let reopened = koko_store::Store::open(&host.state.paths.db).unwrap();
    assert_eq!(reopened.tool_call_output_through(thread.id, &exact.tool_call_id, Some(first), barrier).unwrap(), Some((a, true)));
    store.project_delete(thread.project_id).unwrap();
    assert!(client.call::<ThreadsToolOutput>(exact).await.is_err(), "deleted content is not resurrected");
}

#[tokio::test]
async fn previews_open_serve_grant_and_close_over_rpc_and_http() {
    let host = Host::start().await;
    let mut thread = host.thread();
    let client = host.client().await;
    // The fixture project is the data directory itself, which is never served:
    // its pages ask for a folder that cannot be granted.
    std::fs::write(host.root.join("in-data.html"), "<p>x</p>").unwrap();
    let in_data = client
        .call::<PreviewOpen>(PreviewOpenParams { thread_id: thread.id, target: "in-data.html".into(), allow_folder: true, proxy: false })
        .await;
    assert!(in_data.is_err(), "the data directory (daemon.token) is never a preview root");
    // Work in a project folder outside the data directory from here on.
    let project = scratch_base().join(format!("preview-e2e-project-{}", Uuid::now_v7()));
    std::fs::create_dir_all(&project).unwrap();
    let project = project.canonicalize().unwrap();
    thread.cwd = project.to_string_lossy().into_owned();
    host.state.store.thread_upsert(&thread).unwrap();
    let http = reqwest::Client::new();
    let get = |path: String| {
        let http = http.clone();
        let url = format!("{}{path}", host.url);
        async move { http.get(url).send().await.unwrap() }
    };
    let open = |target: &str, allow_folder: bool| {
        client.call::<PreviewOpen>(PreviewOpenParams { thread_id: thread.id, target: target.into(), allow_folder, proxy: false })
    };

    // Inside the project: no card, page plus relative assets load.
    std::fs::create_dir_all(project.join("mock")).unwrap();
    std::fs::write(project.join("mock/index.html"), "<html><head><link rel=stylesheet href=style.css></head><body>hi</body></html>")
        .unwrap();
    std::fs::write(project.join("mock/style.css"), "body{color:red}").unwrap();
    std::fs::write(project.join(".env"), "SECRET=1").unwrap();
    let inside = open("mock/index.html", false).await.unwrap();
    assert!(inside.needs_permission.is_none());
    let ticket = inside.ticket.clone().unwrap();
    let page_path = inside.path.clone().unwrap();
    assert_eq!(page_path, format!("/preview-files/{ticket}/mock/index.html"));
    let page = get(page_path.clone()).await;
    assert_eq!(page.status(), 200);
    assert!(page.headers()["content-security-policy"].to_str().unwrap().contains("sandbox allow-scripts allow-forms allow-modals"));
    assert!(page.text().await.unwrap().contains("koko-preview"), "bridge injected");
    let css = get(format!("/preview-files/{ticket}/mock/style.css")).await;
    assert_eq!(css.headers()["content-type"], "text/css; charset=utf-8");
    assert_eq!(get(format!("/preview-files/{ticket}/.env")).await.status(), 404);
    assert_eq!(get(format!("/preview-files/{ticket}/mock/%2e%2e/.env")).await.status(), 404);
    assert_eq!(get("/preview-files/not-a-ticket/mock/index.html".into()).await.status(), 404);

    // Closing revokes, and closing again is fine.
    client.call::<PreviewClose>(PreviewCloseParams { ticket: ticket.clone() }).await.unwrap();
    client.call::<PreviewClose>(PreviewCloseParams { ticket: ticket.clone() }).await.unwrap();
    assert_eq!(get(page_path).await.status(), 404);

    // Servers and external addresses are classified without tickets.
    match open("localhost:5173", false).await.unwrap().target {
        PreviewTargetInfo::Server { port, .. } => assert_eq!(port, 5173),
        other => panic!("{other:?}"),
    }
    assert!(matches!(open("https://example.com", false).await.unwrap().target, PreviewTargetInfo::External { .. }));
    for bad in ["javascript:alert(1)", "missing.html", "./mock/style.css"] {
        assert!(open(bad, false).await.is_err(), "{bad}");
    }

    // Proxy tickets exist only for live loopback listeners.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let live = format!("localhost:{}", listener.local_addr().unwrap().port());
    let proxied = client
        .call::<PreviewOpen>(PreviewOpenParams { thread_id: thread.id, target: live, allow_folder: false, proxy: true })
        .await
        .unwrap();
    assert_eq!(proxied.path.unwrap(), format!("/preview-proxy/{}/", proxied.ticket.unwrap()));
    drop(listener);
    // Never a proxy into the daemon's own API.
    let own = format!("localhost:{}", host.state.port.load(std::sync::atomic::Ordering::Relaxed));
    let own = client.call::<PreviewOpen>(PreviewOpenParams { thread_id: thread.id, target: own, allow_folder: false, proxy: true }).await;
    assert!(own.is_err(), "proxying the daemon itself must be refused");
    let closed = client
        .call::<PreviewOpen>(PreviewOpenParams { thread_id: thread.id, target: "localhost:1".into(), allow_folder: false, proxy: true })
        .await;
    assert!(closed.is_err());

    // Outside the project: a card first, then a persisted grant.
    // Under the build's target folder, not the system temp folder: macOS's `/private/var` is a system
    // folder that previews (rightly) refuse to grant.
    let outside = scratch_base().join(format!("preview-e2e-{}", Uuid::now_v7()));
    std::fs::create_dir_all(outside.join("deeper")).unwrap();
    let outside = outside.canonicalize().unwrap();
    std::fs::write(outside.join("page.html"), "<p>outside</p>").unwrap();
    std::fs::write(outside.join("deeper/other.html"), "<p>deeper</p>").unwrap();
    let page = outside.join("page.html").to_string_lossy().into_owned();
    let asked = open(&page, false).await.unwrap();
    assert!(asked.ticket.is_none() && asked.path.is_none());
    assert_eq!(asked.needs_permission, Some(PreviewFolderRequest { folder: outside.to_string_lossy().into_owned(), grantable: true }));
    assert!(host.state.settings.get().preview_allowed_folders.is_empty());
    let granted = open(&page, true).await.unwrap();
    assert_eq!(get(granted.path.unwrap()).await.status(), 200);
    assert_eq!(host.state.settings.get().preview_allowed_folders, vec![outside.to_string_lossy().into_owned()]);
    // Survives a restart, covers descendants, shows no card again.
    let reloaded = crate::settings::SettingsStore::load(&host.state.paths.settings).unwrap();
    assert_eq!(reloaded.get().preview_allowed_folders, vec![outside.to_string_lossy().into_owned()]);
    assert!(open(&page, false).await.unwrap().needs_permission.is_none());
    let nested = open(&outside.join("deeper/other.html").to_string_lossy(), false).await.unwrap();
    assert!(nested.needs_permission.is_none() && nested.ticket.is_some());
    // Non-grantable folders stay refused even when the user said yes.
    let refused = open("/etc/hosts", true).await.unwrap_err().to_string();
    assert!(!refused.is_empty());
    let _ = std::fs::remove_dir_all(&project);
    let _ = std::fs::remove_dir_all(&outside);
}

#[tokio::test]
async fn the_coordinator_and_project_brief_work_over_rpc() {
    let host = Host::start().await;
    let project_id = host.thread().project_id;
    let client = host.client().await;
    assert!(client.call::<CoordinatorGet>(CoordinatorGetParams { project_id }).await.unwrap().is_none());

    let open = |brief: Option<&str>| CoordinatorOpenParams {
        project_id,
        provider: ProviderInstance::default_for(ProviderKind::ClaudeCode),
        model: None,
        effort: None,
        permission_mode: None,
        opening_message: None,
        initial_brief: brief.map(str::to_owned),
        thread_id: None,
        message_id: None,
    };
    // The user's brief exists before the Coordinator does, so no setup interview starts a real agent.
    client
        .call::<NotesCreate>(NotesCreateParams {
            scope: NoteScope::Project,
            project_id: Some(project_id),
            title: None,
            body: Some("Ship it carefully.".into()),
            project_role: Some(ProjectNoteRole::Brief),
            category: None,
        })
        .await
        .unwrap();
    let opened = client.call::<CoordinatorOpen>(open(None)).await.unwrap();
    assert!(opened.created && opened.thread.coordinator_project_id == Some(project_id));
    let again = client.call::<CoordinatorOpen>(open(None)).await.unwrap();
    assert!(!again.created && again.thread.id == opened.thread.id);
    assert_eq!(client.call::<CoordinatorGet>(CoordinatorGetParams { project_id }).await.unwrap().unwrap().id, opened.thread.id);

    // The brief is a pinned project note with a role; the user edits it through the notes RPCs.
    let notes = client.call::<NotesList>(NotesListParams::default()).await.unwrap().notes;
    let brief = notes.iter().find(|note| note.project_role == Some(ProjectNoteRole::Brief)).expect("the brief note");
    assert!(brief.pinned && brief.project_id == Some(project_id) && brief.created_by_thread.is_none());
    let second = client
        .call::<NotesCreate>(NotesCreateParams {
            scope: NoteScope::Project,
            project_id: Some(project_id),
            title: None,
            body: Some("Another".into()),
            project_role: Some(ProjectNoteRole::Brief),
            category: None,
        })
        .await
        .unwrap_err()
        .to_string();
    assert!(second.contains("already has that note"), "{second}");
    let edited = client
        .call::<NotesUpdate>(NotesUpdateParams {
            id: Some(brief.id),
            thread_id: None,
            expected_revision: brief.revision,
            title: None,
            body: Some("Ship it carefully, and propose first.".into()),
            category: None,
            clear_category: false,
        })
        .await
        .unwrap();
    assert_eq!(edited.summary.project_role, Some(ProjectNoteRole::Brief));
    let delete = client.call::<NotesDelete>(NotesIdParams { id: brief.id }).await.unwrap_err().to_string();
    assert!(delete.contains("cannot be deleted"), "{delete}");

    // The switch that shares the brief with every thread.
    let update = |on| ProjectsUpdateParams {
        project_id,
        name: None,
        worktrees_default: None,
        task_prefix: None,
        brief_in_all_threads: on,
        coordinator: None,
        space_id: None,
        members: None,
        worktree_copy: None,
        instructions_offer_dismissed: None,
        worktree_seed: None,
    };
    assert!(!client.call::<ProjectsUpdate>(update(None)).await.unwrap().brief_in_all_threads);
    assert!(client.call::<ProjectsUpdate>(update(Some(true))).await.unwrap().brief_in_all_threads);
    assert!(client.call::<ProjectsUpdate>(update(None)).await.unwrap().brief_in_all_threads, "absent leaves the switch alone");
    assert!(!client.call::<ProjectsUpdate>(update(Some(false))).await.unwrap().brief_in_all_threads);

    // Archiving the Coordinator frees the slot; the old collaboration methods are gone.
    client.call::<ThreadsArchive>(ThreadsArchiveParams { thread_id: opened.thread.id, seen_last_seq: None }).await.unwrap();
    assert!(client.call::<CoordinatorGet>(CoordinatorGetParams { project_id }).await.unwrap().is_none());
    let gone =
        client.call_raw("collaboration.coordinator.get", serde_json::json!({"project_id": project_id})).await.unwrap_err().to_string();
    assert!(gone.contains("-32601") || gone.to_lowercase().contains("method"), "{gone}");
}

#[tokio::test]
async fn project_coordinator_overrides_are_set_kept_and_cleared_over_rpc() {
    let host = Host::start().await;
    let project_id = host.thread().project_id;
    let client = host.client().await;
    let update = |extra: Value| {
        let mut params = json!({ "project_id": project_id });
        params.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        let client = &client;
        async move { client.call_raw(ProjectsUpdate::NAME, params).await.map(|value| serde_json::from_value::<Project>(value).unwrap()) }
    };
    assert!(update(json!({})).await.unwrap().coordinator.is_none());

    let set = update(json!({ "coordinator": {
        "lead_autonomy": "propose_first",
        "lead_max_children": 3,
        "role_defaults": { "review": { "provider": { "kind": "codex", "instance": "default" }, "model": "m" } }
    } }))
    .await
    .unwrap();
    let overrides = set.coordinator.clone().expect("the override");
    assert_eq!((overrides.lead_autonomy, overrides.lead_max_children), (Some(LeadAutonomy::ProposeFirst), Some(3)));
    assert_eq!(overrides.role_defaults[&DelegationRole::Review].model.as_deref(), Some("m"));
    assert_eq!(overrides.lead_workspace, None);

    // Absent leaves it; an object replaces it as a whole; null removes it.
    assert_eq!(update(json!({ "name": "Renamed" })).await.unwrap().coordinator, set.coordinator);
    let replaced = update(json!({ "coordinator": { "lead_workspace": "worktree" } })).await.unwrap().coordinator.unwrap();
    assert_eq!((replaced.lead_workspace, replaced.lead_autonomy), (Some(DelegationWorkspace::Worktree), None));
    assert!(update(json!({ "coordinator": null })).await.unwrap().coordinator.is_none());
    assert!(
        client
            .call::<ProjectsList>(ProjectsListParams::default())
            .await
            .unwrap()
            .projects
            .iter()
            .all(|project| project.coordinator.is_none())
    );

    // Overrides the daemon could not honor are refused with a way forward.
    for bad in [json!({ "lead_max_children": 99 }), json!({ "role_defaults": { "general": { "model": "m" } } })] {
        let error = update(json!({ "coordinator": bad })).await.unwrap_err().to_string();
        assert!(error.contains(&format!("code {}", codes::INVALID_PARAMS)), "{error}");
    }
    // Global defaults are validated the same way.
    let mut settings = client.call::<SettingsGet>(Empty {}).await.unwrap();
    settings.orchestration.role_defaults.insert(DelegationRole::General, RoleDefault { model: Some("m".into()), ..Default::default() });
    assert!(client.call::<SettingsUpdate>(SettingsUpdateParams { settings, base: None }).await.is_err());
}

/// A folder in the home folder for one test, removed when it ends.
struct HomeFolder(std::path::PathBuf);

impl Drop for HomeFolder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

// ADE-122: "if it shows an image then show the image regardless of path". Absolute and `~/` references outside the
// thread's folder render; what is refused is a file that is not an image, a folder, and a path with nothing there.
#[tokio::test]
async fn the_image_route_serves_images_by_content_from_any_path() {
    let host = Host::start().await;
    let thread = host.thread();
    let http = reqwest::Client::new();
    let url = format!("{}/threads/{}/image", host.url, thread.id);
    let get = |path: String| {
        let request = http.get(&url).bearer_auth(&host.state.bootstrap_token).query(&[("path", path)]);
        async move {
            let response = request.send().await.unwrap();
            let media = response.headers().get("content-type").and_then(|value| value.to_str().ok()).map(str::to_string);
            (response.status(), media)
        }
    };
    let png = b"\x89PNG\r\n\x1a\nfixture";
    // Absolute, in another checkout: no message names it.
    let elsewhere = outside_folder();
    std::fs::write(elsewhere.join("shot.png"), png).unwrap();
    assert_eq!(get(elsewhere.join("shot.png").to_string_lossy().into()).await, (reqwest::StatusCode::OK, Some("image/png".into())));
    // A JPEG named `.png` is served as what it is.
    std::fs::write(elsewhere.join("photo.png"), [0xff, 0xd8, 0xff, 0xe0, 0, 0]).unwrap();
    assert_eq!(get(elsewhere.join("photo.png").to_string_lossy().into()).await.1.as_deref(), Some("image/jpeg"));
    // `~/`, in the home folder.
    let home = directories::BaseDirs::new().unwrap().home_dir().to_path_buf();
    let folder = HomeFolder(home.join(format!(".koko-image-route-test-{}", Uuid::now_v7())));
    std::fs::create_dir_all(&folder.0).unwrap();
    std::fs::write(folder.0.join("home shot.png"), png).unwrap();
    let name = folder.0.file_name().unwrap().to_string_lossy().to_string();
    assert_eq!(get(format!("~/{name}/home shot.png")).await.0, reqwest::StatusCode::OK);
    // Not an image by content: refused, outside or not.
    std::fs::write(elsewhere.join("notes.png"), b"SECRET=1").unwrap();
    assert_eq!(get(elsewhere.join("notes.png").to_string_lossy().into()).await.0, reqwest::StatusCode::UNSUPPORTED_MEDIA_TYPE);
    std::fs::write(folder.0.join("config"), b"token = 1").unwrap();
    assert_eq!(get(format!("~/{name}/config")).await.0, reqwest::StatusCode::UNSUPPORTED_MEDIA_TYPE);
    // Missing, or a folder: 404.
    assert_eq!(get(elsewhere.join("missing.png").to_string_lossy().into()).await.0, reqwest::StatusCode::NOT_FOUND);
    assert_eq!(get("../no-such-folder/x.png".into()).await.0, reqwest::StatusCode::NOT_FOUND);
    assert_eq!(get(elsewhere.to_string_lossy().into()).await.0, reqwest::StatusCode::NOT_FOUND);
    // A thread whose folder is gone (a removed worktree) still shows an absolute reference.
    let mut gone = thread.clone();
    gone.id = Uuid::now_v7();
    gone.cwd = elsewhere.join("removed-worktree").to_string_lossy().to_string();
    host.state.store.thread_upsert(&gone).unwrap();
    let response = http
        .get(format!("{}/threads/{}/image", host.url, gone.id))
        .bearer_auth(&host.state.bootstrap_token)
        .query(&[("path", elsewhere.join("shot.png").to_string_lossy().as_ref())])
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
}

// ---- spaces ----

async fn next_spaces_changed(client: &Client) -> SpacesChangedNotification {
    let mut notifications = client.notifications.lock().await;
    loop {
        let notification =
            tokio::time::timeout(Duration::from_secs(3), futures::StreamExt::next(&mut *notifications)).await.unwrap().unwrap();
        if notification.method == SPACES_CHANGED_NOTIFICATION {
            return serde_json::from_value(notification.params).unwrap();
        }
    }
}

fn add_params(path: &std::path::Path, space_id: Option<SpaceId>) -> ProjectsAddParams {
    ProjectsAddParams { path: path.to_string_lossy().into_owned(), name: None, space_id, kind: None, members: None }
}

fn space_create(name: &str) -> SpacesCreateParams {
    SpacesCreateParams { name: name.into(), color: None, logo: None }
}

fn space_update(space_id: SpaceId) -> SpacesUpdateParams {
    SpacesUpdateParams { space_id, name: None, color: None, logo: None }
}

async fn rpc_error<M: Method>(client: &Client, params: M::Params) -> String {
    client.call_raw(M::NAME, serde_json::to_value(params).unwrap()).await.unwrap_err().to_string()
}

impl Host {
    /// Store raw bytes as an uploaded asset, as `POST /assets` would.
    fn asset(&self, name: &str, media_type: &str, bytes: &[u8]) -> AssetId {
        let id = Uuid::now_v7();
        std::fs::create_dir_all(&self.state.paths.assets).unwrap();
        std::fs::write(self.state.paths.assets.join(id.to_string()), bytes).unwrap();
        let info =
            AssetInfo { id, name: name.into(), media_type: media_type.into(), size: bytes.len() as u64, created_at: chrono::Utc::now() };
        self.state.store.asset_insert(&info).unwrap();
        id
    }
}

fn encoded(format: image::ImageFormat, width: u32, height: u32) -> Vec<u8> {
    let mut out = std::io::Cursor::new(Vec::new());
    image::DynamicImage::ImageRgb8(image::RgbImage::from_pixel(width, height, image::Rgb([200, 30, 30])))
        .write_to(&mut out, format)
        .unwrap();
    out.into_inner()
}

#[tokio::test]
async fn spaces_are_created_updated_and_announced() {
    let host = Host::start().await;
    let desktop = host.client().await;
    let phone = host.client().await;

    let initial = desktop.call::<SpacesList>(Empty {}).await.unwrap().spaces;
    assert_eq!(initial.len(), 1);
    assert_eq!(initial[0].name, "Personal");
    // A completed WebSocket handshake does not mean the server's connection task
    // has registered its notification receivers yet. An RPC response on this
    // client is the readiness barrier before another client changes the spaces.
    let phone_initial = phone.call::<SpacesList>(Empty {}).await.unwrap().spaces;
    assert_eq!(phone_initial[0].id, initial[0].id);

    let work = desktop.call::<SpacesCreate>(space_create("  Work  ")).await.unwrap();
    assert_eq!((work.name.as_str(), work.position, work.logo.clone()), ("Work", 1, SpaceLogo::Initials));
    assert_eq!(work.color, SpaceColor::Blue, "the first swatch no space uses");
    let announced = next_spaces_changed(&phone).await;
    assert_eq!(announced.spaces.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(), ["Personal", "Work"]);

    let updated = desktop
        .call::<SpacesUpdate>(SpacesUpdateParams {
            name: Some("Office".into()),
            color: Some(SpaceColor::Amber),
            logo: Some(SpaceLogo::Icon { icon: "briefcase".into() }),
            ..space_update(work.id)
        })
        .await
        .unwrap();
    assert_eq!(
        (updated.name.as_str(), updated.color, updated.logo),
        ("Office", SpaceColor::Amber, SpaceLogo::Icon { icon: "briefcase".into() })
    );
    assert_eq!(next_spaces_changed(&phone).await.spaces[1].name, "Office");

    let duplicate = rpc_error::<SpacesCreate>(&desktop, space_create("PERSONAL")).await;
    assert!(duplicate.contains("You already have a space named PERSONAL."), "{duplicate}");
    let empty = rpc_error::<SpacesCreate>(&desktop, space_create("   ")).await;
    assert!(empty.contains("Give the space a name."), "{empty}");
    let long = rpc_error::<SpacesCreate>(&desktop, space_create(&"x".repeat(33))).await;
    assert!(long.contains("Space names can be up to 32 characters."), "{long}");
    let bad_icon = rpc_error::<SpacesUpdate>(
        &desktop,
        SpacesUpdateParams { logo: Some(SpaceLogo::Icon { icon: "Not Valid".into() }), ..space_update(work.id) },
    )
    .await;
    assert!(bad_icon.contains("Icons are named with lowercase letters, numbers and dashes."), "{bad_icon}");
    let unknown = rpc_error::<SpacesUpdate>(&desktop, space_update(Uuid::now_v7())).await;
    assert!(unknown.contains("not found: space"), "{unknown}");
    // Renaming a space to its own name in another case is allowed.
    desktop.call::<SpacesUpdate>(SpacesUpdateParams { name: Some("OFFICE".into()), ..space_update(work.id) }).await.unwrap();

    let reordered = desktop.call::<SpacesReorder>(SpacesReorderParams { space_ids: vec![work.id, initial[0].id] }).await.unwrap();
    assert_eq!(reordered.spaces.iter().map(|s| s.id).collect::<Vec<_>>(), [work.id, initial[0].id]);
    let partial = rpc_error::<SpacesReorder>(&desktop, SpacesReorderParams { space_ids: vec![work.id] }).await;
    assert!(partial.contains("List every space exactly once to reorder them."), "{partial}");
}

#[tokio::test]
async fn projects_are_added_to_and_moved_between_spaces() {
    let host = Host::start().await;
    let client = host.client().await;
    let personal = client.call::<SpacesList>(Empty {}).await.unwrap().spaces[0].id;
    let work = client.call::<SpacesCreate>(space_create("Work")).await.unwrap();
    let folder = |name: &str| {
        let path = host.root.join(name);
        std::fs::create_dir_all(&path).unwrap();
        path
    };

    let default = client.call::<ProjectsAdd>(add_params(&folder("a"), None)).await.unwrap();
    assert_eq!(default.space_id, Some(personal), "no space lands in the first one");
    let placed = client.call::<ProjectsAdd>(add_params(&folder("b"), Some(work.id))).await.unwrap();
    assert_eq!(placed.space_id, Some(work.id));
    let unknown = rpc_error::<ProjectsAdd>(&client, add_params(&folder("c"), Some(Uuid::now_v7()))).await;
    assert!(unknown.contains("not found: space"), "{unknown}");
    let again = client.call::<ProjectsAdd>(add_params(&folder("b"), Some(personal))).await.unwrap();
    assert_eq!(again.space_id, Some(work.id), "an existing path is not moved");

    let _ = next_projects_changed(&client).await;
    let moved = client
        .call::<ProjectsUpdate>(ProjectsUpdateParams {
            project_id: default.id,
            name: None,
            worktrees_default: None,
            task_prefix: None,
            brief_in_all_threads: None,
            coordinator: None,
            space_id: Some(work.id),
            members: None,
            worktree_copy: None,
            instructions_offer_dismissed: None,
            worktree_seed: None,
        })
        .await
        .unwrap();
    assert_eq!(moved.space_id, Some(work.id));
    let mut announced = next_projects_changed(&client).await;
    while announced.projects.iter().find(|p| p.id == default.id).and_then(|p| p.space_id) != Some(work.id) {
        announced = next_projects_changed(&client).await;
    }

    let free_chat = rpc_error::<ProjectsUpdate>(
        &client,
        ProjectsUpdateParams {
            project_id: FREE_CHAT_PROJECT_ID,
            name: None,
            worktrees_default: None,
            task_prefix: None,
            brief_in_all_threads: None,
            coordinator: None,
            space_id: Some(work.id),
            members: None,
            worktree_copy: None,
            instructions_offer_dismissed: None,
            worktree_seed: None,
        },
    )
    .await;
    assert!(free_chat.contains("Free chat isn't in a space."), "{free_chat}");
}

#[tokio::test]
async fn deleting_a_space_moves_its_projects_and_announces_both_lists() {
    let host = Host::start().await;
    let client = host.client().await;
    let personal = client.call::<SpacesList>(Empty {}).await.unwrap().spaces[0].id;
    let work = client.call::<SpacesCreate>(space_create("Work")).await.unwrap();
    let folder = host.root.join("w");
    std::fs::create_dir_all(&folder).unwrap();
    let project = client.call::<ProjectsAdd>(add_params(&folder, Some(work.id))).await.unwrap();

    let result = client.call::<SpacesDelete>(SpacesDeleteParams { space_id: work.id }).await.unwrap();
    assert_eq!((result.moved_to, result.moved_projects), (personal, 1));
    // Both lists arrive in the same tick, in either order.
    let (mut spaces, mut projects) = (None, None);
    {
        let mut notifications = client.notifications.lock().await;
        while spaces.is_none() || projects.is_none() {
            let notification =
                tokio::time::timeout(Duration::from_secs(3), futures::StreamExt::next(&mut *notifications)).await.unwrap().unwrap();
            if notification.method == SPACES_CHANGED_NOTIFICATION {
                let changed: SpacesChangedNotification = serde_json::from_value(notification.params).unwrap();
                spaces = Some(changed).filter(|c| c.spaces.len() == 1);
            } else if notification.method == PROJECTS_CHANGED_NOTIFICATION {
                let changed: ProjectsChangedNotification = serde_json::from_value(notification.params).unwrap();
                projects = Some(changed).filter(|c| c.projects.iter().any(|p| p.id == project.id && p.space_id == Some(personal)));
            }
        }
    }
    assert_eq!(spaces.unwrap().spaces[0].id, personal);
    let last = rpc_error::<SpacesDelete>(&client, SpacesDeleteParams { space_id: personal }).await;
    assert!(last.contains("You can't delete your only space."), "{last}");
}

#[tokio::test]
async fn the_default_space_cannot_be_deleted_but_can_be_renamed() {
    let host = Host::start().await;
    let client = host.client().await;
    let personal = client.call::<SpacesList>(Empty {}).await.unwrap().spaces[0].clone();
    assert!(personal.is_default);
    let work = client.call::<SpacesCreate>(space_create("Work")).await.unwrap();
    assert!(!work.is_default);

    let refused = rpc_error::<SpacesDelete>(&client, SpacesDeleteParams { space_id: personal.id }).await;
    assert!(refused.contains("Your default space can't be deleted."), "{refused}");
    assert_eq!(client.call::<SpacesList>(Empty {}).await.unwrap().spaces.len(), 2);

    let renamed = client.call::<SpacesUpdate>(SpacesUpdateParams { name: Some("Me".into()), ..space_update(personal.id) }).await.unwrap();
    assert!((renamed.name.as_str(), renamed.is_default) == ("Me", true));
    client.call::<SpacesDelete>(SpacesDeleteParams { space_id: work.id }).await.unwrap();
}

#[tokio::test]
async fn space_logos_are_derived_into_square_assets_and_validated() {
    let host = Host::start().await;
    let client = host.client().await;
    let space = client.call::<SpacesCreate>(space_create("Pictures")).await.unwrap();
    let asset_count = || std::fs::read_dir(&host.state.paths.assets).map(|d| d.count()).unwrap_or(0);

    let upload = host.asset("logo.png", "image/png", &encoded(image::ImageFormat::Png, 300, 200));
    let saved = client
        .call::<SpacesUpdate>(SpacesUpdateParams { logo: Some(SpaceLogo::Image { asset_id: upload }), ..space_update(space.id) })
        .await
        .unwrap();
    let SpaceLogo::Image { asset_id: derived } = saved.logo.clone() else { panic!("expected an image logo, got {:?}", saved.logo) };
    assert_ne!(derived, upload, "the logo is a new asset");
    let info = host.state.store.asset_get(derived).unwrap().unwrap();
    assert_eq!((info.name.as_str(), info.media_type.as_str()), ("space-logo.png", "image/png"));
    let bytes = std::fs::read(host.state.paths.assets.join(derived.to_string())).unwrap();
    let decoded = image::load_from_memory(&bytes).unwrap();
    assert_eq!((decoded.width(), decoded.height()), (128, 128));

    // Saving the stored logo again, or the same edit, derives nothing new.
    let before = asset_count();
    let again = client
        .call::<SpacesUpdate>(SpacesUpdateParams { logo: Some(SpaceLogo::Image { asset_id: derived }), ..space_update(space.id) })
        .await
        .unwrap();
    assert_eq!(again.logo, saved.logo);
    assert_eq!(asset_count(), before);

    let message = "Space logos must be PNG, JPEG or WebP images up to 2 MB.";
    let gif = host.asset("logo.gif", "image/gif", &encoded(image::ImageFormat::Gif, 40, 40));
    let big = host.asset("big.png", "image/png", &vec![0u8; 3 * 1024 * 1024]);
    let text = host.asset("note.txt", "text/plain", b"not an image");
    for rejected in [gif, big, text, Uuid::now_v7()] {
        let error = rpc_error::<SpacesUpdate>(
            &client,
            SpacesUpdateParams { logo: Some(SpaceLogo::Image { asset_id: rejected }), ..space_update(space.id) },
        )
        .await;
        assert!(error.contains(message), "{error}");
    }
    let unchanged = client.call::<SpacesList>(Empty {}).await.unwrap().spaces.into_iter().find(|s| s.id == space.id).unwrap();
    assert_eq!(unchanged.logo, saved.logo, "a rejected logo keeps the previous one");
}

#[tokio::test]
async fn trusted_setup_enables_only_unconfigured_and_preserves_off_after_restart() {
    let host = Host::start().await;
    let client = host.client().await;
    let before = client.call::<NetworkStatusMethod>(Empty {}).await.unwrap();
    assert_eq!(before.configured, Some(false));
    let automatic = || NetworkSetEnabledParams { enabled: true, only_if_unconfigured: true };
    let on = client.call::<NetworkSetEnabled>(automatic()).await.unwrap();
    assert!(on.enabled);
    assert_eq!(on.configured, Some(true));
    let off = client.call::<NetworkSetEnabled>(NetworkSetEnabledParams { enabled: false, only_if_unconfigured: false }).await.unwrap();
    assert!(!off.enabled);
    assert!(!client.call::<NetworkSetEnabled>(automatic()).await.unwrap().enabled);
    let persisted = crate::settings::SettingsStore::load(&host.state.settings.dir().join("settings.json")).unwrap();
    assert!(persisted.get().network.configured);
    assert!(!persisted.get().network.enabled);
    assert!(client.call::<NetworkSetEnabled>(NetworkSetEnabledParams { enabled: false, only_if_unconfigured: true }).await.is_err());
}

/// #220: a link to a file outside the workspace opens read-only after the desktop allows it, once or by folder; every other
/// client keeps the refusal unless the folder was allowed, and nothing writes to the file.
#[tokio::test]
async fn files_outside_the_workspace_open_read_only_after_the_desktop_allows_them() {
    let host = Host::start().await;
    let mut thread = host.thread();
    let desktop = host.client().await;
    // A phone paired the normal way holds a device token, not the bootstrap token.
    let http = reqwest::Client::new();
    let (code, _) = host.state.pairing.create(None).unwrap();
    let paired: PairResponse = http
        .post(format!("{}/pair", host.url))
        .json(&PairRequest { code, device_name: Some("Phone".into()) })
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let phone = Client::connect(&Endpoint { url: format!("{}/ws", host.url.replace("http:", "ws:")), token: paired.token }).await.unwrap();
    phone.call::<DaemonInfoMethod>(Empty {}).await.unwrap();

    // Under the build's target folder rather than the system temp folder, like the preview test above.
    let base = scratch_base().join(format!("outside-e2e-{}", Uuid::now_v7()));
    let workspace = base.join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();
    std::fs::create_dir_all(base.join("elsewhere")).unwrap();
    let base = base.canonicalize().unwrap();
    let elsewhere = base.join("elsewhere");
    thread.cwd = base.join("workspace").to_string_lossy().into_owned();
    host.state.store.thread_upsert(&thread).unwrap();
    std::fs::write(base.join("workspace/inside.txt"), "inside").unwrap();
    for (name, text) in [("plan.md", "# plan"), ("sibling.md", "sibling"), ("other.md", "other"), (".env", "TOKEN=1")] {
        std::fs::write(elsewhere.join(name), text).unwrap();
    }
    let path = |name: &str| elsewhere.join(name).to_string_lossy().into_owned();

    let id = thread.id;
    async fn check(client: &Client, thread_id: ThreadId, path: String, allow: OutsideAllow) -> anyhow::Result<ThreadFileOutsideResult> {
        client.call::<ThreadFileOutside>(ThreadFileOutsideParams { thread_id, path, allow }).await
    }
    async fn read(client: &Client, thread_id: ThreadId, path: String) -> anyhow::Result<FilesReadResult> {
        client.call::<ThreadFileRead>(ThreadFileReadParams { thread_id, path, max_bytes: 4096, if_version: None, encoding: None }).await
    }

    // Nothing is allowed yet: the desktop is asked, everything else is refused, and reads keep today's refusal.
    let asked = check(&desktop, id, path("plan.md"), OutsideAllow::Check).await.unwrap();
    assert_eq!(asked.verdict, OutsideVerdict::Ask);
    assert_eq!(asked.folder.as_deref(), Some(crate::files_outside::display_path(&elsewhere).as_str()));
    let refused = check(&phone, id, path("plan.md"), OutsideAllow::Check).await.unwrap();
    assert_eq!(refused.verdict, OutsideVerdict::Refused);
    assert!(refused.reason.unwrap().contains("outside the conversation's workspace"));
    for client in [&desktop, &phone] {
        let error = read(client, id, path("plan.md")).await.unwrap_err().to_string();
        assert!(error.contains("outside the conversation's workspace"), "{error}");
    }
    // Only the desktop can allow anything.
    assert!(check(&phone, id, path("plan.md"), OutsideAllow::Once).await.is_err());
    assert!(check(&phone, id, path("plan.md"), OutsideAllow::Folder).await.is_err());
    assert!(host.state.settings.get().preview_allowed_folders.is_empty());

    // Once: this file only, for the desktop only, and nothing is stored.
    let once = check(&desktop, id, path("plan.md"), OutsideAllow::Once).await.unwrap();
    assert_eq!(once.verdict, OutsideVerdict::Open);
    let file = read(&desktop, id, path("plan.md")).await.unwrap();
    assert_eq!((file.content.as_str(), file.read_only), ("# plan", true));
    assert!(read(&desktop, id, path("sibling.md")).await.is_err(), "a sibling is a different file");
    assert!(read(&phone, id, path("plan.md")).await.is_err(), "the phone cannot use what the desktop opened once");
    assert!(host.state.settings.get().preview_allowed_folders.is_empty());

    // Never a write, whoever asks and whatever was allowed.
    for client in [&desktop, &phone] {
        let write = client
            .call::<ThreadFileWrite>(ThreadFileWriteParams {
                thread_id: thread.id,
                path: path("plan.md"),
                content: "changed".into(),
                expected_version: None,
                encoding: None,
                convert_to_utf8: false,
            })
            .await;
        assert!(write.is_err());
    }
    assert_eq!(std::fs::read_to_string(elsewhere.join("plan.md")).unwrap(), "# plan");

    // A folder: persisted, reused without asking, and open to the phone too.
    let folder = check(&desktop, id, path("sibling.md"), OutsideAllow::Folder).await.unwrap();
    assert_eq!(folder.verdict, OutsideVerdict::Open);
    assert_eq!(host.state.settings.get().preview_allowed_folders, vec![elsewhere.to_string_lossy().into_owned()]);
    for client in [&desktop, &phone] {
        assert_eq!(check(client, id, path("other.md"), OutsideAllow::Check).await.unwrap().verdict, OutsideVerdict::Open);
        let file = read(client, id, path("other.md")).await.unwrap();
        assert_eq!((file.content.as_str(), file.read_only), ("other", true));
    }
    // An allowed folder still keeps secrets closed.
    assert_eq!(check(&desktop, id, path(".env"), OutsideAllow::Check).await.unwrap().verdict, OutsideVerdict::Refused);
    assert!(read(&desktop, id, path(".env")).await.is_err());

    // The data directory is never opened or allowed; a workspace file is an ordinary, writable read.
    let token = host.root.join("daemon.token").to_string_lossy().into_owned();
    assert_eq!(check(&desktop, id, token.clone(), OutsideAllow::Check).await.unwrap().verdict, OutsideVerdict::Refused);
    assert!(check(&desktop, id, token.clone(), OutsideAllow::Once).await.is_err());
    assert!(check(&desktop, id, token, OutsideAllow::Folder).await.is_err());
    let inside = check(&desktop, id, "inside.txt".into(), OutsideAllow::Check).await.unwrap();
    assert_eq!((inside.verdict, inside.path.as_str()), (OutsideVerdict::Open, "inside.txt"));
    assert!(!read(&desktop, id, "inside.txt".into()).await.unwrap().read_only);

    let _ = std::fs::remove_dir_all(&base);
}

#[tokio::test]
async fn downloaded_files_preserve_binary_bytes_and_revalidate() {
    let host = Host::start().await;
    let thread = host.thread();
    let http = reqwest::Client::new();
    let url = format!("{}/threads/{}/file", host.url, thread.id);
    let bytes = b"%PDF-1.7\0\xff\nfixture";
    std::fs::write(host.root.join("report.pdf"), bytes).unwrap();
    assert_eq!(http.get(&url).query(&[("path", "report.pdf")]).send().await.unwrap().status(), reqwest::StatusCode::UNAUTHORIZED);
    let response = http.get(&url).bearer_auth(&host.state.bootstrap_token).query(&[("path", "report.pdf")]).send().await.unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    let etag = response.headers()["etag"].clone();
    assert_eq!(response.bytes().await.unwrap().as_ref(), bytes);
    let response = http
        .get(&url)
        .bearer_auth(&host.state.bootstrap_token)
        .header("if-none-match", &etag)
        .query(&[("path", "report.pdf")])
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::NOT_MODIFIED);
    std::fs::write(host.root.join(".env"), b"secret").unwrap();
    assert_eq!(
        http.get(&url).bearer_auth(&host.state.bootstrap_token).query(&[("path", ".env")]).send().await.unwrap().status(),
        reqwest::StatusCode::FORBIDDEN
    );
    let outside = outside_folder().join("private.pdf");
    std::fs::write(&outside, bytes).unwrap();
    assert_eq!(
        http.get(&url)
            .bearer_auth(&host.state.bootstrap_token)
            .query(&[("path", outside.to_string_lossy().as_ref())])
            .send()
            .await
            .unwrap()
            .status(),
        reqwest::StatusCode::FORBIDDEN
    );
    // A worktree thread's Explorer can still open files in its own project's checkout.
    let worktree = host.root.join("worktree");
    std::fs::create_dir_all(&worktree).unwrap();
    let mut moved = thread;
    moved.cwd = worktree.to_string_lossy().into_owned();
    host.state.store.thread_upsert(&moved).unwrap();
    let response = http
        .get(&url)
        .bearer_auth(&host.state.bootstrap_token)
        .query(&[("path", host.root.join("report.pdf").to_string_lossy().as_ref())])
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    assert_eq!(response.bytes().await.unwrap().as_ref(), bytes);
    assert_eq!(
        http.get(&url)
            .bearer_auth(&host.state.bootstrap_token)
            .query(&[("path", host.root.join(".env").to_string_lossy().as_ref())])
            .send()
            .await
            .unwrap()
            .status(),
        reqwest::StatusCode::FORBIDDEN
    );
}

async fn pair_with(host: &Host, params: PairingCreateParams, device_name: &str) -> (PairResponse, Client) {
    let desktop = host.client().await;
    let pairing = desktop.call::<PairingCreate>(params).await.unwrap();
    let http = reqwest::Client::new();
    let paired: PairResponse = http
        .post(format!("{}/pair", host.url))
        .json(&PairRequest { code: pairing.code, device_name: Some(device_name.into()) })
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let client =
        Client::connect(&Endpoint { url: format!("{}/ws", host.url.replace("http:", "ws:")), token: paired.token.clone() }).await.unwrap();
    (paired, client)
}

#[tokio::test]
async fn a_device_that_needs_approval_waits_and_only_its_claim_collects_the_token() {
    let host = Host::start().await;
    let desktop = host.client().await;
    let http = reqwest::Client::new();
    let create = || desktop.call::<PairingCreate>(PairingCreateParams { require_approval: true, ..Default::default() });
    let ask = |code: String| http.post(format!("{}/pair", host.url)).json(&PairRequest { code, device_name: Some("Phone".into()) }).send();
    let poll = |claim: &str| http.post(format!("{}/pair/claim", host.url)).json(&PairClaimRequest { claim: claim.into() }).send();

    let pairing = create().await.unwrap();
    assert!(pairing.require_approval, "the daemon says it will hold the device");
    let pairing_id = pairing.pairing_id.unwrap();
    let asked = ask(pairing.code.clone()).await.unwrap();
    assert_eq!(asked.status(), reqwest::StatusCode::ACCEPTED);
    let waiting: PairAwaitingApproval = asked.json().await.unwrap();
    assert_eq!(waiting.environment_id, host.state.environment_id);
    let claim = waiting.claim.expect("the device gets its claim once");

    // Waiting: no token, the claim is never echoed, and guesses or the code itself get nothing.
    let pending = poll(&claim).await.unwrap();
    assert_eq!(pending.status(), reqwest::StatusCode::ACCEPTED);
    let body: serde_json::Value = pending.json().await.unwrap();
    assert!(body.get("claim").is_none() && body.get("token").is_none(), "{body}");
    for guess in [pairing.code.as_str(), &pairing_id.to_string(), "guess"] {
        assert_eq!(poll(guess).await.unwrap().status(), reqwest::StatusCode::UNAUTHORIZED);
    }
    assert_eq!(ask(pairing.code.clone()).await.unwrap().status(), reqwest::StatusCode::UNAUTHORIZED, "the code is spent");
    let status = desktop.call::<PairingStatus>(PairingStatusParams { pairing_id }).await.unwrap();
    assert_eq!(status.state, PairingState::AwaitingApproval);
    assert_eq!(status.request.unwrap().label, "Phone");

    desktop.call::<PairingApprove>(PairingStatusParams { pairing_id }).await.unwrap();
    let paired: PairResponse = poll(&claim).await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(paired.role, Some(ClientRole::Agent));
    assert_eq!(poll(&claim).await.unwrap().status(), reqwest::StatusCode::UNAUTHORIZED, "the token is handed out once");
    let device =
        Client::connect(&Endpoint { url: format!("{}/ws", host.url.replace("http:", "ws:")), token: paired.token.clone() }).await.unwrap();
    assert_eq!(desktop.call::<PairingStatus>(PairingStatusParams { pairing_id }).await.unwrap().state, PairingState::Joined);

    // A paired device cannot decide for others, even about its own invitation.
    let other = create().await.unwrap();
    let other_id = other.pairing_id.unwrap();
    let other_claim = ask(other.code).await.unwrap().json::<PairAwaitingApproval>().await.unwrap().claim.unwrap();
    assert!(device.call::<PairingApprove>(PairingStatusParams { pairing_id: other_id }).await.is_err());
    assert!(device.call::<PairingCancel>(PairingStatusParams { pairing_id: other_id }).await.is_err());
    assert_eq!(poll(&other_claim).await.unwrap().status(), reqwest::StatusCode::ACCEPTED);

    // Rejected: the device learns it once and never gets a token.
    desktop.call::<PairingReject>(PairingStatusParams { pairing_id: other_id }).await.unwrap();
    assert_eq!(poll(&other_claim).await.unwrap().status(), reqwest::StatusCode::FORBIDDEN);
    assert_eq!(poll(&other_claim).await.unwrap().status(), reqwest::StatusCode::UNAUTHORIZED);

    // Cancelled before use: the code stops working.
    let unused = create().await.unwrap();
    desktop.call::<PairingCancel>(PairingStatusParams { pairing_id: unused.pairing_id.unwrap() }).await.unwrap();
    assert_eq!(ask(unused.code).await.unwrap().status(), reqwest::StatusCode::UNAUTHORIZED);

    // Invitations made without approval still pair at once, as older clients expect.
    let (open, _) = pair_with(&host, PairingCreateParams::default(), "Laptop").await;
    assert_eq!(open.role, Some(ClientRole::Agent));
}

#[tokio::test]
async fn viewer_agent_and_explicit_operator_enforce_least_privilege_boundaries() {
    let host = Host::start().await;
    let project = host.state.orchestrator.add_project(host.root.to_string_lossy().into_owned(), Some("Proj".into()), None).unwrap();

    // Viewer: read-only orchestration + network_read, cannot create threads/terminals or touch admin/accounts/access.
    let (viewer_pair, viewer) = pair_with(
        &host,
        PairingCreateParams { label: Some("viewer-tab".into()), role: Some(ClientRole::Viewer), ..Default::default() },
        "Viewer Tablet",
    )
    .await;
    assert_eq!(viewer_pair.role, Some(ClientRole::Viewer));
    assert_eq!(viewer_pair.scopes, ClientRole::Viewer.scopes());
    assert!(viewer.call::<ProjectsList>(ProjectsListParams::default()).await.is_ok());
    assert!(viewer.call::<ThreadsList>(ThreadsListParams::default()).await.is_ok());
    assert!(viewer.call::<NetworkStatusMethod>(Empty {}).await.is_ok());
    for (method, params) in [
        (ThreadsCreate::NAME, json!({ "project_id": project.id, "provider": { "kind": "claude-code" } })),
        (TerminalsCreate::NAME, json!({ "cwd": host.root })),
        (NetworkRemove::NAME, json!({ "machine_id": "m1" })),
        (LoginBrokerSet::NAME, json!({ "machine_id": "m1" })),
        (AccountsCreate::NAME, json!({ "kind": "claude-code", "name": "Acct" })),
        (PairingCreate::NAME, json!({})),
    ] {
        let err = viewer.call_raw(method, params).await.unwrap_err().to_string();
        assert!(err.contains("missing scope"), "viewer calling {method}: {err}");
    }

    // Default paired Agent: can operate threads and review, but has no direct terminal,
    // account, network administration, or access-management scope.
    let (agent_pair, agent) = pair_with(&host, PairingCreateParams { label: Some("phone".into()), ..Default::default() }, "Phone").await;
    assert_eq!(agent_pair.role, Some(ClientRole::Agent));
    assert!(!agent_pair.scopes.contains(&Scope::TerminalOperate));
    assert!(!agent_pair.scopes.contains(&Scope::NetworkAdmin));
    assert!(!agent_pair.scopes.contains(&Scope::AccountsWrite));
    assert!(agent.call::<ThreadsList>(ThreadsListParams::default()).await.is_ok());
    for (method, params) in [
        (TerminalsCreate::NAME, json!({ "cwd": host.root })),
        (NetworkRemove::NAME, json!({ "machine_id": "m1" })),
        (LoginBrokerSet::NAME, json!({ "machine_id": "m1" })),
        (AccountsCreate::NAME, json!({ "kind": "claude-code", "name": "Acct" })),
        (PairingCreate::NAME, json!({})),
    ] {
        let err = agent.call_raw(method, params).await.unwrap_err().to_string();
        assert!(err.contains("missing scope"), "agent calling {method}: {err}");
    }

    // The legacy elevated Operator remains available only with explicit consent.
    let refused =
        host.client().await.call::<PairingCreate>(PairingCreateParams { role: Some(ClientRole::Operator), ..Default::default() }).await;
    assert!(refused.is_err());
    let (op_pair, op) = pair_with(
        &host,
        PairingCreateParams {
            label: Some("operator".into()),
            role: Some(ClientRole::Operator),
            allow_elevated: true,
            ..Default::default()
        },
        "Operator",
    )
    .await;
    assert_eq!(op_pair.role, Some(ClientRole::Operator));
    assert!(op_pair.scopes.contains(&Scope::TerminalOperate));
    assert!(!op_pair.scopes.contains(&Scope::NetworkAdmin));
    assert!(!op_pair.scopes.contains(&Scope::AccountsWrite));
    assert!(op.call::<ThreadsList>(ThreadsListParams::default()).await.is_ok());
}

#[tokio::test]
async fn expired_token_rejected_on_ws_and_session_and_assets_require_orchestration_read() {
    let host = Host::start().await;
    let asset_id = host.asset("doc.txt", "text/plain", b"hello");
    let http = reqwest::Client::new();

    // Missing OrchestrationRead token is refused on GET /assets/{id} (403), whereas Viewer with OrchestrationRead succeeds.
    let net_only = "kbn_net_only_token";
    host.state
        .store
        .token_insert_with(
            Uuid::now_v7(),
            &crate::auth::hash(net_only),
            "net-only",
            &[Scope::NetworkRead],
            Some(ClientRole::Viewer),
            None,
            None,
            None,
        )
        .unwrap();
    let res = http.get(format!("{}/assets/{asset_id}", host.url)).bearer_auth(net_only).send().await.unwrap();
    assert_eq!(res.status(), reqwest::StatusCode::FORBIDDEN);
    let (_, viewer) = pair_with(&host, PairingCreateParams { role: Some(ClientRole::Viewer), ..Default::default() }, "Viewer").await;
    let viewer_info = viewer.call::<DaemonInfoMethod>(Empty {}).await;
    assert!(viewer_info.is_ok());

    // Short-lived token: works on WS + mints a /session ticket, then expires mid-stream.
    let short_token = "kbn_short_live_ws";
    let short_id = Uuid::now_v7();
    host.state
        .store
        .token_insert_with(
            short_id,
            &crate::auth::hash(short_token),
            "short",
            ClientRole::Operator.scopes(),
            Some(ClientRole::Operator),
            Some(chrono::Utc::now() + chrono::Duration::milliseconds(300)),
            None,
            None,
        )
        .unwrap();
    let ticket_res: Value = http
        .post(format!("{}/session", host.url))
        .bearer_auth(short_token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let ticket = ticket_res["ticket"].as_str().unwrap().to_string();
    let client =
        Client::connect(&Endpoint { url: format!("{}/ws", host.url.replace("http:", "ws:")), token: short_token.into() }).await.unwrap();
    assert!(client.call::<ThreadsList>(ThreadsListParams::default()).await.is_ok());

    tokio::time::sleep(Duration::from_millis(450)).await;
    assert!(client.call::<ThreadsList>(ThreadsListParams::default()).await.is_err(), "live WS must reject once token expires");
    let redeem = tokio_tungstenite::connect_async(format!("{}/ws?ticket={ticket}", host.url.replace("http:", "ws:"))).await;
    assert!(redeem.is_err(), "/ws?ticket must reject expired token");
    let reconnect = Client::connect(&Endpoint { url: format!("{}/ws", host.url.replace("http:", "ws:")), token: short_token.into() }).await;
    assert!(reconnect.is_err(), "expired token cannot reconnect");
}

#[tokio::test]
async fn project_scoped_token_isolates_rpc_http_and_wildcard_ws_broadcasts() {
    let host = Host::start().await;
    let dir_a = host.root.join("proj-a");
    let dir_b = host.root.join("proj-b");
    std::fs::create_dir_all(&dir_a).unwrap();
    std::fs::create_dir_all(&dir_b).unwrap();
    std::fs::write(dir_a.join("a.txt"), "alpha").unwrap();
    std::fs::write(dir_b.join("b.txt"), "beta").unwrap();
    let proj_a = host.state.orchestrator.add_project(dir_a.to_string_lossy().into_owned(), Some("A".into()), None).unwrap();
    let proj_b = host.state.orchestrator.add_project(dir_b.to_string_lossy().into_owned(), Some("B".into()), None).unwrap();

    let now = chrono::Utc::now();
    let mk_thread = |pid: ProjectId, cwd: String, title: &str| {
        let t = Thread {
            roots: Vec::new(),
            id: Uuid::now_v7(),
            project_id: pid,
            title: title.into(),
            provider: ProviderInstance::default_for(ProviderKind::ClaudeCode),
            model: None,
            effort: None,
            permission_mode: PermissionMode::Supervised,
            status: ThreadStatus::Idle,
            worktree: None,
            cwd,
            provider_session_id: None,
            pinned: false,
            created_at: now,
            updated_at: now,
            last_seq: 0,
            parent_thread_id: None,
            coordinator_project_id: None,
            origin: None,
            inbound: None,
            moved: None,
            older_at: None,
            keep_out_of_older: false,
            snoozed_until: None,
            snoozed_indefinitely: false,
            snooze_woke_at: None,
            last_turn_attention: None,
            recap: None,
            problem: None,
            archived_with: None,
            diff_layout: None,
            interaction_mode: Default::default(),
            branch: None,
            tags: Vec::new(),
            latest_reply_preview: None,
            next_turn_target: None,
            quoted_from: None,
            comparison_group_id: None,
            read_only: false,
            subagent: None,
            delegation: None,
            members: Vec::new(),
            forked_from: None,
        };
        host.state.store.thread_upsert(&t).unwrap();
        t
    };
    let thread_a = mk_thread(proj_a.id, proj_a.path.clone(), "Thread A");
    let thread_b = mk_thread(proj_b.id, proj_b.path.clone(), "Thread B");

    let (scoped_pair, client) = pair_with(
        &host,
        PairingCreateParams {
            label: Some("proj-a-only".into()),
            role: Some(ClientRole::Operator),
            allow_elevated: true,
            allowed_projects: Some(vec![proj_a.id.to_string()]),
            ..Default::default()
        },
        "ProjA Client",
    )
    .await;
    assert_eq!(scoped_pair.allowed_projects, Some(vec![proj_a.id.to_string()]));

    // RPC lists & reads isolate to proj_a only.
    let projs = client.call::<ProjectsList>(ProjectsListParams::default()).await.unwrap().projects;
    assert_eq!(projs.iter().map(|p| p.id).collect::<Vec<_>>(), vec![proj_a.id]);
    let threads = client.call::<ThreadsList>(ThreadsListParams::default()).await.unwrap().threads;
    assert_eq!(threads.iter().map(|t| t.id).collect::<Vec<_>>(), vec![thread_a.id]);
    assert!(
        client
            .call::<ThreadsRead>(ThreadsReadParams {
                thread_id: thread_a.id,
                before_seq: None,
                through_seq: None,
                limit: 50,
                message_seq: None,
                text_offset: None
            })
            .await
            .is_ok()
    );
    let denied_read = client
        .call::<ThreadsRead>(ThreadsReadParams {
            thread_id: thread_b.id,
            before_seq: None,
            through_seq: None,
            limit: 50,
            message_seq: None,
            text_offset: None,
        })
        .await
        .unwrap_err()
        .to_string();
    assert!(denied_read.contains("project access restricted"), "{denied_read}");
    assert!(client.call_raw(ProjectsRemove::NAME, json!({ "project_id": proj_b.id })).await.is_err());

    // Project memory: only the allowed project's is listed, read, changed or announced.
    let memory = host.state.orchestrator.project_memory();
    for project in [&proj_a, &proj_b] {
        let save = json!({ "action": "save", "kind": "decision", "title": format!("Use Redis in {}", project.name) });
        memory.execute_tool(project.id, thread_a.id, true, save).unwrap();
    }
    let (ours, theirs) = (json!({ "kind": "project", "project_id": proj_a.id }), json!({ "kind": "project", "project_id": proj_b.id }));
    let scopes = client.call_raw("memory.scopes", json!({})).await.unwrap();
    assert_eq!(scopes["scopes"].as_array().unwrap().iter().map(|info| &info["scope"]).collect::<Vec<_>>(), [&ours]);
    let entries = client.call_raw("memory.list", json!({ "scope": ours })).await.unwrap();
    let name = entries["entries"][0]["name"].clone();
    for (method, extra) in [
        ("memory.list", json!({})),
        ("memory.read", json!({ "name": name })),
        ("memory.search", json!({ "query": "redis" })),
        ("memory.update", json!({ "name": name, "title": "x", "body": "" })),
        ("memory.delete", json!({ "name": name })),
        ("memory.clear", json!({ "confirm": true })),
    ] {
        let mut params = extra.as_object().unwrap().clone();
        params.insert("scope".into(), theirs.clone());
        let denied = client.call_raw(method, params.clone().into()).await.unwrap_err().to_string();
        assert!(denied.contains("project access restricted"), "{method}: {denied}");
        params.insert("scope".into(), json!({ "kind": "user" }));
        assert!(client.call_raw(method, params.into()).await.is_err(), "{method} reached a memory outside its projects");
    }
    assert_eq!(memory.list(proj_b.id).unwrap().len(), 1);
    client.call_raw("memory.delete", json!({ "scope": ours, "name": name })).await.unwrap();
    assert!(memory.list(proj_a.id).unwrap().is_empty());

    // HTTP routes isolate to proj_a only.
    let http = reqwest::Client::new();
    assert_eq!(
        http.get(format!("{}/threads/{}/file", host.url, thread_a.id))
            .bearer_auth(&scoped_pair.token)
            .query(&[("path", "a.txt")])
            .send()
            .await
            .unwrap()
            .status(),
        reqwest::StatusCode::OK
    );
    assert_eq!(
        http.get(format!("{}/threads/{}/file", host.url, thread_b.id))
            .bearer_auth(&scoped_pair.token)
            .query(&[("path", "b.txt")])
            .send()
            .await
            .unwrap()
            .status(),
        reqwest::StatusCode::FORBIDDEN
    );
    assert_eq!(
        http.post(format!("{}/threads/{}/snapshot", host.url, thread_b.id)).bearer_auth(&scoped_pair.token).send().await.unwrap().status(),
        reqwest::StatusCode::FORBIDDEN
    );

    // Wildcard WS subscription receives thread_a events and drops thread_b events.
    client
        .call::<EventsSubscribe>(EventsSubscribeParams {
            thread_id: None,
            after_seq: Some(0),
            include_tool_output: None,
            gap_snapshot: None,
            shared_live_tool_output_deltas: None,
        })
        .await
        .unwrap();
    host.state
        .orchestrator
        .emit(
            thread_b.id,
            None,
            EventPayload::ProviderNotice { data: None, level: NoticeLevel::Info, text: "secret-b".into(), problem: None },
        )
        .unwrap();
    host.state
        .orchestrator
        .emit(
            thread_a.id,
            None,
            EventPayload::ProviderNotice { data: None, level: NoticeLevel::Info, text: "visible-a".into(), problem: None },
        )
        .unwrap();
    let mut notes = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    {
        let mut rx = client.notifications.lock().await;
        while tokio::time::Instant::now() < deadline {
            match tokio::time::timeout_at(deadline, rx.next()).await {
                Ok(Some(n)) if n.method == EVENT_NOTIFICATION => {
                    let text = n.params.to_string();
                    assert!(!text.contains("secret-b"), "unexpected cross-project broadcast: {text}");
                    notes.push(text);
                    if notes.iter().any(|t| t.contains("visible-a")) {
                        break;
                    }
                }
                Ok(Some(_)) => {}
                _ => break,
            }
        }
    }
    assert!(notes.iter().any(|t| t.contains("visible-a")), "expected visible-a broadcast, got {notes:?}");

    // Additional project-isolation checks for RPCs and visual snapshots.
    let note_b = host
        .state
        .orchestrator
        .note_create(NotesCreateParams {
            scope: NoteScope::Project,
            project_id: Some(proj_b.id),
            title: Some("Secret Note B".into()),
            body: None,
            project_role: None,
            category: None,
        })
        .unwrap();
    let task_a = host
        .state
        .orchestrator
        .task_item_create(TaskItemsCreateParams {
            scope: TaskScope::Project,
            project_id: Some(proj_a.id),
            title: "Task A".into(),
            body: None,
            status: None,
            priority: None,
            note_ids: None,
            source: None,
        })
        .unwrap();
    // Missing thread visual snapshot fails closed (404) and cross-project visual snapshot fails closed (403) inside get_visual_snapshot.
    let missing_thread = Uuid::now_v7();
    let visual_id = Uuid::now_v7();
    let snap_file = "0123456789abcdef0123456789abcdef.png";
    for tid in [missing_thread, thread_b.id] {
        let snap_dir = host.root.join("cache").join("visual-snapshots").join(tid.to_string()).join(visual_id.to_string());
        std::fs::create_dir_all(&snap_dir).unwrap();
        std::fs::write(snap_dir.join(snap_file), b"png-bytes").unwrap();
    }
    assert_eq!(
        http.get(format!("{}/threads/{}/visuals/{visual_id}/snapshot/{snap_file}", host.url, thread_b.id))
            .bearer_auth(&host.state.bootstrap_token)
            .send()
            .await
            .unwrap()
            .status(),
        reqwest::StatusCode::OK
    );
    assert_eq!(
        http.get(format!("{}/threads/{}/visuals/{visual_id}/snapshot/{snap_file}", host.url, thread_b.id))
            .bearer_auth(&scoped_pair.token)
            .send()
            .await
            .unwrap()
            .status(),
        reqwest::StatusCode::FORBIDDEN
    );
    assert_eq!(
        http.get(format!("{}/threads/{missing_thread}/visuals/{visual_id}/snapshot/{snap_file}", host.url))
            .bearer_auth(&scoped_pair.token)
            .send()
            .await
            .unwrap()
            .status(),
        reqwest::StatusCode::NOT_FOUND
    );
    let task_b = host
        .state
        .orchestrator
        .task_item_create(TaskItemsCreateParams {
            scope: TaskScope::Project,
            project_id: Some(proj_b.id),
            title: "Secret Task B".into(),
            body: None,
            status: None,
            priority: None,
            note_ids: None,
            source: None,
        })
        .unwrap();
    let prov_op = Uuid::now_v7();
    let prov_item_id = Uuid::now_v7();
    host.state
        .store
        .outbox_insert(&koko_protocol::OutboxItem {
            id: prov_item_id,
            operation_id: prov_op,
            target: "m2".into(),
            kind: koko_protocol::OutboxKind::Provision,
            payload: serde_json::to_value(koko_protocol::ProvisionRequest {
                operation_id: prov_op,
                project_id: proj_b.id,
                project_name: "B".into(),
                path: Some(dir_b.to_string_lossy().into_owned()),
                env_files: Vec::new(),
            })
            .unwrap(),
            origin: None,
            state: koko_protocol::OutboxState::Delivered,
            attempts: 1,
            next_attempt_at: None,
            last_error: None,
            result: None,
            created_at: now,
            expires_at: now + chrono::Duration::hours(1),
            updated_at: now,
        })
        .unwrap();
    host.state.network.provisions.put(ProvisionStatus {
        operation_id: prov_op,
        item_id: prov_item_id,
        project_id: proj_b.id,
        project_name: "B".into(),
        target: "m2".into(),
        target_name: "M2".into(),
        path: Some(dir_b.to_string_lossy().into_owned()),
        phase: ProvisionPhase::Done,
        detail: None,
        bytes_sent: 0,
        bytes_total: Some(0),
        error: None,
        result: None,
        updated_at: now,
    });
    let prov_other_op = Uuid::now_v7();
    let prov_other_item_id = Uuid::now_v7();
    host.state
        .store
        .outbox_insert(&koko_protocol::OutboxItem {
            id: prov_other_item_id,
            operation_id: prov_other_op,
            target: "other-m".into(),
            kind: koko_protocol::OutboxKind::Provision,
            payload: serde_json::to_value(koko_protocol::ProvisionRequest {
                operation_id: prov_other_op,
                project_id: proj_a.id,
                project_name: "A".into(),
                path: Some(dir_a.to_string_lossy().into_owned()),
                env_files: Vec::new(),
            })
            .unwrap(),
            origin: None,
            state: koko_protocol::OutboxState::Delivered,
            attempts: 1,
            next_attempt_at: None,
            last_error: None,
            result: None,
            created_at: now,
            expires_at: now + chrono::Duration::hours(1),
            updated_at: now,
        })
        .unwrap();
    // WS utility broadcast for disallowed project_b provision must not reach project-A-scoped client.
    host.state
        .network
        .notify_utility(PROVISION_CHANGED_NOTIFICATION, json!({ "operation_id": prov_op, "project_id": proj_b.id, "target": "m2" }));
    tokio::time::sleep(Duration::from_millis(80)).await;
    {
        let mut rx = client.notifications.lock().await;
        while let Ok(Some(n)) = tokio::time::timeout(Duration::from_millis(20), rx.next()).await {
            assert_ne!(n.method, PROVISION_CHANGED_NOTIFICATION, "disallowed provision notice leaked: {:?}", n.params);
        }
    }

    // Pending approval on thread_b must not leak into thread_list activity for project-A-scoped client.
    host.state
        .store
        .approval_insert(&ApprovalRequest {
            id: Uuid::now_v7(),
            thread_id: thread_b.id,
            turn_id: Uuid::now_v7(),
            tool_call_id: None,
            tool_name: "bash".into(),
            input: json!({ "command": "echo secret" }),
            summary: "echo secret".into(),
            suggestions: Vec::new(),
            created_at: now,
            questions: Vec::new(),
        })
        .unwrap();
    let list_res = client.call::<ThreadsList>(ThreadsListParams::default()).await.unwrap();
    assert!(list_res.activity.iter().all(|a| a.thread_id != thread_b.id), "disallowed thread activity leaked: {:?}", list_res.activity);

    // Restricted RPC methods reject disallowed projects, global task moves, cross-project note links, federation, and unscoped scan/outbox.
    for (method, params) in [
        (ComputerFrameGet::NAME, json!({ "thread_id": thread_b.id })),
        (BrowserFrameGet::NAME, json!({ "thread_id": thread_b.id })),
        (BrowserCommandRun::NAME, json!({ "thread_id": thread_b.id, "command": { "type": "take" } })),
        (BrowserInputSend::NAME, json!({ "thread_id": thread_b.id, "events": [] })),
        (FilesSend::NAME, json!({ "project_id": proj_b.id, "path": "b.txt", "machine": "m2" })),
        (ThreadsBrowserResolve::NAME, json!({ "thread_id": thread_b.id, "request_id": Uuid::now_v7(), "outcome": "dismissed" })),
        (
            ThreadsBrowserCallback::NAME,
            json!({ "thread_id": thread_b.id, "request_id": Uuid::now_v7(), "address": "http://127.0.0.1:9999/cb" }),
        ),
        (TaskItemsUpdate::NAME, json!({ "id": task_a.id, "project_id": proj_b.id })),
        (TaskItemsUpdate::NAME, json!({ "id": task_a.id, "scope": "global" })),
        (TaskItemsUpdate::NAME, json!({ "id": task_a.id, "note_ids": [note_b.summary.id] })),
        (
            TaskItemsCreate::NAME,
            json!({ "scope": "project", "project_id": proj_a.id, "title": "CrossNote", "note_ids": [note_b.summary.id] }),
        ),
        (
            TaskItemsSend::NAME,
            json!({
                "id": task_a.id,
                "provider": { "kind": "claude-code", "instance": "default" },
                "prompt": "go",
                "note_ids": [note_b.summary.id],
            }),
        ),
        (
            TaskItemsSend::NAME,
            json!({
                "id": task_a.id,
                "provider": { "kind": "claude-code", "instance": "default" },
                "project_id": proj_b.id,
                "prompt": "go",
            }),
        ),
        (
            TaskItemsSend::NAME,
            json!({
                "id": task_a.id,
                "provider": { "kind": "claude-code", "instance": "default" },
                "message": { "parts": [{ "type": "mention", "name": "Secret", "path": format!("koko://note/{}", note_b.summary.id) }] },
            }),
        ),
        (
            TaskItemsSend::NAME,
            json!({
                "id": task_a.id,
                "provider": { "kind": "claude-code", "instance": "default" },
                "message": { "parts": [{ "type": "mention", "name": "SecretTask", "path": format!("koko://task/{}", task_b.id) }] },
            }),
        ),
        (
            TaskItemsSendBatch::NAME,
            json!({
                "ids": [task_a.id],
                "provider": { "kind": "claude-code", "instance": "default" },
                "prompt": "go",
                "note_ids": [note_b.summary.id],
            }),
        ),
        (
            TaskItemsSendBatch::NAME,
            json!({
                "ids": [task_a.id],
                "provider": { "kind": "claude-code", "instance": "default" },
                "project_id": proj_b.id,
                "prompt": "go",
            }),
        ),
        (
            TaskItemsSendBatch::NAME,
            json!({
                "ids": [task_a.id],
                "provider": { "kind": "claude-code", "instance": "default" },
                "message": { "parts": [{ "type": "mention", "name": "Secret", "path": format!("koko://note/{}", note_b.summary.id) }] },
            }),
        ),
        (
            ThreadsSend::NAME,
            json!({
                "thread_id": thread_a.id,
                "message": { "parts": [{ "type": "mention", "name": "Secret", "path": format!("koko://note/{}", note_b.summary.id) }] },
            }),
        ),
        (ProjectsProvisionStatusMethod::NAME, json!({ "operation_id": prov_op })),
        (NotesList::NAME, json!({ "machine": "all" })),
        (NotesSearch::NAME, json!({ "query": "secret", "machine": "all" })),
        (TaskItemsList::NAME, json!({ "machine": "all" })),
        (SessionsScanProjects::NAME, json!({})),
        (SessionsImportAll::NAME, json!({ "roots": [] })),
        (AccountsCatalog::NAME, json!({ "provider": { "kind": "claude-code", "instance": "default" }, "project_id": proj_b.id })),
        (CleanupWorktreeUsageMethod::NAME, json!({ "path": dir_b.to_string_lossy() })),
        (OutboxList::NAME, json!({})),
        (
            OutboxEnqueue::NAME,
            json!({ "target": "m2", "operation": { "kind": "thread_send", "payload": { "thread_id": thread_b.id, "message": { "parts": [] } } } }),
        ),
    ] {
        let err = client.call_raw(method, params).await.unwrap_err().to_string();
        assert!(err.contains("project access restricted") || err.contains("restricted"), "{method}: {err}");
    }

    // Machine-scoped token enforces allowed_machines across federation, cache, relay page, doctor, utilities, and outbox.
    let (_, m_client) = pair_with(
        &host,
        PairingCreateParams {
            label: Some("machine-scoped".into()),
            role: Some(ClientRole::Operator),
            allow_elevated: true,
            allowed_machines: Some(vec!["allowed-m".into()]),
            ..Default::default()
        },
        "MachineScoped",
    )
    .await;
    for (method, params) in [
        (NotesList::NAME, json!({ "machine": "all" })),
        (NotesList::NAME, json!({ "machine": "*" })),
        (NotesList::NAME, json!({ "machine": "other-m" })),
        (NotesSearch::NAME, json!({ "query": "x", "machine": "other-m" })),
        (TaskItemsList::NAME, json!({ "machine": "other-m" })),
        (NetworkCachedLists::NAME, json!({ "machine_id": "other-m" })),
        (ProjectsProvisionPlan::NAME, json!({ "project_id": proj_a.id, "machine": "other-m" })),
        (ProjectsProvisionStatusMethod::NAME, json!({ "operation_id": prov_other_op })),
        (NetworkRelayPageOpen::NAME, json!({ "machine_id": "other-m", "path": "/preview-files/t1/" })),
        (NetworkDoctor::NAME, json!({})),
        (NetworkDoctor::NAME, json!({ "machine_id": "other-m" })),
        (NetworkRoutes::NAME, json!({ "machine_id": "other-m" })),
        (ClipboardSet::NAME, json!({ "machine": "other-m", "text": "hi" })),
        (ClipboardGet::NAME, json!({ "machine": "other-m" })),
        (PortsForward::NAME, json!({ "machine": "other-m", "remote_port": 3000 })),
        (FilesSend::NAME, json!({ "project_id": proj_a.id, "path": "a.txt", "machine": "other-m" })),
        (
            OutboxEnqueue::NAME,
            json!({ "target": "other-m", "operation": { "kind": "thread_send", "payload": { "thread_id": thread_a.id, "message": { "parts": [] } } } }),
        ),
        (OutboxList::NAME, json!({ "target": "other-m" })),
        (OutboxRetry::NAME, json!({ "id": prov_other_item_id })),
        (OutboxCancel::NAME, json!({ "id": prov_other_item_id })),
        (SchedulesMove::NAME, json!({ "id": Uuid::now_v7(), "machine_id": "other-m" })),
        (SettingsShare::NAME, json!({ "fields": {} })),
        (SettingsShare::NAME, json!({ "fields": {}, "machines": ["other-m"] })),
        (PluginsCopy::NAME, json!({ "provider": "claude-code", "id": "p", "to": [{ "machine": "other-m" }], "confirmed": "fp" })),
        (SkillsCopy::NAME, json!({ "name": "s", "to": [{ "machine": "other-m" }] })),
    ] {
        let err = m_client.call_raw(method, params).await.unwrap_err().to_string();
        assert!(err.contains("machine access restricted"), "{method}: {err}");
    }
    // Unfiltered outbox.list hides items targeting disallowed machines, and outbox.changed drops disallowed targets.
    let listed = m_client.call::<OutboxList>(OutboxListParams::default()).await.unwrap();
    assert!(listed.items.iter().all(|item| item.target == "allowed-m"), "unfiltered outbox.list leaked items: {:?}", listed.items);
    host.state.network.notify_outbox(koko_protocol::OutboxItem {
        id: Uuid::now_v7(),
        operation_id: Uuid::now_v7(),
        target: "other-m".into(),
        kind: koko_protocol::OutboxKind::ThreadSend,
        payload: json!({ "thread_id": thread_a.id, "message": { "parts": [] } }),
        origin: None,
        state: koko_protocol::OutboxState::Queued,
        attempts: 0,
        next_attempt_at: None,
        last_error: None,
        result: None,
        created_at: now,
        expires_at: now + chrono::Duration::hours(1),
        updated_at: now,
    });
    tokio::time::sleep(Duration::from_millis(80)).await;
    {
        let mut rx = m_client.notifications.lock().await;
        while let Ok(Some(n)) = tokio::time::timeout(Duration::from_millis(20), rx.next()).await {
            assert_ne!(n.method, koko_protocol::OUTBOX_CHANGED_NOTIFICATION, "disallowed outbox.changed leaked: {:?}", n.params);
        }
    }
}

#[tokio::test]
async fn remote_privileged_ops_require_step_up_and_succeed_after_bootstrap_confirmation() {
    let host = Host::start().await;
    let bootstrap = host.client().await;
    let (admin_pair, admin) = pair_with(
        &host,
        PairingCreateParams {
            label: Some("remote-admin".into()),
            role: Some(ClientRole::Admin),
            allow_elevated: true,
            ..Default::default()
        },
        "Remote Admin",
    )
    .await;
    assert_eq!(admin_pair.role, Some(ClientRole::Admin));
    assert!(admin_pair.scopes.contains(&Scope::NetworkAdmin));
    assert!(admin_pair.scopes.contains(&Scope::AccountsWrite));

    // Remote admin without step-up gets STEP_UP_REQUIRED (-32015) on privileged ops.
    for (method, params) in [
        (NetworkSetEnabled::NAME, json!({ "enabled": false })),
        (AccountsCreate::NAME, json!({ "kind": "claude-code", "name": "TestAcct" })),
        (LoginBrokerSet::NAME, json!({ "machine_id": null })),
        (NetworkRemove::NAME, json!({ "machine_id": "m1" })),
    ] {
        let err = admin.call_raw(method, params).await.unwrap_err().to_string();
        assert!(err.contains("-32015") || err.contains("step_up"), "{method} should require step-up: {err}");
    }

    // Remote admin can request a step-up challenge, but cannot self-confirm it.
    let challenge = admin.call::<AccessStepUpRequest>(StepUpRequestParams { reason: Some("create account".into()) }).await.unwrap();
    assert!(
        admin
            .call::<AccessStepUpConfirm>(StepUpConfirmParams {
                challenge_id: Some(challenge.challenge_id),
                code: Some(challenge.code.clone()),
                token_id: None,
                ttl_secs: None,
            })
            .await
            .is_err(),
        "remote non-bootstrap cannot confirm its own step-up"
    );

    // Wrong code rejected at bootstrap; right code unlocks privileged calls.
    assert!(
        bootstrap
            .call::<AccessStepUpConfirm>(StepUpConfirmParams {
                challenge_id: Some(challenge.challenge_id),
                code: Some("000000".into()),
                token_id: None,
                ttl_secs: None,
            })
            .await
            .is_err()
    );
    bootstrap
        .call::<AccessStepUpConfirm>(StepUpConfirmParams {
            challenge_id: Some(challenge.challenge_id),
            code: Some(challenge.code),
            token_id: None,
            ttl_secs: Some(60),
        })
        .await
        .unwrap();

    // Privileged call now succeeds.
    assert!(
        admin
            .call::<AccountsCreate>(AccountsCreateParams { kind: ProviderKind::ClaudeCode, name: "VerifiedAcct".into(), directory: None })
            .await
            .is_ok()
    );

    // Remote Operator shell/terminal execution and integration login also require step-up confirmation,
    // while read-only terminals.list remains allowed without step-up.
    let (_op_pair, op) = pair_with(
        &host,
        PairingCreateParams {
            label: Some("remote-op-term".into()),
            role: Some(ClientRole::Operator),
            allow_elevated: true,
            ..Default::default()
        },
        "Remote Op",
    )
    .await;
    assert!(op.call::<TerminalsList>(TerminalsListParams::default()).await.is_ok());
    let missing_term = Uuid::now_v7();
    for (method, params) in [
        (TerminalsCreate::NAME, json!({ "cwd": host.root })),
        (TerminalsInput::NAME, json!({ "terminal_id": missing_term, "data": "" })),
        (TerminalsResize::NAME, json!({ "terminal_id": missing_term, "cols": 80, "rows": 24 })),
        (TerminalsClose::NAME, json!({ "terminal_id": missing_term })),
        (IntegrationLogin::NAME, json!({ "thread_id": Uuid::now_v7() })),
    ] {
        let err = op.call_raw(method, params).await.unwrap_err().to_string();
        assert!(err.contains("-32015") || err.contains("step_up"), "{method} should require step-up: {err}");
    }
    let op_challenge = op.call::<AccessStepUpRequest>(StepUpRequestParams { reason: Some("run shell".into()) }).await.unwrap();
    bootstrap
        .call::<AccessStepUpConfirm>(StepUpConfirmParams {
            challenge_id: Some(op_challenge.challenge_id),
            code: Some(op_challenge.code),
            token_id: None,
            ttl_secs: Some(60),
        })
        .await
        .unwrap();
    // After step-up confirmation, terminal mutators pass the step-up gate and reach handler validation/not-found instead of -32015.
    let err_after = op.call_raw(TerminalsInput::NAME, json!({ "terminal_id": missing_term, "data": "" })).await.unwrap_err().to_string();
    assert!(!err_after.contains("-32015") && !err_after.contains("step_up"), "step-up should have unlocked terminals.input: {err_after}");
}

#[tokio::test]
async fn revoke_all_revokes_non_bootstrap_closes_sockets_and_preserves_bootstrap_and_except_self() {
    let host = Host::start().await;
    let bootstrap = host.client().await;
    let (p1, c1) = pair_with(&host, PairingCreateParams { label: Some("one".into()), ..Default::default() }, "One").await;
    let (p2, c2) = pair_with(&host, PairingCreateParams { label: Some("two".into()), ..Default::default() }, "Two").await;

    let res = bootstrap.call::<TokensRevokeAll>(TokensRevokeAllParams { except_self: None }).await.unwrap();
    assert_eq!(res.revoked, 2);

    // Both paired sockets are rejected / closed, and bootstrap stays alive.
    assert!(c1.call::<DaemonInfoMethod>(Empty {}).await.is_err());
    assert!(c2.call::<DaemonInfoMethod>(Empty {}).await.is_err());
    assert!(Client::connect(&Endpoint { url: format!("{}/ws", host.url.replace("http:", "ws:")), token: p1.token }).await.is_err());
    assert!(Client::connect(&Endpoint { url: format!("{}/ws", host.url.replace("http:", "ws:")), token: p2.token }).await.is_err());
    assert!(bootstrap.call::<DaemonInfoMethod>(Empty {}).await.is_ok());

    // except_self: Some(true) from a step-up confirmed remote Admin preserves itself and bootstrap while revoking others.
    let (_admin_pair, admin) = pair_with(
        &host,
        PairingCreateParams { label: Some("adm".into()), role: Some(ClientRole::Admin), allow_elevated: true, ..Default::default() },
        "Admin",
    )
    .await;
    let (other_pair, other) = pair_with(&host, PairingCreateParams { label: Some("other".into()), ..Default::default() }, "Other").await;
    // AccessWrite requires Scope::AccessWrite; grant step-up for admin token via bootstrap (AccessStepUpConfirm),
    // and ensure admin also holds AccessWrite for this test scenario by testing revoke_all from bootstrap with except_self,
    // OR minting a scoped Admin + AccessWrite token:
    let mut admin_plus_scopes = ClientRole::Admin.scopes().to_vec();
    admin_plus_scopes.push(Scope::AccessWrite);
    let self_tok = "kbn_self_keep_token";
    let self_id = Uuid::now_v7();
    host.state
        .store
        .token_insert_with(
            self_id,
            &crate::auth::hash(self_tok),
            "admin-self",
            &admin_plus_scopes,
            Some(ClientRole::Admin),
            None,
            None,
            None,
        )
        .unwrap();
    bootstrap.call::<AccessStepUpConfirm>(StepUpConfirmParams { token_id: Some(self_id), ..Default::default() }).await.unwrap();
    let self_client =
        Client::connect(&Endpoint { url: format!("{}/ws", host.url.replace("http:", "ws:")), token: self_tok.into() }).await.unwrap();
    let res2 = self_client.call::<TokensRevokeAll>(TokensRevokeAllParams { except_self: Some(true) }).await.unwrap();
    assert!(res2.revoked >= 2);
    assert!(admin.call::<DaemonInfoMethod>(Empty {}).await.is_err());
    assert!(other.call::<DaemonInfoMethod>(Empty {}).await.is_err());
    assert!(Client::connect(&Endpoint { url: format!("{}/ws", host.url.replace("http:", "ws:")), token: other_pair.token }).await.is_err());
    assert!(self_client.call::<DaemonInfoMethod>(Empty {}).await.is_ok());
    assert!(bootstrap.call::<DaemonInfoMethod>(Empty {}).await.is_ok());
}

#[tokio::test]
async fn ws_rejects_query_token_and_enforces_single_use_session_tickets() {
    use tokio_tungstenite::tungstenite::{client::IntoClientRequest, http::HeaderValue};

    let host = Host::start().await;
    let ws_base = host.url.replace("http:", "ws:");
    let (paired, _) =
        pair_with(&host, PairingCreateParams { label: Some("ticket-client".into()), ..Default::default() }, "Ticket Client").await;

    // Raw ?token= in the WS query string is rejected (401), both alone and alongside an Authorization header.
    let status = |err: tokio_tungstenite::tungstenite::Error| match err {
        tokio_tungstenite::tungstenite::Error::Http(resp) => resp.status().as_u16(),
        other => panic!("expected HTTP refusal, got {other}"),
    };
    let query_url = format!("{ws_base}/ws?{AUTH_QUERY_PARAM}={}", paired.token);
    assert_eq!(status(tokio_tungstenite::connect_async(&query_url).await.unwrap_err()), 401);

    let mut both_req = query_url.into_client_request().unwrap();
    both_req.headers_mut().insert(AUTH_HEADER, HeaderValue::from_str(&format!("Bearer {}", paired.token)).unwrap());
    assert_eq!(status(tokio_tungstenite::connect_async(both_req).await.unwrap_err()), 401);

    // /session ticket works once, then replay returns 401.
    let http = reqwest::Client::new();
    let resp: serde_json::Value =
        http.post(format!("{}/session", host.url)).bearer_auth(&paired.token).send().await.unwrap().json().await.unwrap();
    let ticket = resp["ticket"].as_str().unwrap().to_string();
    let ticket_url = format!("{ws_base}/ws?ticket={ticket}");
    let (mut sock, _) = tokio_tungstenite::connect_async(&ticket_url).await.unwrap();
    sock.close(None).await.unwrap();
    assert_eq!(status(tokio_tungstenite::connect_async(&ticket_url).await.unwrap_err()), 401);

    // A ticket minted before revocation fails after the underlying token is revoked.
    let resp2: serde_json::Value =
        http.post(format!("{}/session", host.url)).bearer_auth(&paired.token).send().await.unwrap().json().await.unwrap();
    let ticket2 = resp2["ticket"].as_str().unwrap().to_string();
    let paired_id = crate::auth::authenticate(&host.state.store, &paired.token).unwrap().unwrap().token_id;
    host.state.store.token_revoke(paired_id).unwrap();
    assert_eq!(status(tokio_tungstenite::connect_async(format!("{ws_base}/ws?ticket={ticket2}")).await.unwrap_err()), 401);

    // Live daemon WS handler logs must redact any query ?token= secret.
    let logs = crate::auth::tests::captured_logs();
    let start = logs.0.lock().unwrap().len();
    let leak_secret = "kyb_live_leak_secret_987654";
    assert_eq!(status(tokio_tungstenite::connect_async(format!("{ws_base}/ws?{AUTH_QUERY_PARAM}={leak_secret}")).await.unwrap_err()), 401);
    tokio::time::sleep(Duration::from_millis(50)).await;
    let emitted = String::from_utf8_lossy(&logs.0.lock().unwrap()[start..]).into_owned();
    assert!(!emitted.contains(leak_secret), "live WS log leaked token: {emitted}");
    assert!(emitted.contains("token=[redacted]"), "expected redacted query log: {emitted}");
}

#[tokio::test]
async fn remote_sign_out_of_default_terminal_account_is_restricted_to_bootstrap() {
    let host = Host::start().await;
    let bootstrap = host.client().await;
    let (admin_pair, _) = pair_with(
        &host,
        PairingCreateParams {
            label: Some("remote-admin".into()),
            role: Some(ClientRole::Admin),
            allow_elevated: true,
            ..Default::default()
        },
        "Remote Admin",
    )
    .await;
    let admin_id = crate::auth::authenticate(&host.state.store, &admin_pair.token).unwrap().unwrap().token_id;
    bootstrap.call::<AccessStepUpConfirm>(StepUpConfirmParams { token_id: Some(admin_id), ..Default::default() }).await.unwrap();
    let remote =
        Client::connect(&Endpoint { url: format!("{}/ws", host.url.replace("http:", "ws:")), token: admin_pair.token }).await.unwrap();
    let err = remote
        .call::<AccountsSignOut>(AccountsSignOutParams {
            kind: ProviderKind::ClaudeCode,
            instance: "default".into(),
            confirm_terminal: true,
        })
        .await
        .unwrap_err();
    assert!(err.to_string().contains("bootstrap"), "{err}");
}

#[tokio::test]
async fn k11_thread_file_http_serves_worktree_project_nested_and_denies_remote_once() {
    let host = Host::start().await;
    let project_dir = scratch_base().join(format!("koko-k11-project-{}", Uuid::now_v7()));
    let worktree_dir = scratch_base().join(format!("koko-k11-worktree-{}", Uuid::now_v7()));
    let outside_dir = scratch_base().join(format!("koko-k11-outside-{}", Uuid::now_v7()));
    std::fs::create_dir_all(project_dir.join("src/nested")).unwrap();
    std::fs::create_dir_all(&worktree_dir).unwrap();
    std::fs::create_dir_all(&outside_dir).unwrap();

    let nested_file = project_dir.join("src/nested/app.rs");
    std::fs::write(&nested_file, "pub fn ok() {}").unwrap();
    let env_file = project_dir.join(".env");
    std::fs::write(&env_file, "SECRET=1").unwrap();
    let once_file = outside_dir.join("once.txt");
    std::fs::write(&once_file, "once-only").unwrap();

    let project = host.state.orchestrator.add_project(project_dir.to_string_lossy().into_owned(), Some("K11".into()), None).unwrap();
    let thread = Thread {
        id: Uuid::now_v7(),
        project_id: project.id,
        title: "K11 Worktree".into(),
        cwd: worktree_dir.to_string_lossy().into_owned(),
        ..host.thread()
    };
    host.state.store.thread_upsert(&thread).unwrap();
    host.state.file_once.allow(thread.id, once_file.canonicalize().unwrap());

    let http = reqwest::Client::new();
    let fetch = |target: &std::path::Path| {
        let http = http.clone();
        let url = format!("{}/threads/{}/file", host.url, thread.id);
        let token = host.state.bootstrap_token.clone();
        let query_path = target.to_string_lossy().into_owned();
        async move { http.get(url).bearer_auth(token).query(&[("path", query_path)]).send().await.unwrap() }
    };

    // Nested file inside project checkout succeeds from worktree thread even with Windows `\` paths.
    let ok_resp = fetch(&nested_file).await;
    assert_eq!(ok_resp.status(), 200);
    assert_eq!(ok_resp.text().await.unwrap(), "pub fn ok() {}");

    // Credential/.env inside project is refused with 403.
    let env_resp = fetch(&env_file).await;
    assert_eq!(env_resp.status(), 403);

    // OnceFiles entry stays local-only and is denied (403) over HTTP.
    let once_resp = fetch(&once_file).await;
    assert_eq!(once_resp.status(), 403);

    let _ = std::fs::remove_dir_all(&project_dir);
    let _ = std::fs::remove_dir_all(&worktree_dir);
    let _ = std::fs::remove_dir_all(&outside_dir);
}

/// #997: one project, a main checkout plus a Git checkout and a plain folder elsewhere on the
/// machine. Preview names conflicts, apply saves once against a revision, a stale editor and an
/// old client's `projects.update` never lose folders, and removing every addition restores the
/// original project.
#[tokio::test]
async fn a_project_gains_and_loses_folders_anywhere_without_changing_identity() {
    let host = Host::start().await;
    let client = host.client().await;
    let info = client.call::<DaemonInfoMethod>(Empty {}).await.unwrap();
    assert!(info.features.iter().any(|f| f == features::PROJECT_ROOTS_V1));

    let web = host.root.join("dev/web");
    let api = host.root.join("services/api");
    let specs = host.root.join("design/specs");
    for dir in [&web, &api, &specs] {
        std::fs::create_dir_all(dir).unwrap();
    }
    let git = |dir: &std::path::Path, args: &[&str]| {
        assert!(std::process::Command::new("git").arg("-C").arg(dir).args(args).output().unwrap().status.success(), "git {args:?}");
    };
    git(&api, &["init", "--quiet", "--initial-branch=main"]);
    let project = client
        .call::<ProjectsAdd>(ProjectsAddParams {
            path: web.to_string_lossy().into_owned(),
            name: Some("Checkout".into()),
            space_id: None,
            kind: None,
            members: None,
        })
        .await
        .unwrap();
    assert!(project.roots.is_empty() && project.roots_revision == 0);

    let text = |path: &std::path::Path| path.to_string_lossy().into_owned();
    let preview = client
        .call::<ProjectsRootsPreview>(ProjectsRootsPreviewParams {
            project_id: project.id,
            paths: vec![text(&api), text(&specs), text(&web), text(&api), text(&host.root.join("nowhere"))],
            draft: None,
        })
        .await
        .unwrap();
    let kinds: Vec<_> = preview.candidates.iter().map(|c| c.problem.as_ref().map(|p| p.kind)).collect();
    assert_eq!(kinds, [None, None, Some(RootProblemKind::IsMain), Some(RootProblemKind::Duplicate), Some(RootProblemKind::NotFound)]);
    assert!(preview.candidates[0].is_git && !preview.candidates[1].is_git);
    assert_eq!((preview.candidates[0].access, preview.candidates[1].access), (RootAccess::ReadWrite, RootAccess::ReadOnly));
    assert_eq!(preview.candidates[0].branch.as_deref(), Some("main"));
    assert_eq!(preview.revision, 0);

    let draft = |id, path: &std::path::Path, access| RootDraft { id, path: text(path), alias: None, access };
    let saved = client
        .call::<ProjectsRootsApply>(ProjectsRootsApplyParams {
            project_id: project.id,
            expected_revision: 0,
            roots: vec![draft(None, &api, RootAccess::ReadWrite), draft(None, &specs, RootAccess::ReadOnly)],
        })
        .await
        .unwrap();
    assert_eq!((saved.id, saved.path.as_str(), saved.roots_revision), (project.id, project.path.as_str(), 1));
    assert_eq!(saved.roots.iter().map(|r| r.alias.as_str()).collect::<Vec<_>>(), ["api", "specs"]);
    assert_eq!(saved.roots[1].access, RootAccess::ReadOnly);

    // A second editor that loaded revision 0 saves nothing.
    let stale = client
        .call_raw(
            ProjectsRootsApply::NAME,
            serde_json::to_value(ProjectsRootsApplyParams { project_id: project.id, expected_revision: 0, roots: vec![] }).unwrap(),
        )
        .await
        .unwrap_err()
        .to_string();
    assert!(stale.contains(&format!("code {}", codes::CONFLICT)), "{stale}");

    // A rejected list saves nothing, and names every bad row.
    let rejected = client
        .call_raw(
            ProjectsRootsApply::NAME,
            serde_json::to_value(ProjectsRootsApplyParams {
                project_id: project.id,
                expected_revision: 1,
                roots: vec![
                    draft(Some(saved.roots[0].id), &api, RootAccess::ReadWrite),
                    draft(None, &web.join(".."), RootAccess::ReadOnly),
                ],
            })
            .unwrap(),
        )
        .await
        .unwrap_err()
        .to_string();
    assert!(rejected.contains(&format!("code {}", codes::INVALID_PARAMS)), "{rejected}");

    // An old client's edit carries no roots and must not clear them.
    let renamed = client
        .call_raw(ProjectsUpdate::NAME, json!({ "project_id": project.id, "name": "Checkout 2" }))
        .await
        .map(|value| serde_json::from_value::<Project>(value).unwrap())
        .unwrap();
    assert_eq!((renamed.name.as_str(), renamed.roots.len(), renamed.roots_revision), ("Checkout 2", 2, 1));

    // Removing every addition leaves the project as it began; the folders stay on disk.
    let restored = client
        .call::<ProjectsRootsApply>(ProjectsRootsApplyParams { project_id: project.id, expected_revision: 1, roots: vec![] })
        .await
        .unwrap();
    assert!(restored.roots.is_empty());
    assert_eq!((restored.id, restored.path.as_str()), (project.id, project.path.as_str()));
    assert!(api.is_dir() && specs.is_dir());
}

/// #997: a main folder that moved is located, not recreated. The project keeps its id, name
/// and additional folders; a main folder that is still there, another project's main folder
/// and an additional folder are all refused as the new home.
#[tokio::test]
async fn a_missing_main_folder_is_located_without_changing_the_project() {
    let host = Host::start().await;
    let client = host.client().await;
    let info = client.call::<DaemonInfoMethod>(Empty {}).await.unwrap();
    assert!(info.features.iter().any(|f| f == features::PROJECT_ROOTS_LOCATE_MAIN_V1));

    let web = host.root.join("dev/web");
    let moved = host.root.join("work/web");
    let api = host.root.join("services/api");
    let other = host.root.join("other/app");
    for dir in [&web, &moved, &api, &other] {
        std::fs::create_dir_all(dir).unwrap();
    }
    let text = |path: &std::path::Path| path.to_string_lossy().into_owned();
    let add = |path: &std::path::Path, name: &str| {
        let (path, name) = (text(path), name.to_string());
        let client = &client;
        async move {
            client
                .call::<ProjectsAdd>(ProjectsAddParams { path, name: Some(name), space_id: None, kind: None, members: None })
                .await
                .unwrap()
        }
    };
    let project = add(&web, "Checkout").await;
    let neighbour = add(&other, "Neighbour").await;
    let saved = client
        .call::<ProjectsRootsApply>(ProjectsRootsApplyParams {
            project_id: project.id,
            expected_revision: 0,
            roots: vec![RootDraft { id: None, path: text(&api), alias: None, access: RootAccess::ReadWrite }],
        })
        .await
        .unwrap();

    let locate = |path: &std::path::Path| {
        let path = text(path);
        let client = &client;
        async move {
            client
                .call_raw(
                    ProjectsLocateMain::NAME,
                    serde_json::to_value(ProjectsLocateMainParams { project_id: project.id, path, draft: None }).unwrap(),
                )
                .await
        }
    };
    // Still there: the main folder is the project's identity and never rebinds.
    let present = locate(&moved).await.unwrap_err().to_string();
    assert!(present.contains("still on this computer"), "{present}");
    let preview = client
        .call::<ProjectsRootsPreview>(ProjectsRootsPreviewParams { project_id: project.id, paths: vec![], draft: None })
        .await
        .unwrap();
    assert!(!preview.main_missing);

    std::fs::remove_dir_all(&web).unwrap();
    let preview = client
        .call::<ProjectsRootsPreview>(ProjectsRootsPreviewParams { project_id: project.id, paths: vec![], draft: None })
        .await
        .unwrap();
    assert!(preview.main_missing, "the editor can offer Locate for the main folder");
    // Neither an additional folder nor another project's main folder can become the main folder.
    for refused in [&api, &other, &host.root.join("nowhere")] {
        assert!(locate(refused).await.is_err(), "{}", refused.display());
    }

    let located = client
        .call::<ProjectsLocateMain>(ProjectsLocateMainParams { project_id: project.id, path: text(&moved), draft: None })
        .await
        .unwrap();
    assert_eq!((located.id, located.name.as_str()), (project.id, "Checkout"));
    assert_eq!(located.path, text(&moved));
    assert_eq!(located.roots.len(), 1, "additional folders stay");
    assert_eq!(located.roots[0].id, saved.roots[0].id);
    assert_eq!(located.roots_revision, saved.roots_revision);
    let neighbour_after = client
        .call::<ProjectsList>(ProjectsListParams { refresh_git: Some(false) })
        .await
        .unwrap()
        .projects
        .into_iter()
        .find(|p| p.id == neighbour.id)
        .unwrap();
    assert_eq!(neighbour_after.path, neighbour.path);
}

#[tokio::test]
async fn files_and_search_reach_a_projects_folders_and_read_only_ones_refuse_writes() {
    let host = Host::start().await;
    let client = host.client().await;
    let info = client.call::<DaemonInfoMethod>(Empty {}).await.unwrap();
    assert!(info.features.iter().any(|f| f == features::PROJECT_ROOTS_FILES_V1));

    let web = host.root.join("dev/web");
    let api = host.root.join("services/api");
    let specs = host.root.join("design/specs");
    for dir in [&web, &api.join("src"), &specs] {
        std::fs::create_dir_all(dir).unwrap();
    }
    std::fs::write(api.join("src/routes.rs"), "fn routes() {}\n").unwrap();
    std::fs::write(specs.join("checkout.md"), "# Checkout\n").unwrap();
    std::fs::write(host.root.join("design/secret.txt"), "outside\n").unwrap();
    let text = |path: &std::path::Path| path.to_string_lossy().into_owned();
    let project = client
        .call::<ProjectsAdd>(ProjectsAddParams { path: text(&web), name: None, space_id: None, kind: None, members: None })
        .await
        .unwrap();
    let saved = client
        .call::<ProjectsRootsApply>(ProjectsRootsApplyParams {
            project_id: project.id,
            expected_revision: 0,
            roots: vec![
                RootDraft { id: None, path: text(&api), alias: None, access: RootAccess::ReadWrite },
                RootDraft { id: None, path: text(&specs), alias: None, access: RootAccess::ReadOnly },
            ],
        })
        .await
        .unwrap();
    let (api_id, specs_id) = (saved.roots[0].id, saved.roots[1].id);

    let listing = client
        .call::<FilesList>(FilesListParams { project_id: project.id, path: String::new(), thread_id: None, root_id: Some(api_id) })
        .await
        .unwrap();
    assert_eq!(listing.entries.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(), ["src"]);
    let found = client
        .call::<FilesSearch>(FilesSearchParams {
            project_id: project.id,
            query: "routes".into(),
            limit: 10,
            thread_id: None,
            root_id: Some(api_id),
            panel: None,
        })
        .await
        .unwrap();
    assert_eq!(found.files, ["src/routes.rs"]);

    // A path can't climb out of the folder it names.
    let escape = client
        .call_raw(FilesRead::NAME, json!({ "project_id": project.id, "root_id": specs_id, "path": "../secret.txt" }))
        .await
        .unwrap_err()
        .to_string();
    assert!(!escape.contains("outside\n"), "{escape}");
    let read = client
        .call::<FilesRead>(FilesReadParams {
            project_id: project.id,
            path: "checkout.md".into(),
            max_bytes: 1024,
            if_version: None,
            root_id: Some(specs_id),
            encoding: None,
        })
        .await
        .unwrap();
    assert_eq!(read.content, "# Checkout\n");

    // A read-only folder refuses writes; a writable one takes them.
    let write = |root_id, path: &str| {
        serde_json::to_value(FilesWriteParams {
            project_id: project.id,
            path: path.into(),
            content: "changed\n".into(),
            expected_version: None,
            root_id: Some(root_id),
            encoding: None,
            convert_to_utf8: false,
        })
        .unwrap()
    };
    let refused = client.call_raw(FilesWrite::NAME, write(specs_id, "checkout.md")).await.unwrap_err().to_string();
    assert!(refused.contains("read-only"), "{refused}");
    assert_eq!(std::fs::read_to_string(specs.join("checkout.md")).unwrap(), "# Checkout\n");
    client.call_raw(FilesWrite::NAME, write(api_id, "src/routes.rs")).await.unwrap();
    assert_eq!(std::fs::read_to_string(api.join("src/routes.rs")).unwrap(), "changed\n");

    // An id from no project's folders is not a path into anywhere.
    let unknown = client
        .call_raw(FilesList::NAME, json!({ "project_id": project.id, "root_id": uuid::Uuid::new_v4() }))
        .await
        .unwrap_err()
        .to_string();
    assert!(unknown.contains(&format!("code {}", codes::NOT_FOUND)), "{unknown}");
}

// Worktree removal requires the lsof or /proc process-ownership backend.
#[cfg(unix)]
#[tokio::test]
async fn a_worktree_chat_gets_its_own_worktree_of_each_git_folder_and_git_acts_on_one_folder() {
    let host = Host::start().await;
    let client = host.client().await;
    let info = client.call::<DaemonInfoMethod>(Empty {}).await.unwrap();
    assert!(info.features.iter().any(|f| f == features::PROJECT_ROOTS_GIT_V1));
    assert!(info.features.iter().any(|f| f == features::PROJECT_ROOTS_GIT_ACTIONS_V1));
    assert!(info.features.iter().any(|f| f == features::PROJECT_ROOTS_GIT_HISTORY_V1));
    let git = |repo: &std::path::Path, args: &[&str]| {
        let output = std::process::Command::new("git")
            .arg("-C")
            .arg(repo)
            .args(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test"])
            .args(args)
            .output()
            .unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    };
    let (web, api, notes) = (host.root.join("dev/web"), host.root.join("services/api"), host.root.join("design/notes"));
    for repo in [&web, &api] {
        std::fs::create_dir_all(repo).unwrap();
        git(repo, &["init", "-q", "-b", "main"]);
        git(repo, &["config", "user.name", "Fixture"]);
        git(repo, &["config", "user.email", "fixture@example.test"]);
        git(repo, &["commit", "--allow-empty", "-qm", "initial"]);
    }
    std::fs::create_dir_all(&notes).unwrap();
    let text = |path: &std::path::Path| path.to_string_lossy().into_owned();
    let project = host.state.orchestrator.add_project(text(&web), Some("Folders fixture".into()), None).unwrap();
    let saved = client
        .call::<ProjectsRootsApply>(ProjectsRootsApplyParams {
            project_id: project.id,
            expected_revision: 0,
            roots: vec![
                RootDraft { id: None, path: text(&api), alias: None, access: RootAccess::ReadWrite },
                RootDraft { id: None, path: text(&notes), alias: None, access: RootAccess::ReadWrite },
            ],
        })
        .await
        .unwrap();
    let (api_id, notes_id) = (saved.roots[0].id, saved.roots[1].id);
    let thread = client
        .call::<ThreadsCreate>(ThreadsCreateParams {
            roots: None,
            pin_account: false,
            project_id: Some(project.id),
            provider: ProviderInstance::default_for(ProviderKind::Codex),
            model: None,
            effort: None,
            permission_mode: None,
            use_worktree: Some(true),
            base_branch: None,
            title: Some("Folders in a worktree".into()),
            message: None,
            thread_id: None,
            message_id: None,
            members: None,
            base_branches: None,
            quoted_from: None,
            comparison_group_id: None,
            fresh_base: false,
            interaction_mode: None,
        })
        .await
        .unwrap();

    // The Git folder gets the chat's own worktree on the chat's branch; the plain folder is read only.
    let branch = format!("koko/{}", thread.id);
    let api_root = thread.roots.iter().find(|root| root.root_id == api_id).unwrap();
    let tree = api_root.worktree.clone().expect("a worktree of the Git folder");
    assert_eq!((api_root.access, tree.branch.as_str()), (RootAccess::ReadWrite, branch.as_str()));
    assert_eq!(api_root.effective_path, tree.path);
    assert_ne!(api_root.effective_path, text(&api));
    assert_eq!(api_root.base_branch.as_deref(), Some("main"));
    let notes_root = thread.roots.iter().find(|root| root.root_id == notes_id).unwrap();
    assert_eq!((notes_root.access, notes_root.worktree.is_none()), (RootAccess::ReadOnly, true));

    // Git acts on the chat's worktree of the folder, never on its shared checkout.
    std::fs::write(std::path::Path::new(&tree.path).join("routes.rs"), "fn routes() {}\n").unwrap();
    let status = client.call::<GitStatusMethod>(GitStatusParams { thread_id: thread.id, root_id: Some(api_id) }).await.unwrap();
    assert_eq!((status.is_git, status.branch.as_deref(), status.dirty_files), (true, Some(branch.as_str()), 1));
    assert_eq!(git(&api, &["status", "--porcelain"]), "", "the shared checkout is untouched");
    let main = client.call::<GitStatusMethod>(GitStatusParams { thread_id: thread.id, root_id: None }).await.unwrap();
    assert_eq!(main.dirty_files, 0, "without root_id the main worktree answers");

    // A plain folder has no Git, and a folder outside the chat is not one of its folders.
    let plain =
        client.call_raw(GitStatusMethod::NAME, json!({ "thread_id": thread.id, "root_id": notes_id })).await.unwrap_err().to_string();
    assert!(plain.contains("not a Git repository"), "{plain}");
    let unknown =
        client.call_raw(GitCommit::NAME, json!({ "thread_id": thread.id, "root_id": Uuid::new_v4(), "message": "x" })).await.unwrap_err();
    assert!(unknown.to_string().contains("folder"), "{unknown}");

    let committed = client
        .call::<GitCommit>(GitCommitParams {
            thread_id: thread.id,
            root_id: Some(api_id),
            message: Some("Add routes".into()),
            include_unstaged: None,
        })
        .await
        .unwrap();
    assert_eq!(git(&api, &["rev-parse", &branch]), committed.commit);
    assert_eq!(git(&api, &["log", "-1", "--format=%s", "main"]), "initial");

    // Commit history reads the folder's own worktree, and its commit diff
    // comes from that folder, never from the main checkout.
    let history = client
        .call::<GitLog>(GitLogParams {
            thread_id: thread.id,
            limit: None,
            offset: None,
            all_branches: false,
            query: None,
            root_id: Some(api_id),
        })
        .await
        .unwrap();
    assert_eq!(history.commits[0].subject, "Add routes");
    assert_eq!(history.branch.as_deref(), Some(branch.as_str()));
    let main_history = client
        .call::<GitLog>(GitLogParams { thread_id: thread.id, limit: None, offset: None, all_branches: false, query: None, root_id: None })
        .await
        .unwrap();
    assert!(main_history.commits.iter().all(|commit| commit.subject != "Add routes"));
    let folder_diff = client
        .call::<ThreadsDiff>(ThreadsDiffParams {
            thread_id: thread.id,
            turn_id: None,
            source: Some(DiffSource::Commit { commit: committed.commit.clone() }),
            include_patch: false,
            path: None,
            root_id: Some(api_id),
        })
        .await
        .unwrap();
    assert_eq!(folder_diff.files.len(), 1);
    assert_eq!(folder_diff.files[0].path, "routes.rs");
    let plain_history =
        client.call_raw(GitLog::NAME, json!({ "thread_id": thread.id, "root_id": notes_id })).await.unwrap_err().to_string();
    assert!(plain_history.contains("not a Git repository"), "{plain_history}");
    let wrong_source = client
        .call_raw(ThreadsDiff::NAME, json!({ "thread_id": thread.id, "root_id": api_id, "source": { "kind": "uncommitted" } }))
        .await
        .unwrap_err()
        .to_string();
    assert!(wrong_source.contains("commit source only"), "{wrong_source}");

    // Stashes act on the folder's worktree; switching its branch is refused, it stays with the chat.
    std::fs::write(std::path::Path::new(&tree.path).join("routes.rs"), "fn routes() { /* v2 */ }\n").unwrap();
    let stashed = client
        .call::<GitStashCreate>(GitStashCreateParams {
            thread_id: thread.id,
            root_id: Some(api_id),
            message: Some("v2".into()),
            include_untracked: false,
        })
        .await
        .unwrap();
    assert_eq!(stashed.dirty_files, 0);
    let listed = client.call::<GitStashList>(GitStashListParams { thread_id: thread.id, root_id: Some(api_id) }).await.unwrap();
    assert_eq!(listed.stashes.len(), 1);
    assert!(listed.stashes[0].message.contains("v2"), "{}", listed.stashes[0].message);
    let main_stashes = client.call::<GitStashList>(GitStashListParams { thread_id: thread.id, root_id: None }).await.unwrap();
    assert!(main_stashes.stashes.is_empty(), "the main checkout has no stash of its own");
    let popped = client
        .call::<GitStashPop>(GitStashActionParams {
            thread_id: thread.id,
            root_id: Some(api_id),
            index: 0,
            expected_id: Some(listed.stashes[0].id.clone()),
        })
        .await
        .unwrap();
    assert_eq!(popped.dirty_files, 1);
    let switch = client
        .call_raw(GitSwitchBranch::NAME, json!({ "thread_id": thread.id, "root_id": api_id, "branch": "main" }))
        .await
        .unwrap_err()
        .to_string();
    assert!(switch.contains("own worktree"), "{switch}");
    assert_eq!(git(&api, &["branch", "--show-current"]), "main", "the shared checkout never moved");

    // Removing the chat's worktree removes its folder worktrees too, keeping their work.
    let inspected = client.call::<WorktreeInspect>(WorktreeInspectParams { thread_id: thread.id }).await.unwrap();
    assert!(!inspected.eligible, "the folder's branch has not landed");
    let refused = client.call_raw(WorktreeRemove::NAME, json!({ "thread_id": thread.id })).await.unwrap_err().to_string();
    assert!(refused.contains("unmerged"), "{refused}");
    client.call::<WorktreeRemove>(WorktreeRemoveParams { thread_id: thread.id, force: true, delete_branch: false }).await.unwrap();
    assert!(!std::path::Path::new(&tree.path).exists());
    let kept = git(&api, &["rev-parse", &format!("refs/koko/worktree-recovery/{}/folders/{api_id}/head", thread.id)]);
    assert_eq!(kept, committed.commit);
    assert_eq!(git(&api, &["rev-parse", &branch]), committed.commit, "the branch is kept by default");
}

#[tokio::test]
async fn git_refuses_a_read_only_folder_for_writes_but_reads_its_status() {
    let host = Host::start().await;
    let client = host.client().await;
    let web = host.root.join("dev/web");
    let docs = host.root.join("docs/site");
    for repo in [&web, &docs] {
        std::fs::create_dir_all(repo).unwrap();
        let output = std::process::Command::new("git").arg("-C").arg(repo).args(["init", "-q", "-b", "main"]).output().unwrap();
        assert!(output.status.success());
    }
    std::fs::write(docs.join("index.md"), "# Docs\n").unwrap();
    let text = |path: &std::path::Path| path.to_string_lossy().into_owned();
    let project = host.state.orchestrator.add_project(text(&web), Some("Read-only fixture".into()), None).unwrap();
    let saved = client
        .call::<ProjectsRootsApply>(ProjectsRootsApplyParams {
            project_id: project.id,
            expected_revision: 0,
            roots: vec![RootDraft { id: None, path: text(&docs), alias: None, access: RootAccess::ReadOnly }],
        })
        .await
        .unwrap();
    let docs_id = saved.roots[0].id;
    let thread = client
        .call::<ThreadsCreate>(ThreadsCreateParams {
            roots: None,
            pin_account: false,
            project_id: Some(project.id),
            provider: ProviderInstance::default_for(ProviderKind::Codex),
            model: None,
            effort: None,
            permission_mode: None,
            use_worktree: Some(false),
            base_branch: None,
            title: None,
            message: None,
            thread_id: None,
            message_id: None,
            members: None,
            base_branches: None,
            quoted_from: None,
            comparison_group_id: None,
            fresh_base: false,
            interaction_mode: None,
        })
        .await
        .unwrap();
    let status = client.call::<GitStatusMethod>(GitStatusParams { thread_id: thread.id, root_id: Some(docs_id) }).await.unwrap();
    assert_eq!(status.dirty_files, 1);
    for (method, params) in [
        (GitCommit::NAME, json!({ "thread_id": thread.id, "root_id": docs_id, "message": "Docs" })),
        (GitStage::NAME, json!({ "thread_id": thread.id, "root_id": docs_id, "paths": ["index.md"] })),
        (GitDiscard::NAME, json!({ "thread_id": thread.id, "root_id": docs_id, "paths": ["index.md"] })),
        (GitPush::NAME, json!({ "thread_id": thread.id, "root_id": docs_id })),
        (PrCreate::NAME, json!({ "thread_id": thread.id, "root_id": docs_id, "title": "Docs", "body": "Docs" })),
        (GitStashCreate::NAME, json!({ "thread_id": thread.id, "root_id": docs_id, "include_untracked": true })),
        (GitStashApply::NAME, json!({ "thread_id": thread.id, "root_id": docs_id, "index": 0 })),
        (GitSwitchBranch::NAME, json!({ "thread_id": thread.id, "root_id": docs_id, "branch": "other", "create": true })),
    ] {
        let refused = client.call_raw(method, params).await.unwrap_err().to_string();
        assert!(refused.contains("read-only"), "{method}: {refused}");
    }
    assert!(docs.join("index.md").exists(), "a refused discard deletes nothing");
    // Reading a read-only folder's stashes and branches is fine.
    let listed = client.call::<GitStashList>(GitStashListParams { thread_id: thread.id, root_id: Some(docs_id) }).await.unwrap();
    assert!(listed.stashes.is_empty());
    client
        .call::<GitBranches>(GitBranchesParams {
            project_id: project.id,
            thread_id: Some(thread.id),
            root_id: Some(docs_id),
            repo: None,
            fetch: false,
            include_remote: false,
        })
        .await
        .unwrap();
}

#[tokio::test]
async fn branch_switching_and_stashes_act_on_a_shared_git_folder_not_the_main_checkout() {
    let host = Host::start().await;
    let client = host.client().await;
    let git = |repo: &std::path::Path, args: &[&str]| {
        let output = std::process::Command::new("git")
            .arg("-C")
            .arg(repo)
            .args(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test"])
            .args(args)
            .output()
            .unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    };
    let (web, api) = (host.root.join("dev/web"), host.root.join("services/api"));
    for repo in [&web, &api] {
        std::fs::create_dir_all(repo).unwrap();
        git(repo, &["init", "-q", "-b", "main"]);
        git(repo, &["config", "user.name", "Fixture"]);
        git(repo, &["config", "user.email", "fixture@example.test"]);
        std::fs::write(repo.join("file.txt"), "one\n").unwrap();
        git(repo, &["add", "."]);
        git(repo, &["commit", "-qm", "initial"]);
    }
    git(&api, &["branch", "feature"]);
    let text = |path: &std::path::Path| path.to_string_lossy().into_owned();
    let project = host.state.orchestrator.add_project(text(&web), Some("Folder actions fixture".into()), None).unwrap();
    let saved = client
        .call::<ProjectsRootsApply>(ProjectsRootsApplyParams {
            project_id: project.id,
            expected_revision: 0,
            roots: vec![RootDraft { id: None, path: text(&api), alias: None, access: RootAccess::ReadWrite }],
        })
        .await
        .unwrap();
    let api_id = saved.roots[0].id;
    let thread = client
        .call::<ThreadsCreate>(ThreadsCreateParams {
            roots: None,
            pin_account: false,
            project_id: Some(project.id),
            provider: ProviderInstance::default_for(ProviderKind::Codex),
            model: None,
            effort: None,
            permission_mode: None,
            use_worktree: Some(false),
            base_branch: None,
            title: None,
            message: None,
            thread_id: None,
            message_id: None,
            members: None,
            base_branches: None,
            quoted_from: None,
            comparison_group_id: None,
            fresh_base: false,
            interaction_mode: None,
        })
        .await
        .unwrap();

    // The folder's branches are its own, and switching moves only the folder.
    let branches = client
        .call::<GitBranches>(GitBranchesParams {
            project_id: project.id,
            thread_id: Some(thread.id),
            root_id: Some(api_id),
            repo: None,
            fetch: false,
            include_remote: true,
        })
        .await
        .unwrap();
    assert_eq!(branches.current.as_deref(), Some("main"));
    assert!(branches.branches.iter().any(|b| b.name == "feature" && !b.is_current));
    assert!(branches.remembered.is_none(), "a folder has no remembered base branch");
    let switched = client
        .call::<GitSwitchBranch>(GitSwitchBranchParams {
            thread_id: thread.id,
            root_id: Some(api_id),
            branch: "feature".into(),
            create: false,
        })
        .await
        .unwrap();
    assert_eq!(switched.branch.as_deref(), Some("feature"));
    assert_eq!(git(&api, &["branch", "--show-current"]), "feature");
    assert_eq!(git(&web, &["branch", "--show-current"]), "main", "the main checkout never moved");

    // A stash in the folder leaves the main checkout's files and stash list alone.
    std::fs::write(api.join("file.txt"), "two\n").unwrap();
    client
        .call::<GitStashCreate>(GitStashCreateParams {
            thread_id: thread.id,
            root_id: Some(api_id),
            message: None,
            include_untracked: false,
        })
        .await
        .unwrap();
    assert_eq!(std::fs::read_to_string(api.join("file.txt")).unwrap(), "one\n");
    assert_eq!(git(&web, &["stash", "list"]), "");
    let listed = client.call::<GitStashList>(GitStashListParams { thread_id: thread.id, root_id: Some(api_id) }).await.unwrap();
    assert_eq!(listed.stashes.len(), 1);
    client
        .call::<GitStashPop>(GitStashActionParams {
            thread_id: thread.id,
            root_id: Some(api_id),
            index: 0,
            expected_id: Some(listed.stashes[0].id.clone()),
        })
        .await
        .unwrap();
    assert_eq!(std::fs::read_to_string(api.join("file.txt")).unwrap(), "two\n");

    // Naming a folder without its thread, or one the thread does not have, is refused.
    let no_thread =
        client.call_raw(GitBranches::NAME, json!({ "project_id": project.id, "root_id": api_id })).await.unwrap_err().to_string();
    assert!(no_thread.contains("needs its thread"), "{no_thread}");
    let unknown =
        client.call_raw(GitStashList::NAME, json!({ "thread_id": thread.id, "root_id": Uuid::new_v4() })).await.unwrap_err().to_string();
    assert!(unknown.contains("folder"), "{unknown}");
}

#[tokio::test]
async fn a_pull_request_for_a_folder_never_falls_back_to_the_main_checkout() {
    let host = Host::start().await;
    let client = host.client().await;
    let info = client.call::<DaemonInfoMethod>(Empty {}).await.unwrap();
    assert!(info.features.iter().any(|f| f == features::PROJECT_ROOTS_PULL_REQUEST_V1));
    let (web, api, notes) = (host.root.join("dev/web"), host.root.join("services/api"), host.root.join("design/notes"));
    for repo in [&web, &api] {
        std::fs::create_dir_all(repo).unwrap();
        let output = std::process::Command::new("git").arg("-C").arg(repo).args(["init", "-q", "-b", "main"]).output().unwrap();
        assert!(output.status.success());
    }
    // Only the main checkout has a remote: a folder pull request must not borrow it.
    let output = std::process::Command::new("git")
        .arg("-C")
        .arg(&web)
        .args(["remote", "add", "origin", "https://github.com/acme/web.git"])
        .output()
        .unwrap();
    assert!(output.status.success());
    std::fs::create_dir_all(&notes).unwrap();
    let text = |path: &std::path::Path| path.to_string_lossy().into_owned();
    let project = host.state.orchestrator.add_project(text(&web), Some("Pull request fixture".into()), None).unwrap();
    let saved = client
        .call::<ProjectsRootsApply>(ProjectsRootsApplyParams {
            project_id: project.id,
            expected_revision: 0,
            roots: vec![
                RootDraft { id: None, path: text(&api), alias: None, access: RootAccess::ReadWrite },
                RootDraft { id: None, path: text(&notes), alias: None, access: RootAccess::ReadWrite },
            ],
        })
        .await
        .unwrap();
    let (api_id, notes_id) = (saved.roots[0].id, saved.roots[1].id);
    let thread = client
        .call::<ThreadsCreate>(ThreadsCreateParams {
            roots: None,
            pin_account: false,
            project_id: Some(project.id),
            provider: ProviderInstance::default_for(ProviderKind::Codex),
            model: None,
            effort: None,
            permission_mode: None,
            use_worktree: Some(false),
            base_branch: None,
            title: None,
            message: None,
            thread_id: None,
            message_id: None,
            members: None,
            base_branches: None,
            quoted_from: None,
            comparison_group_id: None,
            fresh_base: false,
            interaction_mode: None,
        })
        .await
        .unwrap();
    let create = |root_id| json!({ "thread_id": thread.id, "root_id": root_id, "title": "Api", "body": "Api", "commit_first": false });
    let no_remote = client.call_raw(PrCreate::NAME, create(api_id)).await.unwrap_err().to_string();
    assert!(no_remote.contains("No git remotes"), "{no_remote}");
    let plain = client.call_raw(PrCreate::NAME, create(notes_id)).await.unwrap_err().to_string();
    assert!(plain.contains("not a Git repository"), "{plain}");
    let unknown = client.call_raw(PrCreate::NAME, create(Uuid::new_v4())).await.unwrap_err().to_string();
    assert!(unknown.contains("folder"), "{unknown}");
}

#[tokio::test]
async fn a_binary_frame_is_refused_with_a_reason_then_closed_with_the_protocol_code() {
    // #860: the client protocol is JSON-RPC over text. A binary frame gets a structured refusal, then a 1003 close.
    let host = Host::start().await;
    let principal = crate::auth::authenticate(&host.state.store, &host.state.bootstrap_token).unwrap().unwrap();
    let ticket = host.state.tickets.create(principal).unwrap();
    let (mut socket, _) = connect_async(format!("{}/ws?ticket={ticket}", host.url.replace("http:", "ws:"))).await.unwrap();
    socket.send(Message::Binary(vec![1, 2, 3].into())).await.unwrap();
    let mut refusal = None;
    let mut close = None;
    while let Ok(Some(frame)) = tokio::time::timeout(Duration::from_secs(3), socket.next()).await {
        match frame {
            Ok(Message::Text(text)) => {
                let value: serde_json::Value = serde_json::from_str(&text).unwrap();
                if value["method"] == "connection.refused" {
                    refusal = Some(value);
                }
            }
            Ok(Message::Close(frame)) => {
                close = frame;
                break;
            }
            Ok(_) => {}
            Err(_) => break,
        }
    }
    let refusal = refusal.expect("a refusal before the close");
    assert_eq!(refusal["params"]["code"], koko_protocol::codes::INVALID_REQUEST);
    let close = close.expect("a close frame");
    assert_eq!(u16::from(close.code), 1003);
}
