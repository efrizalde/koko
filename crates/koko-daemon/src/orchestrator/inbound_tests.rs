// Forwarded agent tools (ADE-86 R2, design §6.3, §11.2). Included into `orchestrator::tests`, after
// `remote_delegation_tests.rs`, so they share its two-daemon `Pair`: machine "a" runs an agent thread
// and names machine "b" in the `machine` argument of Koko tools. They skip on a computer without the
// `127.x.0.n` loopback aliases.

use crate::network::forward::{Decision, ToolClass};

impl Pair {
    /// The calling thread's permission mode on machine a: the cap every forwarded call carries.
    fn set_mode(&self, mode: PermissionMode) {
        let mut thread = self.a.state.store.thread_get(self.parent.id).unwrap().unwrap();
        thread.permission_mode = mode;
        self.a.state.store.thread_upsert(&thread).unwrap();
    }

    /// A Koko tool on machine b, called by the agent on a.
    async fn on_b(&self, tool: &str, mut args: serde_json::Value) -> anyhow::Result<serde_json::Value> {
        args["machine"] = json!(self.b.id());
        self.tool(tool, args).await
    }

    fn inbound_on_b(&self) -> Vec<Thread> {
        self.b.state.store.inbound_threads(&self.a.id(), self.parent.id).unwrap()
    }

    fn pending_on_b(&self) -> Vec<ApprovalRequest> {
        self.b.state.store.approvals_pending(None).unwrap()
    }

    fn events_on_b(&self, thread_id: Uuid) -> Vec<EventPayload> {
        self.b.state.store.events_for_thread(thread_id).unwrap().into_iter().map(|event| event.payload).collect()
    }

    fn completions_on_b(&self, thread_id: Uuid) -> usize {
        self.events_on_b(thread_id).iter().filter(|event| matches!(event, EventPayload::TurnCompleted { .. })).count()
    }

    fn starts_on_b(&self, thread_id: Uuid) -> Vec<Uuid> {
        self.b
            .state
            .store
            .events_for_thread(thread_id)
            .unwrap()
            .into_iter()
            .filter_map(|event| match event.payload {
                EventPayload::TurnStarted { .. } => event.turn_id,
                _ => None,
            })
            .collect()
    }

    /// What `peer.tool.call` carries from a, for tests that talk to machine b's side directly.
    fn call_params(&self, tool: &str, args: serde_json::Value, cap: PermissionMode) -> PeerToolCallParams {
        PeerToolCallParams {
            tool: tool.into(),
            args,
            origin: Origin {
                machine_id: self.a.id(),
                machine_name: "a".into(),
                thread_id: Some(self.parent.id),
                operation_id: Uuid::now_v7(),
                kind: OriginKind::ToolCall,
                permission_cap: cap,
                hops: vec![self.a.id()],
            },
            thread_title: "Parent on a".into(),
            repo: None,
            project: None,
            deadline_ms: None,
        }
    }

    /// Serve a call on b as if machine a sent it with every default capability.
    async fn serve_on_b(&self, params: PeerToolCallParams) -> Result<PeerToolCallResult, RpcError> {
        self.b.state.orchestrator.serve_tool_call(&self.a.id(), &Scope::MACHINE_DEFAULT, params).await
    }
}

