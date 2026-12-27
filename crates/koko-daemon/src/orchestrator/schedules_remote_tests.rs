// Schedules on another machine (#297): the machine that ran a run reports how its turn ended to the schedule's
// home machine, and a schedule for a fixed machine lives on that machine. Two real daemon states on the in-process
// multi-daemon harness, as in `remote_delegation_tests.rs` (whose checkout helpers and scripted driver this uses).

/// Run a two-daemon test on the stack the daemon's own runtime gives its threads: the
/// unoptimized dispatch frames under a remote schedule run do not fit a test thread's
/// 2 MiB, and a test must not depend on how close to the edge the dispatch happens to be.
fn on_daemon_stack<F, Fut>(make: F)
where
    F: FnOnce() -> Fut + Send + 'static,
    Fut: std::future::Future<Output = ()>,
{
    std::thread::Builder::new()
        .stack_size(crate::RUNTIME_THREAD_STACK)
        .spawn(move || {
            // Both peers need to service heartbeats while the test performs synchronous
            // store and checkout work. Keep the daemon stack size on workers too.
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .thread_stack_size(crate::RUNTIME_THREAD_STACK)
                .enable_all()
                .build()
                .unwrap()
                .block_on(make());
        })
        .unwrap()
        .join()
        .unwrap();
}

mod schedule_remote_tests {
    use super::*;
    use crate::network::harness::{Cluster, Node, NodeSpec, WAIT, eventually as wait_until};

    struct Home {
        _cluster: Cluster,
        a: Node,
        b: Node,
        spawned: Arc<std::sync::Mutex<Vec<ScriptedChild>>>,
        schedule: Schedule,
        /// b's copy of the project, when it has one.
        project_b: Option<Project>,
    }

