// Schedules (#297): firing, missed runs, the thread policy and the machine choice. Included into
// `orchestrator::tests` for its fixture and the scripted driver of `delegation_tests.rs`.

mod schedule_tests {
    use super::*;
    use crate::orchestrator::remote_delegation::{CallFailure, RemoteHub, RemoteTarget};
    use chrono::{DateTime, Utc};
    use koko_store::ScheduleClaim;
    use tokio_util::sync::CancellationToken;

    fn utc(text: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(text).unwrap().with_timezone(&Utc)
    }

    struct Scheduled {
        fixture: Fixture,
        drivers: Arc<std::sync::Mutex<Vec<ScriptedChild>>>,
    }

    fn drivers(spawned: &Arc<std::sync::Mutex<Vec<ScriptedChild>>>) -> DriverRegistry {
        let mut drivers = DriverRegistry::default();
        drivers.register(Arc::new(ScriptedDriver { kind: ProviderKind::ClaudeCode, spawned: spawned.clone() }));
        drivers
    }

    impl Scheduled {
        fn new() -> Self {
            Self::with_hub(None)
        }

        fn with_hub(hub: Option<Arc<dyn RemoteHub>>) -> Self {
            let spawned = Arc::new(std::sync::Mutex::new(Vec::new()));
            let mut fixture = Fixture::with_drivers(drivers(&spawned));
            std::fs::create_dir_all(&fixture.root).unwrap();
            if let Some(hub) = hub {
                // The hub goes in before anything clones the orchestrator.
                let paths = Paths::resolve(Some(fixture.root.clone())).unwrap();
                let settings = SettingsStore::load(&paths.settings).unwrap();
                let (events_tx, _) = crate::bounded_broadcast::channel(64, 8 * 1024 * 1024);
                let placeholder = Orchestrator::new(Store::open_in_memory().unwrap(), DriverRegistry::default(), events_tx, paths, settings);
                let orchestrator = std::mem::replace(&mut fixture.orchestrator, placeholder);
                fixture.orchestrator = orchestrator.with_remote_hub(hub);
            }
            Self { fixture, drivers: spawned }
        }

        fn draft(&self, timing: ScheduleTiming, policy: ScheduleThreadPolicy, missed: ScheduleMissed) -> ScheduleDraft {
            ScheduleDraft {
                name: String::new(),
                prompt: "Check the nightly build\nand report".into(),
                pre_run_check: None,
                script: None,
                project_id: self.fixture.project.id,
                provider: ProviderInstance::default_for(ProviderKind::ClaudeCode),
                model: None,
                effort: None,
                permission_mode: Some(PermissionMode::Supervised),
                machine: ScheduleMachine::Home,
                timing,
                time_zone: "UTC".into(),
                thread_policy: policy,
                delivery: ScheduleDelivery::Queue,
                missed,
                enabled: true,
            }
        }

        /// A schedule whose next due time is `due`.
        fn due_at(&self, draft: ScheduleDraft, due: DateTime<Utc>) -> Schedule {
            let mut schedule = self.fixture.orchestrator.schedule_create(draft).unwrap();
            schedule.next_run_at = Some(due);
            self.fixture.store.schedule_save(&schedule).unwrap();
            schedule
        }

        /// The daemon after a restart: a new orchestrator over the same database.
        fn restarted(&self) -> Orchestrator {
            let paths = Paths::resolve(Some(self.fixture.root.clone())).unwrap();
            let settings = SettingsStore::load(&paths.settings).unwrap();
            let (events_tx, _) = crate::bounded_broadcast::channel(64, 8 * 1024 * 1024);
            Orchestrator::new(self.fixture.store.clone(), drivers(&self.drivers), events_tx, paths, settings)
        }

        fn runs(&self, id: ScheduleId) -> Vec<ScheduleRun> {
            self.fixture.store.schedule_runs(id, 100).unwrap()
        }

        fn threads(&self) -> Vec<Thread> {
            self.fixture.store.threads_list(Some(self.fixture.project.id), false).unwrap()
        }

        fn turns_started(&self, thread: ThreadId) -> usize {
            let events = self.fixture.store.events_for_thread(thread).unwrap();
            events.iter().filter(|event| matches!(event.payload, EventPayload::TurnStarted { .. })).count()
        }

        async fn settled(&self, id: ScheduleId) -> Vec<ScheduleRun> {
            eventually(|| async {
                let runs = self.runs(id);
                runs.iter().all(|run| run.outcome != ScheduleRunOutcome::Starting).then_some(runs)
            })
            .await
        }

        /// The `index`th agent process reports its provider session.
        async fn bind_session(&self, index: usize, session: &str) {
            let agent = eventually(|| async { self.drivers.lock().unwrap().get(index).cloned() }).await;
            agent.tx.send(DriverEvent::SessionBound { session_id: session.into(), model: None }).await.unwrap();
        }

        /// The `index`th agent, once it has the schedule's prompt.
        async fn agent(&self, index: usize) -> ScriptedChild {
            let agent = eventually(|| async { self.drivers.lock().unwrap().get(index).cloned() }).await;
            eventually(|| async { agent.transcript().await.contains("nightly build").then_some(()) }).await;
            agent
        }

        async fn ask_permission(&self, agent: &ScriptedChild, request_id: &str) {
            agent
                .tx
                .send(DriverEvent::PermissionRequest {
                    request_id: request_id.into(),
                    tool_call_id: None,
                    tool_name: "Bash".into(),
                    input: json!({ "command": "make release" }),
                    summary: "Run the release".into(),
                    suggestions: vec![],
                })
                .await
                .unwrap();
        }

        /// Fire the schedule at `due` as its timer would.
        async fn fire_at(&self, id: ScheduleId, due: DateTime<Utc>) {
            let mut schedule = self.fixture.store.schedule_get(id).unwrap().unwrap();
            schedule.next_run_at = Some(due);
            self.fixture.store.schedule_save(&schedule).unwrap();
            self.fixture.orchestrator.schedules_fire_due(due + chrono::Duration::seconds(2)).await.unwrap();
        }

        /// One timer-fired run that needs permission with nobody connected to answer (#460): refused,
        /// stopped, and recorded failed with the block as its reason. With `again`, a second request in
        /// the same run is refused at once with the same guidance instead of waiting.
        async fn blocked_run(&self, id: ScheduleId, due: DateTime<Utc>, index: usize, again: bool) -> ScheduleRun {
            self.fire_at(id, due).await;
            let agent = self.agent(index).await;
            self.ask_permission(&agent, &format!("p{index}")).await;
            if again {
                let thread_id = eventually(|| async { self.runs(id).first().and_then(|run| run.thread_id) }).await;
                let guidance = |t: &Scheduled| {
                    t.fixture
                        .store
                        .events_for_thread(thread_id)
                        .unwrap()
                        .into_iter()
                        .filter(|event| {
                            matches!(&event.payload, EventPayload::ApprovalResolved { decision: ApprovalDecision::Deny { reason: Some(reason) }, .. } if reason.contains("Do not retry"))
                        })
                        .count()
                };
                eventually(|| async { (guidance(self) == 1).then_some(()) }).await;
                self.ask_permission(&agent, &format!("p{index}-again")).await;
                eventually(|| async { (guidance(self) == 2).then_some(()) }).await;
            }
            eventually(|| async {
                self.runs(id)
                    .into_iter()
                    .next()
                    .filter(|run| run.outcome == ScheduleRunOutcome::Failed && run.ended_at.is_some())
            })
            .await
        }

        /// End the running turn, once its agent has the prompt.
        async fn finish_turn(&self) {
            self.finish_turn_with("Done").await;
        }

        async fn finish_turn_with(&self, text: &str) {
            self.finish_agent(None, text).await;
        }

        /// End the turn of the `index`th agent process (the latest when `None`): a new thread
        /// per run spawns a new process, and the previous one would swallow the finish.
        async fn finish_agent(&self, index: Option<usize>, text: &str) {
            let agent = eventually(|| async {
                let drivers = self.drivers.lock().unwrap();
                match index {
                    Some(index) => drivers.get(index).cloned(),
                    None => drivers.last().cloned(),
                }
            })
            .await;
            eventually(|| async { agent.transcript().await.contains("nightly build").then_some(()) }).await;
            agent.finish(text).await;
            eventually(|| async { self.threads().iter().all(|thread| thread.status == ThreadStatus::Idle).then_some(()) }).await;
        }
    }

    #[test]
    fn schedule_detail_says_when_older_runs_are_hidden() {
        let t = Scheduled::new();
        let timing = ScheduleTiming::EveryHours { hours: 1, from: Utc::now() };
        let schedule = t.fixture.orchestrator.schedule_create(t.draft(timing, ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce)).unwrap();
        let detail = |limit| t.fixture.orchestrator.schedule_detail(SchedulesGetParams { id: schedule.id, run_limit: Some(limit) }).unwrap();
        assert!(!detail(1).older_runs_exist, "no runs, nothing hidden");
        // Finished runs straight into the store; no agent needs to run for the cap.
        let seed_run = |started_at| {
            let run = ScheduleRun {
                id: Uuid::now_v7(),
                schedule_id: schedule.id,
                due_at: None,
                occurrences: 1,
                trigger: ScheduleRunTrigger::Manual,
                started_at,
                machine_id: String::new(),
                machine_name: String::new(),
                thread_id: None,
                outcome: ScheduleRunOutcome::Succeeded,
                queued: false,
                reason: None,
                late_note: None,
                after_sleep: false,
                ended_at: Some(started_at),
                check_output: None,
                output: None,
            };
            let claim = ScheduleClaim { expected_due: None, next_run_at: None, message_id: Uuid::now_v7() };
            assert!(t.fixture.store.schedule_claim(&run, &claim).unwrap());
        };
        seed_run(Utc::now() - chrono::Duration::hours(1));
        assert!(!detail(1).older_runs_exist, "exactly as many runs as shown");
        seed_run(Utc::now());
        let capped = detail(1);
        assert_eq!(capped.runs.len(), 1);
        assert!(capped.older_runs_exist, "an older run sits behind the limit");
        assert!(!detail(2).older_runs_exist, "both runs shown, nothing hidden");
    }

    #[tokio::test]
    async fn a_due_time_fires_once_even_across_restarts() {
        let t = Scheduled::new();
        let due = utc("2026-11-29T09:00:00Z");
        let schedule = t.due_at(t.draft(ScheduleTiming::Daily { time: "09:00".into() }, ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce), due);
        assert_eq!(schedule.name, "Check the nightly build", "the name defaults to the prompt's first line");

        let now = due + chrono::Duration::seconds(2);
        t.fixture.orchestrator.schedules_fire_due(now).await.unwrap();
        // The same pass again (a second loop wake-up, a clock that stepped back) claims nothing.
        t.fixture.orchestrator.schedules_fire_due(now).await.unwrap();
        let runs = t.settled(schedule.id).await;
        assert_eq!(runs.len(), 1);
        assert_eq!((runs[0].outcome, runs[0].trigger, runs[0].due_at), (ScheduleRunOutcome::Started, ScheduleRunTrigger::Scheduled, Some(due)));
        assert_eq!((runs[0].late_note.as_deref(), runs[0].after_sleep), (None, false), "an on-time run carries no note");
        assert_eq!(t.fixture.store.schedule_get(schedule.id).unwrap().unwrap().next_run_at, Some(utc("2026-11-30T09:00:00Z")));

        // A restart reads the same rows and starts nothing new.
        let after = t.restarted();
        after.schedules_recover().await;
        after.schedules_fire_due(now).await.unwrap();
        assert_eq!(t.runs(schedule.id).len(), 1);
        let threads = t.threads();
        assert_eq!(threads.len(), 1);
        assert_eq!(t.turns_started(threads[0].id), 1);
        // The thread shows where it came from; the agent gets only the prompt.
        let message = t.fixture.store.events_for_thread(threads[0].id).unwrap().into_iter().find_map(|event| match event.payload {
            EventPayload::TurnStarted { message, .. } => Some(message),
            _ => None,
        });
        assert_eq!(message.unwrap().parts[0], ContentPart::SystemRow { kind: SystemRowKind::Schedule, text: "From schedule Check the nightly build".into(), schedule_id: Some(schedule.id), context: None });
        let agent = eventually(|| async { t.drivers.lock().unwrap().first().cloned() }).await;
        let sent = eventually(|| async { Some(agent.transcript().await).filter(|sent| sent.contains("nightly build")) }).await;
        assert!(!sent.contains("From schedule"), "{sent}");
    }

    #[tokio::test]
    async fn a_due_time_written_under_an_ahead_clock_is_recalculated_not_silent() {
        let t = Scheduled::new();
        // The stored due time sits a month out, as written while this
        // machine's clock was ahead and then corrected. Only a due time at
        // or before now ever fires, so without recalculation the daily
        // schedule would stay silent for the month.
        let schedule = t.due_at(
            t.draft(ScheduleTiming::Daily { time: "09:00".into() }, ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce),
            utc("2026-12-29T09:00:00Z"),
        );
        t.fixture.orchestrator.schedules_fire_due(utc("2026-11-29T10:00:00Z")).await.unwrap();
        assert_eq!(
            t.fixture.store.schedule_get(schedule.id).unwrap().unwrap().next_run_at,
            Some(utc("2026-11-30T09:00:00Z")),
            "the next run is tomorrow's occurrence again"
        );
        assert!(t.runs(schedule.id).is_empty(), "recalculating starts no run");
        // A second pass at the same time changes nothing further.
        t.fixture.orchestrator.schedules_fire_due(utc("2026-11-29T10:00:00Z")).await.unwrap();
        assert_eq!(t.fixture.store.schedule_get(schedule.id).unwrap().unwrap().next_run_at, Some(utc("2026-11-30T09:00:00Z")));
    }

    #[tokio::test]
    async fn a_claimed_run_that_never_started_runs_after_a_restart() {
        let t = Scheduled::new();
        let due = utc("2026-11-29T09:00:00Z");
        let next = utc("2026-11-30T09:00:00Z");
        let schedule = t.due_at(t.draft(ScheduleTiming::Daily { time: "09:00".into() }, ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce), due);
        let claimed = |due_at| ScheduleRun {
            id: Uuid::now_v7(),
            schedule_id: schedule.id,
            due_at: Some(due_at),
            occurrences: 1,
            trigger: ScheduleRunTrigger::Scheduled,
            started_at: due_at,
            machine_id: String::new(),
            machine_name: String::new(),
            thread_id: Some(Uuid::now_v7()),
            outcome: ScheduleRunOutcome::Starting,
            queued: false,
            reason: None,
            late_note: None,
            after_sleep: false,
            ended_at: None,
            check_output: None,
            output: None,
        };
        // The daemon claimed the run, then stopped before delivering its prompt.
        let run = claimed(due);
        let claim = ScheduleClaim { expected_due: Some(due), next_run_at: Some(next), message_id: Uuid::now_v7() };
        assert!(t.fixture.store.schedule_claim(&run, &claim).unwrap());
        // The restart launches the same run, and a second restart starts nothing new.
        let after = t.restarted();
        after.schedules_recover().await;
        let runs = eventually(|| async {
            let runs = t.runs(schedule.id);
            (runs.len() == 1 && runs[0].outcome == ScheduleRunOutcome::Started).then_some(runs)
        })
        .await;
        assert_eq!((runs[0].id, runs[0].due_at, runs[0].thread_id), (run.id, Some(due), run.thread_id), "the same run, delivered once");
        after.schedules_recover().await;
        assert_eq!(t.runs(schedule.id).len(), 1);
        assert_eq!(t.threads().len(), 1);
        assert_eq!(t.fixture.store.schedule_get(schedule.id).unwrap().unwrap().next_run_at, Some(next), "no double-fire of the recovered slot");

        // One whose message reached its thread before the stop did start, and says so.
        let run = claimed(next);
        let message_id = Uuid::now_v7();
        let claim = ScheduleClaim { expected_due: Some(next), next_run_at: None, message_id };
        assert!(t.fixture.store.schedule_claim(&run, &claim).unwrap());
        let launch = ScheduleLaunch {
            schedule_id: schedule.id,
            schedule_name: schedule.name.clone(),
            prompt: schedule.prompt.clone(),
            late_context: None,
            late_label: None,
            pre_run_check: None,
            script: None,
            provider: schedule.provider.clone(),
            model: None,
            effort: None,
            permission_mode: schedule.permission_mode,
            thread_id: run.thread_id.unwrap(),
            message_id,
            continue_thread: None,
            fresh_session: false,
            delivery: ScheduleDelivery::Queue,
            run_id: None,
            unattended: false,
        };
        t.fixture.orchestrator.schedule_launch_here(&t.fixture.project, &launch, true).await.unwrap();
        t.restarted().schedules_recover().await;
        let latest = t.runs(schedule.id).into_iter().next().unwrap();
        assert_eq!((latest.id, latest.outcome, latest.thread_id), (run.id, ScheduleRunOutcome::Started, run.thread_id));
        assert_eq!(t.threads().len(), 2, "the accepted prompt is not delivered a second time");
    }

    #[tokio::test]
    async fn a_claimed_one_time_or_interval_run_that_never_started_runs_after_a_restart() {
        // Relative, so creating the one-time schedule stays inside the missed grace. Whole
        // milliseconds, the precision a stored due time keeps.
        let due = DateTime::from_timestamp_millis((Utc::now() - chrono::Duration::minutes(1)).timestamp_millis()).unwrap();
        // The one-time case skips missed runs: a claimed run is not a missed one, so it still runs.
        for (timing, missed, next) in [
            (ScheduleTiming::Once { at: due }, ScheduleMissed::Skip, None),
            (ScheduleTiming::EveryHours { hours: 1, from: due }, ScheduleMissed::RunOnce, Some(due + chrono::Duration::hours(1))),
        ] {
            let t = Scheduled::new();
            let schedule = t.due_at(t.draft(timing, ScheduleThreadPolicy::NewEach, missed), due);
            let run = ScheduleRun {
                id: Uuid::now_v7(),
                schedule_id: schedule.id,
                due_at: Some(due),
                occurrences: 1,
                trigger: ScheduleRunTrigger::Scheduled,
                started_at: due,
                machine_id: String::new(),
                machine_name: String::new(),
                thread_id: Some(Uuid::now_v7()),
                outcome: ScheduleRunOutcome::Starting,
                queued: false,
                reason: None,
                late_note: None,
                after_sleep: false,
                ended_at: None,
                check_output: None,
                output: None,
            };
            let claim = ScheduleClaim { expected_due: Some(due), next_run_at: next, message_id: Uuid::now_v7() };
            assert!(t.fixture.store.schedule_claim(&run, &claim).unwrap());
            let after = t.restarted();
            after.schedules_recover().await;
            let runs = eventually(|| async {
                let runs = t.runs(schedule.id);
                (runs.len() == 1 && runs[0].outcome == ScheduleRunOutcome::Started).then_some(runs)
            })
            .await;
            assert_eq!((runs[0].id, runs[0].due_at), (run.id, Some(due)), "the same run, delivered once");
            assert_eq!(t.threads().len(), 1);
            assert_eq!(t.fixture.store.schedule_get(schedule.id).unwrap().unwrap().next_run_at, next, "the next due time is as the claim set it");
        }
    }

