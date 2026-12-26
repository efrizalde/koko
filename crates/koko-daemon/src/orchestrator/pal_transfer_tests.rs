// Moving a Pal to another computer (`pal_transfer.rs`, #248). Included into `orchestrator::tests` beside the remote
// delegation scenarios, whose scripted drivers and daemon stack (`on_daemon_stack`) it shares. The machines are real
// daemon states on the in-process harness; they skip without the `127.x.0.n` loopback aliases.

mod pal_transfer_tests {
    use super::*;
    use crate::network::harness::{Cluster, Node, NodeSpec, WAIT, eventually as wait_until};

    /// Two members; `older` makes b a Koko from before Pals could move.
    async fn pair(older: bool) -> Option<(Cluster, Node, Node)> {
        let cluster = Cluster::new(&[NodeSpec::owner("a"), NodeSpec::owner("b")])?;
        let a = cluster.start_with("a", true, scripted_drivers(&Arc::new(std::sync::Mutex::new(Vec::new())))).await;
        let b = cluster.start_with("b", true, scripted_drivers(&Arc::new(std::sync::Mutex::new(Vec::new())))).await;
        if older {
            b.state.network.withhold_feature(features::PALS_TRANSFER_V1);
        }
        cluster.form(&a, &[&b], JoinVia::Auto).await;
        wait_until("a and b linked", WAIT, || crate::network::harness::linked(&a, &b)).await;
        let b_id = b.id();
        let hub = a.state.orchestrator.remote_hub().cloned();
        wait_until("a heard b's features", WAIT, || {
            hub.as_ref().and_then(|hub| hub.target(&b_id)).is_some_and(|target| target.features.is_some())
        })
        .await;
        Some((cluster, a, b))
    }

    fn make_pal(node: &Node, name: &str) -> Pal {
        let mut capabilities = PalCapabilities::default();
        capabilities.model.provider = Some(ProviderInstance::default_for(ProviderKind::Codex));
        node.state
            .orchestrator
            .pals()
            .create(PalsCreateParams {
                name: name.into(),
                description: "Helps with research".into(),
                soul: format!("# Identity\nYou are {name}, calm and exact."),
                user_context: "The user is called Ef.".into(),
                capabilities: Some(capabilities),
                ..Default::default()
            })
            .unwrap()
    }

    fn say(node: &Node, thread_id: ThreadId, user: &str, reply: &str) {
        let turn = TurnId::now_v7();
        let store = &node.state.store;
        let start = EventPayload::TurnStarted {
            message_id: MessageId::now_v7(),
            message: UserMessage::text(user),
            interaction_mode: Default::default(),
        };
        store.event_append(thread_id, Some(turn), start).unwrap();
        let done = EventPayload::AssistantMessageCompleted {
            message_id: MessageId::now_v7(),
            origin: EventOrigin::Root,
            text: reply.into(),
            thinking: None,
        };
        store.event_append(thread_id, Some(turn), done).unwrap();
    }

    fn routine(node: &Node, thread: &Thread, name: &str, enabled: bool) -> Schedule {
        let draft = ScheduleDraft {
            name: name.into(),
            prompt: format!("Do {name}"),
            pre_run_check: None,
            script: None,
            project_id: thread.project_id,
            provider: thread.provider.clone(),
            model: None,
            effort: None,
            permission_mode: Some(PermissionMode::Supervised),
            machine: ScheduleMachine::Home,
            timing: ScheduleTiming::Daily { time: "09:00".into() },
            time_zone: "Asia/Jakarta".into(),
            thread_policy: ScheduleThreadPolicy::Continue,
            delivery: ScheduleDelivery::Queue,
            missed: ScheduleMissed::default(),
            enabled,
        };
        let orchestrator = &node.state.orchestrator;
        let made = orchestrator.schedule_create(draft).unwrap();
        orchestrator
            .schedule_keep_thread(SchedulesKeepThreadParams { id: made.id, thread_id: Some(thread.id), machine_id: String::new() })
            .unwrap()
    }

    #[test]
    fn a_pal_moves_with_its_memory_skills_routines_and_a_carry_over() {
        on_daemon_stack(run_a_pal_moves_with_its_memory_skills_routines_and_a_carry_over);
    }