/// One cell of the narrowing table, end to end: the agent on a holds `mode`, calls `tool` on b, and b
/// either runs it at once or opens a card on the inbound thread that the user on b answers.
async fn matrix_cell(p: &Pair, mode: PermissionMode, tool: &str, args: serde_json::Value, expected: Decision) -> anyhow::Result<serde_json::Value> {
    p.set_mode(mode);
    let cards_before = p.pending_on_b().len();
    let call = p.on_b(tool, args);
    let driver = async {
        match expected {
            Decision::Ask => {
                let card = eventually(|| async { p.pending_on_b().into_iter().nth(cards_before) }).await;
                let inbound = p.inbound_on_b();
                assert_eq!(inbound.len(), 1, "{tool} at {mode:?}");
                assert_eq!(card.thread_id, inbound[0].id, "the card sits on the inbound thread: {tool} at {mode:?}");
                p.b.state.orchestrator.respond_approval(card.id, ApprovalDecision::AllowOnce).await.unwrap();
            }
            Decision::Run => {
                tokio::time::sleep(Duration::from_millis(150)).await;
                assert_eq!(p.pending_on_b().len(), cards_before, "{tool} at {mode:?} must run without asking");
            }
        }
    };
    let (result, ()) = tokio::join!(call, driver);
    result
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_narrowing_table_holds_end_to_end_for_every_mode_and_tool_class() {
    let Some(p) = Pair::new().await else { return };
    let modes = [PermissionMode::Supervised, PermissionMode::AcceptEdits, PermissionMode::Auto, PermissionMode::FullAccess];
    for mode in modes {
        let ask_unless = |lowest_running: PermissionMode| {
            let rank = |m: PermissionMode| modes.iter().position(|candidate| *candidate == m).unwrap();
            if rank(mode) >= rank(lowest_running) { Decision::Run } else { Decision::Ask }
        };
        // Reads run in every mode, files and terminal listings included.
        for (tool, args) in [
            ("koko_threads_search", json!({})),
            ("koko_list_files", json!({})),
            ("koko_list_terminals", json!({})),
            ("koko_notes_search", json!({})),
        ] {
            let class = crate::network::forward::classify(tool);
            assert_eq!(crate::network::forward::decide(mode, class), Decision::Run);
            matrix_cell(&p, mode, tool, args, Decision::Run).await.unwrap_or_else(|error| panic!("{tool} at {mode:?}: {error:#}"));
        }
        // Operate: a card below Auto.
        let class = ToolClass::Operate;
        assert_eq!(crate::network::forward::decide(mode, class), ask_unless(PermissionMode::Auto));
        let shown = matrix_cell(&p, mode, "koko_preview_open", json!({"target": "https://example.com/forwarded"}), ask_unless(PermissionMode::Auto)).await;
        assert!(shown.is_ok(), "preview at {mode:?}: {shown:?}");
        // Note writes: the notes-and-tasks consent, below Auto.
        let title = format!("From a at {mode:?}");
        assert_eq!(crate::network::forward::decide(mode, ToolClass::NoteWrite), ask_unless(PermissionMode::Auto));
        let note = matrix_cell(&p, mode, "koko_note_create", json!({"title": title, "body": "hello from a"}), ask_unless(PermissionMode::Auto)).await;
        assert!(note.is_ok(), "note at {mode:?}: {note:?}");
        // Terminal commands: a card until Full access.
        assert_eq!(crate::network::forward::decide(mode, ToolClass::TerminalRun), ask_unless(PermissionMode::FullAccess));
        let ran = matrix_cell(
            &p,
            mode,
            "koko_run_in_terminal",
            json!({"command": "echo forwarded-ok", "reason": "matrix", "timeout_seconds": 20}),
            ask_unless(PermissionMode::FullAccess),
        )
        .await
        .unwrap();
        assert_eq!(ran["status"], "exited", "{mode:?}: {ran}");
        assert!(ran["output"].as_str().unwrap().contains("forwarded-ok"), "{ran}");
    }
    // All of it was recorded on one inbound thread, with the caller's mode of the moment on every call.
    let inbound = p.inbound_on_b();
    assert_eq!(inbound.len(), 1, "one inbound thread per origin thread and project: {inbound:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_forwarded_read_runs_on_the_other_machine_and_leaves_audit_events_on_an_inbound_thread() {
    let Some(p) = Pair::new().await else { return };
    p.set_mode(PermissionMode::Auto);
    let listing = p.on_b("koko_list_files", json!({})).await.unwrap();
    assert_eq!(listing["ran_on"], json!(crate::rpc::hostname()), "{listing}");
    assert!(listing.to_string().contains("tracked.txt"), "b's own checkout was read: {listing}");
    let file = p.on_b("koko_read_file", json!({"path": "tracked.txt"})).await.unwrap();
    assert!(file["content"].as_str().unwrap_or_default().contains("one"), "{file}");

    // The inbound thread: hidden, stamped with where it came from, in b's checkout of the repository.
    let inbound = p.inbound_on_b();
    assert_eq!(inbound.len(), 1);
    let thread = &inbound[0];
    assert_eq!(thread.cwd, p.repo_b.to_string_lossy());
    let info = thread.inbound.as_ref().expect("inbound info");
    assert_eq!((info.machine_id.as_str(), info.thread_id, info.title.as_str()), (p.a.id().as_str(), p.parent.id, "Parent on a"));
    let origin = thread.origin.as_ref().expect("origin");
    assert_eq!((origin.machine_id.as_str(), origin.thread_id, origin.hops.as_slice()), (p.a.id().as_str(), Some(p.parent.id), [p.a.id()].as_slice()));
    assert!(matches!(origin.kind, OriginKind::ToolCall));
    assert!(thread.title.contains("Parent on a"), "{}", thread.title);

    // Every call is a started and a completed event naming the caller.
    let events = p.events_on_b(thread.id);
    let started: Vec<&ToolCall> = events
        .iter()
        .filter_map(|event| match event {
            EventPayload::ToolCallStarted { call, .. } => Some(call),
            _ => None,
        })
        .collect();
    assert_eq!(started.iter().map(|call| call.name.as_str()).collect::<Vec<_>>(), ["koko_list_files", "koko_read_file"]);
    assert_eq!(started[0].input["from"]["machine_id"], json!(p.a.id()));
    assert_eq!(started[0].input["from"]["thread_id"], json!(p.parent.id));
    assert_eq!(started[0].input["from"]["permission_cap"], "auto");
    let completed = events.iter().filter(|event| matches!(event, EventPayload::ToolCallCompleted { is_error: false, .. })).count();
    assert_eq!(completed, 2);

    // Nothing can message it (`threads.list` leaves it out unless `include_inbound`).
    let error = p.b.state.orchestrator.send(thread.id, UserMessage::text("hello?")).await.unwrap_err();
    assert!(error.to_string().contains("only records"), "{error}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_inbound_threads_origin_comes_from_the_session_and_not_from_the_payload() {
    let Some(p) = Pair::new().await else { return };
    let mut params = p.call_params("koko_threads_search", json!({}), PermissionMode::Auto);
    params.origin.machine_id = "mallory".into();
    params.origin.machine_name = "mallory".into();
    let result = p.serve_on_b(params).await.unwrap();
    let thread = p.b.state.store.thread_get(result.inbound_thread_id).unwrap().unwrap();
    let origin = thread.origin.unwrap();
    assert_eq!((origin.machine_id, origin.machine_name), (p.a.id(), crate::rpc::hostname()), "the session's machine, named by b's own membership");
    assert_eq!(origin.hops, vec![p.a.id()]);
    assert_eq!(thread.inbound.unwrap().machine_id, p.a.id());
    assert_eq!(p.inbound_on_b().len(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_fence_refuses_what_changes_projects_settings_or_the_network_at_every_mode() {
    let Some(p) = Pair::new().await else { return };
    for cap in [PermissionMode::Supervised, PermissionMode::AcceptEdits, PermissionMode::Auto, PermissionMode::FullAccess] {
        for tool in [
            "koko_git",
            "koko_coordinator_propose_brief",
            "koko_request_secret",
            "koko_request_login",
            "koko_html_publish",
            "koko_task_claim",
            "koko_agent_delegate",
            "projects.add",
            "settings.update",
            "network.remove",
        ] {
            let error = p.serve_on_b(p.call_params(tool, json!({}), cap)).await.unwrap_err();
            assert_eq!(error.code, codes::FORBIDDEN, "{tool} at {cap:?}: {error:?}");
        }
    }
    assert!(p.inbound_on_b().is_empty(), "a refused call leaves no inbound thread behind");

    // The agent on a hears it before anything is sent.
    for tool in ["koko_request_secret", "koko_html_publish", "koko_task_claim"] {
        let error = p.on_b(tool, json!({})).await.unwrap_err().to_string();
        assert!(error.contains("cannot run on another machine"), "{tool}: {error}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn below_full_access_a_call_may_change_only_threads_the_calling_machine_started() {
    let Some(p) = Pair::new().await else { return };
    // Two idle threads on b: one a started (a remote child), one the user's own.
    let project = p.b.state.store.projects_list().unwrap().into_iter().find(|project| project.name == "repo-b").unwrap();
    let own = |title: &str, origin: Option<Origin>| {
        let now = chrono::Utc::now();
        Thread {
            roots: Vec::new(),
            id: Uuid::now_v7(),
            project_id: project.id,
            title: title.into(),
            provider: ProviderInstance::default_for(ProviderKind::ClaudeCode),
            model: None,
            effort: None,
            permission_mode: PermissionMode::Supervised,
            status: ThreadStatus::Idle,
            worktree: None,
            cwd: project.path.clone(),
            provider_session_id: None,
            pinned: false,
            created_at: now,
            updated_at: now,
            last_seq: 0,
            parent_thread_id: None,
            coordinator_project_id: None,
            origin,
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
        }
    };
    let started_by_a = own(
        "Started by a",
        Some(Origin {
            machine_id: p.a.id(),
            machine_name: "a".into(),
            thread_id: Some(p.parent.id),
            operation_id: Uuid::now_v7(),
            kind: OriginKind::Composer,
            permission_cap: PermissionMode::Supervised,
            hops: vec![p.a.id()],
        }),
    );
    let users = own("The user's thread on b", None);
    for thread in [&started_by_a, &users] {
        p.b.state.store.thread_upsert(thread).unwrap();
    }
    let send = |thread: &Thread| json!({"thread_id": thread.id, "body": "hello", "operation_id": Uuid::now_v7()});

    for cap in [PermissionMode::Supervised, PermissionMode::AcceptEdits, PermissionMode::Auto] {
        let error = p.serve_on_b(p.call_params("koko_thread_send", send(&users), cap)).await.unwrap_err();
        assert_eq!(error.code, codes::FORBIDDEN, "{cap:?}: {error:?}");
        assert!(error.message.contains("not started by"), "{}", error.message);
        let error = p.serve_on_b(p.call_params("koko_thread_interrupt", json!({"thread_id": users.id}), cap)).await.unwrap_err();
        assert_eq!(error.code, codes::FORBIDDEN, "{cap:?}: {error:?}");
    }
    // Its own work is fair game, once the (Auto) call is allowed to run.
    let own_call = p.serve_on_b(p.call_params("koko_thread_send", send(&started_by_a), PermissionMode::Auto)).await;
    assert!(own_call.is_ok(), "{own_call:?}");
    // Full access is stamped but not fenced.
    let full = p.serve_on_b(p.call_params("koko_thread_send", send(&users), PermissionMode::FullAccess)).await;
    assert!(full.is_ok(), "{full:?}");
    // Never an inbound thread: it has no agent.
    let inbound = p.serve_on_b(p.call_params("koko_threads_search", json!({}), PermissionMode::Auto)).await.unwrap().inbound_thread_id;
    let error = p.serve_on_b(p.call_params("koko_thread_send", send(&p.b.state.store.thread_get(inbound).unwrap().unwrap()), PermissionMode::FullAccess)).await.unwrap_err();
    assert!(error.message.contains("only records"), "{error:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn there_is_no_second_hop_at_any_mode() {
    let Some(p) = Pair::new().await else { return };
    for cap in [PermissionMode::Supervised, PermissionMode::FullAccess] {
        // The target refuses a call that already crossed a machine, and one whose hop is not the session's.
        let mut twice = p.call_params("koko_threads_search", json!({}), cap);
        twice.origin.hops = vec!["somewhere-else".into(), p.a.id()];
        assert_eq!(p.serve_on_b(twice).await.unwrap_err().code, codes::FORBIDDEN);
        let mut forged = p.call_params("koko_threads_search", json!({}), cap);
        forged.origin.hops = vec!["somewhere-else".into()];
        assert_eq!(p.serve_on_b(forged).await.unwrap_err().code, codes::FORBIDDEN);
        let mut none = p.call_params("koko_threads_search", json!({}), cap);
        none.origin.hops.clear();
        assert_eq!(p.serve_on_b(none).await.unwrap_err().code, codes::FORBIDDEN);
    }
    // The calling side refuses work another machine started: a thread with an origin, or an inbound one.
    let mut thread = p.a.state.store.thread_get(p.parent.id).unwrap().unwrap();
    thread.origin = Some(Origin {
        machine_id: p.b.id(),
        machine_name: "b".into(),
        thread_id: None,
        operation_id: Uuid::now_v7(),
        kind: OriginKind::Delegation { task_id: Uuid::now_v7().to_string() },
        permission_cap: PermissionMode::FullAccess,
        hops: vec![p.b.id()],
    });
    p.a.state.store.thread_upsert(&thread).unwrap();
    p.set_mode(PermissionMode::FullAccess);
    let error = p.on_b("koko_threads_search", json!({})).await.unwrap_err().to_string();
    assert!(error.contains("third machine"), "{error}");
    assert!(p.inbound_on_b().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn files_and_terminals_need_their_own_capability_on_the_target() {
    let Some(p) = Pair::new().await else { return };
    p.set_mode(PermissionMode::FullAccess);
    p.b.membership().set(&format!("allow.{}.files", p.b.id()), json!(false)).unwrap();
    let error = p.on_b("koko_read_file", json!({"path": "tracked.txt"})).await.unwrap_err().to_string();
    assert!(error.contains("\"files\"") && error.contains("Settings → Machines"), "{error}");
    let error = p.on_b("koko_list_files", json!({})).await.unwrap_err().to_string();
    assert!(error.contains("\"files\""), "{error}");
    // Other reads and terminals still work.
    assert!(p.on_b("koko_threads_search", json!({})).await.is_ok());
    assert!(p.on_b("koko_list_terminals", json!({})).await.is_ok());

    p.b.membership().set(&format!("allow.{}.terminals", p.b.id()), json!(false)).unwrap();
    let error = p.on_b("koko_list_terminals", json!({})).await.unwrap_err().to_string();
    assert!(error.contains("\"terminals\""), "{error}");
    let error = p.on_b("koko_run_in_terminal", json!({"command": "echo no", "reason": "scope"})).await.unwrap_err().to_string();
    assert!(error.contains("\"terminals\""), "{error}");

    p.b.membership().set(&format!("allow.{}.tools", p.b.id()), json!(false)).unwrap();
    let error = p.on_b("koko_threads_search", json!({})).await.unwrap_err().to_string();
    assert!(error.contains("machine:tools"), "{error}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_tool_call_to_an_offline_machine_fails_at_once_and_never_queues() {
    let Some(p) = Pair::new().await else { return };
    p.b_offline().await;
    let started = std::time::Instant::now();
    let error = p.on_b("koko_threads_search", json!({})).await.unwrap_err().to_string();
    assert!(started.elapsed() < Duration::from_secs(5), "it failed at once");
    assert!(error.contains("is offline") && error.contains("koko_agent_delegate"), "{error}");
    assert!(p.outbox().is_empty(), "tool calls never queue: {:?}", p.outbox());
    let error = p.tool("koko_threads_search", json!({"machine": "nowhere"})).await.unwrap_err().to_string();
    assert!(error.contains("no machine called"), "{error}");
    // The machine's own name runs the tool here.
    let here = p.tool("koko_threads_search", json!({"machine": crate::rpc::hostname()})).await.unwrap();
    assert!(here.get("ran_on").is_none());
    p.b_online().await;
    assert!(p.on_b("koko_threads_search", json!({})).await.is_ok());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_repeated_operation_runs_once_and_a_decline_reaches_the_agent() {
    let Some(p) = Pair::new().await else { return };
    let mut params = p.call_params("koko_note_create", json!({"title": "Once only", "body": "x", "operation_id": Uuid::now_v7()}), PermissionMode::Auto);
    let first = p.serve_on_b(params.clone()).await.unwrap();
    params.args["body"] = json!("a retry that must not run");
    let second = p.serve_on_b(params).await.unwrap();
    assert_eq!(first.result, second.result, "the repeated operation answers with the first run");
    let found = p.serve_on_b(p.call_params("koko_notes_search", json!({"query": "Once only"}), PermissionMode::Auto)).await.unwrap();
    assert_eq!(found.result["notes"].as_array().map(Vec::len), Some(1), "{}", found.result);

    // A declined card is an error the agent can read, and nothing happened.
    p.set_mode(PermissionMode::Supervised);
    let call = p.on_b("koko_preview_open", json!({"target": "https://example.com/declined"}));
    let decline = async {
        let card = eventually(|| async { p.pending_on_b().into_iter().next() }).await;
        assert!(card.summary.starts_with(&format!("From {} · Parent on a", crate::rpc::hostname())), "{}", card.summary);
        p.b.state.orchestrator.respond_approval(card.id, ApprovalDecision::Deny { reason: None }).await.unwrap();
    };
    let (result, ()) = tokio::join!(call, decline);
    assert!(result.unwrap_err().to_string().contains("declined"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn koko_machines_lists_the_network_without_addresses_or_keys() {
    let Some(p) = Pair::new().await else { return };
    let listing = p.tool("koko_machines", json!({})).await.unwrap();
    let machines = listing["machines"].as_array().unwrap();
    assert_eq!(machines.len(), 2, "{listing}");
    let this = machines.iter().find(|machine| machine["this_machine"] == true).unwrap();
    let other = machines.iter().find(|machine| machine["machine_id"] == json!(p.b.id())).unwrap();
    assert_eq!((this["machine_id"].clone(), this["name"].clone()), (json!(p.a.id()), json!(crate::rpc::hostname())));
    assert_eq!((other["name"].clone(), other["status"].as_str()), (json!(crate::rpc::hostname()), Some("online")));
    assert!(other["os"].as_str().is_some() && other["allows"]["tools"] == true && other["allows"]["clipboard_auto"] == false, "{other}");
    assert!(other["features"].as_array().unwrap().iter().any(|f| f == "tools.forward.v1"));
    let projects = other["projects"].as_array().expect("b answered about itself");
    assert!(projects.iter().any(|project| project["name"] == "repo-b" && project["repo"]["root_commit"].is_string()), "{other}");
    let text = listing.to_string();
    for forbidden in ["signing_key", "sealing_key", "127.", "token", "address"] {
        assert!(!text.contains(forbidden), "koko_machines must not show {forbidden}: {text}");
    }
    // Offline members stay listed, with the reason their projects are missing.
    p.b_offline().await;
    let listing = p.tool("koko_machines", json!({})).await.unwrap();
    let other = listing["machines"].as_array().unwrap().iter().find(|machine| machine["machine_id"] == json!(p.b.id())).unwrap().clone();
    assert_eq!(other["status"], "offline");
    assert!(other["projects"].is_null() && other["note"].as_str().unwrap().contains("not online"), "{other}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn archiving_the_calling_thread_archives_its_inbound_thread() {
    let Some(p) = Pair::new().await else { return };
    p.set_mode(PermissionMode::Auto);
    p.on_b("koko_threads_search", json!({})).await.unwrap();
    let inbound = p.inbound_on_b().remove(0);
    assert_eq!(inbound.status, ThreadStatus::Idle);
    p.a.state.orchestrator.archive_thread(p.parent.id).await.unwrap();
    eventually(|| async { (p.inbound_on_b()[0].status == ThreadStatus::Archived).then_some(()) }).await;
    assert!(p.b.state.orchestrator.inner.sessions.lock().await.get(&inbound.id).is_none(), "its inert session is gone");
}

#[test]
fn an_offline_message_says_how_long_ago_and_what_to_do() {
    let now = chrono::Utc::now();
    let ago = |minutes: i64| crate::orchestrator::inbound::offline_message("satyamas", Some(now - chrono::Duration::minutes(minutes)));
    assert!(ago(5).starts_with("satyamas is offline (last seen 5 min ago)."), "{}", ago(5));
    assert!(ago(180).contains("last seen 3 h ago"));
    assert!(ago(4000).contains("2 days ago"));
    let never = crate::orchestrator::inbound::offline_message("satyamas", None);
    assert!(never.starts_with("satyamas is offline.") && never.contains("koko_agent_delegate"), "{never}");
}

#[test]
fn a_calls_operation_id_is_stable_across_a_transport_retry() {
    let (thread, session, turn) = (Uuid::now_v7(), Uuid::now_v7(), Uuid::now_v7());
    let id = |call: &str, tool: &str| crate::orchestrator::inbound::derived_call_operation(thread, session, turn, call, tool);
    assert_eq!(id("c1", "koko_read_file"), id("c1", "koko_read_file"));
    assert_ne!(id("c1", "koko_read_file"), id("c2", "koko_read_file"));
    assert_ne!(id("c1", "koko_read_file"), id("c1", "koko_list_files"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_dev_server_on_the_other_machine_is_previewed_from_here_through_a_forwarded_port() {
    let Some(p) = Pair::new().await else { return };
    let dev = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dev_port = dev.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = dev.accept().await else { return };
            tokio::spawn(async move {
                use tokio::io::{AsyncReadExt, AsyncWriteExt};
                // Answer after the request, as a server does: over the direct path an early answer reaches
                // the client before it has sent anything.
                let mut request = Vec::new();
                let mut buffer = [0u8; 1024];
                while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                    match socket.read(&mut buffer).await {
                        Ok(0) | Err(_) => return,
                        Ok(read) => request.extend_from_slice(&buffer[..read]),
                    }
                }
                let _ = socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok").await;
            });
        }
    });
    // Below Auto the forward would need an approval the calling side cannot show, so it says what to do instead.
    p.set_mode(PermissionMode::Supervised);
    let asked = p.on_b("koko_preview_open", json!({"target": format!("http://localhost:{dev_port}/app")})).await;
    assert!(asked.unwrap_err().to_string().contains("needs your approval"));
    assert!(p.a.state.network.ports.views().is_empty());

    p.set_mode(PermissionMode::Auto);
    let shown = p.on_b("koko_preview_open", json!({"target": format!("http://localhost:{dev_port}/app?x=1")})).await.unwrap();
    let forwards = p.a.state.network.ports.views();
    assert_eq!(forwards.len(), 1, "{shown}");
    assert_eq!((forwards[0].remote_port, forwards[0].machine_id.as_str()), (dev_port, p.b.id().as_str()));
    // The page the tool shows is the forwarded port on this machine, and it answers with b's dev server.
    assert_eq!(shown["target"], format!("http://localhost:{}/app?x=1", forwards[0].local_port), "{shown}");
    let body = reqwest::get(format!("http://127.0.0.1:{}/", forwards[0].local_port)).await.unwrap().text().await.unwrap();
    assert_eq!(body, "ok");
    assert!(shown.get("ran_on").is_none(), "the tool ran here");
    assert!(p.inbound_on_b().is_empty(), "nothing ran on b");
    // A file of b is still b's to show: the tool runs there.
    let elsewhere = p.on_b("koko_preview_open", json!({"target": "mockups/missing.html"})).await;
    assert!(elsewhere.is_err(), "{elsewhere:?}");
    assert_eq!(p.inbound_on_b().len(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn computer_tools_run_on_the_machine_that_has_them_ready_and_ask_there() {
    use crate::computer::fake::{Fake, everything};
    let Some(p) = Pair::new().await else { return };
    // This test answers the consent card as soon as it appears; the answer floor has its own test.
    p.b.state.orchestrator.inner.computer_answer_floor_ms.store(0, Ordering::Relaxed);
    p.set_mode(PermissionMode::FullAccess);
    // Not set up on b: the call fails there and says so; nothing is offered in presence.
    assert!(!p.b.state.network.features().iter().any(|feature| feature == koko_protocol::features::COMPUTER_USE_V1));
    let off = p.on_b("koko_computer_apps", json!({})).await.unwrap_err().to_string();
    assert!(off.contains("Computer use is turned off"), "{off}");

    // Turn it on with a driver on b: presence lists the feature, and the call runs there.
    let computer = p.b.state.orchestrator.computer();
    computer.use_backend(Fake::new(everything()));
    let mut settings = p.b.state.settings.get();
    settings.computer_use.enabled = true;
    p.b.state.settings.set(settings).unwrap();
    eventually(|| async { p.b.state.network.features().iter().any(|feature| feature == koko_protocol::features::COMPUTER_USE_V1).then_some(()) })
        .await;

    // Per-app consent is asked on b whatever the caller holds, as a card on the inbound thread.
    let call = p.on_b("koko_computer_apps", json!({"launch": "Notes"}));
    let answer = async {
        let card = eventually(|| async { p.pending_on_b().into_iter().next() }).await;
        assert_eq!(card.thread_id, p.inbound_on_b()[0].id, "the card sits on the inbound thread");
        p.b.state.orchestrator.respond_approval(card.id, ApprovalDecision::AllowOnce).await.unwrap();
    };
    let (opened, ()) = tokio::join!(call, answer);
    let opened = opened.unwrap();
    let text = crate::computer::content_blocks(&opened).iter().filter_map(|block| block["text"].as_str().map(str::to_owned)).collect::<Vec<_>>().join("\n");
    assert!(text.contains("Opened Notes in the background"), "{text}");

    // Turning it off withdraws the feature again.
    let mut settings = p.b.state.settings.get();
    settings.computer_use.enabled = false;
    p.b.state.settings.set(settings).unwrap();
    eventually(|| async { (!p.b.state.network.features().iter().any(|feature| feature == koko_protocol::features::COMPUTER_USE_V1)).then_some(()) })
        .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn messaging_a_finished_remote_child_reopens_both_copies_and_notifies_again() {
    let Some(p) = Pair::new().await else { return };
    // Exercise delivery after authorization; supervised forwarding otherwise waits
    // on the unrelated Operate consent card before any message reaches the child.
    p.set_mode(PermissionMode::Auto);
    let started = p.delegate(json!({"task":"Initial remote findings"})).await;
    let task = task_id_of(&started);
    let agent = p.agent("Initial remote findings").await;
    agent.finish("first remote result").await;
    eventually(|| async { (p.row(task).state == RemoteChildState::Completed).then_some(()) }).await;
    let child = p.child_on_b(task).unwrap();
    let old_seq = p.row(task).last_seq;
    let sent = p.on_b("koko_thread_send", json!({"thread_id":child.id,"body":"Continue checking the second case"})).await.unwrap();
    assert!(sent["message_id"].is_string());
    // The harness runs the network/outbox workers, but the production queue
    // worker lives in lib.rs. Consume the accepted follow-up explicitly here,
    // draining until it lands like that worker does: one drain can pass while
    // the finished child is not idle yet, and then nothing retries it.
    // The inbound proxy has a different id from the delegating parent on a.
    eventually(|| async {
        p.b.state.orchestrator.drain_queues().await.unwrap();
        agent.transcript().await.contains("Continue checking the second case").then_some(())
    })
    .await;
    assert_eq!(p.child_on_b(task).unwrap().delegation.unwrap().status, DelegationStatus::Running);
    eventually(|| async { (p.row(task).state == RemoteChildState::Running).then_some(()) }).await;
    let reopened = p.row(task);
    assert!(reopened.last_seq > old_seq);
    assert!(reopened.info.result.is_none() && reopened.info.completed_at.is_none());
    let status = p.tool("koko_agent_status", json!({"task_ids":[task]})).await.unwrap();
    assert_eq!(status["agents"][0]["status"], "running");
    p.end_parent_turn().await;
    agent.finish("second remote result").await;
    eventually(|| async { p.results().iter().any(|item| item.task_id == task && item.result.as_deref() == Some("second remote result")).then_some(()) }).await;
    eventually(|| async { (p.row(task).state == RemoteChildState::Completed && p.row(task).info.parent_notified).then_some(()) }).await;
    assert_eq!(p.row(task).info.result.as_deref(), Some("second remote result"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn idle_inbound_session_is_not_counted_as_busy_and_undeliverable_queued_messages_resolve() {
    use crate::computer::fake::{Fake, everything};
    let Some(p) = Pair::new().await else { return };
    p.set_mode(PermissionMode::FullAccess);

    // Run a forwarded tool call on b so b creates an inbound thread and inert session.
    let _ = p.on_b("koko_list_terminals", json!({})).await.unwrap();
    let inbound = p.inbound_on_b().into_iter().next().expect("inbound thread created on b");

    // Even before SESSION_IDLE expires, the idle inert session must not keep the daemon busy.
    let sessions = p.b.state.orchestrator.session_activity().await.unwrap();
    assert_eq!((sessions.live, sessions.idle), (0, 0), "idle inbound session has no child process");
    assert!(!crate::self_update::busy(&p.b.state, true).await.unwrap(), "idle inbound session must not block updates");

    // Enqueueing a new message to the inbound thread is rejected immediately.
    let new_msg = koko_protocol::methods::QueuedMessage {
        id: Uuid::now_v7(),
        thread_id: inbound.id,
        message: UserMessage::text("should be rejected"),
        paused: false,
    };
    let err = p.b.state.orchestrator.enqueue(new_msg).unwrap_err().to_string();
    assert!(err.contains("only records tool calls"), "{err}");

    // Simulate a legacy pending queued_messages row (and backing thread_message) addressed to the inbound thread.
    let sender = p
        .b
        .state
        .orchestrator
        .create_thread(methods::ThreadsCreateParams {
            roots: None,
            pin_account: false,
            project_id: Some(inbound.project_id),
            provider: ProviderInstance::default_for(ProviderKind::ClaudeCode),
            model: None,
            effort: None,
            permission_mode: Some(PermissionMode::Auto),
            use_worktree: Some(false),
            base_branch: None,
            title: Some("Sender".into()),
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
    let stuck_id = Uuid::now_v7();
    let now = chrono::Utc::now();
    let record = ThreadMessageRecord {
        id: stuck_id,
        operation_id: Uuid::now_v7(),
        from_thread_id: Some(sender.id),
        to_thread_id: inbound.id,
        purpose: ThreadMessagePurpose::Message,
        reply_to: None,
        body: "stuck since Nov 10".into(),
        delivery: ThreadMessageDelivery::Queue,
        state: ThreadMessageState::Queued,
        held_reason: None,
        created_at: now,
        updated_at: now,
    };
    p.b.state.store.thread_message_insert(&record).unwrap();
    let stuck_queued = koko_protocol::methods::QueuedMessage {
        id: stuck_id,
        thread_id: inbound.id,
        message: UserMessage::text("stuck since Nov 10"),
        paused: false,
    };
    p.b.state.orchestrator.emit(inbound.id, None, EventPayload::MessageQueued { message: stuck_queued }).unwrap();
    assert_eq!(p.b.state.store.queue_list(Some(inbound.id)).unwrap().len(), 1);

    // Even before drain_queues runs, activity and self_update::busy ignore the undeliverable row.
    let activity = crate::maintenance::activity(&p.b.state).await.unwrap();
    assert_eq!(activity.queued_messages, 0, "undeliverable queued message must not count in activity");
    assert!(!crate::self_update::busy(&p.b.state, true).await.unwrap(), "undeliverable queued message must not block updates");

    // drain_queues drops it definitively, marks the thread message failed, and notifies the sender.
    assert!(!p.b.state.orchestrator.drain_queues().await.unwrap());
    assert!(p.b.state.store.queue_list(Some(inbound.id)).unwrap().is_empty(), "undeliverable message was dropped");
    assert_eq!(
        p.b.state.store.thread_message_get(stuck_id).unwrap().unwrap().state,
        ThreadMessageState::Failed,
        "backing thread message failed definitively"
    );
    let sender_events = p.b.state.store.events_for_thread(sender.id).unwrap();
    assert!(
        sender_events.iter().any(|ev| matches!(&ev.payload, EventPayload::ThreadMessageUpdated { message } if message.id == stuck_id && message.state == ThreadMessageState::Failed)),
        "sender thread was told the message failed"
    );

    // While a forwarded call IS waiting on an approval, session_activity counts it as busy (live=1, idle=0).
    // The card is answered as soon as it appears; the answer floor has its own test.
    p.b.state.orchestrator.inner.computer_answer_floor_ms.store(0, Ordering::Relaxed);
    let computer = p.b.state.orchestrator.computer();
    computer.use_backend(Fake::new(everything()));
    let mut settings = p.b.state.settings.get();
    settings.computer_use.enabled = true;
    p.b.state.settings.set(settings).unwrap();
    let call = p.on_b("koko_computer_apps", json!({"launch": "Notes"}));
    let check_busy = async {
        let card = eventually(|| async { p.pending_on_b().into_iter().next() }).await;
        let active = p.b.state.orchestrator.session_activity().await.unwrap();
        assert_eq!((active.live, active.idle), (1, 0), "in-flight approval keeps inbound session busy");
        assert!(crate::self_update::busy(&p.b.state, true).await.unwrap());
        p.b.state.orchestrator.respond_approval(card.id, ApprovalDecision::Deny { reason: None }).await.unwrap();
    };
    let (_, ()) = tokio::join!(call, check_busy);
    let after = p.b.state.orchestrator.session_activity().await.unwrap();
    assert_eq!((after.live, after.idle), (0, 0), "once the call finishes, inbound session is idle again");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_machines_listing_creates_no_thread_session_or_turn() {
    let Some(p) = Pair::new().await else { return };
    let served = p.serve_on_b(p.call_params("koko_machines", json!({}), PermissionMode::Auto)).await.unwrap();
    assert!(served.result["projects"].as_array().is_some_and(|projects| projects.iter().any(|project| project["name"] == "repo-b")), "{}", served.result);
    assert_eq!(served.inbound_thread_id, Uuid::nil(), "no record thread recorded the listing");
    assert!(p.inbound_on_b().is_empty(), "a listing leaves no record thread behind");
    assert!(p.b.state.orchestrator.inner.sessions.lock().await.is_empty(), "a listing starts no session");

    // End to end the same: asking the network about itself records nothing on b.
    let listing = p.tool("koko_machines", json!({})).await.unwrap();
    assert_eq!(listing["machines"].as_array().map(Vec::len), Some(2), "{listing}");
    assert!(p.inbound_on_b().is_empty(), "koko_machines created no inbound thread on b");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_turn_closes_when_the_last_call_leaves_and_the_next_call_opens_a_fresh_one() {
    let Some(p) = Pair::new().await else { return };
    let first = p.serve_on_b(p.call_params("koko_threads_search", json!({}), PermissionMode::Auto)).await.unwrap();
    let thread = first.inbound_thread_id;
    assert_eq!(p.completions_on_b(thread), 1, "the turn completed as soon as the call left");
    assert!(p.b.state.orchestrator.inner.sessions.lock().await.get(&thread).is_none(), "the inert session was released");
    assert_eq!(p.b.state.store.thread_get(thread).unwrap().unwrap().status, ThreadStatus::Idle);

    let second = p.serve_on_b(p.call_params("koko_threads_search", json!({}), PermissionMode::Auto)).await.unwrap();
    assert_eq!(second.inbound_thread_id, thread, "the same record thread takes the next call");
    let starts = p.starts_on_b(thread);
    assert_eq!(starts.len(), 2, "the next call opened a fresh turn");
    assert_ne!(starts[0], starts[1]);
    assert_eq!(p.completions_on_b(thread), 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_waiting_card_keeps_the_turn_open_until_it_is_answered() {
    let Some(p) = Pair::new().await else { return };
    let call = p.serve_on_b(p.call_params("koko_preview_open", json!({"target": "https://example.com/card-wait"}), PermissionMode::Supervised));
    let drive = async {
        let card = eventually(|| async { p.pending_on_b().into_iter().next() }).await;
        let thread = card.thread_id;
        // A second card nobody answers yet: once the first call leaves, this one alone keeps the turn open.
        let live = p.b.state.orchestrator.inner.sessions.lock().await.get(&thread).cloned().expect("the inert session");
        let turn_id = live.turn.lock().await.as_ref().expect("the open turn").id;
        let (waiting, answer) = p
            .b
            .state
            .orchestrator
            .ask_daemon_approval_within(thread, turn_id, &live, "test:waiting".into(), "koko_preview_open", json!({}), "waiting card".into(), None, Duration::from_millis(50))
            .await
            .unwrap();
        assert!(matches!(answer, super::DaemonAnswer::Pending), "the second card is still waiting");
        p.b.state.orchestrator.respond_approval(card.id, ApprovalDecision::AllowOnce).await.unwrap();
        eventually(|| async {
            (p.completions_on_b(thread) == 0 && p.b.state.orchestrator.inner.sessions.lock().await.get(&thread).is_some()).then_some(())
        })
        .await;
        // The first call has left by now (its own card was answered and consumed); the waiting card holds the turn.
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(p.completions_on_b(thread), 0, "a waiting card keeps the turn open");
        assert!(p.b.state.orchestrator.inner.sessions.lock().await.get(&thread).is_some(), "the session stays while a card waits");
        p.b.state.orchestrator.respond_approval(waiting, ApprovalDecision::Deny { reason: None }).await.unwrap();
        eventually(|| async { (p.completions_on_b(thread) == 1).then_some(()) }).await;
        assert!(p.b.state.orchestrator.inner.sessions.lock().await.get(&thread).is_none(), "answering the last card releases the session");
    };
    let (result, ()) = tokio::join!(call, drive);
    assert!(result.is_ok(), "{result:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stop_closes_an_open_record_turn_exactly_once_even_when_archived_after() {
    let Some(p) = Pair::new().await else { return };
    let call = p.serve_on_b(p.call_params("koko_preview_open", json!({"target": "https://example.com/stop"}), PermissionMode::Supervised));
    let drive = async {
        let card = eventually(|| async { p.pending_on_b().into_iter().next() }).await;
        let thread = card.thread_id;
        let started = std::time::Instant::now();
        p.b.state.orchestrator.stop_thread(thread, "test").await.unwrap();
        assert!(started.elapsed() < Duration::from_secs(2), "stop did not wait out an interrupt grace");
        assert_eq!(p.completions_on_b(thread), 1, "stop closed the turn once");
        assert!(p.pending_on_b().is_empty(), "the waiting card was declined");
        p.b.state.orchestrator.archive_thread(thread).await.unwrap();
        assert_eq!(p.completions_on_b(thread), 1, "archiving after stop adds no second completion");
        assert_eq!(p.b.state.store.thread_get(thread).unwrap().unwrap().status, ThreadStatus::Archived);
    };
    let (result, ()) = tokio::join!(call, drive);
    assert!(result.is_err(), "the stopped call did not run: {result:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn restart_closes_open_record_turns_declines_cards_and_archives_listing_only_threads() {
    let fixture = Fixture::new();
    let caller_machine = Uuid::now_v7().to_string();
    let caller_thread = Uuid::now_v7();
    let record = |title: &str| {
        let now = chrono::Utc::now();
        Thread {
            roots: Vec::new(),
            id: Uuid::now_v7(),
            project_id: fixture.project.id,
            title: title.into(),
            provider: ProviderInstance::default_for(ProviderKind::ClaudeCode),
            model: None,
            effort: None,
            permission_mode: PermissionMode::Supervised,
            status: ThreadStatus::Idle,
            worktree: None,
            cwd: fixture.project.path.clone(),
            provider_session_id: None,
            pinned: false,
            created_at: now,
            updated_at: now,
            last_seq: 0,
            parent_thread_id: None,
            coordinator_project_id: None,
            origin: Some(Origin {
                machine_id: caller_machine.clone(),
                machine_name: "caller".into(),
                thread_id: Some(caller_thread),
                operation_id: Uuid::now_v7(),
                kind: OriginKind::ToolCall,
                permission_cap: PermissionMode::Auto,
                hops: vec![caller_machine.clone()],
            }),
            inbound: Some(Box::new(InboundInfo { machine_id: caller_machine.clone(), thread_id: caller_thread, title: "Parent on caller".into() })),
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
        }
    };
    let orchestrator = &fixture.orchestrator;
    let completions = |thread_id: Uuid| {
        fixture.store.events_for_thread(thread_id).unwrap().iter().filter(|event| matches!(event.payload, EventPayload::TurnCompleted { .. })).count()
    };
    let call = |thread: &Thread, turn: Uuid, name: &str| {
        orchestrator
            .emit(
                thread.id,
                Some(turn),
                EventPayload::ToolCallStarted {
                    call: ToolCall { id: format!("fwd:{name}"), name: name.into(), input: json!({}), parent_id: None },
                    origin: EventOrigin::Root,
                },
            )
            .unwrap();
    };
    let open_turn = |thread: &Thread| {
        let turn = Uuid::now_v7();
        orchestrator.emit(thread.id, Some(turn), EventPayload::TurnStarted { message_id: Uuid::now_v7(), message: UserMessage::text("Tool calls from caller"), interaction_mode: Default::default() }).unwrap();
        turn
    };

    // A record thread whose turn was left open across the restart, with a card still waiting.
    let open = record("From caller · open turn");
    fixture.store.thread_upsert(&open).unwrap();
    let open_turn_id = open_turn(&open);
    call(&open, open_turn_id, "koko_read_file");
    let card = ApprovalRequest {
        id: Uuid::now_v7(),
        thread_id: open.id,
        turn_id: open_turn_id,
        tool_call_id: None,
        tool_name: "koko_preview_open".into(),
        input: json!({}),
        summary: "waiting across the restart".into(),
        suggestions: Vec::new(),
        created_at: chrono::Utc::now(),
        questions: Vec::new(),
    };
    fixture.store.approval_insert(&card).unwrap();

    // A listing-only record thread: its only recorded call is a machines listing.
    let listing = record("From caller · listing only");
    fixture.store.thread_upsert(&listing).unwrap();
    let listing_turn = open_turn(&listing);
    call(&listing, listing_turn, "koko_machines");

    // A settled record thread with a real call: recovery leaves it alone.
    let settled = record("From caller · settled");
    fixture.store.thread_upsert(&settled).unwrap();
    let settled_turn = open_turn(&settled);
    call(&settled, settled_turn, "koko_read_file");
    orchestrator
        .emit(
            settled.id,
            Some(settled_turn),
            EventPayload::TurnCompleted { stop_reason: StopReason::Completed, usage: Usage::default(), cost_usd: None, duration_ms: 5, terminal_message_id: None, quiet: false },
        )
        .unwrap();

    orchestrator.recover_after_restart().await.unwrap();

    assert_eq!(completions(open.id), 1, "the open record turn was closed");
    assert!(fixture.store.approvals_pending(Some(open.id)).unwrap().is_empty(), "its waiting card was declined");
    assert!(fixture.store.approval_get(card.id).unwrap().unwrap().1, "the card is recorded resolved");
    assert_eq!(fixture.store.thread_get(open.id).unwrap().unwrap().status, ThreadStatus::Idle, "a real audit thread stays");
    assert_eq!(fixture.store.thread_get(listing.id).unwrap().unwrap().status, ThreadStatus::Archived, "a listing-only record thread is archived");
    assert_eq!(completions(listing.id), 1, "its open turn closed before archiving");
    assert_eq!(completions(settled.id), 1, "a settled turn is not completed twice");
    assert_eq!(fixture.store.thread_get(settled.id).unwrap().unwrap().status, ThreadStatus::Idle);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn writes_to_a_record_thread_are_refused_with_the_typed_problem() {
    let fixture = Fixture::new();
    let mut thread = fixture.thread(ThreadStatus::Idle);
    thread.inbound = Some(Box::new(InboundInfo { machine_id: Uuid::now_v7().to_string(), thread_id: Uuid::now_v7(), title: "Parent on caller".into() }));
    fixture.store.thread_upsert(&thread).unwrap();
    let orchestrator = &fixture.orchestrator;
    let typed = |error: &anyhow::Error| {
        let problem = crate::problem::typed(error).expect("a typed problem");
        assert_eq!(problem.kind, koko_protocol::rpc::ProblemKind::InvalidInput, "{problem:?}");
        assert_eq!(problem.subject.as_deref(), Some("record_thread"), "{problem:?}");
        assert!(problem.title.as_deref().is_some_and(|title| title.contains("only records calls")), "{problem:?}");
    };

    let error = orchestrator
        .update_thread_fields(methods::ThreadsUpdateParams {
            thread_id: thread.id,
            title: Some("Renamed".into()),
            pinned: None,
            permission_mode: None,
            model: None,
            effort: None,
            keep_out_of_older: None,
            diff_layout: None,
            tags: None,
            snoozed_until: None,
            snooze_indefinitely: None,
            snooze_client_now: None,
            move_out_of_older: false,
            settle: false,
            interaction_mode: None,
            promote_side_chat: false,
        })
        .unwrap_err();
    typed(&error);
    let error = orchestrator
        .update_session_fields(methods::ThreadsUpdateParams {
            thread_id: thread.id,
            title: None,
            pinned: None,
            permission_mode: Some(PermissionMode::FullAccess),
            model: None,
            effort: None,
            keep_out_of_older: None,
            diff_layout: None,
            tags: None,
            snoozed_until: None,
            snooze_indefinitely: None,
            snooze_client_now: None,
            move_out_of_older: false,
            settle: false,
            interaction_mode: None,
            promote_side_chat: false,
        })
        .await
        .unwrap_err();
    typed(&error);
    let target = orchestrator.thread_target(thread.id).unwrap().target;
    let error = orchestrator.set_thread_target(methods::ThreadTargetParams { thread_id: thread.id, target, inherit_account: false }).await.unwrap_err();
    typed(&error);
    let error = orchestrator.send(thread.id, UserMessage::text("hello?")).await.unwrap_err();
    typed(&error);
    let error = orchestrator
        .steer(methods::QueuedMessage { id: Uuid::now_v7(), thread_id: thread.id, message: UserMessage::text("steer"), paused: false })
        .await
        .unwrap_err();
    typed(&error);
    let error = orchestrator.enqueue(methods::QueuedMessage { id: Uuid::now_v7(), thread_id: thread.id, message: UserMessage::text("later"), paused: false }).unwrap_err();
    typed(&error);

    let after = fixture.store.thread_get(thread.id).unwrap().unwrap();
    assert_eq!((after.title, after.permission_mode), (thread.title, thread.permission_mode), "no refused write landed");
}