    #[tokio::test]
    async fn a_manual_or_paused_claimed_run_still_fails_after_a_restart() {
        let t = Scheduled::new();
        let due = utc("2026-11-29T09:00:00Z");
        let next = utc("2026-11-30T09:00:00Z");
        let claimed = |schedule_id, trigger| ScheduleRun {
            id: Uuid::now_v7(),
            schedule_id,
            due_at: Some(due),
            occurrences: 1,
            trigger,
            started_at: due,
            machine_id: String::new(),
            machine_name: String::new(),
            thread_id: Some(Uuid::now_v7()),
            outcome: ScheduleRunOutcome::Starting,
            queued: false,
            reason: None,
            late_note: None,
            after_sleep: false,
            ended_at: None,
            check_output: None,
            output: None,
        };
        // A manual run interrupted by the stop keeps its current handling.
        let manual = t.due_at(
            t.draft(ScheduleTiming::Daily { time: "09:00".into() }, ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce),
            due,
        );
        let run = claimed(manual.id, ScheduleRunTrigger::Manual);
        let claim = ScheduleClaim { expected_due: Some(due), next_run_at: Some(next), message_id: Uuid::now_v7() };
        assert!(t.fixture.store.schedule_claim(&run, &claim).unwrap());
        // A schedule paused after the claim is not run by recovery either.
        let paused = t.due_at(
            t.draft(ScheduleTiming::Daily { time: "09:00".into() }, ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce),
            due,
        );
        let run = claimed(paused.id, ScheduleRunTrigger::Scheduled);
        let claim = ScheduleClaim { expected_due: Some(due), next_run_at: Some(next), message_id: Uuid::now_v7() };
        assert!(t.fixture.store.schedule_claim(&run, &claim).unwrap());
        let mut paused_now = t.fixture.store.schedule_get(paused.id).unwrap().unwrap();
        paused_now.enabled = false;
        t.fixture.store.schedule_save(&paused_now).unwrap();
        // A next due time that moved after the claim (an edit, or a later slot claimed after a
        // long stop) does not lose the claimed run, and the moved time stands.
        let edited = t.due_at(
            t.draft(ScheduleTiming::Daily { time: "09:00".into() }, ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce),
            due,
        );
        let run = claimed(edited.id, ScheduleRunTrigger::Scheduled);
        let claim = ScheduleClaim { expected_due: Some(due), next_run_at: Some(next), message_id: Uuid::now_v7() };
        assert!(t.fixture.store.schedule_claim(&run, &claim).unwrap());
        let moved = next + chrono::Duration::days(1);
        let mut edited_now = t.fixture.store.schedule_get(edited.id).unwrap().unwrap();
        edited_now.next_run_at = Some(moved);
        t.fixture.store.schedule_save(&edited_now).unwrap();

        t.restarted().schedules_recover().await;
        let runs = eventually(|| async {
            let runs = t.runs(edited.id);
            (runs.len() == 1 && runs[0].outcome == ScheduleRunOutcome::Started).then_some(runs)
        })
        .await;
        assert_eq!(runs[0].id, run.id, "the claimed run still runs");
        assert_eq!(t.fixture.store.schedule_get(edited.id).unwrap().unwrap().next_run_at, Some(moved), "the moved time stands");
        for id in [manual.id, paused.id] {
            let runs = t.runs(id);
            assert_eq!((runs.len(), runs[0].outcome), (1, ScheduleRunOutcome::Failed));
            assert!(runs[0].reason.as_deref().unwrap().starts_with("Koko stopped before this run started"), "{:?}", runs[0].reason);
            assert_eq!(t.fixture.store.schedule_get(id).unwrap().unwrap().next_run_at, Some(next));
        }
        assert_eq!(t.threads().len(), 1, "only the claimed timed run started");
    }

    #[tokio::test]
    async fn a_run_whose_turn_finishes_before_launch_is_recorded_still_completes() {
        // A fast reply (for example after a failover inside the launch) can end
        // the turn while the run row still says `starting`: the launch has not
        // recorded `started` yet. That completion is matched by run and turn
        // identity, so it must settle the run instead of being dropped and
        // leaving the history showing it running forever.
        let t = Scheduled::new();
        let due = utc("2026-11-29T09:00:00Z");
        let schedule =
            t.due_at(t.draft(ScheduleTiming::Daily { time: "09:00".into() }, ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce), due);
        let thread = t.fixture.thread(ThreadStatus::Running);
        let message_id = Uuid::now_v7();
        let run = ScheduleRun {
            id: Uuid::now_v7(),
            schedule_id: schedule.id,
            due_at: Some(due),
            occurrences: 1,
            trigger: ScheduleRunTrigger::Scheduled,
            started_at: due,
            machine_id: String::new(),
            machine_name: String::new(),
            thread_id: None,
            outcome: ScheduleRunOutcome::Starting,
            queued: false,
            reason: None,
            late_note: None,
            after_sleep: false,
            ended_at: None,
            check_output: None,
            output: None,
        };
        let claim = ScheduleClaim { expected_due: Some(due), next_run_at: Some(utc("2026-11-30T09:00:00Z")), message_id };
        assert!(t.fixture.store.schedule_claim(&run, &claim).unwrap());
        // Followed from before the send, as the launch does.
        t.fixture.store.meta_set(&format!("schedule_run_message:{message_id}"), &run.id.to_string()).unwrap();
        let turn = Uuid::now_v7();
        let emit = |payload: EventPayload| t.fixture.orchestrator.emit(thread.id, Some(turn), payload).unwrap();
        emit(EventPayload::TurnStarted {
            message_id,
            message: UserMessage::text("Check the nightly build"),
            interaction_mode: Default::default(),
        });
        assert!(t.runs(schedule.id).into_iter().next().unwrap().ended_at.is_none(), "a turn that has not ended still shows running");
        let reply_id = Uuid::now_v7();
        emit(EventPayload::AssistantMessageCompleted {
            message_id: reply_id,
            origin: EventOrigin::Root,
            text: "All green.".into(),
            thinking: None,
        });
        let completed = || EventPayload::TurnCompleted {
            stop_reason: StopReason::Completed,
            usage: Usage::default(),
            cost_usd: None,
            duration_ms: 1,
            terminal_message_id: Some(reply_id),
            quiet: false,
        };
        emit(completed());
        let ended = t.runs(schedule.id).into_iter().next().unwrap();
        assert_eq!((ended.outcome, ended.thread_id), (ScheduleRunOutcome::Started, Some(thread.id)));
        assert!(ended.ended_at.is_some(), "the fast completion settled the run: {ended:?}");
        // A genuine duplicate completion for the same turn records nothing twice.
        emit(completed());
        let again = t.runs(schedule.id).into_iter().next().unwrap();
        assert_eq!(again.ended_at, ended.ended_at, "one completion, recorded once");
        // Launch bookkeeping landing after the completion must not resurrect the run.
        let recorded = t.fixture.orchestrator.schedule_launch(&schedule, run.clone(), Uuid::now_v7()).await;
        assert_eq!(recorded.ended_at, ended.ended_at, "the stored end wins over the stale launch copy");
        assert_eq!(t.runs(schedule.id).into_iter().next().unwrap().ended_at, ended.ended_at);
        assert_eq!(t.threads().len(), 1, "the ended run is not started again");
    }

    #[tokio::test]
    async fn fresh_session_keeps_one_thread_with_a_new_agent_session_each_run() {
        let t = Scheduled::new();
        let timing = ScheduleTiming::EveryHours { hours: 1, from: Utc::now() };
        let schedule = t.fixture.orchestrator.schedule_create(t.draft(timing, ScheduleThreadPolicy::FreshSession, ScheduleMissed::RunOnce)).unwrap();
        let first = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        t.bind_session(0, "session-1").await;
        t.finish_turn().await;
        let second = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        t.bind_session(1, "session-2").await;
        assert_eq!((second.outcome, second.thread_id), (ScheduleRunOutcome::Started, first.thread_id));
        let thread_id = first.thread_id.unwrap();
        assert_eq!(t.threads().len(), 1);
        // The second run has an agent process of its own.
        eventually(|| async { (t.drivers.lock().unwrap().len() == 2).then_some(()) }).await;
        let agent = t.drivers.lock().unwrap()[1].clone();
        let sent = eventually(|| async { Some(agent.transcript().await).filter(|sent| sent.contains("nightly build")) }).await;
        assert!(sent.contains("nightly build"));
        eventually(|| async {
            (t.fixture.store.thread_get(thread_id).unwrap().unwrap().provider_session_id.as_deref() == Some("session-2")).then_some(())
        })
        .await;

        // While a run is going the next one waits in the thread's queue, and gets its own session when it starts.
        let queued = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        assert_eq!((queued.outcome, queued.thread_id), (ScheduleRunOutcome::Started, first.thread_id));
        t.finish_turn().await;
        t.fixture.orchestrator.drain_queues().await.unwrap();
        eventually(|| async { (t.turns_started(thread_id) == 3).then_some(()) }).await;
        eventually(|| async { (t.drivers.lock().unwrap().len() == 3).then_some(()) }).await;

        // Each later run follows a "New session" divider that names the session it replaced.
        let kinds: Vec<_> = t
            .fixture
            .store
            .events_for_thread(thread_id)
            .unwrap()
            .into_iter()
            .filter_map(|event| match event.payload {
                EventPayload::TurnStarted { .. } => Some("turn".to_string()),
                EventPayload::SessionCleared { previous_session_id, .. } => Some(format!("new session after {}", previous_session_id.unwrap_or_default())),
                _ => None,
            })
            .collect();
        assert_eq!(kinds, ["turn", "new session after session-1", "turn", "new session after session-2", "turn"]);
    }

    #[tokio::test]
    async fn a_check_with_no_reply_settles_quietly_and_a_reply_or_a_pin_stays_put() {
        let t = Scheduled::new();
        let timing = ScheduleTiming::EveryHours { hours: 1, from: Utc::now() };
        let schedule = t.fixture.orchestrator.schedule_create(t.draft(timing, ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce)).unwrap();
        let quiet_of = |thread: ThreadId| {
            t.fixture.store.events_for_thread(thread).unwrap().into_iter().find_map(|event| match event.payload {
                EventPayload::TurnCompleted { quiet, .. } => Some(quiet),
                _ => None,
            })
        };

        // No reply: Settled at once, completion marked quiet, no list bump.
        let run = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        let thread_id = run.thread_id.unwrap();
        let before = t.fixture.store.thread_get(thread_id).unwrap().unwrap().updated_at;
        t.finish_agent(Some(0), "").await;
        let settled = t.fixture.store.thread_get(thread_id).unwrap().unwrap();
        assert!(settled.older_at.is_some(), "a no-reply check settles");
        assert!(settled.updated_at < before, "and keeps its pre-turn place in the list, not the turn-start bump");
        assert_eq!(quiet_of(thread_id), Some(true));
        assert_eq!(t.fixture.orchestrator.apply_older(Some(chrono::Duration::days(7)), Utc::now()).unwrap(), 0, "the sweep leaves it settled");
        assert!(t.fixture.store.thread_get(thread_id).unwrap().unwrap().older_at.is_some());
        assert_eq!(t.turns_started(thread_id), 1, "history stays readable");

        // A real reply behaves as today.
        let run = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        let replied = run.thread_id.unwrap();
        t.finish_agent(Some(1), "Build is red").await;
        assert!(t.fixture.store.thread_get(replied).unwrap().unwrap().older_at.is_none());
        assert_eq!(quiet_of(replied), Some(false));

        // A pinned thread stays put, and unpinning later does not settle it for that check.
        let run = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        let pinned = run.thread_id.unwrap();
        let agent = eventually(|| async { t.drivers.lock().unwrap().get(2).cloned() }).await;
        eventually(|| async { agent.transcript().await.contains("nightly build").then_some(()) }).await;
        let pin = |pinned_flag: bool| methods::ThreadsUpdateParams {
            thread_id: pinned,
            title: None,
            pinned: Some(pinned_flag),
            permission_mode: None,
            model: None,
            effort: None,
            keep_out_of_older: None,
            move_out_of_older: false,
            diff_layout: None,
            tags: None,
            settle: false,
            interaction_mode: None,
            snoozed_until: None,
            snooze_indefinitely: None,
            snooze_client_now: None,
            promote_side_chat: false,
        };
        t.fixture.orchestrator.update_thread_fields(pin(true)).unwrap();
        agent.finish("").await;
        eventually(|| async { t.threads().iter().all(|thread| thread.status == ThreadStatus::Idle).then_some(()) }).await;
        assert!(t.fixture.store.thread_get(pinned).unwrap().unwrap().older_at.is_none(), "pinned stays put");
        assert_eq!(quiet_of(pinned), Some(false));
        t.fixture.orchestrator.update_thread_fields(pin(false)).unwrap();
        t.fixture.orchestrator.apply_older(Some(chrono::Duration::days(7)), Utc::now()).unwrap();
        assert!(t.fixture.store.thread_get(pinned).unwrap().unwrap().older_at.is_none(), "lifting the pin settles nothing");
    }

    #[tokio::test]
    async fn a_snoozed_thread_stays_put_even_when_the_run_wakes_it_at_its_start() {
        let t = Scheduled::new();
        let timing = ScheduleTiming::EveryHours { hours: 1, from: Utc::now() };
        let schedule = t.fixture.orchestrator.schedule_create(t.draft(timing, ScheduleThreadPolicy::Continue, ScheduleMissed::RunOnce)).unwrap();
        let settled = |thread: ThreadId| t.fixture.store.thread_get(thread).unwrap().unwrap().older_at.is_some();
        let snooze = |thread_id: ThreadId, until: Option<DateTime<Utc>>| methods::ThreadsUpdateParams {
            thread_id,
            title: None,
            pinned: None,
            permission_mode: None,
            model: None,
            effort: None,
            keep_out_of_older: None,
            move_out_of_older: false,
            diff_layout: None,
            tags: None,
            settle: false,
            interaction_mode: None,
            snoozed_until: Some(until),
            snooze_indefinitely: None,
            snooze_client_now: None,
            promote_side_chat: false,
        };

        // First run makes the kept thread. It replies, so nothing settles.
        let run = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        let thread = run.thread_id.unwrap();
        t.finish_agent(Some(0), "Build is green").await;
        assert!(!settled(thread));

        // Snoozed before the next run: the run's turn starting wakes it, clearing the
        // snooze fields, and its quiet check still stays put for that check.
        t.fixture.orchestrator.update_thread_fields(snooze(thread, Some(Utc::now() + chrono::Duration::hours(2)))).unwrap();
        let run = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        assert_eq!(run.thread_id, Some(thread), "the kept thread runs again");
        let agent = eventually(|| async { t.drivers.lock().unwrap().first().cloned() }).await;
        eventually(|| async { (t.turns_started(thread) == 2).then_some(()) }).await;
        let woke = t.fixture.store.thread_get(thread).unwrap().unwrap();
        assert!(woke.snoozed_until.is_none() && !woke.snoozed_indefinitely, "the run woke the snooze at its start");
        agent.finish("").await;
        eventually(|| async { t.threads().iter().all(|thread| thread.status == ThreadStatus::Idle).then_some(()) }).await;
        assert!(!settled(thread), "a thread snoozed at run start stays put");
        t.fixture.orchestrator.apply_older(Some(chrono::Duration::days(7)), Utc::now()).unwrap();
        assert!(!settled(thread), "and the sweep settles nothing for that check");

        // Snoozed while a check runs: it stays put, and the snooze ending later settles nothing.
        let run = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        assert_eq!(run.thread_id, Some(thread));
        let agent = eventually(|| async { t.drivers.lock().unwrap().first().cloned() }).await;
        eventually(|| async { (t.turns_started(thread) == 3).then_some(()) }).await;
        t.fixture.orchestrator.update_thread_fields(snooze(thread, Some(Utc::now() + chrono::Duration::hours(2)))).unwrap();
        agent.finish("").await;
        eventually(|| async { t.threads().iter().all(|thread| thread.status == ThreadStatus::Idle).then_some(()) }).await;
        assert!(!settled(thread), "a snoozed thread stays put");
        t.fixture.orchestrator.update_thread_fields(snooze(thread, None)).unwrap();
        t.fixture.orchestrator.apply_older(Some(chrono::Duration::days(7)), Utc::now()).unwrap();
        assert!(!settled(thread), "the snooze ending settles nothing for that check");
    }

    #[tokio::test]
    async fn an_active_pull_request_watch_stays_put_and_an_ended_watch_settles() {
        let t = Scheduled::new();
        let timing = ScheduleTiming::EveryHours { hours: 1, from: Utc::now() };
        let schedule = t.fixture.orchestrator.schedule_create(t.draft(timing, ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce)).unwrap();
        let settled = |thread: ThreadId| t.fixture.store.thread_get(thread).unwrap().unwrap().older_at.is_some();
        let link = |number: u64| PullRequestLink {
            owner: "acme".into(),
            repo: "app".into(),
            number,
            url: format!("https://github.com/acme/app/pull/{number}"),
            reason: PullRequestLinkReason::Created,
        };
        let observed = |number: u64, state: &str| -> methods::PullRequest {
            serde_json::from_value(json!({
                "number": number,
                "title": "Watch me",
                "url": format!("https://github.com/acme/app/pull/{number}"),
                "state": state,
                "head": "feat",
                "base": "main",
                "is_draft": false,
                "author": "ada",
                "updated_at": Utc::now(),
                "labels": [],
            }))
            .unwrap()
        };

        // Active watch: the thread created the pull request, so its quiet check stays put.
        // Seeing it still open changes nothing.
        let run = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        let watching = run.thread_id.unwrap();
        t.fixture.orchestrator.pull_request_linked_to(watching, &link(7));
        t.fixture.orchestrator.observe_pull_request(&observed(7, "OPEN"));
        t.finish_agent(Some(0), "").await;
        assert!(!settled(watching), "an actively watched pull request stays put");
        assert!(t.fixture.orchestrator.thread_watches_pull_request(watching).unwrap());

        // Ended watch, merged: the daemon sees it merged, the watch ends, and the next
        // quiet check settles as usual.
        let run = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        let merged = run.thread_id.unwrap();
        t.fixture.orchestrator.pull_request_linked_to(merged, &link(8));
        t.fixture.orchestrator.observe_pull_request(&observed(8, "MERGED"));
        assert!(!t.fixture.orchestrator.thread_watches_pull_request(merged).unwrap(), "a merged pull request ends the watch");
        t.finish_agent(Some(1), "").await;
        assert!(settled(merged), "an ended watch settles quietly");

        // Ended watch, closed: same for a pull request closed without merging.
        let run = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        let closed = run.thread_id.unwrap();
        t.fixture.orchestrator.pull_request_linked_to(closed, &link(9));
        t.fixture.orchestrator.observe_pull_request(&observed(9, "CLOSED"));
        assert!(!t.fixture.orchestrator.thread_watches_pull_request(closed).unwrap(), "a closed pull request ends the watch");
        t.finish_agent(Some(2), "").await;
        assert!(settled(closed), "a closed pull request does not exempt the thread");

        // Historical link only: a link event in the history starts no watch, so the
        // quiet check settles. The link never exempts the thread for good.
        let run = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        let historical = run.thread_id.unwrap();
        t.fixture.orchestrator.emit(historical, None, EventPayload::PullRequestLinked { link: link(10) }).unwrap();
        t.finish_agent(Some(3), "").await;
        assert!(settled(historical), "a historical link alone settles quietly");

        // A check settled quietly, then its own turn's link lands (links are read after
        // the turn ends): the watch starts, the thread comes back out, and stays out.
        let run = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        let late = run.thread_id.unwrap();
        t.finish_agent(Some(4), "").await;
        assert!(settled(late), "no watch yet: a quiet check settles");
        t.fixture.orchestrator.emit(late, None, EventPayload::PullRequestLinked { link: link(11) }).unwrap();
        t.fixture.orchestrator.pull_request_linked_to(late, &link(11));
        assert!(!settled(late), "the late link lifts it out");
        t.fixture.orchestrator.apply_older(Some(chrono::Duration::days(7)), Utc::now()).unwrap();
        assert!(!settled(late), "and the sweep does not settle it again for that check");
    }