    async fn run_a_pal_moves_with_its_memory_skills_routines_and_a_carry_over() {
        let Some((_cluster, a, b)) = pair(false).await else { return };
        let pal = make_pal(&a, "Mira");
        let pals_a = a.state.orchestrator.pals();
        let scope = MemoryScope::Pal { pal_id: pal.id };
        pals_a.memory().import_entry(scope, "feedback_short_answers.md", "---\ntitle: Short answers\n---\nKeep answers short.").unwrap();
        let home = pals_a.home(pal.id);
        std::fs::create_dir_all(home.join("skills/digest")).unwrap();
        std::fs::write(home.join("skills/digest/SKILL.md"), "---\nname: Digest\n---\nSum up a page.").unwrap();
        use koko_protocol::{HeartbeatAction, PalsHeartbeatParams};
        pals_a
            .heartbeat_action(PalsHeartbeatParams {
                pal_id: pal.id,
                revision: 0,
                action: HeartbeatAction::Configure { enabled: true, interval_minutes: 60, quiet_start: 0, quiet_end: 8 },
            })
            .unwrap();
        pals_a
            .heartbeat_action(PalsHeartbeatParams {
                pal_id: pal.id,
                revision: 1,
                action: HeartbeatAction::Remember { text: "Plan Saturday".into() },
            })
            .unwrap();
        std::fs::write(home.join("HEARTBEAT.md"), "Suggest weekend walks.").unwrap();
        let opened = a.state.orchestrator.pal_open(pal.id).await.unwrap();
        say(&a, opened.thread_id, "What did we plan for Friday?", "A walk at the lake.");
        say(&a, opened.thread_id, "And Saturday?", "Groceries in the morning.");
        let thread = a.state.store.thread_get(opened.thread_id).unwrap().unwrap();
        routine(&a, &thread, "Morning note", true);
        routine(&a, &thread, "Weekly review", false);
        let pal = pals_a.get(pal.id).unwrap();

        let moved = a
            .state
            .orchestrator
            .pal_move(PalsMoveParams { pal_id: pal.id, machine_id: b.id(), expected_version: pal.version })
            .await
            .unwrap();
        assert_eq!(moved.machine_id, b.id());
        assert_eq!(moved.carried_messages, 4);
        assert_eq!(moved.gaps.len(), 1, "{:?}", moved.gaps);
        assert_eq!(moved.gaps[0].item, "Heartbeat");

        // Gone from a, its conversation kept there as an ordinary chat, its routines removed.
        assert!(pals_a.get(pal.id).is_err());
        assert_eq!(moved.kept_thread_id, Some(opened.thread_id));
        assert!(a.state.store.thread_get(opened.thread_id).unwrap().is_some());
        assert!(pals_a.link_of(opened.thread_id).is_none());
        assert!(a.state.store.schedules_list(None).unwrap().iter().all(|schedule| schedule.thread_id != Some(opened.thread_id)));

        // On b: the same Pal, its memory, skills, what it knows about the user and its routines with their switches.
        let pals_b = b.state.orchestrator.pals();
        let arrived = pals_b.get(moved.pal_id).unwrap();
        assert_eq!(arrived.profile.name, "Mira");
        let heartbeat = arrived.heartbeat.as_ref().unwrap();
        assert!(!heartbeat.enabled);
        assert_eq!(heartbeat.intentions[0].text, "Plan Saturday");
        assert_eq!(pals_b.heartbeat_guide(arrived.id).unwrap().as_deref(), Some("Suggest weekend walks."));
        assert_eq!(arrived.profile.soul, pal.profile.soul);
        assert_eq!(arrived.profile.user_context, "The user is called Ef.");
        assert_eq!(arrived.profile.capabilities.model, PalModel::default(), "a model is chosen on each computer");
        let entry = pals_b.memory().read(MemoryScope::Pal { pal_id: arrived.id }, "feedback_short_answers").unwrap();
        assert_eq!(entry.body, "Keep answers short.");
        assert!(pals_b.home(arrived.id).join("skills/digest/SKILL.md").exists());
        let new_thread = moved.thread_id.expect("a new conversation on b");
        assert_eq!(arrived.canonical_thread_id, Some(new_thread));
        let mut routines: Vec<(String, bool)> = b
            .state
            .store
            .schedules_list(None)
            .unwrap()
            .into_iter()
            .filter(|schedule| schedule.thread_id == Some(new_thread))
            .map(|schedule| (schedule.name, schedule.enabled))
            .collect();
        routines.sort();
        assert_eq!(routines, vec![("Morning note".to_string(), true), ("Weekly review".to_string(), false)]);
        // The first turn there starts with the carry-over, in the provider's copy only.
        let seed = b.state.orchestrator.rotation_seed(new_thread).unwrap().expect("a carry-over seed");
        assert!(seed.text.starts_with("[Pal moved · internal context]"));
        assert!(seed.text.contains("User (") && seed.text.contains("Groceries in the morning."));
    }

