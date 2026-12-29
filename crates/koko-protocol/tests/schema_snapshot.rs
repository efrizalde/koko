//! The wire schema is a contract with the desktop and mobile clients. Any
//! change here must be deliberate: run `cargo insta review` (or
//! `INSTA_UPDATE=always cargo test -p koko-protocol`) after changing types.

use koko_protocol::methods::*;
use koko_protocol::*;
use schemars::schema_for;

#[test]
fn method_registry_is_stable() {
    let names: Vec<&str> = METHODS.iter().map(|m| m.name).collect();
    insta::assert_yaml_snapshot!(names);
}

#[test]
fn secrets_add_is_registered_with_its_scope() {
    // A method defined but missing from METHODS silently fails authorization;
    // pin the secret-writing methods' registration and scope.
    assert_eq!(scope_for("secrets.add"), Some(Some(Scope::OrchestrationOperate)));
    assert_eq!(scope_for("secrets.store"), Some(Some(Scope::OrchestrationOperate)));
    assert_eq!(scope_for("secrets.target"), Some(Some(Scope::OrchestrationOperate)));
    let mut names: Vec<&str> = METHODS.iter().map(|m| m.name).collect();
    names.sort_unstable();
    names.dedup();
    assert_eq!(names.len(), METHODS.len(), "method names are unique");
    insta::assert_json_snapshot!("secrets_add_params", schema_for!(SecretsAddParams));
    insta::assert_json_snapshot!("secrets_add_result", schema_for!(SecretsAddResult));
}

#[test]
fn threads_prewarm_is_registered_with_its_scope() {
    // The composer fires these best-effort; pin the registration and wire
    // shape so a rename cannot silently turn prewarm into a no-op.
    assert_eq!(scope_for("threads.prewarm"), Some(Some(Scope::OrchestrationOperate)));
    assert_eq!(scope_for("threads.prewarm_cancel"), Some(Some(Scope::OrchestrationOperate)));
    insta::assert_json_snapshot!("threads_prewarm_params", schema_for!(ThreadsPrewarmParams));
    insta::assert_json_snapshot!("threads_prewarm_result", schema_for!(ThreadsPrewarmResult));
}

#[test]
fn peer_assets_are_registered_with_their_scope() {
    // Defined but missing from METHODS, staging was refused as an unknown method even by a current
    // machine; pin the registration so a capable target can actually be staged on.
    for method in ["peer.assets.begin", "peer.assets.chunk", "peer.assets.finish"] {
        assert_eq!(scope_for(method), Some(Some(Scope::MachineDelegate)), "{method}");
    }
}

#[test]
fn method_scopes_are_stable() {
    let scopes: Vec<(String, Option<String>)> = METHODS.iter().map(|m| (m.name.to_string(), m.scope.map(|s| s.to_string()))).collect();
    insta::assert_yaml_snapshot!(scopes);
}

#[test]
fn event_schema_is_stable() {
    insta::assert_json_snapshot!(schema_for!(ThreadEvent));
}

#[test]
fn thread_schema_is_stable() {
    insta::assert_json_snapshot!(schema_for!(Thread));
}

#[test]
fn transcript_schema_is_stable() {
    insta::assert_json_snapshot!(schema_for!(TranscriptEntry));
}

#[test]
fn settings_schema_is_stable() {
    insta::assert_json_snapshot!(schema_for!(Settings));
}

#[test]
fn projects_list_can_return_the_index_without_git_probes() {
    insta::assert_json_snapshot!("projects_list_params", schema_for!(ProjectsListParams));
    let legacy: ProjectsListParams = serde_json::from_value(serde_json::json!({})).unwrap();
    assert_eq!(legacy.refresh_git, None);
    assert_eq!(serde_json::to_value(legacy).unwrap(), serde_json::json!({}));
    let cached: ProjectsListParams = serde_json::from_value(serde_json::json!({ "refresh_git": false })).unwrap();
    assert_eq!(cached.refresh_git, Some(false));
}