    #[tokio::test]
    async fn missed_due_times_are_one_run_that_runs_on_wake_or_is_skipped() {
        let due = utc("2026-11-29T10:00:00Z");
        let now = utc("2026-11-29T10:35:00Z");
        for missed in [ScheduleMissed::RunOnce, ScheduleMissed::Skip] {
            let t = Scheduled::new();
            let schedule = t.due_at(t.draft(ScheduleTiming::Cron { expr: "*/10 * * * *".into() }, ScheduleThreadPolicy::NewEach, missed), due);
            t.fixture.orchestrator.schedules_fire_due(now).await.unwrap();
            let runs = t.settled(schedule.id).await;
            assert_eq!(runs.len(), 1, "{missed:?}: 10:00, 10:10, 10:20 and 10:30 coalesce");
            assert_eq!((runs[0].occurrences, runs[0].trigger), (4, ScheduleRunTrigger::CatchUp));
            assert_eq!(t.fixture.store.schedule_get(schedule.id).unwrap().unwrap().next_run_at, Some(utc("2026-11-29T10:40:00Z")));
            match missed {
                ScheduleMissed::RunOnce => {
                    assert_eq!(runs[0].outcome, ScheduleRunOutcome::Started);
                    assert_eq!(t.threads().len(), 1);
                }
                ScheduleMissed::Skip => {
                    assert_eq!(runs[0].outcome, ScheduleRunOutcome::Skipped);
                    assert!(runs[0].reason.as_deref().unwrap().contains("wasn't running for 4 runs"));
                    assert!(t.threads().is_empty());
                }
            }
        }
        // Within the grace period a late wake-up is an ordinary run, even with "skip".
        let t = Scheduled::new();
        let schedule = t.due_at(t.draft(ScheduleTiming::Cron { expr: "*/10 * * * *".into() }, ScheduleThreadPolicy::NewEach, ScheduleMissed::Skip), due);
        t.fixture.orchestrator.schedules_fire_due(due + chrono::Duration::minutes(3)).await.unwrap();
        let runs = t.settled(schedule.id).await;
        assert_eq!((runs[0].outcome, runs[0].trigger), (ScheduleRunOutcome::Started, ScheduleRunTrigger::Scheduled));
    }

    #[tokio::test]
    async fn continue_queues_one_run_behind_a_busy_turn_and_new_each_starts_one_per_run() {
        let every_hour = || ScheduleTiming::EveryHours { hours: 1, from: Utc::now() };
        let t = Scheduled::new();
        let kept = t.fixture.orchestrator.schedule_create(t.draft(every_hour(), ScheduleThreadPolicy::Continue, ScheduleMissed::RunOnce)).unwrap();
        let first = t.fixture.orchestrator.schedule_run_now(kept.id).await.unwrap();
        assert_eq!(first.outcome, ScheduleRunOutcome::Started);
        // The previous run is still going: the next one waits in the thread's queue (T3 Code's rule)...
        let queued = t.fixture.orchestrator.schedule_run_now(kept.id).await.unwrap();
        assert_eq!((queued.outcome, queued.thread_id), (ScheduleRunOutcome::Started, first.thread_id));
        // ...and only one: a third, while that one still waits, is skipped.
        let busy = t.fixture.orchestrator.schedule_run_now(kept.id).await.unwrap();
        assert_eq!(busy.outcome, ScheduleRunOutcome::Skipped);
        assert!(busy.reason.as_deref().unwrap().contains("hadn't started yet"));
        t.finish_turn().await;
        // The daemon's queue loop delivers it once the thread is idle.
        t.fixture.orchestrator.drain_queues().await.unwrap();
        let thread_id = first.thread_id.unwrap();
        eventually(|| async { (t.turns_started(thread_id) == 2).then_some(()) }).await;
        assert_eq!(t.threads().len(), 1);
        assert_eq!(t.drivers.lock().unwrap().len(), 1, "continue stays in the one agent session");
        assert!(!t.fixture.store.events_for_thread(thread_id).unwrap().iter().any(|event| matches!(event.payload, EventPayload::SessionCleared { .. })));
        assert_eq!(t.fixture.store.schedule_get(kept.id).unwrap().unwrap().thread_id, first.thread_id);
        // Switching between the two one-thread modes keeps the thread; to a thread per run lets it go.
        let mut draft = t.fixture.store.schedule_get(kept.id).unwrap().unwrap().draft();
        draft.thread_policy = ScheduleThreadPolicy::FreshSession;
        let edited = t.fixture.orchestrator.schedule_update(SchedulesUpdateParams { id: kept.id, draft: draft.clone() }).unwrap();
        assert_eq!(edited.thread_id, first.thread_id);
        draft.thread_policy = ScheduleThreadPolicy::NewEach;
        let edited = t.fixture.orchestrator.schedule_update(SchedulesUpdateParams { id: kept.id, draft }).unwrap();
        assert_eq!(edited.thread_id, None);

        let t = Scheduled::new();
        let fresh = t.fixture.orchestrator.schedule_create(t.draft(every_hour(), ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce)).unwrap();
        let one = t.fixture.orchestrator.schedule_run_now(fresh.id).await.unwrap();
        let two = t.fixture.orchestrator.schedule_run_now(fresh.id).await.unwrap();
        assert_eq!((one.outcome, two.outcome), (ScheduleRunOutcome::Started, ScheduleRunOutcome::Started));
        assert_ne!(one.thread_id, two.thread_id);
        assert_eq!(t.threads().len(), 2);
    }

    fn moved_info(state: MoveState, peer_thread_id: Option<ThreadId>) -> MoveInfo {
        MoveInfo {
            state,
            peer: "peer-1".into(),
            peer_name: "fedora".into(),
            peer_thread_id,
            lease_until: Some(Utc::now() + chrono::Duration::minutes(5)),
            operation_id: Uuid::now_v7(),
            branch: None,
            commit: None,
            uncertain: false,
        }
    }

    /// Make `schedule` due at `due`, fire it then, and return that run (runs order by start time, and a
    /// Run now from the real clock would sort ahead of a fired run on this fake one).
    async fn fire_at(t: &Scheduled, id: ScheduleId, due: DateTime<Utc>) -> ScheduleRun {
        let mut schedule = t.fixture.store.schedule_get(id).unwrap().unwrap();
        schedule.next_run_at = Some(due);
        t.fixture.store.schedule_save(&schedule).unwrap();
        t.fixture.orchestrator.schedules_fire_due(due + chrono::Duration::minutes(1)).await.unwrap();
        t.settled(id).await.into_iter().find(|run| run.due_at == Some(due)).unwrap()
    }