    #[test]
    fn a_stale_or_impossible_move_is_refused_and_the_pal_stays() {
        on_daemon_stack(run_a_stale_or_impossible_move_is_refused_and_the_pal_stays);
    }

    async fn run_a_stale_or_impossible_move_is_refused_and_the_pal_stays() {
        let Some((_cluster, a, b)) = pair(false).await else { return };
        let pal = make_pal(&a, "Nova");
        let orchestrator = &a.state.orchestrator;
        let stale = orchestrator.pal_move(PalsMoveParams { pal_id: pal.id, machine_id: b.id(), expected_version: pal.version + 1 }).await;
        assert!(matches!(stale.unwrap_err().downcast::<crate::pals::PalError>(), Ok(crate::pals::PalError::Conflict(_))));
        let here = orchestrator.pal_move(PalsMoveParams { pal_id: pal.id, machine_id: a.id(), expected_version: pal.version }).await;
        assert!(here.unwrap_err().to_string().contains("already lives on this computer"));
        let nowhere =
            orchestrator.pal_move(PalsMoveParams { pal_id: pal.id, machine_id: "m-gone".into(), expected_version: pal.version }).await;
        assert!(nowhere.unwrap_err().to_string().contains("no longer in your network"));
        let built_in = orchestrator.pals().list().unwrap().pals.into_iter().find(|pal| pal.built_in).unwrap();
        let refused =
            orchestrator.pal_move(PalsMoveParams { pal_id: built_in.id, machine_id: b.id(), expected_version: built_in.version }).await;
        assert!(refused.unwrap_err().to_string().contains("built-in"));
        let still = orchestrator.pals().get(pal.id).unwrap();
        assert_eq!(still.status, PalStatus::Active, "a refused move leaves the Pal as it was");

        // b answers a repeated move with the Pal it made, and refuses an older version of the same Pal.
        let (package, _) =
            orchestrator.pals().build_package(pal.id, true, true, Vec::new(), crate::pals::package::PackageUse::Transfer).unwrap();
        let adopt = |transfer_id: Uuid, source_version: u32| PeerPalsAdoptParams {
            transfer_id,
            source_pal_id: pal.id,
            heartbeat: None,
            heartbeat_guide: None,
            source_version,
            versions: Vec::new(),
            package: package.clone(),
            package_origin: None,
            carry_over: None,
            carried_messages: 0,
            from_name: "a".into(),
        };
        let first_transfer = Uuid::now_v7();
        let first = b.state.orchestrator.peer_pals_adopt(&a.id(), adopt(first_transfer, 3)).await.unwrap();
        let repeat = b.state.orchestrator.peer_pals_adopt(&a.id(), adopt(first_transfer, 3)).await.unwrap();
        assert_eq!(repeat.pal_id, first.pal_id, "one Pal for one move");
        let older = b.state.orchestrator.peer_pals_adopt(&a.id(), adopt(Uuid::now_v7(), 2)).await.unwrap_err();
        assert_eq!(older.code, codes::CONFLICT);
        assert_eq!(b.state.orchestrator.pals().list().unwrap().pals.iter().filter(|pal| pal.profile.name.starts_with("Nova")).count(), 1);
    }

    #[test]
    fn a_member_without_pal_moves_is_named_for_an_update() {
        on_daemon_stack(run_a_member_without_pal_moves_is_named_for_an_update);
    }

    async fn run_a_member_without_pal_moves_is_named_for_an_update() {
        let Some((_cluster, a, b)) = pair(true).await else { return };
        let pal = make_pal(&a, "Iris");
        let result =
            a.state.orchestrator.pal_move(PalsMoveParams { pal_id: pal.id, machine_id: b.id(), expected_version: pal.version }).await;
        assert!(result.unwrap_err().to_string().contains("Update Koko on"));
        assert!(a.state.orchestrator.pals().get(pal.id).is_ok());
    }
}