#[test]
fn wire_examples_roundtrip() {
    let ev = ThreadEvent {
        seq: 7,
        thread_id: uuid::Uuid::nil(),
        turn_id: Some(uuid::Uuid::nil()),
        at: chrono::DateTime::parse_from_rfc3339("2026-09-02T00:00:00Z").unwrap().into(),
        payload: EventPayload::ApprovalResolved {
            approval_id: uuid::Uuid::nil(),
            decision: ApprovalDecision::Deny { reason: Some("no".into()) },
            answered_by: None,
        },
    };
    let json = serde_json::to_value(&ev).unwrap();
    assert_eq!(json["kind"], "approval_resolved");
    assert_eq!(json["decision"]["decision"], "deny");
    let back: ThreadEvent = serde_json::from_value(json).unwrap();
    assert_eq!(back.seq, 7);

    let part: ContentPart = serde_json::from_str(r#"{"type":"file_mention","path":"src/main.rs"}"#).unwrap();
    assert_eq!(part, ContentPart::FileMention { path: "src/main.rs".into() });
    let skill: ContentPart = serde_json::from_str(r#"{"type":"skill","name":"better-ui","path":"/skills/better-ui/SKILL.md"}"#).unwrap();
    assert_eq!(skill, ContentPart::Skill { name: "better-ui".into(), path: "/skills/better-ui/SKILL.md".into() });
    assert_eq!(serde_json::to_value(ProviderKind::ClaudeCode).unwrap(), "claude-code");
    assert_eq!(serde_json::to_value(PermissionMode::AcceptEdits).unwrap(), "accept-edits");

    let legacy_diff_params: ThreadsDiffParams = serde_json::from_value(serde_json::json!({ "thread_id": uuid::Uuid::nil() })).unwrap();
    assert!(legacy_diff_params.include_patch);
}

#[test]
fn named_steer_wire_shape_is_compatible_both_ways() {
    insta::assert_json_snapshot!("threads_steer_params", schema_for!(ThreadsSteerParams));
    let id = uuid::Uuid::now_v7();
    let thread_id = uuid::Uuid::now_v7();
    let turn_id = uuid::Uuid::now_v7();
    let message = serde_json::json!({ "parts": [{ "type": "text", "text": "also this" }] });
    // A steer naming its turn.
    let named: ThreadsSteerParams = serde_json::from_value(serde_json::json!({
        "id": id, "thread_id": thread_id, "message": message, "expected_turn_id": turn_id,
    }))
    .unwrap();
    assert_eq!(named.expected_turn_id, Some(turn_id));
    // An older client omits the field: today's behavior, and it stays absent.
    let unnamed: ThreadsSteerParams =
        serde_json::from_value(serde_json::json!({ "id": id, "thread_id": thread_id, "message": message })).unwrap();
    assert_eq!(unnamed.expected_turn_id, None);
    assert!(serde_json::to_value(&unnamed).unwrap().get("expected_turn_id").is_none());
    // An older daemon reads a named steer as a plain queued message: the
    // unknown field is stripped, never an error. The same holds on
    // `queue.add`, where the field is ignored on a queued follow-up.
    let queued: QueuedMessage = serde_json::from_value(serde_json::json!({
        "id": id, "thread_id": thread_id, "message": message, "expected_turn_id": turn_id,
    }))
    .unwrap();
    assert_eq!(queued.id, id);
    assert!(serde_json::to_value(&queued).unwrap().get("expected_turn_id").is_none());
}

#[test]
fn replay_ready_schema_is_stable() {
    insta::assert_json_snapshot!("events_subscribe_result", schema_for!(EventsSubscribeResult));
    insta::assert_json_snapshot!("events_ready_notification", schema_for!(EventsReadyNotification));
    let legacy: EventsSubscribeResult =
        serde_json::from_value(serde_json::json!({"subscription_id": uuid::Uuid::nil(), "head_seq": 7})).unwrap();
    assert!(!legacy.replay_ready);
}

#[test]
fn thread_file_read_schema_is_stable() {
    insta::assert_json_snapshot!(schema_for!(ThreadFileReadParams));
}

#[test]
fn thread_files_resolve_schema_is_stable() {
    insta::assert_json_snapshot!(schema_for!(ThreadFilesResolveParams));
    insta::assert_json_snapshot!(schema_for!(ThreadFilesResolveResult));
}

#[test]
fn notes_wire_shape_is_stable() {
    insta::assert_json_snapshot!("note_schema", schema_for!(Note));
    insta::assert_json_snapshot!("notes_changed_notification", schema_for!(NotesChangedNotification));
    let note = Note {
        summary: NoteSummary {
            id: uuid::Uuid::nil(),
            scope: NoteScope::Thread,
            project_id: Some(uuid::Uuid::nil()),
            thread_id: None,
            title: "Plan".into(),
            preview: "Ship it".into(),
            checklist: NoteChecklist { done: 1, total: 3 },
            pinned: false,
            revision: 2,
            created_at: chrono::DateTime::parse_from_rfc3339("2026-10-05T00:00:00Z").unwrap().into(),
            updated_at: chrono::DateTime::parse_from_rfc3339("2026-10-05T00:00:00Z").unwrap().into(),
            deleted_at: None,
            origin: None,
            created_by_thread: None,
            project_role: None,
            category: None,
            stale: None,
            undated: false,
        },
        body: "- [x] Ship it".into(),
    };
    let json = serde_json::to_value(&note).unwrap();
    assert_eq!(json["scope"], "thread");
    assert_eq!(json["body"], "- [x] Ship it", "body sits beside the summary fields");
    assert_eq!(json["checklist"], serde_json::json!({"done": 1, "total": 3}));
    assert!(
        json.get("thread_id").is_none()
            && json.get("deleted_at").is_none()
            && json.get("created_by_thread").is_none()
            && json.get("project_role").is_none(),
        "absent options are omitted"
    );
    assert_eq!(serde_json::from_value::<Note>(json).unwrap(), note);
    let mut brief = note.clone();
    brief.summary.scope = NoteScope::Project;
    brief.summary.project_role = Some(ProjectNoteRole::Brief);
    let json = serde_json::to_value(&brief).unwrap();
    assert_eq!(json["project_role"], "brief");
    assert_eq!(serde_json::from_value::<Note>(json).unwrap(), brief);
    let update: NotesUpdateParams =
        serde_json::from_value(serde_json::json!({"thread_id": uuid::Uuid::nil(), "expected_revision": 0})).unwrap();
    assert!(update.id.is_none() && update.body.is_none());
}

#[test]
fn pins_wire_shape_is_stable() {
    insta::assert_json_snapshot!("message_pin_schema", schema_for!(MessagePin));
    insta::assert_json_snapshot!("threads_pins_set_params", schema_for!(ThreadsPinsSetParams));
    assert_eq!(scope_for("threads.pins.set"), Some(Some(Scope::OrchestrationOperate)));
    let pin = MessagePin {
        message_id: uuid::Uuid::nil(),
        turn_id: uuid::Uuid::nil(),
        seq: 42,
        role: MessagePinRole::Assistant,
        preview: "Ship it".into(),
        pinned_at: chrono::DateTime::parse_from_rfc3339("2026-12-12T00:00:00Z").unwrap().into(),
        reverted: false,
    };
    let json = serde_json::to_value(&pin).unwrap();
    assert_eq!(json["role"], "assistant");
    assert!(json.get("reverted").is_none(), "a live pin omits the reverted flag");
    assert_eq!(serde_json::from_value::<MessagePin>(json).unwrap(), pin);
    let mut rewound = pin.clone();
    rewound.reverted = true;
    assert_eq!(serde_json::to_value(&rewound).unwrap()["reverted"], true);
}

#[test]
fn manual_unread_wire_shape_is_stable() {
    insta::assert_json_snapshot!("manual_unread_mark_schema", schema_for!(ManualUnreadMark));
    insta::assert_json_snapshot!("threads_unread_set_params", schema_for!(ThreadsUnreadSetParams));
    insta::assert_json_snapshot!("threads_unread_changed_notification", schema_for!(ThreadsUnreadChangedNotification));
    assert_eq!(scope_for("threads.unread.list"), Some(Some(Scope::OrchestrationRead)));
    assert_eq!(scope_for("threads.unread.set"), Some(Some(Scope::OrchestrationOperate)));
    let mark = ManualUnreadMark {
        thread_id: uuid::Uuid::nil(),
        device_id: "phone-1".into(),
        token: "mark-1".into(),
        marked_at: chrono::DateTime::parse_from_rfc3339("2026-12-12T00:00:00Z").unwrap().into(),
    };
    let json = serde_json::to_value(&mark).unwrap();
    assert_eq!(serde_json::from_value::<ManualUnreadMark>(json).unwrap(), mark);
    // A tokenless read receipt parses: the daemon, not the wire, refuses it.
    let clear: ThreadsUnreadSetParams =
        serde_json::from_value(serde_json::json!({"thread_id": uuid::Uuid::nil(), "device_id": "phone-1", "unread": false})).unwrap();
    assert!(clear.token.is_none());
}

#[test]
fn schedules_wire_shape_is_stable() {
    insta::assert_json_snapshot!("schedule_schema", schema_for!(Schedule));
    insta::assert_json_snapshot!("schedule_run_schema", schema_for!(ScheduleRun));
    insta::assert_json_snapshot!("peer_schedules_start_params", schema_for!(PeerSchedulesStartParams));
    insta::assert_json_snapshot!("peer_schedules_report_params", schema_for!(PeerSchedulesReportParams));
    insta::assert_json_snapshot!("peer_schedules_adopt_params", schema_for!(PeerSchedulesAdoptParams));
    insta::assert_json_snapshot!("schedules_move_params", schema_for!(SchedulesMoveParams));
    let timing: ScheduleTiming = serde_json::from_value(serde_json::json!({"kind": "weekly", "days": [1, 3], "time": "09:30"})).unwrap();
    assert_eq!(timing, ScheduleTiming::Weekly { days: vec![1, 3], time: "09:30".into() });
    // A draft from an older client gets the defaults: enabled, a new thread each run, run once after a miss.
    let draft: ScheduleDraft = serde_json::from_value(serde_json::json!({
        "prompt": "Check CI",
        "project_id": uuid::Uuid::nil(),
        "provider": {"kind": "codex", "instance": "default"},
        "machine": {"kind": "any"},
        "timing": {"kind": "cron", "expr": "0 9 * * *"},
    }))
    .unwrap();
    assert!(draft.enabled);
    assert_eq!((draft.thread_policy, draft.missed), (ScheduleThreadPolicy::NewEach, ScheduleMissed::RunOnce));
    // Delivery (#531) defaults to queue and is omitted at the default, so older paired machines
    // still decode every schedule row; steer-or-start is the only value that travels.
    assert_eq!(draft.delivery, ScheduleDelivery::Queue);
    assert!(serde_json::to_value(&draft).unwrap().get("delivery").is_none());
    let mut steering = draft.clone();
    steering.delivery = ScheduleDelivery::SteerOrStart;
    assert_eq!(serde_json::to_value(&steering).unwrap()["delivery"], "steer_or_start");
    assert_eq!(serde_json::to_value(SystemRowKind::Schedule).unwrap(), "schedule");
    assert_eq!(SCHEDULES_CHANGED_NOTIFICATION, "schedules.changed");
}

#[test]
fn task_items_wire_shape_is_stable() {
    insta::assert_json_snapshot!("task_item_schema", schema_for!(TaskItem));
    insta::assert_json_snapshot!("task_items_changed_notification", schema_for!(TaskItemsChangedNotification));
    insta::assert_json_snapshot!("task_items_followup_params", schema_for!(TaskItemsFollowupParams));
    let at: chrono::DateTime<chrono::Utc> = chrono::DateTime::parse_from_rfc3339("2026-10-05T00:00:00Z").unwrap().into();
    let task = TaskItem {
        id: uuid::Uuid::nil(),
        key: "ADE-14".into(),
        scope: TaskScope::Project,
        project_id: Some(uuid::Uuid::nil()),
        title: "Fix login".into(),
        body: "Redirect after sign in".into(),
        status: TaskStatus::NeedsReview,
        priority: 2,
        rank: 1024.0,
        note_ids: vec![uuid::Uuid::nil()],
        source_note_id: None,
        pending_followup: None,
        runs: vec![TaskRun {
            thread_id: uuid::Uuid::nil(),
            number: 1,
            provider: ProviderInstance::default_for(ProviderKind::ClaudeCode),
            model: None,
            started_at: at,
            ended_at: Some(at),
            state: TaskRunState::Completed,
            activity: None,
            diff: Some(TaskRunDiff { added: 12, removed: 3, files: 2 }),
            notes: vec![TaskRunNote { note_id: uuid::Uuid::nil(), revision: 4 }],
        }],
        revision: 1,
        created_at: at,
        updated_at: at,
        status_changed_at: at,
        created_by_thread: None,
    };
    let json = serde_json::to_value(&task).unwrap();
    assert_eq!(json["status"], "needs_review");
    assert_eq!(json["scope"], "project");
    assert_eq!(json["priority"], 2);
    assert_eq!(json["runs"][0]["state"], "completed");
    assert_eq!(json["runs"][0]["diff"], serde_json::json!({"added": 12, "removed": 3, "files": 2}));
    assert_eq!(json["runs"][0]["notes"][0]["revision"], 4);
    assert!(
        json.get("source_note_id").is_none() && json.get("pending_followup").is_none() && json.get("created_by_thread").is_none(),
        "absent options are omitted"
    );
    assert!(json["runs"][0].get("model").is_none() && json["runs"][0].get("activity").is_none());
    assert_eq!(serde_json::from_value::<TaskItem>(json).unwrap(), task);
    let update: TaskItemsUpdateParams = serde_json::from_value(serde_json::json!({"id": uuid::Uuid::nil()})).unwrap();
    assert!(update.status.is_none() && update.before_id.is_none());
    assert_eq!(serde_json::to_value(TaskStatus::Todo).unwrap(), "todo");
    assert_eq!(TaskItemsList::NAME, "tasks.items.list");
    assert_eq!(TASK_ITEMS_CHANGED_NOTIFICATION, "tasks.items.changed");
    let agent_task = TaskItem { created_by_thread: Some(uuid::Uuid::nil()), ..task };
    let json = serde_json::to_value(&agent_task).unwrap();
    assert_eq!(json["created_by_thread"], serde_json::json!(uuid::Uuid::nil()));
    assert_eq!(serde_json::from_value::<TaskItem>(json).unwrap(), agent_task);
    // The prompt-only send that mobile and the CLI use still parses; a full message is additive.
    let send: TaskItemsSendParams = serde_json::from_value(serde_json::json!({
        "id": uuid::Uuid::nil(), "provider": {"kind": "codex", "instance": "default"}, "prompt": "Fix it"
    }))
    .unwrap();
    assert_eq!((send.prompt.as_deref(), send.message.is_none()), (Some("Fix it"), true));
    let send: TaskItemsSendParams = serde_json::from_value(serde_json::json!({
        "id": uuid::Uuid::nil(), "provider": {"kind": "codex", "instance": "default"},
        "message": {"parts": [{"type": "text", "text": "Fix it"}]}
    }))
    .unwrap();
    assert!(send.prompt.is_none() && send.message.is_some_and(|message| message.parts.len() == 1));
    // The batch send defaults to separate runs; combined is named, and a result lists both lists.
    let batch: TaskItemsSendBatchParams = serde_json::from_value(serde_json::json!({
        "ids": [uuid::Uuid::nil()], "provider": {"kind": "codex", "instance": "default"}, "prompt": "Fix them"
    }))
    .unwrap();
    assert_eq!((batch.ids.len(), batch.mode), (1, TaskBatchMode::Separate));
    assert_eq!(serde_json::to_value(TaskBatchMode::Combined).unwrap(), "combined");
    assert_eq!(TaskItemsSendBatch::NAME, "tasks.items.send_batch");
    let result: TaskItemsSendBatchResult =
        serde_json::from_value(serde_json::json!({"started": [], "skipped": [{"id": uuid::Uuid::nil(), "reason": "Already running"}]}))
            .unwrap();
    assert_eq!(result.skipped[0].reason, "Already running");
}

#[test]
fn projects_changed_notification_is_stable() {
    insta::assert_json_snapshot!("projects_changed_notification", schema_for!(ProjectsChangedNotification));
}

#[test]
fn space_schema_is_stable() {
    insta::assert_json_snapshot!("space", schema_for!(Space));
}

#[test]
fn spaces_changed_notification_is_stable() {
    insta::assert_json_snapshot!("spaces_changed_notification", schema_for!(SpacesChangedNotification));
}

#[test]
fn sessions_scan_and_import_schemas_are_stable() {
    insta::assert_json_snapshot!("sessions_scan_changed_notification", schema_for!(SessionsScanChanged));
    insta::assert_json_snapshot!("sessions_import_progress_notification", schema_for!(SessionsImportProgress));
    insta::assert_json_snapshot!("sessions_import_finished_notification", schema_for!(SessionsImportFinished));
    insta::assert_json_snapshot!("sessions_import_all_params", schema_for!(SessionsImportAllParams));
}

#[test]
fn an_import_root_omitting_the_limit_means_fifty_and_null_means_all() {
    let omitted: SessionsImportRoot = serde_json::from_str(r#"{"root":"/r"}"#).unwrap();
    assert_eq!(omitted.limit, Some(50));
    let all: SessionsImportRoot = serde_json::from_str(r#"{"root":"/r","limit":null}"#).unwrap();
    assert_eq!(all.limit, None);
}

#[test]
fn group_project_wire_shape_is_stable() {
    insta::assert_json_snapshot!("projects_scan_repos_result", schema_for!(ProjectsScanReposResult));
    insta::assert_json_snapshot!("projects_members_status_result", schema_for!(ProjectsMembersStatusResult));
    insta::assert_json_snapshot!("threads_create_params", schema_for!(ThreadsCreateParams));
    insta::assert_json_snapshot!("git_status", schema_for!(GitStatus));
    insta::assert_json_snapshot!("pr_create_group_result", schema_for!(PrCreateGroupResult));
    insta::assert_json_snapshot!("threads_workspace_progress", schema_for!(ThreadsWorkspaceProgress));
    assert_eq!(THREADS_WORKSPACE_PROGRESS_NOTIFICATION, "threads.workspace_progress");

    insta::assert_json_snapshot!("threads_session_progress", schema_for!(ThreadsSessionProgress));
    assert_eq!(THREADS_SESSION_PROGRESS_NOTIFICATION, "threads.session_progress");
    let starting = serde_json::to_value(ThreadsSessionProgress {
        thread_id: uuid::Uuid::nil(),
        turn_id: uuid::Uuid::nil(),
        provider: ProviderKind::Antigravity,
        provider_name: None,
        phase: SessionStartupPhase::Starting,
        finished: false,
    })
    .unwrap();
    assert!(starting.get("provider_name").is_none());
    assert!(starting.get("finished").is_none());
    assert_eq!(starting["phase"], "starting");
    let finished = serde_json::to_value(ThreadsSessionProgress {
        thread_id: uuid::Uuid::nil(),
        turn_id: uuid::Uuid::nil(),
        provider: ProviderKind::Acp,
        provider_name: Some("Gemini CLI".into()),
        phase: SessionStartupPhase::Waking,
        finished: true,
    })
    .unwrap();
    assert_eq!(finished["provider_name"], "Gemini CLI");
    assert_eq!(finished["phase"], "waking");
    assert_eq!(finished["finished"], true);

    // A single project from an older daemon has none of the group fields, and
    // a single project still serializes without them.
    let at = "2026-10-24T00:00:00Z";
    let single: Project = serde_json::from_value(serde_json::json!({
        "id": uuid::Uuid::nil(), "name": "koko", "path": "/work/koko", "is_git": true,
        "brief_in_all_threads": false, "created_at": at, "updated_at": at,
    }))
    .unwrap();
    assert_eq!(single.kind, ProjectKind::Single);
    // Dependency seeding is on by default, including for payloads from older daemons.
    assert!(single.worktree_seed);
    let wire = serde_json::to_value(&single).unwrap();
    for key in ["kind", "members", "worktree_copy", "instructions_offer_dismissed", "worktree_seed"] {
        assert!(wire.get(key).is_none(), "{key} leaked into a single project");
    }
    let opted_out = Project { worktree_seed: false, ..single.clone() };
    assert_eq!(serde_json::to_value(&opted_out).unwrap()["worktree_seed"], false);

    let group: Project = serde_json::from_value(serde_json::json!({
        "id": uuid::Uuid::nil(), "name": "acme", "path": "/work/acme", "is_git": false,
        "brief_in_all_threads": false, "created_at": at, "updated_at": at,
        "kind": "group",
        "members": [
            { "path": "api", "name": "api", "status": "ok" },
            { "path": "web", "name": "web", "status": "not_git" },
        ],
        "worktree_copy": [".env", "docker-compose.yml"],
    }))
    .unwrap();
    assert_eq!(group.kind, ProjectKind::Group);
    assert_eq!(group.members[1].status, MemberStatus::NotGit);
    assert_eq!(serde_json::to_value(&group).unwrap()["kind"], "group");

    let event = EventPayload::OutsideRepoChanged {
        repos: vec![OutsideRepoChange {
            repo: "infra".into(),
            name: "infra".into(),
            source_path: "/work/acme/infra".into(),
            dirty_files: 2,
            head_moved: false,
        }],
    };
    let wire = serde_json::to_value(&event).unwrap();
    assert_eq!(wire["kind"], "outside_repo_changed");
    assert!(wire["repos"][0].get("head_moved").is_none());

    let progress: ThreadsWorkspaceProgress =
        serde_json::from_value(serde_json::json!({ "thread_id": uuid::Uuid::nil(), "done": 1, "total": 3, "current": "web" })).unwrap();
    assert_eq!(progress.current.as_deref(), Some("web"));
    assert!(!progress.finished && progress.percent.is_none(), "older payloads still read");
    let progress: ThreadsWorkspaceProgress = serde_json::from_value(serde_json::json!({
        "thread_id": uuid::Uuid::nil(), "done": 0, "total": 1, "name": "koko",
        "phase": "checking-out", "percent": 42, "items_done": 123, "items_total": 456,
        "bytes_done": 789, "finished": true
    }))
    .unwrap();
    assert_eq!(progress.name.as_deref(), Some("koko"));
    assert_eq!(progress.percent, Some(42));
    assert!(progress.finished);
    let pr: PrCreateGroupParams = serde_json::from_value(serde_json::json!({ "thread_id": uuid::Uuid::nil() })).unwrap();
    assert!(pr.commit_first && !pr.draft && pr.repos.is_none());
    assert_eq!(PrCreateGroup::NAME, "github.pr.create_group");
}

#[test]
fn network_schemas_are_stable() {
    insta::assert_json_snapshot!("network_status", schema_for!(NetworkStatus));
    insta::assert_json_snapshot!("network_op_body", schema_for!(OpBody));
    insta::assert_json_snapshot!("network_op_envelope", schema_for!(OpEnvelope));
    insta::assert_json_snapshot!("network_machine_card", schema_for!(MachineCard));
    insta::assert_json_snapshot!("network_found_machine", schema_for!(FoundMachine));
    insta::assert_json_snapshot!("network_route", schema_for!(Route));
    insta::assert_json_snapshot!("network_peer_presence", schema_for!(PeerPresence));
    insta::assert_json_snapshot!("network_origin", schema_for!(Origin));
    insta::assert_json_snapshot!("network_move_info", schema_for!(MoveInfo));
    insta::assert_json_snapshot!("network_repo_identity", schema_for!(ProjectRepoIdentity));
    insta::assert_json_snapshot!("network_machine_info", schema_for!(MachineInfo));
    insta::assert_json_snapshot!("network_doctor_report", schema_for!(DoctorReport));
}

#[test]
fn machine_utility_schemas_are_stable() {
    insta::assert_json_snapshot!("utilities_files_send_params", schema_for!(FilesSendParams));
    insta::assert_json_snapshot!("utilities_files_push_payload", schema_for!(FilesPushPayload));
    insta::assert_json_snapshot!("utilities_peer_files_begin_params", schema_for!(PeerFilesBeginParams));
    insta::assert_json_snapshot!("utilities_peer_files_begin_result", schema_for!(PeerFilesBeginResult));
    insta::assert_json_snapshot!("utilities_peer_files_chunk_params", schema_for!(PeerFilesChunkParams));
    insta::assert_json_snapshot!("utilities_files_progress", schema_for!(FilesProgress));
    insta::assert_json_snapshot!("utilities_files_received", schema_for!(FilesReceived));
    insta::assert_json_snapshot!("utilities_port_forward", schema_for!(PortForward));
    insta::assert_json_snapshot!("utilities_peer_ports_open_params", schema_for!(PeerPortsOpenParams));
    insta::assert_json_snapshot!("utilities_peer_ports_prepare_params", schema_for!(PeerPortsPrepareParams));
    insta::assert_json_snapshot!("utilities_peer_ports_prepare_result", schema_for!(PeerPortsPrepareResult));
    insta::assert_json_snapshot!("utilities_peer_ports_release_params", schema_for!(PeerPortsReleaseParams));
}

#[test]
fn skill_sync_schemas_are_stable() {
    insta::assert_json_snapshot!("skills_inventory", schema_for!(SkillInventory));
    insta::assert_json_snapshot!("skills_network_view", schema_for!(SkillsNetworkView));
    insta::assert_json_snapshot!("skills_copy_params", schema_for!(SkillsCopyParams));
    insta::assert_json_snapshot!("skills_copy_result", schema_for!(SkillsCopyResult));
    insta::assert_json_snapshot!("skills_copy_payload", schema_for!(SkillCopyPayload));
    insta::assert_json_snapshot!("skills_landed", schema_for!(SkillLanded));
    insta::assert_json_snapshot!("skills_conflict", schema_for!(SkillConflict));
}

#[test]
fn skill_homes_name_their_folders_and_readers() {
    for home in SkillHome::ALL {
        assert_eq!(serde_json::to_value(home).unwrap(), home.as_str());
        assert_eq!(SkillHome::parse(home.as_str()), Some(home));
        assert!(home.usual_path().starts_with("~/.") && home.usual_path().ends_with("skills"));
        assert!(!home.readers().is_empty());
    }
    // Every harness reads at least one home, and the cross-agent folder reaches more than one.
    for provider in ProviderKind::ALL {
        assert!(SkillHome::ALL.iter().any(|home| home.readers().contains(&provider)), "{provider} reads no home");
    }
    assert!(SkillHome::Agents.readers().len() > 1);
    assert_eq!(
        serde_json::to_value(PushDest::Skill {
            name: "x".into(),
            homes: vec![SkillHome::Agents],
            hash: "h".into(),
            replaces: vec![],
            replaces_ordinary: vec![]
        })
        .unwrap()["kind"],
        "skill"
    );
}

fn machine(id: &str) -> MachineDescriptor {
    MachineDescriptor {
        machine_id: id.into(),
        name: "satyamas".into(),
        os: "windows".into(),
        signing_key: "c2ln".into(),
        sealing_key: "c2VhbA==".into(),
        ts_node_id: Some("nABC".into()),
        ts_name: None,
        port: None,
    }
}

#[test]
fn an_operation_body_flattens_its_kind_and_keeps_unknown_kinds() {
    let body = OpBody {
        v: OP_VERSION,
        network_id: "net".into(),
        at: "2026-10-28T10:00:00Z".parse().unwrap(),
        lamport: 3,
        op: OpKind::Add { machine: machine("m2"), via: JoinVia::Found },
    };
    let json = serde_json::to_value(&body).unwrap();
    assert_eq!((json["kind"].as_str(), json["via"].as_str(), json["lamport"].as_u64()), (Some("add"), Some("found"), Some(3)));
    assert_eq!(json["machine"]["machine_id"], "m2");
    assert!(json["machine"].get("ts_name").is_none(), "absent options are omitted");
    assert_eq!(serde_json::from_value::<OpBody>(json).unwrap(), body);

    let set = OpBody { op: OpKind::Set { key: "machine.m2.paused".into(), value: serde_json::json!(true) }, ..body.clone() };
    assert_eq!(serde_json::from_str::<OpBody>(&serde_json::to_string(&set).unwrap()).unwrap(), set);
    let remove = OpBody { op: OpKind::Remove { machine_id: "m2".into(), ts_node_id: None, reason: RemoveReason::Stolen }, ..body };
    assert_eq!(serde_json::to_value(&remove).unwrap()["reason"], "stolen");

    // A kind from a newer build parses as Unknown instead of failing, so it can be kept and gossiped.
    let future =
        serde_json::json!({"v": 2, "network_id": "net", "at": "2026-10-28T10:00:00Z", "lamport": 9, "kind": "rotate_key", "extra": 1});
    let parsed: OpBody = serde_json::from_value(future).unwrap();
    assert_eq!((parsed.op, parsed.lamport), (OpKind::Unknown, 9));
}

#[test]
fn machine_scopes_are_kept_out_of_client_tokens() {
    assert!(Scope::ALL.contains(&Scope::NetworkAdmin) && Scope::ALL.contains(&Scope::NetworkRead));
    assert!(Scope::CLIENT.contains(&Scope::NetworkRead) && !Scope::CLIENT.contains(&Scope::NetworkAdmin));
    for scope in Scope::MACHINE {
        assert!(scope.is_machine() && !Scope::ALL.contains(&scope) && !Scope::CLIENT.contains(&scope), "{scope}");
        assert!(scope.as_str().starts_with("machine:"));
    }
    assert!(!Scope::MACHINE_DEFAULT.contains(&Scope::MachineClipboardAuto));
    assert!(!Scope::MACHINE_DEFAULT.contains(&Scope::MachineSecrets));
    assert!(!Scope::MACHINE_DEFAULT.contains(&Scope::MachineLogins));
    assert_eq!(Scope::MACHINE_DEFAULT.len() + 3, Scope::MACHINE.len());
    assert_eq!(Scope::from_capability("delegate"), Some(Scope::MachineDelegate));
    assert_eq!(Scope::from_capability("clipboard_auto"), Some(Scope::MachineClipboardAuto));
    assert_eq!((Scope::from_capability("peer"), Scope::from_capability("nope")), (None, None));
    assert_eq!(serde_json::to_value(Scope::MachineClipboardAuto).unwrap(), "machine_clipboard_auto");
    assert_eq!(serde_json::to_value(Scope::NetworkRead).unwrap(), "network_read");
}

#[test]
fn every_network_method_has_a_scope_and_peer_methods_need_a_machine_scope() {
    for method in METHODS.iter().filter(|m| m.name.starts_with("network.") || m.name.starts_with("machines.")) {
        // The relay page tickets use the relay's own caller scope: a web view with a device token opens them (ADE-99).
        if method.name.starts_with("network.relay_page.") {
            assert_eq!(method.scope, Some(Scope::OrchestrationRead), "{}", method.name);
            continue;
        }
        assert!(matches!(method.scope, Some(Scope::NetworkRead | Scope::NetworkAdmin)), "{}", method.name);
    }
    let peers: Vec<_> = METHODS.iter().filter(|m| m.name.starts_with("peer.")).collect();
    // Eight from N1; later packages add theirs (R1: delegate, delegation.get/cancel, git.bundle/import).
    assert!(peers.len() >= 8);
    assert!(peers.iter().all(|m| m.scope.is_some_and(Scope::is_machine)));
    assert_eq!(NetworkStatusMethod::NAME, "network.status");
    assert_eq!(NETWORK_CHANGED_NOTIFICATION, "network.changed");
    assert_eq!(NETWORK_MACHINE_CHANGED_NOTIFICATION, "network.machine.changed");
}

#[test]
fn an_older_daemon_info_and_project_still_parse_and_the_network_defaults_to_off() {
    let old: DaemonInfo = serde_json::from_value(serde_json::json!({
        "version": "0.18.0", "protocol_version": 1, "environment_id": "e", "hostname": "h", "os": "macos", "arch": "aarch64",
        "data_dir": "/d", "scopes": ["orchestration_read"], "started_at": "2026-10-28T10:00:00Z"
    }))
    .unwrap();
    assert_eq!((old.machine_id.as_str(), old.network_protocol, old.features.len()), ("", 0, 0));
    let settings: Settings = serde_json::from_value(serde_json::json!({})).unwrap();
    assert_eq!(
        settings.network,
        NetworkSettings {
            configured: false,
            enabled: false,
            port: DEFAULT_PORT,
            keep_reachable: true,
            keep_network_data: true,
            trusted_relays: None,
        }
    );
    // A settings file from before the default changed, saved with the network on, keeps it on.
    let saved: Settings = serde_json::from_value(serde_json::json!({ "network": { "enabled": true } })).unwrap();
    assert_eq!(
        saved.network,
        NetworkSettings {
            configured: true,
            enabled: true,
            port: DEFAULT_PORT,
            keep_reachable: true,
            keep_network_data: true,
            trusted_relays: None,
        }
    );
    assert_eq!(NETWORK_PROTOCOL, 1);
    assert_eq!(features::ALL.len(), 42);
}

#[test]
fn outbox_and_remote_delegation_schemas_are_stable() {
    insta::assert_json_snapshot!("outbox_item", schema_for!(OutboxItem));
    insta::assert_json_snapshot!("outbox_op", schema_for!(OutboxOp));
    insta::assert_json_snapshot!("outbox_remote_child", schema_for!(RemoteChild));
    insta::assert_json_snapshot!("peer_delegate_params", schema_for!(PeerDelegateParams));
    insta::assert_json_snapshot!("peer_delegate_result", schema_for!(PeerDelegateResult));
    insta::assert_json_snapshot!("peer_delegation_view", schema_for!(PeerDelegationView));
    insta::assert_json_snapshot!("peer_git_bundle_params", schema_for!(PeerGitBundleParams));
    insta::assert_json_snapshot!("peer_git_import_params", schema_for!(PeerGitImportParams));
}

#[test]
fn outbox_states_and_kinds_use_the_names_the_tables_check() {
    for (state, name) in [
        (OutboxState::Queued, "queued"),
        (OutboxState::Sending, "sending"),
        (OutboxState::Delivered, "delivered"),
        (OutboxState::Failed, "failed"),
        (OutboxState::Expired, "expired"),
        (OutboxState::Cancelled, "cancelled"),
    ] {
        assert_eq!(serde_json::to_value(state).unwrap(), name);
        assert_eq!(state.as_str(), name);
    }
    for kind in [
        OutboxKind::ThreadCreate,
        OutboxKind::ThreadSend,
        OutboxKind::Delegate,
        OutboxKind::FilesPush,
        OutboxKind::SettingsPatch,
        OutboxKind::SecretsPut,
        OutboxKind::Fork,
        OutboxKind::Move,
        OutboxKind::Provision,
        OutboxKind::SkillCopy,
        OutboxKind::PluginInstall,
        OutboxKind::ScheduleReport,
    ] {
        assert_eq!(serde_json::to_value(kind).unwrap(), kind.as_str());
    }
    assert!(OutboxState::Expired.is_settled() && !OutboxState::Sending.is_settled());
    assert_eq!(OUTBOX_EXPIRY_DAYS, 7);
}

#[test]
fn remote_child_states_map_to_the_status_the_tools_show() {
    assert_eq!(RemoteChildState::Pending.delegation_status(), DelegationStatus::Running);
    assert_eq!(RemoteChildState::Unreachable.delegation_status(), DelegationStatus::Failed);
    assert_eq!(RemoteChildState::Cancelled.delegation_status(), DelegationStatus::Cancelled);
    assert!(!RemoteChildState::Running.is_terminal() && RemoteChildState::Completed.is_terminal());
    assert_eq!(serde_json::to_value(RemoteChildState::Unreachable).unwrap(), "unreachable");
}

#[test]
fn plugin_declarations_and_confirmations_are_stable() {
    insta::assert_json_snapshot!("plugin_inventory", schema_for!(PluginInventory));
    insta::assert_json_snapshot!("plugins_copy_params", schema_for!(PluginsCopyParams));
    insta::assert_json_snapshot!("plugin_install_request", schema_for!(PluginInstallRequest));
}

#[test]
fn provision_member_plans_are_stable() {
    insta::assert_json_snapshot!("provision_plan", schema_for!(ProvisionPlan));
    insta::assert_json_snapshot!("provision_probe", schema_for!(PeerProvisionProbe));
    let older: PeerProvisionProbe = serde_json::from_value(serde_json::json!({
        "os": "linux", "suggested_path": "/home/me/group",
        "path_check": { "state": "free", "path": "/home/me/group", "message": "New folder" }
    }))
    .unwrap();
    assert!(older.members.is_empty(), "older peers do not report member mappings");
}

#[test]
fn network_setup_preserves_legacy_choices_and_roundtrips_new_defaults() {
    let fresh = NetworkSettings::default();
    assert!(!fresh.configured);
    assert_eq!(serde_json::from_value::<NetworkSettings>(serde_json::to_value(&fresh).unwrap()).unwrap(), fresh);
    for enabled in [false, true] {
        let old: NetworkSettings = serde_json::from_value(serde_json::json!({"enabled": enabled})).unwrap();
        assert!(old.configured, "legacy choices are never overridden automatically");
        assert_eq!(old.enabled, enabled);
    }
    let absent: Settings = serde_json::from_value(serde_json::json!({})).unwrap();
    assert!(!absent.network.configured);
    let params: NetworkSetEnabledParams = serde_json::from_value(serde_json::json!({"enabled": true})).unwrap();
    assert!(!params.only_if_unconfigured);
}

#[test]
fn spaces_sync_contract_is_stable() {
    insta::assert_json_snapshot!("spaces_place_params", schema_for!(SpacesPlaceParams));
    insta::assert_json_snapshot!("spaces_list_result", schema_for!(SpacesListResult));
    insta::assert_json_snapshot!("peer_spaces_sync_params", schema_for!(PeerSpacesSyncParams));
    insta::assert_json_snapshot!("peer_spaces_sync_result", schema_for!(PeerSpacesSyncResult));
    insta::assert_json_snapshot!("peer_space_logo_params", schema_for!(PeerSpaceLogoParams));
    insta::assert_json_snapshot!("peer_space_logo_result", schema_for!(PeerSpaceLogoResult));
}

#[test]
fn problem_schema_is_stable() {
    insta::assert_json_snapshot!("problem_schema", schema_for!(Problem));
}

/// An RPC error with `data.problem`: the shape every client reads to show plain words and a fix.
#[test]
fn rpc_error_problem_wire_example() {
    let problem = Problem::new(ProblemKind::ToolMissing, "run gh: program not found")
        .with_subject("gh")
        .with_copy("Install GitHub CLI", "Koko uses your own GitHub sign-in through the GitHub CLI (gh).")
        .with_action(ProblemAction::new("install_tool", "Install GitHub CLI").with_params(serde_json::json!({ "tool": "gh" })))
        .with_secondary(ProblemAction::retry("Check again"));
    let error = RpcError::new(codes::PROVIDER_UNAVAILABLE, "The GitHub CLI (gh) isn't installed.")
        .with_data(serde_json::json!({ "kind": "fork_queued" }))
        .with_problem(&problem);
    insta::assert_json_snapshot!("rpc_error_problem", error);
    assert_eq!(error.problem(), Some(problem));
    // Other `data` fields stay next to the problem.
    assert_eq!(error.data.as_ref().unwrap()["kind"], "fork_queued");

    // An error without one gets a problem from its code, with the message as the detail.
    let plain = RpcError::invalid_params("missing field `thread_id`").ensure_problem().problem().unwrap();
    assert_eq!((plain.kind, plain.detail.as_deref()), (ProblemKind::InvalidInput, Some("invalid params: missing field `thread_id`")));
    assert!(!plain.retryable);
    assert_eq!(RpcError::not_found("terminal").ensure_problem().problem().unwrap().kind, ProblemKind::NotFound);
    assert_eq!(RpcError::method_not_found("x.y").ensure_problem().problem().unwrap().kind, ProblemKind::UpdateNeeded);
    assert_eq!(RpcError::internal("boom").ensure_problem().problem().unwrap().kind, ProblemKind::Internal);
    // One already there is kept.
    assert_eq!(error.clone().ensure_problem().problem().unwrap().kind, ProblemKind::ToolMissing);

    // A very long detail (a command quoting a whole PR body) is cut.
    let long = Problem::new(ProblemKind::Internal, "é".repeat(PROBLEM_DETAIL_MAX));
    assert!(long.detail.unwrap().len() <= PROBLEM_DETAIL_MAX + '…'.len_utf8());
}

#[test]
fn access_exposure_settings_and_params_stay_backward_compatible() {
    let legacy_settings: AccessSettings = serde_json::from_value(serde_json::json!({ "tailscale": true })).unwrap();
    assert!(legacy_settings.tailscale);
    assert_eq!(legacy_settings.tailscale_mode, TailscaleAccessMode::MagicDnsWs);
    assert_eq!(legacy_settings.tailscale_serve_port, None);

    let legacy_params: ExposureSetParams = serde_json::from_value(serde_json::json!({ "tailscale": true })).unwrap();
    assert!(legacy_params.tailscale);
    assert_eq!(legacy_params.mode, None);

    let https_params = ExposureSetParams { tailscale: true, mode: Some(TailscaleAccessMode::MagicDnsHttps) };
    let encoded = serde_json::to_value(&https_params).unwrap();
    assert_eq!(encoded, serde_json::json!({ "tailscale": true, "mode": "magic_dns_https" }));
    let decoded: ExposureSetParams = serde_json::from_value(encoded).unwrap();
    assert_eq!(decoded.mode, Some(TailscaleAccessMode::MagicDnsHttps));
}

#[test]
fn project_roots_contract_is_stable() {
    // #997: additional folders. Both methods must be registered with these scopes, and the
    // shapes are a contract with desktop and mobile clients of either age.
    assert_eq!(scope_for("projects.roots.preview"), Some(Some(Scope::OrchestrationRead)));
    assert_eq!(scope_for("projects.roots.apply"), Some(Some(Scope::OrchestrationOperate)));
    assert_eq!(scope_for("projects.locate_main"), Some(Some(Scope::OrchestrationOperate)));
    insta::assert_json_snapshot!("project_root", schema_for!(ProjectRoot));
    insta::assert_json_snapshot!("projects_roots_preview_params", schema_for!(ProjectsRootsPreviewParams));
    insta::assert_json_snapshot!("projects_roots_preview_result", schema_for!(ProjectsRootsPreviewResult));
    insta::assert_json_snapshot!("projects_roots_apply_params", schema_for!(ProjectsRootsApplyParams));
    insta::assert_json_snapshot!("projects_locate_main_params", schema_for!(ProjectsLocateMainParams));
    insta::assert_json_snapshot!("root_issue", schema_for!(RootIssue));
}

#[test]
fn a_project_from_an_older_daemon_reads_with_no_additional_folders() {
    // Missing new fields are legacy defaults, never a deletion.
    let legacy = serde_json::json!({
        "id": "0196c5d6-0000-7000-8000-000000000001",
        "name": "web",
        "path": "/work/web",
        "is_git": true,
        "created_at": "2026-01-01T00:00:00Z",
        "updated_at": "2026-01-01T00:00:00Z"
    });
    let project: Project = serde_json::from_value(legacy.clone()).unwrap();
    assert!(project.roots.is_empty());
    assert_eq!(project.roots_revision, 0);
    let back = serde_json::to_value(&project).unwrap();
    assert!(back.get("roots").is_none() && back.get("roots_revision").is_none(), "{back}");
}

#[test]
fn swarm_wire_shape_is_stable() {
    assert_eq!(scope_for("threads.swarm.get"), Some(Some(Scope::OrchestrationRead)));
    insta::assert_json_snapshot!("threads_swarm_get_params", schema_for!(ThreadsSwarmGetParams));
    insta::assert_json_snapshot!("threads_swarm_get_result", schema_for!(ThreadsSwarmGetResult));
    let snapshot = ThreadSwarmSnapshot {
        id: "ec34f5b3-5e4e-41f1-8c05-37153f062dde".into(),
        title: "API refactor".into(),
        provider: ProviderKind::Antigravity,
        head: 3,
        created_at: Some("2026-12-28T10:00:00Z".into()),
        plan: Some(SwarmPlan {
            goal: Some(SwarmGoal { title: "Ship swarm view".into(), line: "Show board and roster cleanly.".into() }),
            tasks: std::collections::BTreeMap::from([("schema".into(), "Define protocol types".into())]),
            threads: vec![SwarmPlanThread {
                id: "t-schema".into(),
                title: "Protocol types".into(),
                goal: "Match client and daemon wire shapes.".into(),
                tasks: vec!["schema".into()],
            }],
        }),
        overview: None,
        channels: vec![],
        members: vec![SwarmMember {
            name: "schema".into(),
            role: "worker".into(),
            conversation_id: "d428df9b-ea39-46dc-868c-37cd8aae26ea".into(),
            thread_id: Some(uuid::Uuid::nil()),
            model: Some("gemini-helium-high".into()),
            status: SwarmMemberStatus::Working,
            wake_mode: Some("mentions".into()),
            workspace_mode: Some("inherit".into()),
            steps: 12,
            posts: 1,
            unread: 0,
            last_read_seq: 3,
            last_post_seq: 2,
            last_post_time: Some("2026-12-28 17:42:00".into()),
            activity: Some("Running unit tests".into()),
            activity_kind: Some("tool".into()),
            failure: None,
            channels: vec![],
        }],
        messages: vec![SwarmMessage {
            seq: 2,
            agent: "schema".into(),
            text: "@coordinator [done] Types ready".into(),
            time: Some("2026-12-28 17:42:00".into()),
            kind: None,
            channel: "main".into(),
            mentions: vec!["coordinator".into()],
            all: false,
            done: true,
        }],
        attention: vec![SwarmAttentionItem {
            id: "sys-schema-quota".into(),
            kind: SwarmAttentionKind::Quota,
            member: Some("schema".into()),
            conversation_id: Some("d428df9b-ea39-46dc-868c-37cd8aae26ea".into()),
            thread_id: Some(uuid::Uuid::nil()),
            text: "schema: last step failed (quota)".into(),
            detail: Some("RESOURCE_EXHAUSTED".into()),
            since_ms: None,
        }],
    };
    let result = ThreadsSwarmGetResult { swarm: Some(snapshot), unchanged: false, etag: Some("etag-1".into()) };
    let encoded = serde_json::to_value(&result).unwrap();
    assert_eq!(encoded["swarm"]["members"][0]["status"], "working");
    assert_eq!(encoded["swarm"]["messages"][0]["done"], true);
    let decoded: ThreadsSwarmGetResult = serde_json::from_value(encoded).unwrap();
    assert_eq!(decoded, result);

    let unchanged: ThreadsSwarmGetResult = serde_json::from_value(serde_json::json!({ "unchanged": true, "etag": "etag-1" })).unwrap();
    assert!(unchanged.unchanged && unchanged.swarm.is_none());
}