    /// How the two machines are set up.
    #[derive(Default)]
    struct Setup {
        /// b is a Koko from before `schedules.report.v1`.
        older: bool,
        /// The project is a group of `api` and `web` on a; b has a group of these members (none: no group).
        group_on_b: Option<&'static [&'static str]>,
        /// b is a Koko from before `schedules.group.v1`.
        no_group_flag: bool,
        /// After both groups synced, this member's folder is gone on b (not cloned back yet).
        missing_on_b: Option<&'static str>,
    }

    impl Home {
        async fn new(older: bool) -> Option<Self> {
            Self::with(Setup { older, ..Default::default() }).await
        }

        async fn with(setup: Setup) -> Option<Self> {
            let cluster = Cluster::new(&[NodeSpec::owner("a"), NodeSpec::owner("b")])?;
            let spawned = Arc::new(std::sync::Mutex::new(Vec::new()));
            let (project_a, project_b) = match setup.group_on_b {
                None => {
                    let (repo_a, repo_b) = two_checkouts(cluster.dir.path());
                    (git_project("repo-a", &repo_a), Some(git_project("repo-b", &repo_b)))
                }
                Some(on_b) => {
                    let (folder_a, folder_b) = group_checkouts(cluster.dir.path(), on_b);
                    let on_b = (!on_b.is_empty()).then(|| group_project("acme-b", &folder_b, on_b));
                    (group_project("acme", &folder_a, &["api", "web"]), on_b)
                }
            };
            let a = cluster.start_with("a", true, scripted_drivers(&Arc::new(std::sync::Mutex::new(Vec::new())))).await;
            let b = cluster.start_with("b", true, scripted_drivers(&spawned)).await;
            // These runs start from a's timer on b: b is a Koko from before it kept its own schedules.
            b.state.network.withhold_feature(features::SCHEDULES_HOME_V1);
            if setup.older {
                b.state.network.withhold_feature(features::SCHEDULES_REPORT_V1);
            }
            if setup.no_group_flag {
                b.state.network.withhold_feature(features::SCHEDULES_GROUP_V1);
            }
            cluster.form(&a, &[&b], JoinVia::Auto).await;
            a.state.store.project_insert(&project_a).unwrap();
            crate::network::repo_identity::refresh(&a.state.store, &project_a).await;
            let project_a = a.state.store.project_get(project_a.id).unwrap().unwrap();
            if let Some(project_b) = &project_b {
                b.state.store.project_insert(project_b).unwrap();
            }
            wait_until("a and b linked", WAIT, || crate::network::harness::linked(&a, &b)).await;
            if let Some(member) = setup.missing_on_b {
                let project_b = project_b.as_ref().unwrap();
                crate::network::group_sync::reconcile(&a.state).await;
                crate::network::group_sync::reconcile(&b.state).await;
                let lineage_a = crate::network::group_sync::lineages(&a.state.store).remove(&project_a.id);
                let lineage_b = crate::network::group_sync::lineages(&b.state.store).remove(&project_b.id);
                assert!(lineage_a.is_some() && lineage_a == lineage_b, "{lineage_a:?} {lineage_b:?}");
                std::fs::remove_dir_all(std::path::Path::new(&project_b.path).join(member)).unwrap();
            }
            wait_until("a knows b's features", WAIT, || {
                a.state.orchestrator.remote_hub().and_then(|hub| hub.target(&b.id())).is_some_and(|target| target.features.is_some())
            })
            .await;
            let schedule = a
                .state
                .orchestrator
                .schedule_create(ScheduleDraft {
                    name: "Nightly check".into(),
                    prompt: "Check the nightly build".into(),
                    pre_run_check: None,
                    script: None,
                    project_id: project_a.id,
                    provider: ProviderInstance::default_for(ProviderKind::ClaudeCode),
                    model: None,
                    effort: None,
                    permission_mode: Some(PermissionMode::Supervised),
                    machine: ScheduleMachine::Fixed { machine_id: b.id(), name: "b".into() },
                    timing: ScheduleTiming::EveryHours { hours: 1, from: chrono::Utc::now() },
                    time_zone: "UTC".into(),
                    thread_policy: ScheduleThreadPolicy::NewEach,
                    delivery: ScheduleDelivery::Queue,
                    missed: ScheduleMissed::RunOnce,
                    enabled: true,
                })
                .unwrap();
            Some(Self { _cluster: cluster, a, b, spawned, schedule, project_b })
        }

        fn b_name(&self) -> String {
            self.a.state.orchestrator.remote_hub().and_then(|hub| hub.target(&self.b.id())).unwrap().name
        }

        /// Run now on b, expecting it not to start.
        async fn refused(&self) -> ScheduleRun {
            let run = self.a.state.orchestrator.schedule_run_now(self.schedule.id).await.unwrap();
            assert_ne!(run.outcome, ScheduleRunOutcome::Started, "{run:?}");
            assert!(self.spawned.lock().unwrap().is_empty(), "b started no agent");
            run
        }

        /// Run now on b, and the agent b started for it.
        async fn run(&self) -> (ScheduleRun, ScheduleChild) {
            // The agent b starts for this run, not one an earlier run left in the list.
            let before = self.spawned.lock().unwrap().len();
            let run = self.a.state.orchestrator.schedule_run_now(self.schedule.id).await.unwrap();
            assert_eq!((run.outcome, run.machine_id.clone()), (ScheduleRunOutcome::Started, self.b.id()), "{:?}", run.reason);
            let agent = eventually(|| async { self.spawned.lock().unwrap().get(before).cloned() }).await;
            eventually(|| async { agent.transcript().await.contains("Check the nightly build").then_some(()) }).await;
            (run, ScheduleChild(agent))
        }

        fn run_on_a(&self, id: ScheduleRunId) -> ScheduleRun {
            self.a.state.store.schedule_run_get(id).unwrap().unwrap()
        }

        async fn ended_on_a(&self, id: ScheduleRunId) -> ScheduleRun {
            eventually(|| async { Some(self.run_on_a(id)).filter(|run| run.ended_at.is_some()) }).await
        }

        fn reports_on_b(&self) -> Vec<OutboxItem> {
            self.b.state.store.outbox_list(None, None).unwrap().into_iter().filter(|item| item.kind == OutboxKind::ScheduleReport).collect()
        }
    }

    struct ScheduleChild(ScriptedChild);

    impl ScheduleChild {
        async fn end(&self, stop_reason: StopReason) {
            self.0.tx.send(completed_response(stop_reason)).await.unwrap();
        }
    }

    #[test]
    fn a_remote_run_that_fails_is_failed_at_home_and_one_that_completes_is_done() {
        on_daemon_stack(run_a_remote_run_that_fails_is_failed_at_home_and_one_that_completes_is_done);
    }

    async fn run_a_remote_run_that_fails_is_failed_at_home_and_one_that_completes_is_done() {
        let Some(home) = Home::new(false).await else { return };
        let (run, agent) = home.run().await;
        assert_eq!(run.reason, None, "b reports, so there is nothing to say yet");
        agent.end(StopReason::Error).await;
        let failed = home.ended_on_a(run.id).await;
        assert_eq!(failed.outcome, ScheduleRunOutcome::Failed);
        assert_eq!(failed.reason.as_deref(), Some("The run failed."));
        assert_eq!(failed.thread_id, run.thread_id, "Open thread opens b's thread");

        let (run, agent) = home.run().await;
        agent.0.finish("all green").await;
        let done = home.ended_on_a(run.id).await;
        assert_eq!((done.outcome, done.reason.clone()), (ScheduleRunOutcome::Started, None));
    }

    #[test]
    fn a_report_made_while_home_is_offline_arrives_later_and_a_duplicate_changes_nothing() {
        on_daemon_stack(run_a_report_made_while_home_is_offline_arrives_later_and_a_duplicate_changes_nothing);
    }

    async fn run_a_report_made_while_home_is_offline_arrives_later_and_a_duplicate_changes_nothing() {
        let Some(home) = Home::new(false).await else { return };
        let (run, agent) = home.run().await;
        home.a.set_network_enabled(false);
        wait_until("b loses a", WAIT, || home.b.state.network.peers.link(&home.a.id()).is_none()).await;
        agent.end(StopReason::Interrupted).await;
        eventually(|| async { (!home.reports_on_b().is_empty()).then_some(()) }).await;
        assert_eq!(home.run_on_a(run.id).outcome, ScheduleRunOutcome::Started, "not delivered while a is away");

        home.a.set_network_enabled(true);
        let stopped = home.ended_on_a(run.id).await;
        assert_eq!((stopped.outcome, stopped.reason.as_deref()), (ScheduleRunOutcome::Failed, Some("The run was stopped.")));
        let report = eventually(|| async { home.reports_on_b().into_iter().find(|item| item.state == OutboxState::Delivered) }).await;

        // The same report again, now saying it completed: the run that ended keeps its outcome.
        let mut params: PeerSchedulesReportParams = serde_json::from_value(report.payload).unwrap();
        params.failure = None;
        home.a.state.orchestrator.peer_schedules_report(&home.b.id(), params).unwrap();
        assert_eq!(home.run_on_a(run.id), stopped);
    }

    #[test]
    fn a_run_on_an_older_machine_stays_started_and_says_why() {
        on_daemon_stack(run_a_run_on_an_older_machine_stays_started_and_says_why);
    }

    async fn run_a_run_on_an_older_machine_stays_started_and_says_why() {
        let Some(home) = Home::new(true).await else { return };
        let (run, agent) = home.run().await;
        let name = home.b_name();
        assert_eq!(run.reason, Some(format!("Result not reported by {name} (update Koko there)")));
        agent.end(StopReason::Error).await;
        // b has its turn's end and nowhere to send it.
        let thread_id = run.thread_id.unwrap();
        eventually(|| async {
            let thread = home.b.state.store.thread_get(thread_id).unwrap()?;
            (!matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval)).then_some(())
        })
        .await;
        assert!(home.reports_on_b().is_empty());
        let still = home.run_on_a(run.id);
        assert_eq!((still.outcome, still.ended_at), (ScheduleRunOutcome::Started, None));
    }

    /// The run on b's thread: in b's group, in its folder, with every member, as a group chat started there.
    fn assert_in_group(home: &Home, run: &ScheduleRun) {
        let thread = home.b.state.store.thread_get(run.thread_id.unwrap()).unwrap().unwrap();
        let group = home.project_b.as_ref().unwrap();
        assert_eq!(thread.project_id, group.id, "the run starts in b's copy of the group");
        assert_eq!(thread.cwd, group.path, "in the group's folder");
        let members: Vec<&str> = thread.members.iter().map(|member| member.path.as_str()).collect();
        let expected: Vec<&str> = group.members.iter().map(|member| member.path.as_str()).collect();
        assert_eq!(members, expected);
    }

    // The bug on 0.28.1: a group project's schedule set to run on another machine that has the group failed with
    // "b has no checkout of this repository", because b only looked at single-repository projects.
    #[test]
    fn a_group_schedule_runs_in_the_other_machines_copy_of_the_group() {
        on_daemon_stack(run_a_group_schedule_runs_in_the_other_machines_copy_of_the_group);
    }

    async fn run_a_group_schedule_runs_in_the_other_machines_copy_of_the_group() {
        let Some(home) = Home::with(Setup { group_on_b: Some(&["api", "web"]), ..Default::default() }).await else { return };
        let (run, _agent) = home.run().await;
        assert_in_group(&home, &run);
    }

    #[test]
    fn a_group_schedule_goes_to_the_synced_group_while_its_repositories_differ() {
        on_daemon_stack(run_a_group_schedule_goes_to_the_synced_group_while_its_repositories_differ);
    }

    async fn run_a_group_schedule_goes_to_the_synced_group_while_its_repositories_differ() {
        // b's group lost `web` for now, but group sync tied it to a's group: the run still goes there.
        let setup = Setup { group_on_b: Some(&["api", "web"]), missing_on_b: Some("web"), ..Default::default() };
        let Some(home) = Home::with(setup).await else { return };
        let (run, _agent) = home.run().await;
        assert_in_group(&home, &run);
    }

    #[test]
    fn a_machine_without_the_group_says_so_and_offers_to_add_it() {
        on_daemon_stack(run_a_machine_without_the_group_says_so_and_offers_to_add_it);
    }

    async fn run_a_machine_without_the_group_says_so_and_offers_to_add_it() {
        let Some(home) = Home::with(Setup { group_on_b: Some(&[]), ..Default::default() }).await else { return };
        let run = home.refused().await;
        let b = home.b_name();
        assert_eq!(run.outcome, ScheduleRunOutcome::Failed);
        assert_eq!(
            run.reason,
            Some(format!("{b} doesn't have the acme group. Add it there (its menu → Add to another machine…)."))
        );

        // The answer carries what the client's fix button needs.
        let project = home.a.state.store.project_get(home.schedule.project_id).unwrap().unwrap();
        let params = PeerSchedulesStartParams {
            repo: project.repo.clone().unwrap(),
            project_name: project.name.clone(),
            launch: ScheduleLaunch {
                schedule_id: home.schedule.id,
                schedule_name: home.schedule.name.clone(),
                prompt: home.schedule.prompt.clone(),
                late_context: None,
                late_label: None,
                pre_run_check: None,
                script: None,
                provider: home.schedule.provider.clone(),
                model: None,
                effort: None,
                permission_mode: home.schedule.permission_mode,
                thread_id: Uuid::now_v7(),
                message_id: Uuid::now_v7(),
                continue_thread: None,
                fresh_session: false,
                delivery: ScheduleDelivery::Queue,
                run_id: None,
                unattended: false,
            },
            group: Some(home.a.state.orchestrator.group_match(&project).await),
        };
        let error = home.b.state.orchestrator.peer_schedules_start(&home.a.id(), params).await.unwrap_err();
        assert_eq!(error.code, codes::NOT_FOUND);
        assert_eq!(error.data.as_ref().and_then(|data| data["needs"].as_str()), Some(NEEDS_PROJECT));
    }

    /// A thread on `node` in its copy of the project, with no turn started.
    async fn quiet_thread(node: &Node, project_id: ProjectId) -> ThreadId {
        node.state
            .orchestrator
            .create_thread(methods::ThreadsCreateParams {
                roots: None,
                pin_account: false,
                project_id: Some(project_id),
                provider: ProviderInstance::default_for(ProviderKind::ClaudeCode),
                model: None,
                effort: None,
                permission_mode: None,
                use_worktree: None,
                base_branch: None,
                title: Some("Moved back".into()),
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
            .unwrap()
            .id
    }

    fn departed(peer: &str, peer_name: &str, peer_thread_id: ThreadId) -> MoveInfo {
        MoveInfo {
            state: MoveState::Departed,
            peer: peer.to_string(),
            peer_name: peer_name.to_string(),
            peer_thread_id: Some(peer_thread_id),
            lease_until: None,
            operation_id: Uuid::now_v7(),
            branch: None,
            commit: None,
            uncertain: false,
        }
    }

    #[test]
    fn a_kept_thread_that_moved_on_the_running_machine_pauses_the_schedule_at_home() {
        on_daemon_stack(run_a_kept_thread_that_moved_on_the_running_machine_pauses_the_schedule_at_home);
    }

    async fn run_a_kept_thread_that_moved_on_the_running_machine_pauses_the_schedule_at_home() {
        let Some(home) = Home::new(false).await else { return };
        let mut draft = home.schedule.draft();
        draft.thread_policy = ScheduleThreadPolicy::Continue;
        let schedule = home.a.state.orchestrator.schedule_create(draft).unwrap();
        let run = home.a.state.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        assert_eq!((run.outcome, run.machine_id.clone()), (ScheduleRunOutcome::Started, home.b.id()));
        let kept = run.thread_id.unwrap();
        let agent = eventually(|| async { home.spawned.lock().unwrap().last().cloned() }).await;
        agent.finish("done").await;
        home.ended_on_a(run.id).await;

        // The kept thread moves from b back to a, arriving there as a new thread.
        let arrived = quiet_thread(&home.a, home.schedule.project_id).await;
        // Until b sees a's capabilities it treats a as an older home and replaces a moved thread.
        let a_name = eventually(|| async {
            let target = home.b.state.orchestrator.remote_hub()?.target(&home.a.id())?;
            target.features?.iter().any(|f| f == features::SCHEDULES_MOVED_THREAD_V1).then_some(target.name)
        })
        .await;
        home.b.state.store.thread_set_moved(kept, Some(&departed(&home.a.id(), &a_name, arrived))).unwrap();

        let skipped = home.a.state.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        assert_eq!(skipped.outcome, ScheduleRunOutcome::Skipped, "{:?}", skipped.reason);
        assert!(skipped.reason.as_deref().unwrap().contains(&format!("moved to {a_name}")), "{:?}", skipped.reason);
        assert_eq!(home.spawned.lock().unwrap().len(), 1, "b started no replacement thread");
        let paused = home.a.state.store.schedule_get(schedule.id).unwrap().unwrap();
        assert!(!paused.enabled && paused.next_run_at.is_none());
        assert!(paused.paused_reason.as_deref().unwrap().contains(&a_name));
        assert_eq!(
            paused.moved_thread,
            Some(MovedThreadTarget { thread_id: arrived, machine_id: String::new(), machine_name: a_name.clone() }),
            "the target is on the home machine itself"
        );

        // Pointing the schedule at the thread it became, and resuming, runs there.
        home.a
            .state
            .orchestrator
            .schedule_keep_thread(SchedulesKeepThreadParams { id: schedule.id, thread_id: Some(arrived), machine_id: String::new() })
            .unwrap();
        home.a.state.orchestrator.schedule_set_enabled(SchedulesSetEnabledParams { id: schedule.id, enabled: true }).await.unwrap();
        let run = home.a.state.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        assert_eq!((run.outcome, run.thread_id, run.machine_id.as_str()), (ScheduleRunOutcome::Started, Some(arrived), ""));
    }

    #[test]
    fn a_group_schedule_on_a_machine_from_before_group_schedules_asks_to_update_it() {
        on_daemon_stack(run_a_group_schedule_on_a_machine_from_before_group_schedules_asks_to_update_it);
    }

    async fn run_a_group_schedule_on_a_machine_from_before_group_schedules_asks_to_update_it() {
        let setup = Setup { group_on_b: Some(&["api", "web"]), no_group_flag: true, ..Default::default() };
        let Some(home) = Home::with(setup).await else { return };
        let run = home.refused().await;
        assert_eq!(run.reason, Some(format!("Update Koko on {} to run this group's schedules there.", home.b_name())));
    }
}

mod schedule_home_tests {
    use super::*;
    use crate::network::harness::{Cluster, Node, NodeSpec, WAIT, eventually as wait_until};

    /// `a` is where the person is; `b` is the machine the schedule runs on. Both have a checkout of the repository.
    struct Pair {
        _cluster: Cluster,
        a: Node,
        b: Node,
        project_a: Project,
        project_b: Project,
        spawned_b: Arc<std::sync::Mutex<Vec<ScriptedChild>>>,
    }

    impl Pair {
        /// `older`: b is a Koko from before `schedules.home.v1`.
        async fn new(older: bool) -> Option<Self> {
            let cluster = Cluster::new(&[NodeSpec::owner("a"), NodeSpec::owner("b")])?;
            let spawned_b = Arc::new(std::sync::Mutex::new(Vec::new()));
            let (repo_a, repo_b) = two_checkouts(cluster.dir.path());
            let a = cluster.start_with("a", true, scripted_drivers(&Arc::new(std::sync::Mutex::new(Vec::new())))).await;
            let b = cluster.start_with("b", true, scripted_drivers(&spawned_b)).await;
            if older {
                b.state.network.withhold_feature(features::SCHEDULES_HOME_V1);
            }
            cluster.form(&a, &[&b], JoinVia::Auto).await;
            let project_a = git_project("repo-a", &repo_a);
            a.state.store.project_insert(&project_a).unwrap();
            crate::network::repo_identity::refresh(&a.state.store, &project_a).await;
            let project_b = git_project("repo-b", &repo_b);
            b.state.store.project_insert(&project_b).unwrap();
            wait_until("a and b linked", WAIT, || crate::network::harness::linked(&a, &b)).await;
            wait_until("a knows b's features", WAIT, || {
                a.state.orchestrator.remote_hub().and_then(|hub| hub.target(&b.id())).is_some_and(|target| target.features.is_some())
            })
            .await;
            Some(Self { _cluster: cluster, a, b, project_a, project_b, spawned_b })
        }

        fn draft(&self, machine: ScheduleMachine) -> ScheduleDraft {
            ScheduleDraft {
                name: "Conversation review".into(),
                prompt: "Review yesterday's conversations".into(),
                pre_run_check: None,
                script: None,
                project_id: self.project_a.id,
                provider: ProviderInstance::default_for(ProviderKind::ClaudeCode),
                model: None,
                effort: None,
                permission_mode: Some(PermissionMode::Supervised),
                machine,
                timing: ScheduleTiming::EveryHours { hours: 1, from: chrono::Utc::now() },
                time_zone: "UTC".into(),
                thread_policy: ScheduleThreadPolicy::NewEach,
                delivery: ScheduleDelivery::Queue,
                missed: ScheduleMissed::RunOnce,
                enabled: true,
            }
        }

        fn on_b(&self) -> ScheduleMachine {
            ScheduleMachine::Fixed { machine_id: self.b.id(), name: "b".into() }
        }

        fn list(node: &Node) -> Vec<Schedule> {
            node.state.store.schedules_list(None).unwrap()
        }
    }

    #[test]
    fn a_schedule_made_on_a_for_b_is_kept_by_b_and_fires_there_while_a_is_away() {
        on_daemon_stack(run_a_schedule_made_on_a_for_b_is_kept_by_b_and_fires_there_while_a_is_away);
    }

    async fn run_a_schedule_made_on_a_for_b_is_kept_by_b_and_fires_there_while_a_is_away() {
        let Some(pair) = Pair::new(false).await else { return };
        let made = pair.a.state.orchestrator.schedule_create_routed(pair.draft(pair.on_b())).await.unwrap();
        assert_eq!(made.home_machine_id, pair.b.id());
        assert!(Pair::list(&pair.a).is_empty(), "nothing is kept on a");
        let kept = Pair::list(&pair.b);
        assert_eq!(kept.len(), 1);
        assert_eq!((kept[0].id, kept[0].project_id), (made.id, pair.project_b.id), "b's own checkout of the project");

        // Edited from a's window, through b's client: b's copy changes.
        let mut draft = kept[0].draft();
        draft.prompt = "Review today's conversations".into();
        pair.b.state.orchestrator.schedule_update_routed(SchedulesUpdateParams { id: made.id, draft }).await.unwrap();
        assert_eq!(Pair::list(&pair.b)[0].prompt, "Review today's conversations");
        assert!(Pair::list(&pair.a).is_empty());

        // a sleeps; b's timer still fires, and the run starts on b.
        pair.a.set_network_enabled(false);
        wait_until("b loses a", WAIT, || pair.b.state.network.peers.link(&pair.a.id()).is_none()).await;
        let due = Pair::list(&pair.b)[0].next_run_at.unwrap();
        pair.b.state.orchestrator.schedules_fire_due(due).await.unwrap();
        let agent = eventually(|| async { pair.spawned_b.lock().unwrap().last().cloned() }).await;
        eventually(|| async { agent.transcript().await.contains("Review today's conversations").then_some(()) }).await;
        let run = eventually(|| async {
            Pair::list(&pair.b)[0].last_run.clone().filter(|run| run.outcome != ScheduleRunOutcome::Starting)
        })
        .await;
        assert_eq!((run.outcome, run.machine_id.as_str()), (ScheduleRunOutcome::Started, ""), "{:?}", run.reason);
    }

    #[test]
    fn changing_runs_on_to_b_moves_the_schedule_and_its_history_and_leaves_one_copy() {
        on_daemon_stack(run_changing_runs_on_to_b_moves_the_schedule_and_its_history_and_leaves_one_copy);
    }

    async fn run_changing_runs_on_to_b_moves_the_schedule_and_its_history_and_leaves_one_copy() {
        let Some(pair) = Pair::new(false).await else { return };
        let here = pair.a.state.orchestrator.schedule_create_routed(pair.draft(ScheduleMachine::Home)).await.unwrap();
        // A run that was skipped on a, so the history has something to carry.
        let run = ScheduleRun {
            id: Uuid::now_v7(),
            schedule_id: here.id,
            due_at: None,
            occurrences: 1,
            trigger: ScheduleRunTrigger::Manual,
            started_at: chrono::Utc::now(),
            machine_id: String::new(),
            machine_name: "a".into(),
            thread_id: None,
            outcome: ScheduleRunOutcome::Skipped,
            queued: false,
            reason: Some("skipped".into()),
            late_note: None,
            after_sleep: false,
            ended_at: None,
            check_output: None,
            output: None,
        };
        let claim = koko_store::ScheduleClaim { expected_due: None, next_run_at: None, message_id: Uuid::now_v7() };
        assert!(pair.a.state.store.schedule_claim(&run, &claim).unwrap());

        let mut draft = here.draft();
        draft.machine = pair.on_b();
        let moved = pair.a.state.orchestrator.schedule_update_routed(SchedulesUpdateParams { id: here.id, draft }).await.unwrap();
        assert_eq!((moved.id, moved.home_machine_id.clone()), (here.id, pair.b.id()));
        assert!(Pair::list(&pair.a).is_empty(), "the copy on a is gone");
        assert_eq!(Pair::list(&pair.b).len(), 1);
        let history = pair.b.state.store.schedule_runs(here.id, 10).unwrap();
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].machine_id, pair.a.id(), "a run that was a's is named as a's from b");

        // Moved again (the editor's Move button after a lost answer): still one copy.
        let made_before = Schedule { id: Uuid::now_v7(), machine: pair.on_b(), ..moved.clone() };
        let made_before = Schedule { project_id: pair.project_a.id, home_machine_id: String::new(), ..made_before };
        pair.a.state.store.schedule_insert(&made_before).unwrap();
        let migrated = pair
            .a
            .state
            .orchestrator
            .schedule_move(SchedulesMoveParams { id: made_before.id, machine_id: pair.b.id(), draft: None })
            .await
            .unwrap();
        assert_eq!(migrated.home_machine_id, pair.b.id());
        assert!(Pair::list(&pair.a).is_empty());
        assert_eq!(Pair::list(&pair.b).len(), 2);
    }

    #[test]
    fn a_schedule_kept_by_b_pauses_when_its_thread_moves_and_the_pause_survives_a_move_home() {
        on_daemon_stack(run_a_schedule_kept_by_b_pauses_when_its_thread_moves_and_the_pause_survives_a_move_home);
    }

    async fn run_a_schedule_kept_by_b_pauses_when_its_thread_moves_and_the_pause_survives_a_move_home() {
        let Some(pair) = Pair::new(false).await else { return };
        let mut draft = pair.draft(pair.on_b());
        draft.thread_policy = ScheduleThreadPolicy::Continue;
        let made = pair.a.state.orchestrator.schedule_create_routed(draft).await.unwrap();
        assert_eq!(made.home_machine_id, pair.b.id(), "b keeps it");

        // Its first run makes the kept thread on b.
        let run = pair.b.state.orchestrator.schedule_run_now(made.id).await.unwrap();
        assert_eq!(run.outcome, ScheduleRunOutcome::Started, "{:?}", run.reason);
        let kept = run.thread_id.unwrap();
        let agent = eventually(|| async { pair.spawned_b.lock().unwrap().last().cloned() }).await;
        agent.finish("done").await;
        eventually(|| async {
            let thread = pair.b.state.store.thread_get(kept).unwrap()?;
            (thread.status == ThreadStatus::Idle).then_some(())
        })
        .await;

        // The thread moves from b to a, arriving there as a new thread.
        let arrived = pair
            .a
            .state
            .orchestrator
            .create_thread(methods::ThreadsCreateParams {
                roots: None,
                pin_account: false,
                project_id: Some(pair.project_a.id),
                provider: ProviderInstance::default_for(ProviderKind::ClaudeCode),
                model: None,
                effort: None,
                permission_mode: None,
                use_worktree: None,
                base_branch: None,
                title: Some("Moved back".into()),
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
            .unwrap()
            .id;
        let a_name = pair.b.state.orchestrator.remote_hub().and_then(|hub| hub.target(&pair.a.id())).unwrap().name;
        pair.b
            .state
            .store
            .thread_set_moved(
                kept,
                Some(&MoveInfo {
                    state: MoveState::Departed,
                    peer: pair.a.id(),
                    peer_name: a_name.clone(),
                    peer_thread_id: Some(arrived),
                    lease_until: None,
                    operation_id: Uuid::now_v7(),
                    branch: None,
                    commit: None,
                    uncertain: false,
                }),
            )
            .unwrap();

        // b's timer fires: the run is skipped, no replacement starts, and b pauses the schedule.
        let due = Pair::list(&pair.b)[0].next_run_at.unwrap();
        pair.b.state.orchestrator.schedules_fire_due(due).await.unwrap();
        let paused = eventually(|| async {
            let schedule = Pair::list(&pair.b).into_iter().next()?;
            (!schedule.enabled && schedule.paused_reason.is_some()).then_some(schedule)
        })
        .await;
        assert!(paused.paused_reason.as_deref().unwrap().contains(&a_name));
        assert_eq!(paused.moved_thread.as_ref().map(|target| (target.thread_id, target.machine_id.clone())), Some((arrived, pair.a.id())));
        let skipped = pair.b.state.store.schedule_runs(made.id, 10).unwrap().into_iter().next().unwrap();
        assert_eq!(skipped.outcome, ScheduleRunOutcome::Skipped);
        assert_eq!(pair.b.state.store.threads_list(Some(pair.project_b.id), false).unwrap().len(), 1, "no replacement thread on b");
        assert_eq!(pair.spawned_b.lock().unwrap().len(), 1, "b started no new agent");

        // Moving the schedule home to a carries the pause; the target is now named from a's side. Handing a
        // schedule over needs the project's repo identity on the sending machine (Pair::new refreshes a's).
        crate::network::repo_identity::refresh(&pair.b.state.store, &pair.project_b).await;
        let moved = pair.b.state.orchestrator.schedule_move(SchedulesMoveParams { id: made.id, machine_id: pair.a.id(), draft: None }).await.unwrap();
        assert_eq!(moved.home_machine_id, pair.a.id());
        assert!(Pair::list(&pair.b).is_empty());
        let at_home = Pair::list(&pair.a).into_iter().next().unwrap();
        assert!(!at_home.enabled && at_home.paused_reason.is_some(), "still paused at the new home");
        assert_eq!(
            at_home.moved_thread.as_ref().map(|target| (target.thread_id, target.machine_id.clone())),
            Some((arrived, String::new())),
            "the moved thread is on this machine now"
        );

        // Pointing it at the moved thread and resuming runs there.
        pair.a
            .state
            .orchestrator
            .schedule_keep_thread(SchedulesKeepThreadParams { id: made.id, thread_id: Some(arrived), machine_id: String::new() })
            .unwrap();
        pair.a.state.orchestrator.schedule_set_enabled(SchedulesSetEnabledParams { id: made.id, enabled: true }).await.unwrap();
        let run = pair.a.state.orchestrator.schedule_run_now(made.id).await.unwrap();
        assert_eq!((run.outcome, run.thread_id, run.machine_id.as_str()), (ScheduleRunOutcome::Started, Some(arrived), ""));
    }

    #[test]
    fn any_machine_stays_where_it_was_made_and_an_older_b_falls_back() {
        on_daemon_stack(run_any_machine_stays_where_it_was_made_and_an_older_b_falls_back);
    }

    async fn run_any_machine_stays_where_it_was_made_and_an_older_b_falls_back() {
        let Some(pair) = Pair::new(true).await else { return };
        let any = pair.a.state.orchestrator.schedule_create_routed(pair.draft(ScheduleMachine::Any)).await.unwrap();
        assert_eq!(any.home_machine_id, pair.a.id());
        // b is older: a keeps the schedule and asks b to start each run, as before.
        let fixed = pair.a.state.orchestrator.schedule_create_routed(pair.draft(pair.on_b())).await.unwrap();
        assert_eq!(fixed.home_machine_id, pair.a.id());
        assert_eq!(Pair::list(&pair.a).len(), 2);
        assert!(Pair::list(&pair.b).is_empty());
        let refused =
            pair.a.state.orchestrator.schedule_move(SchedulesMoveParams { id: fixed.id, machine_id: pair.b.id(), draft: None }).await;
        assert!(format!("{:#}", refused.unwrap_err()).contains("Update Koko on"));
        assert_eq!(Pair::list(&pair.a).len(), 2, "nothing moved");
    }
}