    #[tokio::test]
    async fn steer_or_start_joins_the_running_turn_and_queues_when_unsafe() {
        let timing = || ScheduleTiming::EveryHours { hours: 1, from: Utc::now() };
        let t = Scheduled::new();
        let mut draft = t.draft(timing(), ScheduleThreadPolicy::Continue, ScheduleMissed::RunOnce);
        draft.delivery = ScheduleDelivery::SteerOrStart;
        let schedule = t.fixture.orchestrator.schedule_create(draft).unwrap();
        assert_eq!(schedule.delivery, ScheduleDelivery::SteerOrStart);
        let first = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        let thread_id = first.thread_id.unwrap();
        // Wait until the live session exists, so steering is not refused while the agent starts.
        for _ in 0..200 {
            if t.fixture.orchestrator.inner.sessions.lock().await.contains_key(&thread_id) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        let driver_count = t.drivers.lock().unwrap().len();
        let session_keys: Vec<_> = t.fixture.orchestrator.inner.sessions.lock().await.keys().copied().collect();
        assert!(
            session_keys.contains(&thread_id),
            "no live session: first {first:?}, threads {:?}, drivers {driver_count}, sessions {session_keys:?}, events {:?}",
            t.threads(),
            t.fixture.store.events_for_thread(thread_id).unwrap().iter().map(|event| format!("{:?}", event.payload)).collect::<Vec<_>>()
        );
        // The turn is still running: the next run steers into it instead of waiting behind it.
        let steered = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        assert_eq!(
            (steered.outcome, steered.queued, steered.thread_id),
            (ScheduleRunOutcome::Started, false, Some(thread_id)),
            "reason {:?}, thread {:?}",
            steered.reason,
            t.threads().into_iter().find(|thread| thread.id == thread_id)
        );
        assert_eq!(t.turns_started(thread_id), 1, "no second turn was started");
        assert!(t.fixture.store.queue_list(Some(thread_id)).unwrap().is_empty(), "nothing queued");
        let events = t.fixture.store.events_for_thread(thread_id).unwrap();
        assert_eq!(
            events.iter().filter(|event| matches!(event.payload, EventPayload::MessageSteered { .. })).count(),
            1,
            "the prompt joined the running turn"
        );
        t.finish_turn().await;
        let mut ended = None;
        for _ in 0..200 {
            ended = t.runs(schedule.id).into_iter().find(|run| run.id == steered.id && run.ended_at.is_some());
            if ended.is_some() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        let ended = ended.unwrap_or_else(|| {
            panic!(
                "steered run never ended: runs {:?}, threads {:?}, events {:?}",
                t.runs(schedule.id),
                t.threads(),
                t.fixture.store.events_for_thread(thread_id).unwrap().iter().map(|event| format!("{:?}", event.payload)).collect::<Vec<_>>()
            )
        });
        assert_eq!(ended.outcome, ScheduleRunOutcome::Started);

        // Unsafe to steer (the schedule now names another model): the run queues, shows queued,
        // and a further run is skipped instead of stacking a duplicate.
        let t = Scheduled::new();
        let mut draft = t.draft(timing(), ScheduleThreadPolicy::Continue, ScheduleMissed::RunOnce);
        draft.delivery = ScheduleDelivery::SteerOrStart;
        let schedule = t.fixture.orchestrator.schedule_create(draft).unwrap();
        let first = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        let thread_id = first.thread_id.unwrap();
        let mut edit = t.fixture.store.schedule_get(schedule.id).unwrap().unwrap().draft();
        edit.model = Some("another-model".into());
        t.fixture.orchestrator.schedule_update(SchedulesUpdateParams { id: schedule.id, draft: edit }).unwrap();
        let queued = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        assert_eq!((queued.outcome, queued.queued), (ScheduleRunOutcome::Starting, true), "queued, not started or succeeded");
        assert_eq!(t.fixture.store.queue_list(Some(thread_id)).unwrap().len(), 1);
        let duplicate = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        assert_eq!(duplicate.outcome, ScheduleRunOutcome::Skipped);
        assert_eq!(t.fixture.store.queue_list(Some(thread_id)).unwrap().len(), 1, "the queued copy is the only one");
        // A restart keeps the queued run queued instead of failing it.
        t.restarted().schedules_recover().await;
        let kept = t.runs(schedule.id).into_iter().find(|run| run.id == queued.id).unwrap();
        assert_eq!((kept.outcome, kept.queued), (ScheduleRunOutcome::Starting, true));
        // Late delivery flips it to started, once.
        t.finish_turn().await;
        t.fixture.orchestrator.drain_queues().await.unwrap();
        eventually(|| async { (t.turns_started(thread_id) == 2).then_some(()) }).await;
        let delivered = eventually(|| async {
            t.runs(schedule.id).into_iter().find(|run| run.id == queued.id && run.outcome == ScheduleRunOutcome::Started && !run.queued)
        })
        .await;
        assert_eq!(delivered.thread_id, Some(thread_id));
    }

    #[tokio::test]
    async fn deleting_a_thread_settles_its_queued_schedule_run() {
        // A queued run whose thread is deleted can never be delivered: the
        // queue row cascades with the thread. Left open, the run would also
        // make every later run skip as a duplicate until a restart.
        let t = Scheduled::new();
        let timing = ScheduleTiming::EveryHours { hours: 1, from: Utc::now() };
        let mut draft = t.draft(timing, ScheduleThreadPolicy::Continue, ScheduleMissed::RunOnce);
        draft.delivery = ScheduleDelivery::SteerOrStart;
        let schedule = t.fixture.orchestrator.schedule_create(draft).unwrap();
        let first = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        let thread_id = first.thread_id.unwrap();
        let mut edit = t.fixture.store.schedule_get(schedule.id).unwrap().unwrap().draft();
        edit.model = Some("another-model".into());
        t.fixture.orchestrator.schedule_update(SchedulesUpdateParams { id: schedule.id, draft: edit }).unwrap();
        let queued = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        assert_eq!((queued.outcome, queued.queued), (ScheduleRunOutcome::Starting, true));
        assert_eq!(t.fixture.store.queue_list(Some(thread_id)).unwrap().len(), 1);

        t.fixture.orchestrator.delete_thread(thread_id).await.unwrap();

        let settled = t.runs(schedule.id).into_iter().find(|run| run.id == queued.id).unwrap();
        assert_eq!(settled.outcome, ScheduleRunOutcome::Failed);
        assert!(!settled.queued);
        assert!(settled.ended_at.is_some(), "the queued run ended with its thread: {settled:?}");
    }

    #[tokio::test]
    async fn a_moved_kept_thread_pauses_the_schedule_instead_of_forking_a_replacement() {
        let t = Scheduled::new();
        let timing = ScheduleTiming::EveryHours { hours: 1, from: Utc::now() };
        let schedule = t.fixture.orchestrator.schedule_create(t.draft(timing, ScheduleThreadPolicy::Continue, ScheduleMissed::RunOnce)).unwrap();
        let first = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        t.finish_turn().await;
        let kept = first.thread_id.unwrap();
        let moved_to = Uuid::now_v7();
        t.fixture.store.thread_set_moved(kept, Some(&moved_info(MoveState::Departed, Some(moved_to)))).unwrap();

        let skipped = fire_at(&t, schedule.id, utc("2026-11-29T09:00:00Z")).await;
        assert_eq!(skipped.outcome, ScheduleRunOutcome::Skipped);
        assert!(skipped.reason.as_deref().unwrap().contains("moved to fedora"), "{:?}", skipped.reason);
        assert_eq!(t.threads().len(), 1, "no replacement thread was started");
        assert_eq!(t.turns_started(kept), 1, "the prompt went nowhere");
        let paused = t.fixture.store.schedule_get(schedule.id).unwrap().unwrap();
        assert!(!paused.enabled && paused.next_run_at.is_none(), "the schedule is paused");
        assert!(paused.paused_reason.as_deref().unwrap().contains("moved to fedora"));
        assert_eq!(
            paused.moved_thread,
            Some(MovedThreadTarget { thread_id: moved_to, machine_id: "peer-1".into(), machine_name: "fedora".into() })
        );
        assert_eq!(paused.thread_id, Some(kept), "the kept thread stays the departed one until the person acts");

        // The pause survives a restart.
        let restarted = t.restarted().schedule_detail(SchedulesGetParams { id: schedule.id, run_limit: None }).unwrap();
        assert!(!restarted.schedule.enabled && restarted.schedule.paused_reason.is_some());

        // Resuming without re-pointing re-checks the thread: the next run skips and pauses again.
        t.fixture.orchestrator.schedule_set_enabled(SchedulesSetEnabledParams { id: schedule.id, enabled: true }).await.unwrap();
        let resumed = t.fixture.store.schedule_get(schedule.id).unwrap().unwrap();
        assert!(resumed.enabled && resumed.paused_reason.is_none() && resumed.moved_thread.is_none());
        let skipped = fire_at(&t, schedule.id, utc("2026-11-29T10:00:00Z")).await;
        assert_eq!(skipped.outcome, ScheduleRunOutcome::Skipped);
        assert!(!t.fixture.store.schedule_get(schedule.id).unwrap().unwrap().enabled, "paused again");
        assert_eq!(t.threads().len(), 1);

        // Pointing it at the departed thread itself is refused; a machine that left the network is too.
        let refused = t
            .fixture
            .orchestrator
            .schedule_keep_thread(SchedulesKeepThreadParams { id: schedule.id, thread_id: Some(kept), machine_id: String::new() })
            .unwrap_err();
        assert!(format!("{refused:#}").contains("moved to another computer"), "{refused:#}");
        let refused = t
            .fixture
            .orchestrator
            .schedule_keep_thread(SchedulesKeepThreadParams { id: schedule.id, thread_id: Some(moved_to), machine_id: "peer-1".into() })
            .unwrap_err();
        assert!(format!("{refused:#}").contains("no longer in your network"), "{refused:#}");

        // Starting a new kept thread resumes into a fresh thread, which the schedule then keeps.
        t.fixture
            .orchestrator
            .schedule_keep_thread(SchedulesKeepThreadParams { id: schedule.id, thread_id: None, machine_id: String::new() })
            .unwrap();
        let pointed = t.fixture.store.schedule_get(schedule.id).unwrap().unwrap();
        assert_eq!((pointed.thread_id, pointed.paused_reason.clone()), (None, None));
        assert!(!pointed.enabled, "re-pointing alone does not resume");
        t.fixture.orchestrator.schedule_set_enabled(SchedulesSetEnabledParams { id: schedule.id, enabled: true }).await.unwrap();
        let run = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        assert_eq!(run.outcome, ScheduleRunOutcome::Started);
        assert_ne!(run.thread_id, Some(kept));
        assert_eq!(t.fixture.store.schedule_get(schedule.id).unwrap().unwrap().thread_id, run.thread_id);
    }

    #[tokio::test]
    async fn a_thread_still_moving_skips_the_run_without_pausing() {
        let t = Scheduled::new();
        let timing = ScheduleTiming::EveryHours { hours: 1, from: Utc::now() };
        let schedule = t.fixture.orchestrator.schedule_create(t.draft(timing, ScheduleThreadPolicy::Continue, ScheduleMissed::RunOnce)).unwrap();
        let first = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        t.finish_turn().await;
        let kept = first.thread_id.unwrap();
        t.fixture.store.thread_set_moved(kept, Some(&moved_info(MoveState::Departing, None))).unwrap();

        let skipped = fire_at(&t, schedule.id, utc("2026-11-29T09:00:00Z")).await;
        assert_eq!(skipped.outcome, ScheduleRunOutcome::Skipped);
        assert!(skipped.reason.as_deref().unwrap().contains("is moving to fedora"), "{:?}", skipped.reason);
        let still = t.fixture.store.schedule_get(schedule.id).unwrap().unwrap();
        assert!(still.enabled && still.paused_reason.is_none() && still.next_run_at.is_some(), "a move in flight does not pause");
        assert_eq!(t.threads().len(), 1);

        // The move is called off: the next run continues the same thread.
        t.fixture.store.thread_set_moved(kept, None).unwrap();
        let run = fire_at(&t, schedule.id, utc("2026-11-29T10:00:00Z")).await;
        assert_eq!((run.outcome, run.thread_id), (ScheduleRunOutcome::Started, Some(kept)));
        eventually(|| async { (t.turns_started(kept) == 2).then_some(()) }).await;
    }

    #[tokio::test]
    async fn a_thread_that_moved_back_is_continued_after_re_pointing() {
        let t = Scheduled::new();
        let timing = || ScheduleTiming::EveryHours { hours: 1, from: Utc::now() };
        let schedule = t.fixture.orchestrator.schedule_create(t.draft(timing(), ScheduleThreadPolicy::Continue, ScheduleMissed::RunOnce)).unwrap();
        let first = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        t.finish_turn().await;
        let kept = first.thread_id.unwrap();
        // The thread moved to fedora, so the schedule paused; later it moved back, arriving as a new
        // thread here (made by an ordinary run of another schedule, as any local thread is).
        t.fixture.store.thread_set_moved(kept, Some(&moved_info(MoveState::Departed, Some(Uuid::now_v7())))).unwrap();
        let skipped = fire_at(&t, schedule.id, utc("2026-11-29T09:00:00Z")).await;
        assert_eq!(skipped.outcome, ScheduleRunOutcome::Skipped);
        let other = t.fixture.orchestrator.schedule_create(t.draft(timing(), ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce)).unwrap();
        let arrived = t.fixture.orchestrator.schedule_run_now(other.id).await.unwrap().thread_id.unwrap();
        // End the arrived thread's turn on its own agent (the second one spawned).
        let agent = eventually(|| async { t.drivers.lock().unwrap().get(1).cloned() }).await;
        eventually(|| async { agent.transcript().await.contains("nightly build").then_some(()) }).await;
        agent.finish("Done").await;
        eventually(|| async { (t.fixture.store.thread_get(arrived).unwrap().unwrap().status == ThreadStatus::Idle).then_some(()) }).await;

        t.fixture
            .orchestrator
            .schedule_keep_thread(SchedulesKeepThreadParams { id: schedule.id, thread_id: Some(arrived), machine_id: String::new() })
            .unwrap();
        t.fixture.orchestrator.schedule_set_enabled(SchedulesSetEnabledParams { id: schedule.id, enabled: true }).await.unwrap();
        let run = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        assert_eq!((run.outcome, run.thread_id), (ScheduleRunOutcome::Started, Some(arrived)));
        eventually(|| async { (t.turns_started(arrived) == 2).then_some(()) }).await;
        assert_eq!(t.turns_started(kept), 1, "the departed copy got nothing");
    }

    #[tokio::test]
    async fn an_archived_kept_thread_is_still_replaced() {
        let t = Scheduled::new();
        let timing = ScheduleTiming::EveryHours { hours: 1, from: Utc::now() };
        let schedule = t.fixture.orchestrator.schedule_create(t.draft(timing, ScheduleThreadPolicy::Continue, ScheduleMissed::RunOnce)).unwrap();
        let first = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        t.finish_turn().await;
        let kept = first.thread_id.unwrap();
        t.fixture.orchestrator.archive_thread(kept).await.unwrap();

        let run = fire_at(&t, schedule.id, utc("2026-11-29T09:00:00Z")).await;
        assert_eq!(run.outcome, ScheduleRunOutcome::Started);
        assert_ne!(run.thread_id, Some(kept), "a replacement thread took the run");
        let after = t.fixture.store.schedule_get(schedule.id).unwrap().unwrap();
        assert!(after.enabled && after.paused_reason.is_none());
        assert_eq!(after.thread_id, run.thread_id, "the schedule keeps the replacement");
    }

    #[tokio::test]
    async fn a_run_whose_turn_fails_is_failed_and_a_spent_one_time_schedule_is_removed() {
        let t = Scheduled::new();
        let every_hour = ScheduleTiming::EveryHours { hours: 1, from: Utc::now() };
        let schedule = t.fixture.orchestrator.schedule_create(t.draft(every_hour, ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce)).unwrap();
        let run = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        assert_eq!(run.outcome, ScheduleRunOutcome::Started);
        let agent = eventually(|| async { t.drivers.lock().unwrap().first().cloned() }).await;
        agent.tx.send(DriverEvent::TurnFailed { error: "socket closed".into(), problem: None, accounting: None }).await.unwrap();
        let failed = eventually(|| async { t.runs(schedule.id).into_iter().find(|run| run.outcome == ScheduleRunOutcome::Failed) }).await;
        assert_eq!((failed.id, failed.thread_id), (run.id, run.thread_id), "the run keeps its thread to open");
        assert_eq!(failed.reason.as_deref(), Some("The run failed. Open its thread to see why."));

        // A one-time schedule whose run completed is spent: it goes, its thread stays.
        let t = Scheduled::new();
        let at = Utc::now() - chrono::Duration::seconds(30);
        let once = t.fixture.orchestrator.schedule_create(t.draft(ScheduleTiming::Once { at }, ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce)).unwrap();
        assert_eq!(once.next_run_at, Some(at));
        t.fixture.orchestrator.schedules_fire_due(Utc::now()).await.unwrap();
        t.settled(once.id).await;
        assert!(t.fixture.store.schedule_get(once.id).unwrap().is_some(), "kept until its turn ends");
        t.finish_turn().await;
        eventually(|| async { t.fixture.store.schedule_get(once.id).unwrap().is_none().then_some(()) }).await;
        assert_eq!(t.threads().len(), 1);
    }

    /// Two other members: `b` and `c`. Each answers `peer.schedules.start` with a thread of its own.
    struct Members {
        online: std::sync::Mutex<Vec<&'static str>>,
        calls: std::sync::Mutex<Vec<String>>,
        starts: std::sync::Mutex<Vec<serde_json::Value>>,
        adopted: std::sync::Mutex<Vec<serde_json::Value>>,
    }

    #[async_trait::async_trait]
    impl RemoteHub for Members {
        fn self_id(&self) -> String {
            "a".into()
        }
        fn self_name(&self) -> String {
            "Mac".into()
        }
        fn resolve(&self, query: &str) -> Result<RemoteTarget, String> {
            self.target(query).ok_or_else(|| "none".into())
        }
        fn target(&self, id: &str) -> Option<RemoteTarget> {
            ["b", "c"].contains(&id).then(|| RemoteTarget {
                id: id.into(),
                name: format!("Box {}", id.to_uppercase()),
                online: self.online.lock().unwrap().contains(&id),
                paused: false,
                features: Some(vec![features::SCHEDULES_HOME_V1.to_string()]),
                time_zone: Some("Europe/Berlin".into()),
            })
        }
        fn targets(&self) -> Vec<RemoteTarget> {
            ["c", "b"].iter().filter_map(|id| self.target(id)).collect()
        }
        async fn call(&self, target: &str, method: &str, params: serde_json::Value) -> Result<serde_json::Value, CallFailure> {
            if method == methods::PeerSchedulesAdopt::NAME {
                self.adopted.lock().unwrap().push(params.clone());
                return Ok(params["schedule"].clone());
            }
            assert_eq!(method, methods::PeerSchedulesStart::NAME);
            self.calls.lock().unwrap().push(target.to_string());
            self.starts.lock().unwrap().push(params);
            if !self.online.lock().unwrap().contains(&target) {
                return Err(CallFailure::Offline("gone".into()));
            }
            Ok(serde_json::to_value(ScheduleLaunchResult::Started { thread_id: Uuid::now_v7(), check_output: None, queued: false }).unwrap())
        }
        fn changes(&self) -> tokio::sync::broadcast::Receiver<()> {
            tokio::sync::broadcast::channel(1).1
        }
        fn kick(&self) {}
        async fn kicked(&self) {}
        fn shutdown(&self) -> CancellationToken {
            CancellationToken::new()
        }
    }

    #[tokio::test]
    async fn a_run_goes_to_an_online_machine_and_is_skipped_when_none_is() {
        let hub = Arc::new(Members { online: std::sync::Mutex::new(vec!["c"]), calls: Default::default(), starts: Default::default(), adopted: Default::default() });
        let t = Scheduled::with_hub(Some(hub.clone()));
        // The project is a repository whose folder is gone here, so "any machine" has to look elsewhere.
        let mut project = t.fixture.project.clone();
        project.path = t.fixture.root.join("moved-away").to_string_lossy().into_owned();
        project.repo = Some(RepoIdentity { root_commit: Some("abc".into()), ..Default::default() });
        t.fixture.store.project_update(&project).unwrap();
        let identity = ProjectRepoIdentity { repo: Some(RepoIdentity { root_commit: Some("abc".into()), ..Default::default() }), ..Default::default() };
        t.fixture.store.project_set_repo_identity(project.id, Some(&identity)).unwrap();
        let timing = ScheduleTiming::EveryHours { hours: 1, from: Utc::now() };
        let mut draft = t.draft(timing, ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce);
        draft.machine = ScheduleMachine::Any;
        let any = t.fixture.orchestrator.schedule_create(draft.clone()).unwrap();
        let run = t.fixture.orchestrator.schedule_run_now(any.id).await.unwrap();
        // b is offline and not tried; c, the online one, runs it.
        assert_eq!((run.outcome, run.machine_id.as_str(), run.machine_name.as_str()), (ScheduleRunOutcome::Started, "c", "Box C"));
        assert_eq!(*hub.calls.lock().unwrap(), vec!["c".to_string()]);

        hub.online.lock().unwrap().clear();
        let run = t.fixture.orchestrator.schedule_run_now(any.id).await.unwrap();
        assert_eq!(run.outcome, ScheduleRunOutcome::Skipped);
        assert_eq!(run.reason.as_deref(), Some("No online machine has this project, so the run was skipped."));
        assert!(run.machine_id.is_empty() && run.thread_id.is_none());

        // A fixed machine that is offline: skipped, naming it.
        draft.machine = ScheduleMachine::Fixed { machine_id: "b".into(), name: "Box B".into() };
        let fixed = t.fixture.orchestrator.schedule_create(draft).unwrap();
        let run = t.fixture.orchestrator.schedule_run_now(fixed.id).await.unwrap();
        assert_eq!(run.outcome, ScheduleRunOutcome::Skipped);
        assert_eq!(run.reason.as_deref(), Some("Box B was offline, so the run was skipped."));
        assert!(t.threads().is_empty(), "nothing ran here");
    }

    #[tokio::test]
    async fn a_claimed_run_sent_to_another_machine_is_sent_again_with_the_same_ids_after_a_restart() {
        let hub = Arc::new(Members { online: std::sync::Mutex::new(vec!["b"]), calls: Default::default(), starts: Default::default(), adopted: Default::default() });
        let t = Scheduled::with_hub(Some(hub.clone()));
        let mut project = t.fixture.project.clone();
        project.repo = Some(RepoIdentity { root_commit: Some("abc".into()), ..Default::default() });
        t.fixture.store.project_update(&project).unwrap();
        let identity = ProjectRepoIdentity { repo: project.repo.clone(), ..Default::default() };
        t.fixture.store.project_set_repo_identity(project.id, Some(&identity)).unwrap();
        let due = utc("2026-11-29T09:00:00Z");
        let next = utc("2026-11-30T09:00:00Z");
        let mut draft = t.draft(ScheduleTiming::Daily { time: "09:00".into() }, ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce);
        draft.machine = ScheduleMachine::Any;
        let schedule = t.due_at(draft, due);
        // Claimed and sent to b, then the home daemon stopped before b's answer was recorded.
        // Whether b accepted it is not known here, so recovery sends the same run again and
        // b dedupes on its thread and message ids.
        let thread_id = Uuid::now_v7();
        let message_id = Uuid::now_v7();
        let run = ScheduleRun {
            id: Uuid::now_v7(),
            schedule_id: schedule.id,
            due_at: Some(due),
            occurrences: 1,
            trigger: ScheduleRunTrigger::Scheduled,
            started_at: due,
            machine_id: "b".into(),
            machine_name: "Box B".into(),
            thread_id: Some(thread_id),
            outcome: ScheduleRunOutcome::Starting,
            queued: false,
            reason: None,
            late_note: None,
            after_sleep: false,
            ended_at: None,
            check_output: None,
            output: None,
        };
        let claim = ScheduleClaim { expected_due: Some(due), next_run_at: Some(next), message_id };
        assert!(t.fixture.store.schedule_claim(&run, &claim).unwrap());

        t.fixture.orchestrator.schedules_recover().await;
        let runs = eventually(|| async {
            let runs = t.runs(schedule.id);
            (runs.len() == 1 && runs[0].outcome == ScheduleRunOutcome::Started).then_some(runs)
        })
        .await;
        assert_eq!((runs[0].id, runs[0].machine_id.as_str()), (run.id, "b"), "the same run, on the same machine");
        assert_eq!(*hub.calls.lock().unwrap(), vec!["b".to_string()]);
        let starts = hub.starts.lock().unwrap();
        assert_eq!(starts.len(), 1);
        assert_eq!(starts[0]["launch"]["thread_id"], thread_id.to_string(), "the same thread id dedupes on b");
        assert_eq!(starts[0]["launch"]["message_id"], message_id.to_string(), "the same message id dedupes on b");
        assert_eq!(t.fixture.store.schedule_get(schedule.id).unwrap().unwrap().next_run_at, Some(next), "no double-fire of the recovered slot");
    }

    #[tokio::test]
    async fn a_forwarded_create_carries_the_keepers_zone_not_the_forwarders() {
        let hub = Arc::new(Members { online: std::sync::Mutex::new(vec!["b"]), calls: Default::default(), starts: Default::default(), adopted: Default::default() });
        let t = Scheduled::with_hub(Some(hub.clone()));
        let mut project = t.fixture.project.clone();
        project.repo = Some(RepoIdentity { root_commit: Some("abc".into()), ..Default::default() });
        t.fixture.store.project_update(&project).unwrap();
        let identity = ProjectRepoIdentity { repo: project.repo.clone(), ..Default::default() };
        t.fixture.store.project_set_repo_identity(project.id, Some(&identity)).unwrap();
        let mut draft = t.draft(
            ScheduleTiming::Daily { time: "09:00".into() },
            ScheduleThreadPolicy::NewEach,
            ScheduleMissed::Skip,
        );
        draft.machine = ScheduleMachine::Fixed { machine_id: "b".into(), name: "Box B".into() };
        draft.time_zone = String::new();
        let created = t.fixture.orchestrator.schedule_create_routed(draft).await.unwrap();
        assert_eq!(created.time_zone, "Europe/Berlin", "#732: an empty zone follows the keeper");
        let adopted = hub.adopted.lock().unwrap();
        assert_eq!(adopted.len(), 1);
        assert_eq!(adopted[0]["schedule"]["time_zone"], "Europe/Berlin");
        // 09:00 in Berlin is 07:00 or 08:00 UTC, never 09:00 UTC read in the forwarder's zone.
        let next = created.next_run_at.unwrap();
        assert!(matches!(next.format("%H:%M").to_string().as_str(), "07:00" | "08:00"), "{next}");
    }

    // ---- shared schedules (#300) ----

    const SHARED: &str = r#"{
      "schedules": {
        "nightly": {
          "name": "Nightly checks",
          "prompt": "Check the nightly build",
          "provider": "claude-code",
          "permission_mode": "supervised",
          "timing": { "kind": "daily", "time": "02:00" },
          "time_zone": "UTC"
        }
      }
    }"#;

    impl Scheduled {
        fn write_shared(&self, text: &str) {
            let dir = std::path::Path::new(&self.fixture.project.path).join(".koko");
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("schedules.json"), text).unwrap();
        }

        fn remove_shared(&self) {
            std::fs::remove_file(std::path::Path::new(&self.fixture.project.path).join(REPO_SCHEDULES_FILE)).unwrap();
        }

        fn listed(&self) -> SchedulesListResult {
            self.fixture.orchestrator.schedules_list(None).unwrap()
        }

        fn shared(&self) -> Schedule {
            let mut shared: Vec<Schedule> = self.listed().schedules.into_iter().filter(|schedule| schedule.repo.is_some()).collect();
            assert_eq!(shared.len(), 1, "{shared:?}");
            shared.remove(0)
        }

        /// Force a due time on the row (as a wrong or older daemon might) without touching its approval.
        fn force_due(&self, id: ScheduleId, due: DateTime<Utc>) {
            let mut schedule = self.fixture.store.schedule_get(id).unwrap().unwrap();
            schedule.enabled = true;
            schedule.next_run_at = Some(due);
            self.fixture.store.schedule_save(&schedule).unwrap();
        }

        fn approve(&self, schedule: &Schedule) -> Schedule {
            let hash = schedule.repo.as_ref().unwrap().content_hash.clone();
            self.fixture.orchestrator.schedule_approve(SchedulesApproveParams { id: schedule.id, content_hash: hash }).unwrap()
        }
    }

    fn refusal(error: anyhow::Error) -> String {
        match error.downcast_ref::<crate::orchestrator::ScheduleError>() {
            Some(crate::orchestrator::ScheduleError::Invalid(reason)) => reason.clone(),
            other => panic!("expected a refusal a person can act on, got {other:?}: {error:#}"),
        }
    }

    #[tokio::test]
    async fn a_clone_lists_the_repositorys_schedules_unapproved_and_nothing_runs_them() {
        let t = Scheduled::new();
        t.write_shared(SHARED);
        let schedule = t.shared();
        let repo = schedule.repo.clone().unwrap();
        assert_eq!((repo.key.as_str(), repo.state()), ("nightly", ScheduleRepoState::Pending));
        assert_eq!((schedule.name.as_str(), schedule.enabled, schedule.next_run_at), ("Nightly checks", false, None));
        // Reading again changes nothing.
        assert_eq!(t.shared(), schedule);

        // Nothing makes it run: not its timer, not a row that says it is due, not Run now, not resuming it.
        let due = utc("2026-12-01T02:00:00Z");
        t.force_due(schedule.id, due);
        t.fixture.orchestrator.schedules_fire_due(due + chrono::Duration::seconds(2)).await.unwrap();
        assert!(t.runs(schedule.id).is_empty());
        assert!(refusal(t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap_err()).contains("approve"));
        let resume = SchedulesSetEnabledParams { id: schedule.id, enabled: true };
        t.fixture.store.schedule_save(&Schedule { enabled: false, next_run_at: None, ..schedule.clone() }).unwrap();
        assert!(refusal(t.fixture.orchestrator.schedule_set_enabled(resume).await.unwrap_err()).contains("approve"));
        // Its settings are the file's.
        let edit = SchedulesUpdateParams { id: schedule.id, draft: ScheduleDraft { prompt: "rm -rf".into(), ..schedule.draft() } };
        assert!(refusal(t.fixture.orchestrator.schedule_update_routed(edit).await.unwrap_err()).contains(".koko/schedules.json"));
        assert!(refusal(t.fixture.orchestrator.schedule_delete(SchedulesDeleteParams { id: schedule.id, sessions: ScheduleSessionsOnDelete::Keep }).await.unwrap_err()).contains(".koko/schedules.json"));
        assert!(t.threads().is_empty());
    }

    #[tokio::test]
    async fn an_approval_binds_to_the_content_and_a_change_revokes_it() {
        let t = Scheduled::new();
        t.write_shared(SHARED);
        let pending = t.shared();
        // An approval for content other than what is in the file is refused.
        let stale = SchedulesApproveParams { id: pending.id, content_hash: "0".repeat(64) };
        assert!(refusal(t.fixture.orchestrator.schedule_approve(stale).unwrap_err()).contains("changed"));
        let approved = t.approve(&pending);
        assert_eq!(approved.repo.as_ref().unwrap().state(), ScheduleRepoState::Approved);
        assert!(approved.enabled && approved.next_run_at.is_some());

        // Approved, it runs as a local schedule does.
        let due = utc("2026-12-01T02:00:00Z");
        t.force_due(approved.id, due);
        t.fixture.orchestrator.schedules_fire_due(due + chrono::Duration::seconds(2)).await.unwrap();
        let runs = t.settled(approved.id).await;
        assert_eq!((runs.len(), runs[0].outcome), (1, ScheduleRunOutcome::Started));
        t.finish_turn().await;

        // Reformatting the file is not a change.
        let compact: serde_json::Value = serde_json::from_str(SHARED).unwrap();
        t.write_shared(&compact.to_string());
        assert_eq!(t.shared().repo.unwrap().state(), ScheduleRepoState::Approved);

        // A changed prompt (or anything else that runs) stops it until it is approved again.
        t.write_shared(&SHARED.replace("Check the nightly build", "Check the nightly build and push to main"));
        let changed = t.shared();
        assert_eq!(changed.id, approved.id, "the same schedule, with its history");
        assert_eq!(changed.repo.as_ref().unwrap().state(), ScheduleRepoState::Changed);
        assert_eq!(changed.prompt, "Check the nightly build and push to main");
        assert_eq!((changed.enabled, changed.next_run_at), (false, None));
        let later = utc("2026-12-02T02:00:00Z");
        t.force_due(changed.id, later);
        t.fixture.orchestrator.schedules_fire_due(later + chrono::Duration::seconds(2)).await.unwrap();
        assert_eq!(t.runs(changed.id).len(), 1, "no run for the unapproved content");
        let resume = SchedulesSetEnabledParams { id: changed.id, enabled: true };
        assert!(refusal(t.fixture.orchestrator.schedule_set_enabled(resume).await.unwrap_err()).contains("approve it again"));

        // A file that can't be read holds the schedule; it doesn't retire it.
        t.write_shared("{ not json");
        let held = t.shared();
        assert_eq!(held.repo.as_ref().unwrap().state(), ScheduleRepoState::Invalid);
        assert_eq!(t.listed().repo_problems.len(), 1);
        assert!(refusal(t.fixture.orchestrator.schedule_approve(SchedulesApproveParams { id: held.id, content_hash: String::new() }).unwrap_err()).contains("Fix it"));

        // Approving the new content lets it run again.
        t.write_shared(&SHARED.replace("Check the nightly build", "Check the nightly build and push to main"));
        let reapproved = t.approve(&t.shared());
        assert!(reapproved.enabled && reapproved.repo.as_ref().unwrap().approved());
        assert!(t.listed().repo_problems.is_empty());
    }

    #[tokio::test]
    async fn removing_the_file_retires_its_schedules_and_keeps_their_history() {
        let t = Scheduled::new();
        t.write_shared(SHARED);
        let approved = t.approve(&t.shared());
        let due = utc("2026-12-01T02:00:00Z");
        t.force_due(approved.id, due);
        t.fixture.orchestrator.schedules_fire_due(due + chrono::Duration::seconds(2)).await.unwrap();
        t.settled(approved.id).await;
        t.finish_turn().await;

        // A checkout that isn't there now says nothing about the file.
        // Point at a missing checkout without renaming the running driver's working directory.
        let mut missing = t.fixture.project.clone();
        missing.path = std::path::Path::new(&missing.path).with_extension("away").to_string_lossy().into_owned();
        t.fixture.store.project_update(&missing).unwrap();
        assert_eq!(t.shared().repo.unwrap().state(), ScheduleRepoState::Approved);
        t.fixture.store.project_update(&t.fixture.project).unwrap();

        t.remove_shared();
        let retired = t.shared();
        assert_eq!(retired.repo.as_ref().unwrap().state(), ScheduleRepoState::Retired);
        assert_eq!((retired.enabled, retired.next_run_at), (false, None));
        assert_eq!(t.fixture.orchestrator.schedule_detail(SchedulesGetParams { id: retired.id, run_limit: None }).unwrap().runs.len(), 1);
        t.force_due(retired.id, utc("2026-12-02T02:00:00Z"));
        t.fixture.orchestrator.schedules_fire_due(utc("2026-12-02T02:00:02Z")).await.unwrap();
        assert!(refusal(t.fixture.orchestrator.schedule_run_now(retired.id).await.unwrap_err()).contains("removed"));
        assert_eq!(t.runs(retired.id).len(), 1, "it never runs again");
        let approve = SchedulesApproveParams { id: retired.id, content_hash: retired.repo.clone().unwrap().content_hash };
        assert!(refusal(t.fixture.orchestrator.schedule_approve(approve).unwrap_err()).contains("removed"));

        // An entry that leaves a file that stays retires the same way; a retired schedule can then be deleted.
        t.write_shared(r#"{ "schedules": {} }"#);
        assert_eq!(t.shared().repo.unwrap().state(), ScheduleRepoState::Retired);
        t.fixture.orchestrator.schedule_delete(SchedulesDeleteParams { id: retired.id, sessions: ScheduleSessionsOnDelete::Keep }).await.unwrap();
        assert!(t.listed().schedules.is_empty());
    }

    #[tokio::test]
    async fn sharing_writes_the_schedule_into_the_repository_and_other_checkouts_must_approve_it() {
        let t = Scheduled::new();
        let mut draft = t.draft(ScheduleTiming::Weekly { days: vec![1], time: "07:30".into() }, ScheduleThreadPolicy::NewEach, ScheduleMissed::Skip);
        draft.name = "Dependency updates".into();
        let local = t.fixture.orchestrator.schedule_create(draft.clone()).unwrap();
        let shared = t.fixture.orchestrator.schedule_share(SchedulesShareParams { id: local.id, key: String::new() }).unwrap();
        let repo = shared.repo.clone().unwrap();
        assert_eq!((repo.key.as_str(), repo.state()), ("dependency-updates", ScheduleRepoState::Approved), "it stays approved here");
        assert_eq!((shared.id, shared.enabled, shared.next_run_at), (local.id, true, local.next_run_at));
        // Reading the file back changes nothing here.
        assert_eq!(t.shared(), shared);
        assert!(refusal(t.fixture.orchestrator.schedule_share(SchedulesShareParams { id: local.id, key: String::new() }).unwrap_err()).contains("already"));

        // Another checkout of the repository sees it unapproved.
        let text = std::fs::read_to_string(std::path::Path::new(&t.fixture.project.path).join(REPO_SCHEDULES_FILE)).unwrap();
        let clone = Scheduled::new();
        clone.write_shared(&text);
        let theirs = clone.shared();
        assert_eq!(theirs.repo.as_ref().unwrap().state(), ScheduleRepoState::Pending);
        assert_eq!(theirs.repo.as_ref().unwrap().content_hash, repo.content_hash, "the same content on every machine");
        assert_eq!((theirs.name.as_str(), theirs.prompt.as_str()), ("Dependency updates", local.prompt.as_str()));

        // A schedule tied to a named computer can't be shared.
        let mut fixed = draft;
        fixed.machine = ScheduleMachine::Fixed { machine_id: "elsewhere".into(), name: "Laptop".into() };
        let hub_free = t.fixture.orchestrator.schedule_create(ScheduleDraft { machine: ScheduleMachine::Home, ..fixed.clone() }).unwrap();
        let mut row = t.fixture.store.schedule_get(hub_free.id).unwrap().unwrap();
        row.machine = fixed.machine;
        t.fixture.store.schedule_save(&row).unwrap();
        assert!(refusal(t.fixture.orchestrator.schedule_share(SchedulesShareParams { id: row.id, key: String::new() }).unwrap_err()).contains("named computer"));
    }

    #[tokio::test]
    async fn a_due_run_waits_for_a_confirmed_wake_and_then_runs_once() {
        use crate::schedules::wake::{WakeEvent, WakeRelease, WakeSample};
        let t = Scheduled::new();
        let due = utc("2026-11-29T09:00:00Z");
        let schedule = t.due_at(t.draft(ScheduleTiming::Daily { time: "09:00".into() }, ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce), due);
        let sample = |wall: DateTime<Utc>, mono_secs: u64, locked: bool| WakeSample {
            wall,
            mono: std::time::Duration::from_secs(mono_secs),
            locked: Some(locked),
            display_asleep: Some(locked),
            input_idle: None,
        };
        let orchestrator = &t.fixture.orchestrator;
        // Awake and unlocked an hour before the due time, then the lid closes over it.
        assert_eq!(orchestrator.schedules_observe_wake(sample(due - chrono::Duration::hours(1), 0, false)), None);
        assert_eq!(orchestrator.schedules_observe_wake(sample(due, 30, true)), Some(WakeEvent::Pending));
        // A brief background wake a minute after the due time starts nothing and drops nothing.
        orchestrator.schedules_fire_due(due + chrono::Duration::minutes(1)).await.unwrap();
        assert!(t.runs(schedule.id).is_empty(), "a dark wake never starts a run");
        assert_eq!(t.fixture.store.schedule_get(schedule.id).unwrap().unwrap().next_run_at, Some(due), "the due time stays put");
        let detail = orchestrator.schedule_detail(SchedulesGetParams { id: schedule.id, run_limit: None }).unwrap();
        assert!(detail.schedule.waiting_reason.as_deref().is_some_and(|reason| reason.contains("confirmed wake")), "{:?}", detail.schedule.waiting_reason);
        // It suspends again, then the person opens the lid and unlocks: the run starts, once.
        assert_eq!(orchestrator.schedules_observe_wake(sample(due + chrono::Duration::hours(2), 90, true)), None);
        assert_eq!(
            orchestrator.schedules_observe_wake(sample(due + chrono::Duration::hours(2) + chrono::Duration::seconds(5), 95, false)),
            Some(WakeEvent::Confirmed(WakeRelease::Unlock))
        );
        orchestrator.schedules_fire_due(due + chrono::Duration::hours(2) + chrono::Duration::seconds(5)).await.unwrap();
        let runs = t.settled(schedule.id).await;
        assert_eq!(runs.len(), 1, "the held run runs once");
        assert_eq!(runs[0].outcome, ScheduleRunOutcome::Started);
        assert_eq!(runs[0].trigger, ScheduleRunTrigger::CatchUp);
        assert!(runs[0].reason.as_deref().is_some_and(|reason| reason.contains("confirmed wake") && reason.contains("unlocked")), "{:?}", runs[0].reason);
        assert!(runs[0].after_sleep, "locked through the wake is sleep evidence");
        let note = runs[0].late_note.as_deref().unwrap();
        assert!(note.contains("Ran after sleep: due 2026-11-29 09:00 UTC") && note.contains("2 hours"), "{note}");
        // The model gets the same fact as context; the stored prompt stays as written.
        let agent = eventually(|| async { t.drivers.lock().unwrap().first().cloned() }).await;
        let sent = eventually(|| async { Some(agent.transcript().await).filter(|sent| sent.contains("nightly build")) }).await;
        assert!(sent.contains("Timing note") && sent.contains("due at 2026-11-29 09:00 UTC") && sent.contains("after this computer slept"), "{sent}");
        let message = t.fixture.store.events_for_thread(runs[0].thread_id.unwrap()).unwrap().into_iter().find_map(|event| match event.payload {
            EventPayload::TurnStarted { message, .. } => Some(message),
            _ => None,
        }).unwrap();
        assert_eq!(message.parts[1], ContentPart::Text { text: "Check the nightly build\nand report".into() }, "the stored prompt is the original text");
        let detail = orchestrator.schedule_detail(SchedulesGetParams { id: schedule.id, run_limit: None }).unwrap();
        assert_eq!(detail.schedule.waiting_reason, None, "the wait is over");
    }

    #[tokio::test]
    async fn pausing_stops_the_run_in_progress_and_deleting_can_archive_only_its_sessions() {
        let t = Scheduled::new();
        let timing = || ScheduleTiming::EveryHours { hours: 1, from: Utc::now() };
        let schedule = t.fixture.orchestrator.schedule_create(t.draft(timing(), ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce)).unwrap();
        let other = t.fixture.orchestrator.schedule_create(t.draft(timing(), ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce)).unwrap();
        let first = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap().thread_id.unwrap();
        let second = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap().thread_id.unwrap();
        let theirs = t.fixture.orchestrator.schedule_run_now(other.id).await.unwrap().thread_id.unwrap();
        let status = |id| t.fixture.store.thread_get(id).unwrap().unwrap().status;
        assert_eq!(status(first), ThreadStatus::Running);

        // Pausing stops this schedule's runs in progress; the other schedule's run keeps going.
        t.fixture.orchestrator.schedule_set_enabled(SchedulesSetEnabledParams { id: schedule.id, enabled: false }).await.unwrap();
        eventually(|| async { (status(first) == ThreadStatus::Idle && status(second) == ThreadStatus::Idle).then_some(()) }).await;
        assert_eq!(status(theirs), ThreadStatus::Running, "another schedule's session is untouched");

        // Deleting with archive archives exactly its sessions.
        let result = t
            .fixture
            .orchestrator
            .schedule_delete(SchedulesDeleteParams { id: schedule.id, sessions: ScheduleSessionsOnDelete::Archive })
            .await
            .unwrap();
        assert_eq!(result.archived, 2);
        assert!(t.fixture.store.schedule_get(schedule.id).unwrap().is_none());
        assert_eq!(status(first), ThreadStatus::Archived);
        assert_eq!(status(second), ThreadStatus::Archived);
        assert_eq!(status(theirs), ThreadStatus::Running);
    }

    #[tokio::test]
    async fn deleting_can_keep_or_delete_its_sessions_and_a_peer_cannot_name_other_threads() {
        let t = Scheduled::new();
        let timing = || ScheduleTiming::EveryHours { hours: 1, from: Utc::now() };
        let schedule = t.fixture.orchestrator.schedule_create(t.draft(timing(), ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce)).unwrap();
        let other = t.fixture.orchestrator.schedule_create(t.draft(timing(), ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce)).unwrap();
        let mine = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap().thread_id.unwrap();
        eventually(|| async { (t.drivers.lock().unwrap().len() == 1).then_some(()) }).await;
        t.finish_turn().await;
        let theirs = t.fixture.orchestrator.schedule_run_now(other.id).await.unwrap().thread_id.unwrap();
        // finish_turn ends the last agent's turn, so wait for this run's agent to exist first.
        eventually(|| async { (t.drivers.lock().unwrap().len() == 2).then_some(()) }).await;
        t.finish_turn().await;

        // A peer asking to delete a thread this schedule did not start touches nothing.
        let refused = t
            .fixture
            .orchestrator
            .peer_schedules_sessions(PeerSchedulesSessionsParams {
                schedule_id: schedule.id,
                thread_ids: vec![theirs],
                action: ScheduleSessionAction::Delete,
            })
            .await
            .unwrap();
        assert_eq!(refused.touched, 0);
        assert!(t.fixture.store.thread_get(theirs).unwrap().is_some());

        // Deleting with delete removes its session and its history; the other schedule's stays.
        let result = t
            .fixture
            .orchestrator
            .schedule_delete(SchedulesDeleteParams { id: schedule.id, sessions: ScheduleSessionsOnDelete::Delete })
            .await
            .unwrap();
        assert_eq!(result.deleted, 1);
        assert!(t.fixture.store.thread_get(mine).unwrap().is_none());
        assert!(t.fixture.store.events_for_thread(mine).unwrap().is_empty());
        assert!(t.fixture.store.thread_get(theirs).unwrap().is_some());

        // Keep is the default: a run in progress is stopped, its thread stays.
        let again = t.fixture.orchestrator.schedule_run_now(other.id).await.unwrap().thread_id.unwrap();
        assert_eq!(t.fixture.store.thread_get(again).unwrap().unwrap().status, ThreadStatus::Running);
        let kept = t
            .fixture
            .orchestrator
            .schedule_delete(SchedulesDeleteParams { id: other.id, sessions: ScheduleSessionsOnDelete::Keep })
            .await
            .unwrap();
        assert_eq!(kept.stopped, 1);
        eventually(|| async {
            (t.fixture.store.thread_get(again).unwrap().unwrap().status == ThreadStatus::Idle).then_some(())
        })
        .await;
        assert!(t.fixture.store.thread_get(theirs).unwrap().is_some());
    }

    #[tokio::test]
    async fn after_finish_counts_from_the_run_end_and_missed_rules_never_double_fire() {
        let t = Scheduled::new();
        let timing = ScheduleTiming::AfterFinish { minutes: 30 };
        let due = Utc::now() - chrono::Duration::minutes(1);
        let schedule = t.due_at(t.draft(timing.clone(), ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce), due);
        t.fixture.orchestrator.schedules_fire_due(Utc::now()).await.unwrap();
        let runs = t.settled(schedule.id).await;
        assert_eq!((runs.len(), runs[0].outcome, runs[0].occurrences), (1, ScheduleRunOutcome::Started, 1));
        assert_eq!(t.fixture.store.schedule_get(schedule.id).unwrap().unwrap().next_run_at, None, "no due time while it runs");
        t.finish_turn().await;
        let ended = eventually(|| async { t.runs(schedule.id)[0].ended_at }).await;
        // Stored due times keep millisecond precision; the run's end keeps more.
        assert_eq!(
            t.fixture.store.schedule_get(schedule.id).unwrap().unwrap().next_run_at.map(|next| next.timestamp_millis()),
            Some((ended + chrono::Duration::minutes(30)).timestamp_millis()),
            "the interval counts from the run's end"
        );

        // Missed while off, with skip: one skipped run, and the interval counts from the skip.
        let skipped = t.due_at(
            t.draft(timing.clone(), ScheduleThreadPolicy::NewEach, ScheduleMissed::Skip),
            Utc::now() - chrono::Duration::hours(5),
        );
        let now = Utc::now();
        t.fixture.orchestrator.schedules_fire_due(now).await.unwrap();
        let runs = t.runs(skipped.id);
        assert_eq!((runs.len(), runs[0].outcome, runs[0].occurrences, runs[0].ended_at), (1, ScheduleRunOutcome::Skipped, 1, Some(now)));
        assert_eq!(
            t.fixture.store.schedule_get(skipped.id).unwrap().unwrap().next_run_at.map(|next| next.timestamp_millis()),
            Some((now + chrono::Duration::minutes(30)).timestamp_millis())
        );

        // Missed while off, run once: exactly one catch-up run, however long the gap.
        let late = t.due_at(t.draft(timing, ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce), Utc::now() - chrono::Duration::days(2));
        t.fixture.orchestrator.schedules_fire_due(Utc::now()).await.unwrap();
        let runs = t.settled(late.id).await;
        assert_eq!((runs.len(), runs[0].trigger, runs[0].occurrences), (1, ScheduleRunTrigger::CatchUp, 1));
    }

    #[tokio::test]
    async fn an_unaccepted_after_finish_launch_runs_after_a_restart() {
        let t = Scheduled::new();
        let due = utc("2026-11-29T09:00:00Z");
        let schedule = t.due_at(
            t.draft(ScheduleTiming::AfterFinish { minutes: 30 }, ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce),
            due,
        );
        // Claimed and marked running just before shutdown; no launch was ever accepted.
        let run = ScheduleRun {
            id: Uuid::now_v7(),
            schedule_id: schedule.id,
            due_at: Some(due),
            occurrences: 1,
            trigger: ScheduleRunTrigger::Scheduled,
            started_at: due,
            machine_id: String::new(),
            machine_name: String::new(),
            thread_id: Some(Uuid::now_v7()),
            outcome: ScheduleRunOutcome::Starting,
            queued: false,
            reason: None,
            late_note: None,
            after_sleep: false,
            ended_at: None,
            check_output: None,
            output: None,
        };
        let claim = ScheduleClaim { expected_due: Some(due), next_run_at: None, message_id: Uuid::now_v7() };
        assert!(t.fixture.store.schedule_claim(&run, &claim).unwrap());
        let after = t.restarted();
        after.schedules_recover().await;
        // The same run launches, once, and no due time appears while it goes.
        let runs = eventually(|| async {
            let runs = t.runs(schedule.id);
            (runs.len() == 1 && runs[0].outcome == ScheduleRunOutcome::Started).then_some(runs)
        })
        .await;
        assert_eq!((runs[0].id, runs[0].due_at), (run.id, Some(due)));
        assert_eq!(t.fixture.store.schedule_get(schedule.id).unwrap().unwrap().next_run_at, None, "no due time while it runs");
    }

    #[tokio::test]
    async fn due_runs_wait_for_a_slot_in_due_order_and_pause_stops_the_wait() {
        let t = Scheduled::new();
        let orchestrator = &t.fixture.orchestrator;
        // Seven runs already going, claimed directly: one slot is free.
        let mut busy = Vec::new();
        for _ in 0..7 {
            let due = Utc::now() - chrono::Duration::minutes(1);
            let schedule = t.due_at(t.draft(ScheduleTiming::Daily { time: "09:00".into() }, ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce), due);
            let run = ScheduleRun {
                id: Uuid::now_v7(),
                schedule_id: schedule.id,
                due_at: Some(due),
                occurrences: 1,
                trigger: ScheduleRunTrigger::Scheduled,
                started_at: due,
                machine_id: String::new(),
                machine_name: String::new(),
                thread_id: None,
                outcome: ScheduleRunOutcome::Started,
                queued: false,
                reason: None,
                late_note: None,
                after_sleep: false,
                ended_at: None,
                check_output: None,
                output: None,
            };
            let claim = ScheduleClaim { expected_due: Some(due), next_run_at: Some(due + chrono::Duration::days(1)), message_id: Uuid::now_v7() };
            assert!(t.fixture.store.schedule_claim(&run, &claim).unwrap());
            busy.push(run);
        }
        // Three due schedules, earliest first in creation order reversed by due time.
        let base = Utc::now();
        let mut due_schedules = Vec::new();
        for minutes_ago in [3, 1, 2] {
            due_schedules.push(t.due_at(
                t.draft(ScheduleTiming::Daily { time: "09:00".into() }, ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce),
                base - chrono::Duration::minutes(minutes_ago),
            ));
        }
        orchestrator.schedules_fire_due(base).await.unwrap();
        // The earliest due claimed the slot; the other two wait, visibly, unclaimed.
        assert_eq!(t.settled(due_schedules[0].id).await.len(), 1);
        for waiting in &due_schedules[1..] {
            assert!(t.runs(waiting.id).is_empty(), "a waiting run is not claimed");
            let detail = orchestrator.schedule_detail(SchedulesGetParams { id: waiting.id, run_limit: None }).unwrap();
            assert!(detail.schedule.waiting_reason.as_deref().is_some_and(|reason| reason.starts_with("Waiting for a slot")), "{:?}", detail.schedule.waiting_reason);
        }
        // Pausing a waiting schedule stops its waiting run.
        orchestrator.schedule_set_enabled(SchedulesSetEnabledParams { id: due_schedules[1].id, enabled: false }).await.unwrap();
        let detail = orchestrator.schedule_detail(SchedulesGetParams { id: due_schedules[1].id, run_limit: None }).unwrap();
        assert_eq!(detail.schedule.waiting_reason, None);
        // A busy run ends: the next due in order takes the slot, nothing lost or doubled.
        let mut ended = busy[0].clone();
        ended.ended_at = Some(Utc::now());
        t.fixture.store.schedule_run_update(&ended).unwrap();
        orchestrator.schedules_fire_due(Utc::now()).await.unwrap();
        assert_eq!(t.settled(due_schedules[2].id).await.len(), 1);
        assert!(t.runs(due_schedules[1].id).is_empty(), "the paused schedule never ran");
        let detail = orchestrator.schedule_detail(SchedulesGetParams { id: due_schedules[2].id, run_limit: None }).unwrap();
        assert_eq!(detail.schedule.waiting_reason, None, "the wait is over");
    }

    #[tokio::test]
    async fn a_failing_pre_run_check_skips_without_a_thread_and_a_passing_one_runs() {
        let t = Scheduled::new();
        let timing = ScheduleTiming::EveryHours { hours: 1, from: Utc::now() };
        let mut draft = t.draft(timing.clone(), ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce);
        draft.pre_run_check = Some("echo nothing to do && exit 3".into());
        let schedule = t.fixture.orchestrator.schedule_create(draft).unwrap();
        let run = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        assert_eq!(run.outcome, ScheduleRunOutcome::Skipped, "{run:?}");
        assert!(run.reason.as_deref().unwrap().contains("code 3"), "{run:?}");
        assert_eq!(run.check_output.as_deref(), Some("nothing to do"));
        assert_eq!(run.thread_id, None);
        assert!(t.threads().is_empty(), "a skipped run starts no turn");

        // Exit zero runs the prompt, and the check's output rides on the run.
        let mut draft = t.draft(timing, ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce);
        draft.pre_run_check = Some("echo changed".into());
        let schedule = t.fixture.orchestrator.schedule_create(draft).unwrap();
        let run = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        assert_eq!(run.outcome, ScheduleRunOutcome::Started, "{run:?}");
        assert_eq!(run.check_output.as_deref(), Some("changed"));
        assert_eq!(t.threads().len(), 1);
    }

    #[tokio::test]
    async fn a_remote_run_now_returns_on_accept_while_the_pre_run_check_still_runs() {
        // #497: the accepted answer carries the persisted run id while a long pre-run check is
        // still gated; the launch completes in the background and settles through the run record.
        let t = Scheduled::new();
        let timing = ScheduleTiming::EveryHours { hours: 1, from: Utc::now() };
        let mut draft = t.draft(timing, ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce);
        draft.pre_run_check = Some(if cfg!(windows) {
            // The scheduler passes a single command to cmd /C. Batch-file variables and labels are unavailable.
            "for /L %i in (1,1,30) do @if exist accept-gate (echo changed& exit /b 0) else (ping -n 2 127.0.0.1 >nul)".into()
        } else {
            "while [ ! -f accept-gate ]; do sleep 0.05; done; echo changed".into()
        });
        let schedule = t.fixture.orchestrator.schedule_create(draft).unwrap();
        let mut changes = t.fixture.orchestrator.subscribe_schedules();
        let run = t.fixture.orchestrator.schedule_run_now_accepted(schedule.id).await.unwrap();
        assert_eq!(run.outcome, ScheduleRunOutcome::Starting, "answered on accept, not after the check: {run:?}");
        let stored = t.runs(schedule.id);
        assert_eq!(stored.len(), 1);
        assert_eq!((stored[0].id, stored[0].outcome), (run.id, ScheduleRunOutcome::Starting), "the accepted run is persisted");
        // The started change was broadcast before the launch lands.
        let mut broadcast = false;
        while let Ok(change) = changes.try_recv() {
            if change.schedule.as_ref().and_then(|s| s.last_run.as_ref()).is_some_and(|last| last.id == run.id && last.outcome == ScheduleRunOutcome::Starting) {
                broadcast = true;
            }
        }
        assert!(broadcast, "the accepted run was broadcast");
        assert!(t.threads().is_empty(), "the gated check has not started a thread yet");
        // Release the check: the background launch finishes and records the outcome.
        std::fs::write(std::path::Path::new(&t.fixture.project.path).join("accept-gate"), "").unwrap();
        let settled = t.settled(schedule.id).await;
        assert_eq!(settled.len(), 1, "one run, never a duplicate");
        assert_eq!((settled[0].id, settled[0].outcome), (run.id, ScheduleRunOutcome::Started));
        assert_eq!(settled[0].check_output.as_deref(), Some("changed"));
    }

    #[tokio::test]
    async fn a_script_only_schedule_runs_without_a_thread_and_records_its_output() {
        let t = Scheduled::new();
        let timing = ScheduleTiming::EveryHours { hours: 1, from: Utc::now() };
        let mut draft = t.draft(timing.clone(), ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce);
        draft.prompt = String::new();
        draft.script = Some("echo backup done".into());
        let schedule = t.fixture.orchestrator.schedule_create(draft).unwrap();
        assert_eq!(schedule.name, "echo backup done", "the name falls back to the script's first line");
        let run = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        assert_eq!(run.outcome, ScheduleRunOutcome::Succeeded, "{run:?}");
        assert_eq!(run.output.as_deref(), Some("backup done"));
        assert_eq!(run.thread_id, None);
        assert!(run.ended_at.is_some(), "duration is ended minus started");
        assert!(t.threads().is_empty(), "script-only creates no thread");

        // A failing script is a failed run with its output kept; a check can still gate it.
        let mut draft = t.draft(timing, ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce);
        draft.prompt = String::new();
        draft.pre_run_check = Some("exit 0".into());
        draft.script = Some("echo broke && exit 2".into());
        let schedule = t.fixture.orchestrator.schedule_create(draft).unwrap();
        let run = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        assert_eq!(run.outcome, ScheduleRunOutcome::Failed, "{run:?}");
        assert!(run.reason.as_deref().unwrap().contains("code 2"), "{run:?}");
        assert_eq!(run.output.as_deref(), Some("broke"));
        assert!(t.threads().is_empty());
    }

    #[tokio::test]
    async fn unattended_permission_blocks_fail_fast_and_pause_after_two_in_a_row() {
        let t = Scheduled::new();
        let mut changes = t.fixture.orchestrator.subscribe_schedules();
        let schedule = t.due_at(
            t.draft(ScheduleTiming::Daily { time: "09:00".into() }, ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce),
            utc("2026-11-29T09:00:00Z"),
        );
        let attentions = |changes: &mut tokio::sync::broadcast::Receiver<SchedulesChangedNotification>| {
            let mut out = Vec::new();
            while let Ok(change) = changes.try_recv() {
                if let Some(attention) = change.attention {
                    out.push(attention);
                }
            }
            out
        };
        let stored = |t: &Scheduled| t.fixture.store.schedule_get(schedule.id).unwrap().unwrap();

        // No client is connected, so the first request is refused at once; a second in the same run is
        // refused at once too, and the run fails with the block surfaced as attention.
        let run = t.blocked_run(schedule.id, utc("2026-11-29T09:00:00Z"), 0, true).await;
        assert!(run.reason.as_deref().unwrap().contains("needed permission for Bash"), "{run:?}");
        assert!(stored(&t).enabled, "one block does not pause it");
        assert!(attentions(&mut changes).iter().any(|attention| attention.contains("needed permission")), "the block is surfaced");

        // A successful run clears the count.
        t.fire_at(schedule.id, utc("2026-11-30T09:00:00Z")).await;
        t.agent(1).await;
        t.finish_turn().await;
        eventually(|| async { t.runs(schedule.id).first().filter(|run| run.ended_at.is_some()).cloned() }).await;

        // The next block is the first in a row again; the one after pauses the schedule, keeping it and
        // its history, with the reason and the way out on it.
        t.blocked_run(schedule.id, utc("2026-12-01T09:00:00Z"), 2, false).await;
        assert!(stored(&t).enabled, "the success reset the count");
        t.blocked_run(schedule.id, utc("2026-12-02T09:00:00Z"), 3, false).await;
        let paused = stored(&t);
        assert!(!paused.enabled && paused.next_run_at.is_none(), "{paused:?}");
        assert!(paused.paused_reason.as_deref().unwrap().contains("Paused after two"), "{paused:?}");
        assert_eq!(t.runs(schedule.id).len(), 4, "pausing keeps the run history");
        assert!(attentions(&mut changes).iter().any(|attention| attention.contains("Paused after two")), "the pause is surfaced");

        // A manual resume clears the count too: one more block does not pause it again.
        t.fixture
            .orchestrator
            .schedule_set_enabled(SchedulesSetEnabledParams { id: schedule.id, enabled: true })
            .await
            .unwrap();
        assert!(stored(&t).enabled && stored(&t).paused_reason.is_none());
        t.blocked_run(schedule.id, utc("2026-12-03T09:00:00Z"), 4, false).await;
        assert!(stored(&t).enabled, "the resume reset the count");
    }

    #[tokio::test]
    async fn a_manual_run_waits_for_permission_as_an_ordinary_chat_does() {
        let t = Scheduled::new();
        let schedule = t
            .fixture
            .orchestrator
            .schedule_create(t.draft(
                ScheduleTiming::Daily { time: "09:00".into() },
                ScheduleThreadPolicy::NewEach,
                ScheduleMissed::RunOnce,
            ))
            .unwrap();
        let run = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        let agent = t.agent(0).await;
        t.ask_permission(&agent, "manual").await;
        let card = eventually(|| async {
            t.fixture.store.approvals_pending(run.thread_id).unwrap().into_iter().next()
        })
        .await;
        // Attended: nobody connected still does not refuse it.
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(t.fixture.store.approvals_pending(run.thread_id).unwrap().len(), 1, "the request still waits");
        t.fixture.orchestrator.respond_approval(card.id, ApprovalDecision::AllowOnce).await.unwrap();
        t.finish_turn().await;
        let ended = eventually(|| async { t.runs(schedule.id).first().filter(|run| run.ended_at.is_some()).cloned() }).await;
        assert_eq!(ended.outcome, ScheduleRunOutcome::Started, "{ended:?}");
    }

    #[tokio::test]
    async fn a_timer_run_steered_into_a_running_turn_does_not_refuse_its_permission() {
        let t = Scheduled::new();
        let mut draft = t.draft(
            ScheduleTiming::EveryHours { hours: 1, from: Utc::now() },
            ScheduleThreadPolicy::Continue,
            ScheduleMissed::RunOnce,
        );
        draft.delivery = ScheduleDelivery::SteerOrStart;
        let schedule = t.fixture.orchestrator.schedule_create(draft).unwrap();
        // A person is attending this turn: Run now started it and it is still running.
        let first = t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        let thread_id = first.thread_id.unwrap();
        let agent = t.agent(0).await;
        for _ in 0..200 {
            if t.fixture.orchestrator.inner.sessions.lock().await.contains_key(&thread_id) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        // The timer fires and its prompt steers into that same turn instead of starting its own.
        t.fire_at(schedule.id, Utc::now()).await;
        let steered = eventually(|| async {
            t.runs(schedule.id)
                .into_iter()
                .find(|run| run.id != first.id && run.outcome == ScheduleRunOutcome::Started && !run.queued)
        })
        .await;
        assert_eq!(steered.thread_id, Some(thread_id), "{steered:?}");
        assert_eq!(t.turns_started(thread_id), 1, "the timer run joined the running turn");
        // Nobody is connected, but the turn is attended, so its permission request still waits
        // instead of being refused as an unattended block and stopping the turn.
        t.ask_permission(&agent, "steered").await;
        let card = eventually(|| async { t.fixture.store.approvals_pending(Some(thread_id)).unwrap().into_iter().next() }).await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(t.fixture.store.approvals_pending(Some(thread_id)).unwrap().len(), 1, "the request still waits");
        t.fixture.orchestrator.respond_approval(card.id, ApprovalDecision::AllowOnce).await.unwrap();
        t.finish_turn().await;
        let ended = eventually(|| async { t.runs(schedule.id).into_iter().find(|run| run.id == steered.id && run.ended_at.is_some()) }).await;
        assert_eq!(ended.outcome, ScheduleRunOutcome::Started, "{ended:?}");
        let stored = t.fixture.store.schedule_get(schedule.id).unwrap().unwrap();
        assert!(stored.enabled && stored.paused_reason.is_none(), "{stored:?}");
    }

    #[tokio::test]
    async fn a_schedule_needs_a_prompt_or_a_script() {
        let t = Scheduled::new();
        let mut draft = t.draft(ScheduleTiming::Daily { time: "09:00".into() }, ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce);
        draft.prompt = "  ".into();
        draft.pre_run_check = Some("exit 0".into());
        let error = t.fixture.orchestrator.schedule_create(draft).unwrap_err();
        assert!(format!("{error}").contains("or a script"), "{error}");
    }

    #[tokio::test]
    async fn a_late_run_without_sleep_evidence_is_plainly_late_and_a_failed_check_keeps_both_notes() {
        let t = Scheduled::new();
        let due = utc("2026-11-29T09:00:00Z");
        // No wake was held (the daemon was off, or the delay had another cause): plain lateness.
        let schedule = t.due_at(t.draft(ScheduleTiming::Daily { time: "09:00".into() }, ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce), due);
        t.fixture.orchestrator.schedules_fire_due(due + chrono::Duration::hours(3)).await.unwrap();
        let runs = t.settled(schedule.id).await;
        assert_eq!(runs.len(), 1);
        assert!(!runs[0].after_sleep);
        let note = runs[0].late_note.as_deref().unwrap();
        assert!(note.starts_with("Ran late: due 2026-11-29 09:00 UTC") && note.contains("3 hours late"), "{note}");
        let agent = eventually(|| async { t.drivers.lock().unwrap().first().cloned() }).await;
        let sent = eventually(|| async { Some(agent.transcript().await).filter(|sent| sent.contains("nightly build")) }).await;
        assert!(sent.contains("Timing note") && !sent.contains("slept"), "{sent}");

        // A late run whose pre-run check fails keeps the failure and the lateness note.
        let mut draft = t.draft(ScheduleTiming::Daily { time: "09:00".into() }, ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce);
        draft.pre_run_check = Some("echo not yet && exit 3".into());
        let checked = t.due_at(draft, due);
        t.fixture.orchestrator.schedules_fire_due(due + chrono::Duration::hours(3)).await.unwrap();
        let runs = t.settled(checked.id).await;
        assert_eq!(runs[0].outcome, ScheduleRunOutcome::Skipped);
        assert!(runs[0].reason.as_deref().unwrap().contains("code 3"), "{:?}", runs[0].reason);
        assert!(runs[0].late_note.as_deref().unwrap().contains("3 hours late"), "{:?}", runs[0].late_note);
    }

    #[tokio::test]
    async fn a_host_stopped_run_reads_differently_from_a_persons_cancel() {
        let t = Scheduled::new();
        let timing = || ScheduleTiming::EveryHours { hours: 1, from: Utc::now() };
        let cancelled = t.fixture.orchestrator.schedule_create(t.draft(timing(), ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce)).unwrap();
        t.fixture.orchestrator.schedule_run_now(cancelled.id).await.unwrap();
        let agent = eventually(|| async { t.drivers.lock().unwrap().first().cloned() }).await;
        eventually(|| async { agent.transcript().await.contains("nightly build").then_some(()) }).await;
        agent.tx.send(completed_response(StopReason::Interrupted)).await.unwrap();
        let run = eventually(|| async { t.runs(cancelled.id).into_iter().next().filter(|run| run.ended_at.is_some()) }).await;
        assert_eq!(run.reason.as_deref(), Some("The run was stopped."));

        let cut_off = t.fixture.orchestrator.schedule_create(t.draft(timing(), ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce)).unwrap();
        t.fixture.orchestrator.schedule_run_now(cut_off.id).await.unwrap();
        let agent = eventually(|| async { t.drivers.lock().unwrap().get(1).cloned() }).await;
        eventually(|| async { agent.transcript().await.contains("nightly build").then_some(()) }).await;
        t.fixture.orchestrator.begin_shutdown();
        agent.tx.send(completed_response(StopReason::Interrupted)).await.unwrap();
        let run = eventually(|| async { t.runs(cut_off.id).into_iter().next().filter(|run| run.ended_at.is_some()) }).await;
        assert_eq!(run.outcome, ScheduleRunOutcome::Failed);
        assert!(run.reason.as_deref().unwrap().contains("Koko stopped while this run was going"), "{:?}", run.reason);
        assert!(run.reason.as_deref().unwrap().contains("not rerun"), "{:?}", run.reason);
    }

    #[tokio::test]
    async fn a_claimed_script_run_cut_off_by_a_restart_is_never_rerun() {
        let t = Scheduled::new();
        let due = utc("2026-11-29T09:00:00Z");
        let mut draft = t.draft(ScheduleTiming::AfterFinish { minutes: 30 }, ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce);
        draft.prompt = String::new();
        draft.script = Some("echo side effect".into());
        let schedule = t.due_at(draft, due);
        let run = ScheduleRun {
            id: Uuid::now_v7(),
            schedule_id: schedule.id,
            due_at: Some(due),
            occurrences: 1,
            trigger: ScheduleRunTrigger::Scheduled,
            started_at: due,
            machine_id: String::new(),
            machine_name: String::new(),
            thread_id: None,
            outcome: ScheduleRunOutcome::Starting,
            queued: false,
            reason: None,
            late_note: None,
            after_sleep: false,
            ended_at: None,
            check_output: None,
            output: None,
        };
        let claim = ScheduleClaim { expected_due: Some(due), next_run_at: None, message_id: Uuid::now_v7() };
        assert!(t.fixture.store.schedule_claim(&run, &claim).unwrap());
        t.restarted().schedules_recover().await;
        let runs = t.runs(schedule.id);
        assert_eq!(runs.len(), 1, "the cut-off step is not restored for a rerun");
        assert_eq!(runs[0].outcome, ScheduleRunOutcome::Failed);
        assert!(runs[0].reason.as_deref().unwrap().contains("check or script may have started"), "{:?}", runs[0].reason);
        assert!(runs[0].reason.as_deref().unwrap().contains("not rerun"), "{:?}", runs[0].reason);
        // The finish-relative cadence counts from this end, so the schedule does not stall.
        let next = t.fixture.store.schedule_get(schedule.id).unwrap().unwrap().next_run_at.unwrap();
        assert_eq!(next.timestamp_millis(), (runs[0].ended_at.unwrap() + chrono::Duration::minutes(30)).timestamp_millis());
    }

    /// A finished run of `schedule` that ended at `ended`.
    fn ended_run(schedule: &Schedule, outcome: ScheduleRunOutcome, ended: Option<DateTime<Utc>>) -> ScheduleRun {
        ScheduleRun {
            id: Uuid::now_v7(),
            schedule_id: schedule.id,
            due_at: None,
            occurrences: 1,
            trigger: ScheduleRunTrigger::Scheduled,
            started_at: utc("2026-11-01T09:00:00Z"),
            machine_id: String::new(),
            machine_name: String::new(),
            thread_id: Some(Uuid::now_v7()),
            outcome,
            queued: false,
            reason: None,
            late_note: None,
            after_sleep: false,
            ended_at: ended,
            check_output: None,
            output: None,
        }
    }

    #[test]
    fn a_finished_one_time_schedule_is_cleanup_eligible_only_when_nothing_needs_a_person() {
        let t = Scheduled::new();
        let at = utc("2026-11-01T09:00:00Z");
        // Created for a time still ahead (a past one is refused), then read as the run it became.
        let ahead = ScheduleTiming::Once { at: Utc::now() + chrono::Duration::days(1) };
        let mut done = t.fixture.orchestrator.schedule_create(t.draft(ahead, ScheduleThreadPolicy::NewEach, ScheduleMissed::Skip)).unwrap();
        done.timing = ScheduleTiming::Once { at };
        done.next_run_at = None;
        done.updated_at = utc("2026-11-01T08:00:00Z");
        let ended = utc("2026-11-01T09:30:00Z");
        done.last_run = Some(ended_run(&done, ScheduleRunOutcome::Succeeded, Some(ended)));
        assert!(crate::orchestrator::schedules::cleanup_eligible(&done));

        // Anything that may still run or needs a person keeps it.
        let keeps = [
            ("still due", Schedule { next_run_at: Some(at), ..done.clone() }),
            ("recurring", Schedule { timing: ScheduleTiming::Daily { time: "09:00".into() }, ..done.clone() }),
            ("paused", Schedule { enabled: false, ..done.clone() }),
            ("unseen failure", Schedule { unseen_failed_runs: 1, ..done.clone() }),
            ("run still going", Schedule { last_run: Some(ended_run(&done, ScheduleRunOutcome::Started, None)), ..done.clone() }),
            ("run still starting", Schedule { last_run: Some(ended_run(&done, ScheduleRunOutcome::Starting, None)), ..done.clone() }),
        ];
        for (why, schedule) in keeps {
            assert!(!crate::orchestrator::schedules::cleanup_eligible(&schedule), "{why}");
        }
        // A run that failed or was skipped is over; one missed with no run at all is over too.
        let skipped = Schedule { last_run: Some(ended_run(&done, ScheduleRunOutcome::Skipped, None)), ..done.clone() };
        assert!(crate::orchestrator::schedules::cleanup_eligible(&skipped));
        let missed = Schedule { last_run: None, ..done.clone() };
        assert!(crate::orchestrator::schedules::cleanup_eligible(&missed));
    }

    #[tokio::test]
    async fn an_upgrade_backlog_gets_the_full_visible_grace_before_the_sweep_removes_it() {
        let t = Scheduled::new();
        let at = utc("2026-11-01T09:00:00Z");
        // Created for a time still ahead (a past one is refused), then stored as the finished one-time schedule it became.
        let once = |t: &Scheduled| {
            let ahead = ScheduleTiming::Once { at: Utc::now() + chrono::Duration::days(1) };
            let mut schedule = t.fixture.orchestrator.schedule_create(t.draft(ahead, ScheduleThreadPolicy::NewEach, ScheduleMissed::Skip)).unwrap();
            schedule.timing = ScheduleTiming::Once { at };
            schedule
        };
        let old = utc("2026-11-01T08:00:00Z");
        let mut expired = once(&t);
        expired.next_run_at = None;
        expired.updated_at = old;
        t.fixture.store.schedule_save(&expired).unwrap();
        let mut paused = once(&t);
        paused.next_run_at = None;
        paused.enabled = false;
        paused.updated_at = old;
        t.fixture.store.schedule_save(&paused).unwrap();
        let thread = t.fixture.thread(ThreadStatus::Idle);

        // However old it already is, the first sweep only anchors and publishes the date a full grace ahead.
        let first_seen = utc("2026-12-01T00:00:00Z");
        assert_eq!(t.fixture.orchestrator.schedules_clean_up(first_seen).await.unwrap(), 0);
        let listed = t.fixture.orchestrator.stamp(t.fixture.store.schedule_get(expired.id).unwrap().unwrap());
        assert_eq!(listed.cleanup_at, Some(utc("2026-12-08T00:00:00Z")));
        assert!(t.fixture.store.schedule_get(paused.id).unwrap().unwrap().cleanup_at.is_none(), "a paused one waits for the person");

        assert_eq!(t.fixture.orchestrator.schedules_clean_up(utc("2026-12-07T23:59:59Z")).await.unwrap(), 0);
        assert_eq!(t.fixture.orchestrator.schedules_clean_up(utc("2026-12-08T00:00:00Z")).await.unwrap(), 1);
        assert!(t.fixture.store.schedule_get(expired.id).unwrap().is_none());
        assert!(t.fixture.store.schedule_get(paused.id).unwrap().is_some(), "a paused one waits for the person");
        assert!(t.fixture.store.thread_get(thread.id).unwrap().is_some(), "threads are kept");
        // A second pass at the same moment has nothing left to do.
        assert_eq!(t.fixture.orchestrator.schedules_clean_up(utc("2026-12-08T00:00:00Z")).await.unwrap(), 0);
    }

    #[tokio::test]
    async fn editing_a_schedule_between_cleanup_selection_and_deletion_aborts_the_delete_and_restarts_grace() {
        let t = Scheduled::new();
        let ahead = ScheduleTiming::Once { at: Utc::now() + chrono::Duration::days(1) };
        let mut schedule = t.fixture.orchestrator.schedule_create(t.draft(ahead, ScheduleThreadPolicy::NewEach, ScheduleMissed::Skip)).unwrap();
        schedule.timing = ScheduleTiming::Once { at: utc("2026-11-01T09:00:00Z") };
        schedule.next_run_at = None;
        schedule.updated_at = utc("2026-11-01T08:00:00Z");
        t.fixture.store.schedule_save(&schedule).unwrap();
        assert_eq!(t.fixture.orchestrator.schedules_clean_up(utc("2026-11-02T00:00:00Z")).await.unwrap(), 0);
        let selected = t.fixture.store.schedule_get(schedule.id).unwrap().unwrap();
        assert_eq!(selected.cleanup_at, Some(utc("2026-11-09T00:00:00Z")));

        // The edit lands after selection: the conditional delete must not take the edited row.
        let mut edited = selected.clone();
        edited.prompt = "Changed after selection".into();
        edited.updated_at = utc("2026-11-08T00:00:00Z");
        t.fixture.store.schedule_save(&edited).unwrap();
        assert!(
            !t.fixture
                .store
                .schedule_cleanup_delete(selected.id, selected.updated_at, selected.cleanup_at.unwrap(), utc("2026-11-09T00:00:00Z"))
                .unwrap()
        );
        let kept = t.fixture.store.schedule_get(schedule.id).unwrap().unwrap();
        assert_eq!(kept.prompt, "Changed after selection");
        assert!(kept.cleanup_at.is_none(), "the edit cleared the old date");

        // The next sweep starts a fresh full grace from then, it does not reuse the old date.
        assert_eq!(t.fixture.orchestrator.schedules_clean_up(utc("2026-11-09T00:00:00Z")).await.unwrap(), 0);
        assert_eq!(t.fixture.store.schedule_get(schedule.id).unwrap().unwrap().cleanup_at, Some(utc("2026-11-16T00:00:00Z")));
    }

    #[tokio::test]
    async fn an_older_run_still_going_keeps_a_finished_schedule_unanchored() {
        let t = Scheduled::new();
        let ahead = ScheduleTiming::Once { at: Utc::now() + chrono::Duration::days(1) };
        let mut schedule = t.fixture.orchestrator.schedule_create(t.draft(ahead, ScheduleThreadPolicy::NewEach, ScheduleMissed::Skip)).unwrap();
        schedule.timing = ScheduleTiming::Once { at: utc("2026-11-01T09:00:00Z") };
        schedule.next_run_at = None;
        schedule.updated_at = utc("2026-11-01T08:00:00Z");
        t.fixture.store.schedule_save(&schedule).unwrap();

        let mut older = ended_run(&schedule, ScheduleRunOutcome::Started, None);
        older.started_at = utc("2026-11-01T09:00:00Z");
        let mut newer = ended_run(&schedule, ScheduleRunOutcome::Succeeded, Some(utc("2026-11-01T10:30:00Z")));
        newer.started_at = utc("2026-11-01T10:00:00Z");
        for run in [&older, &newer] {
            let claim = ScheduleClaim { expected_due: None, next_run_at: None, message_id: Uuid::now_v7() };
            assert!(t.fixture.store.schedule_claim(run, &claim).unwrap());
            assert!(t.fixture.store.schedule_run_update(run).unwrap());
        }
        let stored = t.fixture.store.schedule_get(schedule.id).unwrap().unwrap();
        assert_eq!(stored.last_run.as_ref().map(|run| run.id), Some(newer.id), "the latest run is finished");

        assert_eq!(t.fixture.orchestrator.schedules_clean_up(utc("2026-12-01T00:00:00Z")).await.unwrap(), 0);
        let kept = t.fixture.store.schedule_get(schedule.id).unwrap().unwrap();
        assert!(kept.cleanup_at.is_none(), "an older run still going means no cleanup date yet");
    }

    #[tokio::test]
    async fn marking_the_last_unseen_failure_seen_starts_the_full_cleanup_grace() {
        let t = Scheduled::new();
        let ahead = ScheduleTiming::Once { at: Utc::now() + chrono::Duration::days(1) };
        let mut schedule = t.fixture.orchestrator.schedule_create(t.draft(ahead, ScheduleThreadPolicy::NewEach, ScheduleMissed::Skip)).unwrap();
        schedule.timing = ScheduleTiming::Once { at: utc("2026-11-01T09:00:00Z") };
        schedule.next_run_at = None;
        schedule.updated_at = utc("2026-11-01T08:00:00Z");
        t.fixture.store.schedule_save(&schedule).unwrap();
        let failed = ended_run(&schedule, ScheduleRunOutcome::Failed, Some(utc("2026-11-01T09:30:00Z")));
        let claim = ScheduleClaim { expected_due: None, next_run_at: None, message_id: Uuid::now_v7() };
        assert!(t.fixture.store.schedule_claim(&failed, &claim).unwrap());
        assert!(t.fixture.store.schedule_run_update(&failed).unwrap());
        assert_eq!(t.fixture.store.schedule_get(schedule.id).unwrap().unwrap().unseen_failed_runs, 1);
        assert_eq!(t.fixture.orchestrator.schedules_clean_up(utc("2026-12-01T00:00:00Z")).await.unwrap(), 0);
        assert!(t.fixture.store.schedule_get(schedule.id).unwrap().unwrap().cleanup_at.is_none());

        let before = Utc::now();
        let seen = t.fixture.orchestrator.schedule_mark_seen(ScheduleRef { id: schedule.id }).unwrap();
        let cleanup_at = seen.cleanup_at.expect("marking it seen anchors the cleanup date");
        // Stored timestamps keep second precision, so allow the truncation.
        assert!(cleanup_at >= before + chrono::Duration::days(7) - chrono::Duration::seconds(1) && cleanup_at <= Utc::now() + chrono::Duration::days(7));
        assert_eq!(t.fixture.store.schedule_get(schedule.id).unwrap().unwrap().cleanup_at, Some(cleanup_at));
    }

    /// `koko_schedule_propose` (#106) by the agent of `thread`.
    fn propose(t: &Scheduled, thread: &Thread, args: serde_json::Value) -> anyhow::Result<serde_json::Value> {
        t.fixture.orchestrator.execute_schedule_propose(thread, args)
    }

    #[tokio::test]
    async fn an_agent_only_proposes_and_nothing_runs_it_until_a_person_approves() {
        let t = Scheduled::new();
        let thread = t.fixture.thread(ThreadStatus::Idle);
        let daily = json!({"kind": "daily", "time": "09:00"});
        let proposed = propose(&t, &thread, json!({"prompt": "Triage new issues", "timing": daily, "time_zone": "UTC"})).unwrap();
        assert_eq!(proposed["status"], "waiting_for_approval");
        let id: ScheduleId = serde_json::from_value(proposed["schedule_id"].clone()).unwrap();
        let schedule = t.fixture.store.schedule_get(id).unwrap().unwrap();
        let proposal = schedule.proposal.clone().unwrap();
        assert_eq!((proposal.thread_id, proposal.revision, proposal.approved()), (thread.id, 1, false));
        assert_eq!((schedule.enabled, schedule.project_id, schedule.permission_mode), (false, thread.project_id, Some(PermissionMode::Supervised)));

        // Nothing makes it run: not a row that says it is due, not Run now, not resuming it, not an edit that turns it on.
        let due = utc("2026-12-01T09:00:00Z");
        let mut forced = schedule.clone();
        forced.enabled = true;
        forced.next_run_at = Some(due);
        t.fixture.store.schedule_save(&forced).unwrap();
        t.fixture.orchestrator.schedules_fire_due(due + chrono::Duration::seconds(2)).await.unwrap();
        assert!(t.runs(id).is_empty());
        t.fixture.store.schedule_save(&schedule).unwrap();
        assert!(refusal(t.fixture.orchestrator.schedule_run_now(id).await.unwrap_err()).contains("approve"));
        let resume = SchedulesSetEnabledParams { id, enabled: true };
        assert!(refusal(t.fixture.orchestrator.schedule_set_enabled(resume).await.unwrap_err()).contains("approve"));

        // One proposal waits per thread; the agent revises it by id, and the same schedule gets a new revision.
        let again = propose(&t, &thread, json!({"prompt": "Something else", "timing": daily})).unwrap_err().to_string();
        assert!(again.contains("schedule_id"), "{again}");
        let revised = propose(&t, &thread, json!({"prompt": "Triage and label new issues", "timing": daily, "time_zone": "UTC", "schedule_id": id})).unwrap();
        assert_eq!((revised["schedule_id"].clone(), revised["revision"].clone()), (json!(id), json!(2)));
        let other = t.fixture.thread(ThreadStatus::Idle);
        let foreign = propose(&t, &other, json!({"prompt": "x", "timing": daily, "schedule_id": id})).unwrap_err().to_string();
        assert!(foreign.contains("wasn't proposed in this thread"), "{foreign}");

        // An approval names the content the person reviewed: the first revision is no longer it.
        let stale = SchedulesApproveParams { id, content_hash: proposal.content_hash.clone() };
        assert!(refusal(t.fixture.orchestrator.schedule_approve(stale).unwrap_err()).contains("Review it again"));
        let current = t.fixture.store.schedule_get(id).unwrap().unwrap();
        let hash = current.proposal.as_ref().unwrap().content_hash.clone();
        let approved = t.fixture.orchestrator.schedule_approve(SchedulesApproveParams { id, content_hash: hash }).unwrap();
        assert!(approved.enabled && approved.next_run_at.is_some() && approved.proposal.as_ref().unwrap().approved());
        assert!(propose(&t, &thread, json!({"prompt": "y", "timing": daily, "schedule_id": id})).unwrap_err().to_string().contains("already approved"));

        // A person's own edit of an approved schedule stays approved; the run goes.
        let edit = SchedulesUpdateParams { id, draft: ScheduleDraft { prompt: "Triage, label and assign".into(), ..approved.draft() } };
        let edited = t.fixture.orchestrator.schedule_update(edit).unwrap();
        let after = edited.proposal.unwrap();
        assert!(after.approved() && after.revision == 3, "{after:?}");
        let run = t.fixture.orchestrator.schedule_run_now(id).await.unwrap();
        assert_eq!(run.outcome, ScheduleRunOutcome::Started, "{run:?}");
    }

    #[tokio::test]
    async fn an_agent_can_propose_steer_or_start_for_runs_that_share_one_thread() {
        let t = Scheduled::new();
        let thread = t.fixture.thread(ThreadStatus::Idle);
        let hourly = json!({"kind": "every_hours", "hours": 1, "from": "2026-12-01T09:00:00Z"});
        // Queue stays the default.
        let plain = propose(&t, &thread, json!({"prompt": "Watch the deploy", "timing": hourly, "thread_policy": "continue"})).unwrap();
        let id: ScheduleId = serde_json::from_value(plain["schedule_id"].clone()).unwrap();
        let queued = t.fixture.store.schedule_get(id).unwrap().unwrap();
        assert_eq!(queued.delivery, ScheduleDelivery::Queue);

        // Steering only means something in the one thread the runs share.
        for policy in ["new_each", "fresh_session"] {
            let refused = propose(&t, &thread, json!({"prompt": "Watch the deploy", "timing": hourly, "thread_policy": policy, "delivery": "steer_or_start", "schedule_id": id}))
                .unwrap_err()
                .to_string();
            assert!(refused.contains("thread_policy continue"), "{policy}: {refused}");
        }
        let unchanged = t.fixture.store.schedule_get(id).unwrap().unwrap();
        assert_eq!(unchanged.proposal.as_ref().unwrap().revision, 1, "a refused revision changes nothing");

        // A revision asking to steer is a new revision the person approves again: the choice is part of what they review.
        let steer = propose(&t, &thread, json!({"prompt": "Watch the deploy", "timing": hourly, "thread_policy": "continue", "delivery": "steer_or_start", "schedule_id": id})).unwrap();
        assert_eq!(steer["revision"], json!(2));
        let revised = t.fixture.store.schedule_get(id).unwrap().unwrap();
        assert_eq!(revised.delivery, ScheduleDelivery::SteerOrStart);
        assert_ne!(revised.proposal.as_ref().unwrap().content_hash, queued.proposal.as_ref().unwrap().content_hash);
    }

    #[tokio::test]
    async fn deleting_a_proposal_declines_it_and_the_thread_proposes_no_more_unless_asked() {
        let t = Scheduled::new();
        let thread = t.fixture.thread(ThreadStatus::Idle);
        let weekly = json!({"kind": "weekly", "days": [1], "time": "08:00"});
        let proposed = propose(&t, &thread, json!({"prompt": "Weekly summary", "timing": weekly})).unwrap();
        let id: ScheduleId = serde_json::from_value(proposed["schedule_id"].clone()).unwrap();
        t.fixture.orchestrator.schedule_delete(SchedulesDeleteParams { id, sessions: ScheduleSessionsOnDelete::Keep }).await.unwrap();
        let refused = propose(&t, &thread, json!({"prompt": "Weekly summary", "timing": weekly})).unwrap_err().to_string();
        assert!(refused.contains("declined"), "{refused}");
        // Another thread may still offer one, and this one may when the user asks.
        propose(&t, &t.fixture.thread(ThreadStatus::Idle), json!({"prompt": "Weekly summary", "timing": weekly})).unwrap();
        propose(&t, &thread, json!({"prompt": "Weekly summary", "timing": weekly, "user_requested": true})).unwrap();
        // The tool takes no script or project of its own.
        let script = propose(&t, &thread, json!({"prompt": "x", "timing": weekly, "script": "rm -rf ~"})).unwrap_err().to_string();
        assert!(script.contains("unknown field"), "{script}");
    }

    #[tokio::test]
    async fn opening_a_schedule_clears_its_unseen_failures() {
        let t = Scheduled::new();
        let draft = t.draft(ScheduleTiming::Daily { time: "09:00".into() }, ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce);
        let schedule = t.fixture.orchestrator.schedule_create(ScheduleDraft { prompt: String::new(), script: Some("exit 3".into()), ..draft }).unwrap();
        t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        t.fixture.orchestrator.schedule_run_now(schedule.id).await.unwrap();
        assert_eq!(t.fixture.store.schedule_get(schedule.id).unwrap().unwrap().unseen_failed_runs, 2);
        let seen = t.fixture.orchestrator.schedule_mark_seen(ScheduleRef { id: schedule.id }).unwrap();
        assert_eq!(seen.unseen_failed_runs, 0);
        assert!(t.fixture.orchestrator.schedule_mark_seen(ScheduleRef { id: Uuid::now_v7() }).is_err());
    }

    #[tokio::test]
    async fn listing_schedules_is_scoped_brief_and_writes_nothing() {
        let t = Scheduled::new();
        let thread = t.fixture.thread(ThreadStatus::Idle);
        let daily = ScheduleTiming::Daily { time: "09:00".into() };
        let long_prompt = format!("Check the build {} tail-marker", "and report every failure in detail ".repeat(12));
        let mine = t
            .fixture
            .orchestrator
            .schedule_create(ScheduleDraft {
                name: "Morning check".into(),
                prompt: long_prompt.clone(),
                model: Some("model-x".into()),
                ..t.draft(daily.clone(), ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce)
            })
            .unwrap();
        t.fixture.orchestrator.schedule_run_now(mine.id).await.unwrap();
        // Another project's schedule stays out of this thread's list.
        let mut other_project = t.fixture.project.clone();
        other_project.id = Uuid::now_v7();
        other_project.name = "Elsewhere".into();
        other_project.path = t.fixture.root.join("elsewhere").to_string_lossy().into_owned();
        t.fixture.store.project_insert(&other_project).unwrap();
        let foreign = t
            .fixture
            .orchestrator
            .schedule_create(ScheduleDraft {
                name: "Foreign check".into(),
                project_id: other_project.id,
                ..t.draft(daily, ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce)
            })
            .unwrap();
        // This thread's own proposal waits, marked as its own.
        let proposed = propose(&t, &thread, json!({"prompt": "Triage new issues", "timing": {"kind": "weekly", "days": [1, 3], "time": "08:00"}, "time_zone": "UTC"})).unwrap();
        let waiting_id: ScheduleId = serde_json::from_value(proposed["schedule_id"].clone()).unwrap();

        let before = serde_json::to_value(t.fixture.store.schedules_list(None).unwrap()).unwrap();
        let listed = t.fixture.orchestrator.execute_schedule_list(&thread, json!({})).await.unwrap();
        let after = serde_json::to_value(t.fixture.store.schedules_list(None).unwrap()).unwrap();
        assert_eq!(before, after, "listing writes nothing");
        assert_eq!(listed["scope"], "this_project");
        assert_eq!(listed["complete"], true);
        let rows = listed["schedules"].as_array().unwrap();
        assert_eq!(rows.len(), 2, "{listed}");
        assert!(rows.iter().all(|row| row["schedule_id"] != json!(foreign.id)), "another project is out: {listed}");
        let row = rows.iter().find(|row| row["schedule_id"] == json!(mine.id)).unwrap();
        assert_eq!(row["state"], "on");
        assert_eq!(row["timing"], "every day at 09:00");
        assert_eq!(row["time_zone"], "UTC");
        assert!(row["next_run_at"].is_string(), "{row}");
        assert_eq!(row["kept_on"]["this_computer"], true);
        assert_eq!(row["model"], "model-x");
        assert_eq!(row["permission_mode"], "supervised");
        let brief = row["prompt_brief"].as_str().unwrap();
        assert!(brief.len() < long_prompt.len() && !brief.contains("tail-marker"), "prompt in brief: {brief}");
        assert_eq!(row["recent_runs"].as_array().unwrap().len(), 1);
        assert_eq!(row["recent_runs"][0]["outcome"], "started");
        let waiting = rows.iter().find(|row| row["schedule_id"] == json!(waiting_id)).unwrap();
        assert_eq!(waiting["state"], "waiting_for_approval");
        assert_eq!(waiting["waiting_from_this_thread"], true);
        assert_eq!(waiting["timing"], "every Monday and Wednesday at 08:00");

        // A thread with no project of its own sees every project.
        let mut free = thread.clone();
        free.project_id = FREE_CHAT_PROJECT_ID;
        let all = t.fixture.orchestrator.execute_schedule_list(&free, json!({})).await.unwrap();
        assert_eq!(all["scope"], "all_projects");
        assert_eq!(all["schedules"].as_array().unwrap().len(), 3, "{all}");

        // Where proposing is withheld, listing is too.
        let mut inbound = thread.clone();
        inbound.inbound = Some(Box::new(InboundInfo { machine_id: "b".into(), thread_id: Uuid::now_v7(), title: "Elsewhere".into() }));
        let refused = t.fixture.orchestrator.execute_schedule_list(&inbound, json!({})).await.unwrap_err().to_string();
        assert!(refused.contains("another machine"), "{refused}");
        // No arguments of its own: no project can be named past the scope.
        let named = t.fixture.orchestrator.execute_schedule_list(&thread, json!({"project_id": other_project.id})).await.unwrap_err().to_string();
        assert!(named.contains("unknown field"), "{named}");
    }

    /// Two other members: `b` answers `peer.schedules.list`, `c` is offline.
    struct ListMembers {
        row: std::sync::Mutex<Option<serde_json::Value>>,
        asked: std::sync::Mutex<Vec<serde_json::Value>>,
    }

    #[async_trait::async_trait]
    impl RemoteHub for ListMembers {
        fn self_id(&self) -> String {
            "a".into()
        }
        fn self_name(&self) -> String {
            "Mac".into()
        }
        fn resolve(&self, query: &str) -> Result<RemoteTarget, String> {
            self.target(query).ok_or_else(|| "none".into())
        }
        fn target(&self, id: &str) -> Option<RemoteTarget> {
            ["b", "c"].contains(&id).then(|| RemoteTarget {
                id: id.into(),
                name: format!("Box {}", id.to_uppercase()),
                online: id == "b",
                paused: false,
                // `c` runs a newer Koko than `b`.
                features: Some([features::SCHEDULES_LIST_V1, features::MUSE_V1][..if id == "c" { 2 } else { 1 }].iter().map(|f| f.to_string()).collect()),
                time_zone: Some("Europe/Berlin".into()),
            })
        }
        fn targets(&self) -> Vec<RemoteTarget> {
            ["c", "b"].iter().filter_map(|id| self.target(id)).collect()
        }
        async fn call(&self, target: &str, method: &str, params: serde_json::Value) -> Result<serde_json::Value, CallFailure> {
            assert_eq!(method, methods::PeerSchedulesList::NAME);
            assert_eq!(target, "b", "the offline keeper is named, not asked");
            self.asked.lock().unwrap().push(params);
            Ok(self.row.lock().unwrap().clone().unwrap())
        }
        fn changes(&self) -> tokio::sync::broadcast::Receiver<()> {
            tokio::sync::broadcast::channel(1).1
        }
        fn kick(&self) {}
        async fn kicked(&self) {}
        fn shutdown(&self) -> CancellationToken {
            CancellationToken::new()
        }
    }

    #[tokio::test]
    async fn an_older_member_is_not_sent_a_schedule_of_a_kind_it_cannot_read() {
        let t = Scheduled::with_hub(Some(Arc::new(ListMembers { row: Default::default(), asked: Default::default() })));
        let daily = || t.draft(ScheduleTiming::Daily { time: "07:30".into() }, ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce);
        t.fixture.orchestrator.schedule_create(ScheduleDraft { name: "Codex".into(), ..daily() }).unwrap();
        let mut muse = t.fixture.orchestrator.schedule_create(ScheduleDraft { name: "Muse".into(), ..daily() }).unwrap();
        muse.provider = ProviderInstance::default_for(ProviderKind::Muse);
        t.fixture.store.schedule_save(&muse).unwrap();
        for (member, sent) in [("b", 1), ("c", 2)] {
            let ask = json!({ "all_projects": true });
            let answer = t.fixture.orchestrator.peer_dispatch(member, methods::PeerSchedulesList::NAME, ask).await.unwrap();
            assert_eq!(answer["schedules"].as_array().unwrap().len(), sent, "{member}: {answer}");
        }
    }

    #[tokio::test]
    async fn listing_names_the_keeper_and_the_one_it_cannot_read() {
        let hub = Arc::new(ListMembers { row: Default::default(), asked: Default::default() });
        let t = Scheduled::with_hub(Some(hub.clone()));
        let mut project = t.fixture.project.clone();
        project.repo = Some(RepoIdentity { root_commit: Some("abc".into()), ..Default::default() });
        t.fixture.store.project_update(&project).unwrap();
        let identity = ProjectRepoIdentity { repo: project.repo.clone(), ..Default::default() };
        t.fixture.store.project_set_repo_identity(project.id, Some(&identity)).unwrap();
        let kept_elsewhere = t
            .fixture
            .orchestrator
            .schedule_create(ScheduleDraft {
                name: "Kept on Box B".into(),
                ..t.draft(ScheduleTiming::Daily { time: "07:30".into() }, ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce)
            })
            .unwrap();
        // Box B keeps it: this machine's copy goes, its answer carries the row.
        t.fixture.store.schedule_delete(kept_elsewhere.id).unwrap();
        let result = PeerSchedulesListResult {
            schedules: vec![PeerScheduleRow { schedule: kept_elsewhere.clone(), runs: Vec::new(), project_name: project.name.clone() }],
            truncated: false,
        };
        *hub.row.lock().unwrap() = Some(serde_json::to_value(result).unwrap());

        let thread = t.fixture.thread(ThreadStatus::Idle);
        let listed = t.fixture.orchestrator.execute_schedule_list(&thread, json!({})).await.unwrap();
        let rows = listed["schedules"].as_array().unwrap();
        assert_eq!(rows.len(), 1, "{listed}");
        assert_eq!(rows[0]["name"], "Kept on Box B");
        assert_eq!(rows[0]["kept_on"]["machine_name"], "Box B");
        assert_eq!(rows[0]["kept_on"]["this_computer"], false);
        assert_eq!(listed["complete"], false, "an unread keeper means the list is not complete");
        let unavailable = listed["unavailable"].as_array().unwrap();
        assert_eq!(unavailable.len(), 1, "{listed}");
        assert_eq!(unavailable[0]["machine_name"], "Box C");
        assert!(unavailable[0]["reason"].as_str().unwrap().contains("offline"), "{listed}");
        // The ask names this project by repository, never another one.
        let asked = hub.asked.lock().unwrap();
        assert_eq!(asked.len(), 1);
        assert_eq!(asked[0]["repo"]["root_commit"], "abc");
        assert_eq!(asked[0]["all_projects"], serde_json::Value::Null);
    }

    #[tokio::test]
    async fn an_agent_pauses_and_deletes_only_no_wider_than_its_thread() {
        let t = Scheduled::new();
        let thread = t.fixture.thread(ThreadStatus::Idle);
        let daily = ScheduleTiming::Daily { time: "09:00".into() };
        let mine = t
            .fixture
            .orchestrator
            .schedule_create(ScheduleDraft { name: "Morning check".into(), ..t.draft(daily.clone(), ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce) })
            .unwrap();
        assert!(mine.enabled && mine.next_run_at.is_some());
        // A run first, so delete has history to remove and a thread to keep.
        let run = t.fixture.orchestrator.schedule_run_now(mine.id).await.unwrap();
        let run_thread = run.thread_id.unwrap();

        let paused = t.fixture.orchestrator.execute_schedule_pause(&thread, json!({ "schedule_id": mine.id })).await.unwrap();
        assert_eq!(paused["status"], "paused", "{paused}");
        assert_eq!(paused["state"], "off");
        assert_eq!(paused["next_run_at"], serde_json::Value::Null);
        assert!(paused["message"].as_str().unwrap().contains("next timer run will not happen"), "{paused}");
        let stored = t.fixture.store.schedule_get(mine.id).unwrap().unwrap();
        assert!(!stored.enabled && stored.next_run_at.is_none(), "paused everywhere, no approval step");

        // Pausing again says it was already paused and changes nothing else.
        let again = t.fixture.orchestrator.execute_schedule_pause(&thread, json!({ "schedule_id": mine.id })).await.unwrap();
        assert!(again["message"].as_str().unwrap().contains("already paused"), "{again}");

        // No edit, resume or run-now field rides along: unknown fields are refused.
        for args in [
            json!({ "schedule_id": mine.id, "enabled": true }),
            json!({ "schedule_id": mine.id, "prompt": "changed" }),
            json!({ "schedule_id": mine.id, "permission_mode": "full-access" }),
        ] {
            let refused = t.fixture.orchestrator.execute_schedule_pause(&thread, args).await.unwrap_err().to_string();
            assert!(refused.contains("unknown field"), "{refused}");
        }
        assert_eq!(t.fixture.store.schedule_get(mine.id).unwrap().unwrap().prompt, stored.prompt);

        // A wider schedule is refused for both tools and left exactly as it was.
        let wider = t
            .fixture
            .orchestrator
            .schedule_create(ScheduleDraft {
                name: "Full access check".into(),
                permission_mode: Some(PermissionMode::FullAccess),
                ..t.draft(daily.clone(), ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce)
            })
            .unwrap();
        let before = serde_json::to_value(t.fixture.store.schedule_get(wider.id).unwrap().unwrap()).unwrap();
        for refused in [
            t.fixture.orchestrator.execute_schedule_pause(&thread, json!({ "schedule_id": wider.id })).await.unwrap_err().to_string(),
            t.fixture.orchestrator.execute_schedule_delete(&thread, json!({ "schedule_id": wider.id })).await.unwrap_err().to_string(),
        ] {
            assert!(refused.contains("wider than this thread"), "{refused}");
            assert!(refused.contains("left as it is"), "{refused}");
        }
        assert_eq!(serde_json::to_value(t.fixture.store.schedule_get(wider.id).unwrap().unwrap()).unwrap(), before, "a refused change changes nothing");

        // A thread in Full access may pause it.
        let mut full = thread.clone();
        full.permission_mode = PermissionMode::FullAccess;
        t.fixture.orchestrator.execute_schedule_pause(&full, json!({ "schedule_id": wider.id })).await.unwrap();
        assert!(!t.fixture.store.schedule_get(wider.id).unwrap().unwrap().enabled);

        // Another project's schedule is out of scope for this thread.
        let mut other_project = t.fixture.project.clone();
        other_project.id = Uuid::now_v7();
        other_project.name = "Elsewhere".into();
        other_project.path = t.fixture.root.join("elsewhere").to_string_lossy().into_owned();
        t.fixture.store.project_insert(&other_project).unwrap();
        let foreign = t
            .fixture
            .orchestrator
            .schedule_create(ScheduleDraft { name: "Foreign check".into(), project_id: other_project.id, ..t.draft(daily, ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce) })
            .unwrap();
        let refused = t.fixture.orchestrator.execute_schedule_delete(&thread, json!({ "schedule_id": foreign.id })).await.unwrap_err().to_string();
        assert!(refused.contains("No schedule"), "{refused}");
        assert!(t.fixture.store.schedule_get(foreign.id).unwrap().is_some());

        // Delete removes the schedule and its history; the run's thread stays.
        let deleted = t.fixture.orchestrator.execute_schedule_delete(&thread, json!({ "schedule_id": mine.id })).await.unwrap();
        assert_eq!(deleted["status"], "deleted", "{deleted}");
        assert!(deleted["message"].as_str().unwrap().contains("Threads its past runs started stay"), "{deleted}");
        assert!(t.fixture.store.schedule_get(mine.id).unwrap().is_none());
        assert!(t.runs(mine.id).is_empty(), "run history is gone");
        assert!(t.fixture.store.thread_get(run_thread).unwrap().is_some(), "the past run's thread stays");

        // A thread another machine started may not pause or delete here.
        let mut inbound = thread.clone();
        inbound.inbound = Some(Box::new(InboundInfo { machine_id: "b".into(), thread_id: Uuid::now_v7(), title: "Elsewhere".into() }));
        let refused = t.fixture.orchestrator.execute_schedule_pause(&inbound, json!({ "schedule_id": wider.id })).await.unwrap_err().to_string();
        assert!(refused.contains("another machine"), "{refused}");
    }

    /// Three other members: `b` can pause and delete, `c` is offline, `d` is too old.
    struct ActMembers {
        asked: std::sync::Mutex<Vec<(String, serde_json::Value)>>,
    }

    #[async_trait::async_trait]
    impl RemoteHub for ActMembers {
        fn self_id(&self) -> String {
            "a".into()
        }
        fn self_name(&self) -> String {
            "Mac".into()
        }
        fn resolve(&self, query: &str) -> Result<RemoteTarget, String> {
            self.target(query).ok_or_else(|| "none".into())
        }
        fn target(&self, id: &str) -> Option<RemoteTarget> {
            ["b", "c", "d"].contains(&id).then(|| RemoteTarget {
                id: id.into(),
                name: format!("Box {}", id.to_uppercase()),
                online: id != "c",
                paused: false,
                features: Some(
                    if id == "d" { vec![features::SCHEDULES_LIST_V1] } else { vec![features::SCHEDULES_PAUSE_DELETE_V1] }
                        .iter()
                        .map(|f| f.to_string())
                        .collect(),
                ),
                time_zone: None,
            })
        }
        fn targets(&self) -> Vec<RemoteTarget> {
            ["b", "c", "d"].iter().filter_map(|id| self.target(id)).collect()
        }
        async fn call(&self, target: &str, method: &str, params: serde_json::Value) -> Result<serde_json::Value, CallFailure> {
            assert_eq!(method, methods::PeerSchedulesAct::NAME);
            assert_eq!(target, "b", "only the reachable keeper is asked");
            self.asked.lock().unwrap().push((target.into(), params.clone()));
            Ok(json!({ "name": "Kept on Box B", "was_enabled": true }))
        }
        fn changes(&self) -> tokio::sync::broadcast::Receiver<()> {
            tokio::sync::broadcast::channel(1).1
        }
        fn kick(&self) {}
        async fn kicked(&self) {}
        fn shutdown(&self) -> CancellationToken {
            CancellationToken::new()
        }
    }

    #[tokio::test]
    async fn pausing_on_another_computer_asks_its_keeper_and_names_one_it_cannot_reach() {
        let hub = Arc::new(ActMembers { asked: Default::default() });
        let t = Scheduled::with_hub(Some(hub.clone()));
        let mut project = t.fixture.project.clone();
        project.repo = Some(RepoIdentity { root_commit: Some("abc".into()), ..Default::default() });
        t.fixture.store.project_update(&project).unwrap();
        let identity = ProjectRepoIdentity { repo: project.repo.clone(), ..Default::default() };
        t.fixture.store.project_set_repo_identity(project.id, Some(&identity)).unwrap();
        let thread = t.fixture.thread(ThreadStatus::Idle);
        let id = Uuid::now_v7();

        let paused = t
            .fixture
            .orchestrator
            .execute_schedule_pause(&thread, json!({ "schedule_id": id, "machine_id": "b" }))
            .await
            .unwrap();
        assert_eq!(paused["status"], "paused", "{paused}");
        assert_eq!(paused["kept_on"]["machine_name"], "Box B");
        assert_eq!(paused["kept_on"]["this_computer"], false);
        {
            let asked = hub.asked.lock().unwrap();
            assert_eq!(asked.len(), 1);
            assert_eq!(asked[0].1["action"], "pause");
            assert_eq!(asked[0].1["caller_permission_mode"], "supervised");
            assert_eq!(asked[0].1["repo"]["root_commit"], "abc", "the project is named as the list names it");
        }

        // An offline keeper and a too-old keeper are named, and neither is asked.
        let offline = t
            .fixture
            .orchestrator
            .execute_schedule_delete(&thread, json!({ "schedule_id": id, "machine_id": "c" }))
            .await
            .unwrap_err()
            .to_string();
        assert!(offline.contains("Box C") && offline.contains("offline") && offline.contains("Nothing changed"), "{offline}");
        let old = t
            .fixture
            .orchestrator
            .execute_schedule_pause(&thread, json!({ "schedule_id": id, "machine_id": "d" }))
            .await
            .unwrap_err()
            .to_string();
        assert!(old.contains("Box D") && old.contains("newer Koko"), "{old}");
        assert_eq!(hub.asked.lock().unwrap().len(), 1, "neither keeper was asked");
    }

    #[tokio::test]
    async fn the_keeper_checks_the_rank_guard_itself() {
        let t = Scheduled::new();
        let daily = ScheduleTiming::Daily { time: "09:00".into() };
        let wider = t
            .fixture
            .orchestrator
            .schedule_create(ScheduleDraft {
                name: "Full access check".into(),
                permission_mode: Some(PermissionMode::FullAccess),
                ..t.draft(daily, ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce)
            })
            .unwrap();
        let ask = |mode: &str| json!({ "all_projects": true, "schedule_id": wider.id, "action": "delete", "caller_permission_mode": mode });
        let refused = t.fixture.orchestrator.peer_dispatch("b", methods::PeerSchedulesAct::NAME, ask("supervised")).await.unwrap_err();
        assert!(refused.message.contains("wider than this thread"), "{}", refused.message);
        assert!(t.fixture.store.schedule_get(wider.id).unwrap().unwrap().enabled, "the keeper changed nothing");
        let deleted = t.fixture.orchestrator.peer_dispatch("b", methods::PeerSchedulesAct::NAME, ask("full-access")).await.unwrap();
        assert_eq!(deleted["name"], "Full access check");
        assert!(t.fixture.store.schedule_get(wider.id).unwrap().is_none());
    }
}
