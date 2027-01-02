// Included inside orchestrator::tests to reuse the native-session fixture.
fn add_test_account(fixture: &Fixture, kind: ProviderKind, id: &str) {
    let mut settings = fixture.orchestrator.inner.settings.get();
    let provider = settings.providers.entry(kind).or_default();
    provider
        .accounts
        .insert(id.into(), ProviderAccount { name: id.into(), directory: fixture.root.join(id).to_string_lossy().into_owned(), ..Default::default() });
    fixture.orchestrator.inner.settings.set(settings).unwrap();
}

#[test]
fn quota_recovery_requires_the_latest_interrupted_turn_and_its_own_report() {
    use crate::orchestrator::accounts;
    use chrono::Utc;
    let now = 1_800_000_000;
    let turn = Uuid::now_v7();
    let start = EventPayload::TurnStarted { message_id: Uuid::now_v7(), message: UserMessage::text("task"), interaction_mode: Default::default() };
    let report = EventPayload::ProviderUsageUpdated {
        usage: ProviderUsage {
            context: None,
            limits: Some(vec![UsageLimit {
                name: "Weekly".into(),
                used_percent: 100.0,
                window_minutes: Some(10080),
                resets_at: Some(now + 60),
                resets_text: None,
            }]),
            prompt_cache: None,
        },
    };
    let failed = EventPayload::TurnFailed { error: "Request could not complete".into(), problem: None, usage: None, cost_usd: None };
    let completed = |stop_reason| EventPayload::TurnCompleted {
        stop_reason,
        usage: Usage::default(),
        cost_usd: None,
        duration_ms: 0,
        terminal_message_id: None,
        quiet: false,
    };
    let events = |payloads: Vec<EventPayload>| {
        payloads
            .into_iter()
            .enumerate()
            .map(|(index, payload)| ThreadEvent {
                seq: index as i64 + 1,
                thread_id: Uuid::nil(),
                turn_id: Some(turn),
                at: Utc::now(),
                payload,
            })
            .collect::<Vec<_>>()
    };
    let reported_failure = events(vec![start.clone(), report.clone(), failed.clone()]);
    assert!(accounts::quota_limited_turn(ThreadStatus::Failed, &reported_failure, now));
    assert!(!accounts::quota_limited_turn(ThreadStatus::Running, &reported_failure, now));
    assert!(!accounts::quota_limited_turn(ThreadStatus::AwaitingApproval, &reported_failure, now));
    assert!(!accounts::quota_limited_turn(ThreadStatus::Failed, &reported_failure, now + 60));
    assert!(!accounts::quota_limited_turn(
        ThreadStatus::Idle,
        &events(vec![start.clone(), report.clone(), completed(StopReason::Completed)]),
        now
    ));
    assert!(accounts::quota_limited_turn(
        ThreadStatus::Idle,
        &events(vec![start.clone(), report.clone(), completed(StopReason::Interrupted)]),
        now
    ));
    assert!(!accounts::quota_limited_turn(ThreadStatus::Failed, &events(vec![start.clone(), failed.clone()]), now));
    assert!(accounts::quota_limited_turn(
        ThreadStatus::Failed,
        &events(vec![start.clone(), EventPayload::TurnFailed { error: "5-hour usage limit reached".into(), problem: None, usage: None, cost_usd: None }]),
        now
    ));
    assert!(!accounts::quota_limited_turn(
        ThreadStatus::Failed,
        &events(vec![start.clone(), EventPayload::TurnFailed { error: "Connection rate limit exceeded".into(), problem: None, usage: None, cost_usd: None }]),
        now
    ));

    let mut newer = reported_failure.clone();
    let next_turn = Uuid::now_v7();
    for payload in [start.clone(), failed] {
        newer.push(ThreadEvent { seq: newer.len() as i64 + 1, thread_id: Uuid::nil(), turn_id: Some(next_turn), at: Utc::now(), payload });
    }
    assert!(!accounts::quota_limited_turn(ThreadStatus::Failed, &newer, now));
    let mut resumed = reported_failure.clone();
    resumed.extend(events(vec![EventPayload::TurnResumed]));
    assert!(!accounts::quota_limited_turn(ThreadStatus::Idle, &resumed, now));
    let mut switched = reported_failure;
    switched.extend(events(vec![EventPayload::SessionTransitioned {
        from: ProviderInstance::default_for(ProviderKind::Codex),
        to: ProviderInstance { kind: ProviderKind::Codex, instance: "work".into() },
        native_resume: false,
        text: "Switched account".into(),
        handoff_summary: None,
        handoff_source: None,
        carried_facts: None,
    }]));
    assert!(!accounts::quota_limited_turn(ThreadStatus::Failed, &switched, now));
}

#[test]
fn target_quota_evidence_matches_full_history_after_each_transition() {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Idle);
    let turn = Uuid::now_v7();
    let other_turn = Uuid::now_v7();
    let start = || EventPayload::TurnStarted { message_id: Uuid::now_v7(), message: UserMessage::text("task"), interaction_mode: Default::default() };
    for (owner, payload) in [
        (turn, start()),
        (turn, EventPayload::TurnFailed { error: "5-hour usage limit reached".into(), problem: None, usage: None, cost_usd: None }),
        (other_turn, EventPayload::ProviderNotice { level: NoticeLevel::Info, text: "unrelated".repeat(10_000), data: None, problem: None }),
        (turn, EventPayload::TurnResumed),
        (turn, EventPayload::TurnFailed { error: "weekly quota".into(), problem: None, usage: None, cost_usd: None }),
        (other_turn, start()),
        (turn, EventPayload::TurnFailed { error: "weekly quota".into(), problem: None, usage: None, cost_usd: None }),
        (other_turn, EventPayload::TurnFailed { error: "weekly quota".into(), problem: None, usage: None, cost_usd: None }),
        (turn, EventPayload::SessionTransitioned {
            from: thread.provider.clone(), to: thread.provider.clone(), native_resume: false, text: "transition".into(),
            handoff_summary: None, handoff_source: None, carried_facts: None,
        }),
    ] {
        fixture.orchestrator.emit(thread.id, Some(owner), payload).unwrap();
        let all = fixture.orchestrator.inner.store.events_for_thread(thread.id).unwrap();
        assert_eq!(fixture.orchestrator.thread_target(thread.id).unwrap().quota_limited,
            crate::orchestrator::accounts::quota_limited_turn(thread.status, &all, chrono::Utc::now().timestamp()));
    }
}

#[tokio::test]
async fn successful_quota_report_does_not_authorize_switch_continue() {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Idle);
    add_test_account(&fixture, thread.provider.kind, "work");
    let turn = Uuid::now_v7();
    for payload in [
        EventPayload::TurnStarted { message_id: Uuid::now_v7(), message: UserMessage::text("finished task"), interaction_mode: Default::default() },
        EventPayload::ProviderUsageUpdated {
            usage: ProviderUsage {
                context: None,
                limits: Some(vec![UsageLimit { name: "5 hours".into(), used_percent: 100.0, window_minutes: Some(300), resets_at: None, resets_text: None }]),
                prompt_cache: None,
            },
        },
        EventPayload::TurnCompleted {
            stop_reason: StopReason::Completed,
            usage: Usage::default(),
            cost_usd: None,
            duration_ms: 0,
            terminal_message_id: None,
            quiet: false,
        },
    ] {
        fixture.orchestrator.emit(thread.id, Some(turn), payload).unwrap();
    }
    assert!(!fixture.orchestrator.thread_target(thread.id).unwrap().quota_limited);
    assert!(
        fixture
            .orchestrator
            .switch_continue(methods::ThreadsSwitchContinueParams {
                thread_id: thread.id,
                provider: Some(ProviderInstance { kind: thread.provider.kind, instance: "work".into() }),
                message_id: Uuid::now_v7(),
            })
            .await
            .is_err()
    );
    assert_eq!(fixture.orchestrator.thread_target(thread.id).unwrap().target.provider, thread.provider);
}

#[tokio::test]
async fn account_selection_does_not_mutate_running_session_and_invalid_selection_is_atomic() {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Running);
    add_test_account(&fixture, thread.provider.kind, "work");
    let target =
        SessionTarget { provider: ProviderInstance { kind: thread.provider.kind, instance: "work".into() }, model: None, effort: None };
    let selected = fixture
        .orchestrator
        .set_thread_target(methods::ThreadTargetParams { thread_id: thread.id, target: target.clone(), inherit_account: false })
        .await
        .unwrap();
    assert_eq!(selected.target, target);
    assert!(selected.account_override);
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().provider, thread.provider);
    let invalid = SessionTarget { provider: ProviderInstance { instance: "missing".into(), ..target.provider }, ..target };
    assert!(
        fixture
            .orchestrator
            .set_thread_target(methods::ThreadTargetParams { thread_id: thread.id, target: invalid, inherit_account: false })
            .await
            .is_err()
    );
    assert_eq!(fixture.orchestrator.thread_target(thread.id).unwrap().target.provider.instance, "work");
}

#[tokio::test]
async fn archived_thread_refuses_a_model_change_but_cancel_still_clears_the_arm() {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Idle);
    let pick = |model: &str| SessionTarget { provider: thread.provider.clone(), model: Some(model.into()), effort: None };
    // Arm a model pick, then archive: the arm survives, a new pick does not.
    fixture
        .orchestrator
        .set_thread_target(methods::ThreadTargetParams { thread_id: thread.id, target: pick("sonnet"), inherit_account: true })
        .await
        .unwrap();
    let mut archived = fixture.store.thread_get(thread.id).unwrap().unwrap();
    archived.status = ThreadStatus::Archived;
    fixture.store.thread_upsert(&archived).unwrap();
    let error = fixture
        .orchestrator
        .set_thread_target(methods::ThreadTargetParams { thread_id: thread.id, target: pick("opus"), inherit_account: true })
        .await
        .unwrap_err();
    assert_eq!(error.to_string(), "Unarchive this conversation before changing its agent or model.");
    assert_eq!(fixture.orchestrator.thread_target(thread.id).unwrap().target, pick("sonnet"), "the armed pick is untouched");
    let row = fixture.store.thread_get(thread.id).unwrap().unwrap();
    assert_eq!(row.status, ThreadStatus::Archived);
    assert_eq!(row.model, None);
    // Cancel picks exactly what the thread runs, so it still clears the arm.
    let settled = fixture
        .orchestrator
        .set_thread_target(methods::ThreadTargetParams {
            thread_id: thread.id,
            target: SessionTarget { provider: thread.provider.clone(), model: None, effort: None },
            inherit_account: true,
        })
        .await
        .unwrap();
    assert_eq!(settled.target.model, None);
    assert!(fixture.store.meta_get(&format!("target:{}", thread.id)).unwrap().is_none_or(|saved| saved.is_empty()));

    // An empty archived thread would switch in place, so it refuses too.
    let mut empty = fixture.thread(ThreadStatus::Archived);
    empty.provider_session_id = None;
    fixture.store.thread_upsert(&empty).unwrap();
    assert!(
        fixture
            .orchestrator
            .set_thread_target(methods::ThreadTargetParams {
                thread_id: empty.id,
                target: SessionTarget { provider: empty.provider.clone(), model: Some("sonnet".into()), effort: None },
                inherit_account: true,
            })
            .await
            .is_err()
    );
    let row = fixture.store.thread_get(empty.id).unwrap().unwrap();
    assert_eq!(row.status, ThreadStatus::Archived);
    assert_eq!(row.model, None);
}

#[tokio::test]
async fn removing_an_account_resets_thread_overrides_and_signed_out_accounts_fail_fast() {
    let fixture = Fixture::new();
    let mut thread = fixture.thread(ThreadStatus::Idle);
    let kind = thread.provider.kind;
    add_test_account(&fixture, kind, "work");
    let work = ProviderInstance { kind, instance: "work".into() };
    fixture
        .orchestrator
        .set_thread_target(methods::ThreadTargetParams {
            thread_id: thread.id,
            target: SessionTarget { provider: work.clone(), model: None, effort: None },
            inherit_account: false,
        })
        .await
        .unwrap();
    assert!(fixture.orchestrator.thread_target(thread.id).unwrap().account_override);

    fixture.orchestrator.mark_account_signed_out(&work, true).unwrap();
    let error = fixture
        .orchestrator
        .admit_target(&mut thread, SessionTarget { provider: work.clone(), model: None, effort: None })
        .unwrap_err();
    assert_eq!(error.to_string(), "work is signed out. Sign in again in Settings › Accounts.");

    assert_eq!(fixture.orchestrator.clear_account_overrides(&work).unwrap(), 1);
    let mut settings = fixture.orchestrator.inner.settings.get();
    settings.providers.get_mut(&kind).unwrap().accounts.clear();
    fixture.orchestrator.inner.settings.set(settings).unwrap();
    let target = fixture.orchestrator.thread_target(thread.id).unwrap();
    assert!(!target.account_override, "the thread follows defaults again");
    assert_eq!(target.target.provider.instance, "default");
    assert_eq!(fixture.orchestrator.running_turns_on(&work).await, 0);
}

#[test]
fn a_default_change_moves_only_threads_that_never_ran_and_account_return_restores_native_identity() {
    let fixture = Fixture::new();
    let mut thread = fixture.thread(ThreadStatus::Idle);
    let kind = thread.provider.kind;
    add_test_account(&fixture, thread.provider.kind, "work");
    let mut settings = fixture.orchestrator.inner.settings.get();
    settings.providers.entry(thread.provider.kind).or_default().default_account = Some("work".into());
    fixture.orchestrator.inner.settings.set(settings).unwrap();
    // A thread that already ran keeps its account and native session when the default changes (#21)...
    let kept = fixture.orchestrator.thread_target(thread.id).unwrap();
    assert_eq!(kept.target.provider.instance, "default");
    assert_eq!(kept.native_session_id.as_deref(), Some("provider-session"));
    assert_eq!(fixture.orchestrator.resolved_provider(&thread).unwrap().instance, "default");
    // ...and one that never ran follows the new default.
    let fresh = Thread { provider_session_id: None, ..thread.clone() };
    fixture.store.thread_upsert(&fresh).unwrap();
    let next = fixture.orchestrator.thread_target(thread.id).unwrap();
    assert_eq!(next.target.provider.instance, "work");
    assert!(!next.account_override);
    fixture.store.thread_upsert(&thread).unwrap();
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().provider.instance, "default");
    fixture.orchestrator.admit_target(&mut thread, next.target).unwrap();
    assert!(thread.provider_session_id.is_none());
    thread.provider_session_id = Some("work-native".into());
    fixture
        .orchestrator
        .admit_target(&mut thread, SessionTarget { provider: ProviderInstance::default_for(kind), model: None, effort: None })
        .unwrap();
    assert_eq!(thread.provider_session_id.as_deref(), Some("provider-session"));
    fixture
        .orchestrator
        .admit_target(
            &mut thread,
            SessionTarget { provider: ProviderInstance { kind, instance: "work".into() }, model: None, effort: None },
        )
        .unwrap();
    assert_eq!(thread.provider_session_id.as_deref(), Some("work-native"));
    assert_eq!(thread.cwd, fixture.project.path);
}

#[tokio::test]
async fn queued_input_retains_the_account_selected_when_it_was_queued() {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Running);
    add_test_account(&fixture, thread.provider.kind, "work");
    let work =
        SessionTarget { provider: ProviderInstance { kind: thread.provider.kind, instance: "work".into() }, model: None, effort: None };
    fixture
        .orchestrator
        .set_thread_target(methods::ThreadTargetParams { thread_id: thread.id, target: work.clone(), inherit_account: false })
        .await
        .unwrap();
    let id = Uuid::now_v7();
    fixture
        .orchestrator
        .enqueue(methods::QueuedMessage { id, thread_id: thread.id, message: UserMessage::text("keep my target"), paused: false })
        .unwrap();
    fixture
        .orchestrator
        .set_thread_target(methods::ThreadTargetParams {
            thread_id: thread.id,
            target: SessionTarget { provider: thread.provider, model: None, effort: None },
            inherit_account: false,
        })
        .await
        .unwrap();
    let saved: SessionTarget = serde_json::from_str(&fixture.store.meta_get(&format!("queue_target:{id}")).unwrap().unwrap()).unwrap();
    assert_eq!(saved, work);
}

#[tokio::test]
async fn permission_request_is_pending_during_active_turn_and_applies_at_idle() {
    let fixture = Fixture::new();
    let mut thread = fixture.thread(ThreadStatus::Running);
    let result = fixture
        .orchestrator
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
        .unwrap();
    assert_eq!(result.permission_mode, PermissionMode::Supervised);
    assert_eq!(fixture.orchestrator.thread_target(thread.id).unwrap().pending_permission_mode, Some(PermissionMode::FullAccess));
    thread.status = ThreadStatus::Idle;
    fixture.store.thread_upsert(&thread).unwrap();
    let applied = fixture.orchestrator.apply_pending_permission(thread.id, false).await.unwrap();
    assert_eq!(applied.permission_mode, PermissionMode::FullAccess);
    assert!(fixture.orchestrator.thread_target(thread.id).unwrap().pending_permission_mode.is_none());
}

#[tokio::test]
async fn pending_permission_during_active_turn_is_canceled_by_restoring_current_mode() {
    let fixture = Fixture::new();
    let mut thread = fixture.thread(ThreadStatus::Running);
    thread.permission_mode = PermissionMode::FullAccess;
    fixture.store.thread_upsert(&thread).unwrap();
    let result = fixture
        .orchestrator
        .update_session_fields(methods::ThreadsUpdateParams {
            thread_id: thread.id,
            title: None,
            pinned: None,
            permission_mode: Some(PermissionMode::Auto),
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
        .unwrap();
    assert_eq!(result.permission_mode, PermissionMode::FullAccess);
    assert_eq!(fixture.orchestrator.thread_target(thread.id).unwrap().pending_permission_mode, Some(PermissionMode::Auto));

    let canceled = fixture
        .orchestrator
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
        .unwrap();
    assert_eq!(canceled.permission_mode, PermissionMode::FullAccess);
    assert!(fixture.orchestrator.thread_target(thread.id).unwrap().pending_permission_mode.is_none());
    assert!(fixture.store.meta_get(&format!("pending_permission:{}", thread.id)).unwrap().as_deref().unwrap_or("").is_empty());
    assert!(fixture.store.meta_get(&format!("pending_permission_target:{}", thread.id)).unwrap().as_deref().unwrap_or("").is_empty());

    thread.status = ThreadStatus::Idle;
    fixture.store.thread_upsert(&thread).unwrap();
    let applied = fixture.orchestrator.apply_pending_permission(thread.id, false).await.unwrap();
    assert_eq!(applied.permission_mode, PermissionMode::FullAccess);
}

#[tokio::test]
async fn quota_continuation_retry_uses_existing_admission_receipt_without_switching_again() {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Running);
    let message_id = Uuid::now_v7();
    let turn_id = Uuid::now_v7();
    fixture
        .orchestrator
        .emit(thread.id, Some(turn_id), EventPayload::TurnStarted { message_id, message: UserMessage::text("continuation"), interaction_mode: Default::default() })
        .unwrap();
    fixture
        .store
        .meta_set(
            &format!("quota_continue:{message_id}"),
            &serde_json::to_string(&methods::ThreadsSwitchContinueParams {
                thread_id: thread.id,
                provider: Some(ProviderInstance { kind: thread.provider.kind, instance: "missing".into() }),
                message_id,
            })
            .unwrap(),
        )
        .unwrap();
    let result = fixture
        .orchestrator
        .switch_continue(methods::ThreadsSwitchContinueParams {
            thread_id: thread.id,
            provider: Some(ProviderInstance { kind: thread.provider.kind, instance: "missing".into() }),
            message_id,
        })
        .await
        .unwrap();
    assert_eq!(result.turn_id, turn_id);
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().provider, thread.provider);
    assert_eq!(fixture.store.events_for_thread(thread.id).unwrap().len(), 1);
}

#[tokio::test]
async fn permission_restart_waits_for_workspace_and_send_admission_in_consistent_order() {
    let fixture = Fixture::new();
    let thread = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Codex);
    fixture
        .orchestrator
        .inner
        .store
        .meta_set(&format!("pending_permission:{}", thread.id), &serde_json::to_string(&PermissionMode::FullAccess).unwrap())
        .unwrap();
    let workspace = fixture.orchestrator.inner.workspace_ops.lock().await;
    let actor = fixture.orchestrator.clone();
    let applying = tokio::spawn(async move { actor.apply_pending_permission(thread.id, false).await });
    tokio::task::yield_now().await;
    assert!(!applying.is_finished());
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().permission_mode, PermissionMode::Supervised);
    drop(workspace);
    assert_eq!(applying.await.unwrap().unwrap().permission_mode, PermissionMode::FullAccess);
}

#[tokio::test]
async fn a_plain_send_is_not_held_back_by_another_threads_workspace_operation() {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Idle);
    // Another thread's worktree removal or PR checkout holds this for its whole git run.
    let workspace = fixture.orchestrator.inner.workspace_ops.lock().await;
    let sent = tokio::time::timeout(Duration::from_secs(2), fixture.orchestrator.send(thread.id, UserMessage::text("hello"))).await;
    drop(workspace);
    sent.expect("a send outside managed worktrees must not wait for the workspace lock").unwrap();
    assert!(fixture.store.events_for_thread(thread.id).unwrap().iter().any(|event| matches!(event.payload, EventPayload::TurnStarted { .. })));
}

#[tokio::test]
async fn codex_effort_change_reuses_the_thread_writer() {
    let fixture = Fixture::new();
    let mut thread = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Codex);
    thread.effort = Some("medium".into());
    let (live, closes) = fixture.park(&thread, Instant::now()).await;
    let actor = &fixture.orchestrator;
    actor.record_live_target(&thread).unwrap();
    fixture.store.meta_set(&format!("live_identity:{}", thread.id), &actor.session_identity(&thread).unwrap()).unwrap();

    thread.effort = Some("high".into());
    let (writer, reused) = actor.ensure_session(&thread).await.unwrap();
    assert!(reused && Arc::ptr_eq(&live, &writer));
    assert_eq!(closes.load(Ordering::SeqCst), 0);
    assert_eq!(actor.live_target(thread.id).unwrap().unwrap().1, thread.effort);
}

#[tokio::test]
async fn outgoing_background_service_keeps_original_native_owner_and_suppresses_root_prose() {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Idle);
    let (live, closes) = fixture.park(&thread, Instant::now()).await;
    fixture.store.meta_set(&format!("live_owner:{}", thread.id), &serde_json::to_string(&thread.provider).unwrap()).unwrap();
    let task = RuntimeTask {
        id: "server-owned-by-first-account".into(),
        thread_id: thread.id,
        origin_turn_id: Uuid::now_v7(),
        started_seq: 0,
        updated_seq: 0,
        kind: RuntimeTaskKind::Process,
        status: RuntimeTaskStatus::Running,
        title: "Development server".into(),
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
        capabilities: RuntimeTaskCapabilities { stop: true, background: false },
        started_at: chrono::Utc::now(),
        updated_at: chrono::Utc::now(),
        completed_at: None,
    };
    live.tasks.lock().await.insert(task.id.clone(), task.clone());
    fixture.orchestrator.retire_or_close_session(thread.id, live.clone(), "first-account-identity".into()).await.unwrap();
    assert_eq!(closes.load(Ordering::SeqCst), 0);
    assert!(live.retained.load(Ordering::Relaxed));
    assert!(Arc::ptr_eq(&fixture.orchestrator.task_session(thread.id, &task.id).await.unwrap(), &live));
    fixture
        .orchestrator
        .handle_driver_event(
            thread.id,
            &live,
            DriverEvent::TextDelta { message_id: "outgoing".into(), origin: EventOrigin::Root, delta: "old account notification".into() },
        )
        .await
        .unwrap();
    assert!(fixture.store.events_for_thread(thread.id).unwrap().is_empty());
    let stopped = fixture.orchestrator.stop_runtime_task(thread.id, &task.id).await.unwrap();
    assert_eq!(stopped.status, RuntimeTaskStatus::Stopping);
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::Idle);
}

#[tokio::test]
async fn codex_switch_forks_a_retained_writer_and_switching_back_keeps_new_history() {
    let (fixture, launches) = scripted_claude_with(ScriptedClaude { kind: Some(ProviderKind::Codex), ..Default::default() });
    let actor = &fixture.orchestrator;
    let original = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Codex);
    let (outgoing, closes) = fixture.park(&original, Instant::now()).await;
    let mut task = background_agent(&original);
    task.kind = RuntimeTaskKind::Process;
    outgoing.tasks.lock().await.insert(task.id.clone(), task.clone());
    fixture.store.meta_set(&format!("live_identity:{}", original.id), &actor.session_identity(&original).unwrap()).unwrap();
    fixture.store.meta_set(&format!("live_owner:{}", original.id), &serde_json::to_string(&original.provider).unwrap()).unwrap();

    add_test_account(&fixture, ProviderKind::Codex, "work");
    let mut receiving = original.clone();
    receiving.provider.instance = "work".into();
    let receiving = actor.update_thread(receiving).unwrap();
    let (incoming, reused) = actor.ensure_session(&receiving).await.unwrap();
    assert!(!reused);
    assert_eq!(closes.load(Ordering::SeqCst), 0);
    assert!(Arc::ptr_eq(&actor.task_session(original.id, &task.id).await.unwrap(), &outgoing));
    {
        let launches = launches.lock().unwrap();
        assert_eq!(launches.len(), 1);
        assert_eq!(launches[0].config.resume_session_id, original.provider_session_id);
        assert!(launches[0].config.fork);
    }

    actor
        .handle_driver_event(original.id, &incoming, DriverEvent::SessionBound { session_id: "new-native".into(), model: None })
        .await
        .unwrap();
    let switching_back = actor.update_thread(Thread { provider_session_id: Some("new-native".into()), ..original }).unwrap();
    let (_, reused) = actor.ensure_session(&switching_back).await.unwrap();
    assert!(!reused);
    let launches = launches.lock().unwrap();
    assert_eq!(launches.len(), 2);
    assert_eq!(launches[1].config.resume_session_id.as_deref(), Some("new-native"));
    assert!(!launches[1].config.fork);
    assert_eq!(closes.load(Ordering::SeqCst), 0);
}

#[test]
fn incompatible_target_permissions_fail_before_transition_mutation() {
    let fixture = Fixture::new();
    let mut thread = fixture.thread(ThreadStatus::Idle);
    let before = thread.clone();
    let selected = SessionTarget { provider: ProviderInstance::default_for(ProviderKind::Cursor), model: None, effort: None };
    assert!(fixture.orchestrator.admit_target(&mut thread, selected.clone()).is_err());
    assert_eq!(thread.provider, before.provider);
    assert_eq!(thread.permission_mode, PermissionMode::Supervised);
    assert_eq!(thread.provider_session_id, before.provider_session_id);
    assert!(fixture.store.events_for_thread(thread.id).unwrap().is_empty());
    thread.permission_mode = PermissionMode::Auto;
    fixture.orchestrator.admit_target(&mut thread, selected).unwrap();
    assert_eq!(thread.permission_mode, PermissionMode::Auto);
    assert!(thread.provider_session_id.is_none());
}

#[tokio::test]
async fn rejected_native_permissions_do_not_persist_or_display_requested_authority() {
    let fixture = Fixture::new();
    let thread = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Codex);
    let (live, _) = fixture.park(&thread, Instant::now()).await;
    fixture.orchestrator.inner.sessions.lock().await.remove(&thread.id);
    let mut live = Arc::try_unwrap(live).ok().unwrap();
    live.session = Box::new(TestSession { reject_permission: true, ..Default::default() });
    fixture.orchestrator.inner.sessions.lock().await.insert(thread.id, Arc::new(live));
    let rejected = fixture
        .orchestrator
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
        .await;
    assert!(rejected.is_err());
    let state = fixture.orchestrator.thread_target(thread.id).unwrap();
    assert_eq!(state.effective_permission_mode, PermissionMode::Supervised);
    assert!(state.pending_permission_mode.is_none());
}

#[tokio::test]
async fn repeated_native_task_ids_keep_both_owners_and_translate_targeted_controls() {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Idle);
    let turn_id = Uuid::now_v7();
    let (outgoing, _) = fixture.park(&thread, Instant::now()).await;
    let mut native = agent_task("reused-native-id", None, None);
    native.kind = RuntimeTaskKind::Process;
    native.backgrounded = true;
    native.capabilities = RuntimeTaskCapabilities { stop: true, background: false };
    let old = fixture.orchestrator.persist_runtime_task_start(thread.id, &outgoing, Some(turn_id), native.clone()).await.unwrap();
    fixture.store.meta_set(&format!("live_owner:{}", thread.id), &serde_json::to_string(&thread.provider).unwrap()).unwrap();
    fixture.orchestrator.retire_or_close_session(thread.id, outgoing.clone(), "old-config".into()).await.unwrap();
    let (incoming, _) = fixture.park(&thread, Instant::now()).await;
    let new = fixture.orchestrator.persist_runtime_task_start(thread.id, &incoming, Some(Uuid::now_v7()), native).await.unwrap();
    assert_ne!(old.id, new.id);
    assert!(Arc::ptr_eq(&fixture.orchestrator.task_session(thread.id, &old.id).await.unwrap(), &outgoing));
    assert!(Arc::ptr_eq(&fixture.orchestrator.task_session(thread.id, &new.id).await.unwrap(), &incoming));
    assert_eq!(fixture.orchestrator.native_runtime_task(&incoming, &new).await.id, old.id);
    fixture
        .orchestrator
        .apply_runtime_task_update(
            thread.id,
            &incoming,
            DriverRuntimeTaskUpdate::status(old.id.clone(), RuntimeTaskStatus::Completed),
            super::RuntimeTaskUpdateKind::Complete,
        )
        .await
        .unwrap();
    assert!(outgoing.tasks.lock().await[&old.id].status.is_active());
    assert_eq!(incoming.tasks.lock().await[&new.id].status, RuntimeTaskStatus::Completed);
    assert_eq!(fixture.store.runtime_tasks_for_thread(thread.id).unwrap().len(), 2);
}

#[tokio::test]
async fn child_task_updates_reconcile_onto_the_original_turn_after_session_replacement() {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Idle);
    let turn_id = Uuid::now_v7();
    let (outgoing, _) = fixture.park(&thread, Instant::now()).await;
    let task = agent_task("reconciled-child", None, None);
    let started = fixture.orchestrator.persist_runtime_task_start(thread.id, &outgoing, Some(turn_id), task).await.unwrap();
    fixture
        .orchestrator
        .handle_driver_event(
            thread.id,
            &outgoing,
            DriverEvent::RuntimeTaskCompleted(DriverRuntimeTaskUpdate::status(started.id.clone(), RuntimeTaskStatus::Completed)),
        )
        .await
        .unwrap();

    // The stopped child resumes under a replacement session that never saw
    // its start. The resume lands on the stored task and its first turn,
    // not on a new task under the newest turn.
    let (incoming, _) = fixture.park(&thread, Instant::now()).await;
    fixture
        .orchestrator
        .handle_driver_event(
            thread.id,
            &incoming,
            DriverEvent::RuntimeTaskResumed(DriverRuntimeTaskUpdate {
                id: started.id.clone(),
                status: Some(RuntimeTaskStatus::Running),
                capabilities: Some(RuntimeTaskCapabilities { stop: true, background: false }),
                ..Default::default()
            }),
        )
        .await
        .unwrap();
    let stored = fixture.store.runtime_tasks_for_thread(thread.id).unwrap();
    assert_eq!(stored.len(), 1);
    assert_eq!(stored[0].status, RuntimeTaskStatus::Running);
    assert_eq!(stored[0].origin_turn_id, turn_id);
    assert!(stored[0].completed_at.is_none());
    assert!(incoming.tasks.lock().await.contains_key(&started.id));

    // The live child then finishes under another replacement session.
    let (next, _) = fixture.park(&thread, Instant::now()).await;
    fixture
        .orchestrator
        .handle_driver_event(
            thread.id,
            &next,
            DriverEvent::RuntimeTaskCompleted(DriverRuntimeTaskUpdate::status(started.id.clone(), RuntimeTaskStatus::Completed)),
        )
        .await
        .unwrap();
    let stored = fixture.store.runtime_tasks_for_thread(thread.id).unwrap();
    assert_eq!(stored.len(), 1);
    assert_eq!(stored[0].status, RuntimeTaskStatus::Completed);
    assert_eq!(stored[0].origin_turn_id, turn_id);
}

#[tokio::test]
async fn child_start_reannounced_after_session_replacement_reconciles_onto_the_original_turn() {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Idle);
    let turn_id = Uuid::now_v7();
    let (outgoing, _) = fixture.park(&thread, Instant::now()).await;
    let parent = agent_task("reannounced-parent", None, None);
    fixture.orchestrator.persist_runtime_task_start(thread.id, &outgoing, Some(turn_id), parent.clone()).await.unwrap();
    let child = agent_task("reannounced-child", None, Some("reannounced-parent"));
    fixture.orchestrator.persist_runtime_task_start(thread.id, &outgoing, Some(turn_id), child.clone()).await.unwrap();

    // A replacement session replays the roster, child first, under a newer
    // turn. Both starts reconcile onto the stored tasks and their first
    // turn instead of aliasing to new tasks.
    let (incoming, _) = fixture.park(&thread, Instant::now()).await;
    let newer_turn = Uuid::now_v7();
    let mut replayed_child = child;
    replayed_child.detail = Some("still working".into());
    let merged = fixture.orchestrator.persist_runtime_task_start(thread.id, &incoming, Some(newer_turn), replayed_child).await.unwrap();
    assert_eq!(merged.id, "reannounced-child");
    assert_eq!(merged.origin_turn_id, turn_id);
    assert_eq!(merged.parent_id.as_deref(), Some("reannounced-parent"));
    let merged_parent = fixture.orchestrator.persist_runtime_task_start(thread.id, &incoming, Some(newer_turn), parent).await.unwrap();
    assert_eq!(merged_parent.id, "reannounced-parent");
    assert_eq!(merged_parent.origin_turn_id, turn_id);

    let stored = fixture.store.runtime_tasks_for_thread(thread.id).unwrap();
    assert_eq!(stored.len(), 2);
    let stored_child = stored.iter().find(|task| task.id == "reannounced-child").unwrap();
    assert_eq!(stored_child.origin_turn_id, turn_id);
    assert_eq!(stored_child.parent_id.as_deref(), Some("reannounced-parent"));
    assert_eq!(stored_child.detail.as_deref(), Some("still working"));
    assert!(incoming.task_aliases.lock().await.is_empty());

    // Once that child has finished, the same native id starting again is
    // new work. It aliases apart instead of reopening the finished task.
    fixture
        .orchestrator
        .handle_driver_event(
            thread.id,
            &incoming,
            DriverEvent::RuntimeTaskCompleted(DriverRuntimeTaskUpdate::status("reannounced-child", RuntimeTaskStatus::Completed)),
        )
        .await
        .unwrap();
    let (next, _) = fixture.park(&thread, Instant::now()).await;
    let reused = fixture
        .orchestrator
        .persist_runtime_task_start(thread.id, &next, Some(newer_turn), agent_task("reannounced-child", None, None))
        .await
        .unwrap();
    assert_ne!(reused.id, "reannounced-child");
    assert_eq!(reused.origin_turn_id, newer_turn);
    assert_eq!(fixture.store.runtime_tasks_for_thread(thread.id).unwrap().len(), 3);
}

#[tokio::test]
async fn stale_quota_failure_cannot_switch_a_newer_turn() {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Running);
    add_test_account(&fixture, thread.provider.kind, "work");
    let failed_turn = Uuid::now_v7();
    fixture
        .orchestrator
        .emit(
            thread.id,
            Some(failed_turn),
            EventPayload::TurnStarted { message_id: Uuid::now_v7(), message: UserMessage::text("old task"), interaction_mode: Default::default() },
        )
        .unwrap();
    fixture
        .orchestrator
        .emit(thread.id, Some(failed_turn), EventPayload::TurnFailed { error: "weekly usage limit exceeded".into(), problem: None, usage: None, cost_usd: None })
        .unwrap();
    fixture
        .orchestrator
        .emit(
            thread.id,
            Some(Uuid::now_v7()),
            EventPayload::TurnStarted { message_id: Uuid::now_v7(), message: UserMessage::text("new task"), interaction_mode: Default::default() },
        )
        .unwrap();
    let request = methods::ThreadsSwitchContinueParams {
        thread_id: thread.id,
        provider: Some(ProviderInstance { kind: thread.provider.kind, instance: "work".into() }),
        message_id: Uuid::now_v7(),
    };
    assert!(fixture.orchestrator.switch_continue(request).await.is_err());
    assert_eq!(fixture.orchestrator.thread_target(thread.id).unwrap().target.provider, thread.provider);
}

#[test]
fn changed_native_directory_or_environment_invalidates_same_account_continuation() {
    let fixture = Fixture::new();
    let mut thread = fixture.thread(ThreadStatus::Idle);
    fixture.orchestrator.save_account_binding(&thread).unwrap();
    let mut settings = fixture.orchestrator.inner.settings.get();
    settings.providers.entry(thread.provider.kind).or_default().env.insert("NATIVE_PROFILE_SETTING".into(), "changed".into());
    fixture.orchestrator.inner.settings.set(settings).unwrap();
    let target = SessionTarget { provider: thread.provider.clone(), model: thread.model.clone(), effort: thread.effort.clone() };
    fixture.orchestrator.admit_target(&mut thread, target).unwrap();
    assert!(thread.provider_session_id.is_none());
    assert!(fixture.store.meta_get(&format!("handoff:{}", thread.id)).unwrap().is_some());
}

#[tokio::test]
async fn receiving_modes_are_explicit_target_bound_and_queued_without_reconfiguring_outgoing() {
    for active in [false, true] {
        for (from, to, old_mode, selected_mode) in [
            (ProviderKind::ClaudeCode, ProviderKind::Cursor, PermissionMode::Supervised, PermissionMode::Auto),
            (ProviderKind::Cursor, ProviderKind::ClaudeCode, PermissionMode::Auto, PermissionMode::Supervised),
        ] {
            let fixture = Fixture::new();
            let mut thread = fixture.thread_with_provider(if active { ThreadStatus::Running } else { ThreadStatus::Idle }, from);
            thread.permission_mode = old_mode;
            fixture.store.thread_upsert(&thread).unwrap();
            fixture
                .orchestrator
                .set_thread_target(methods::ThreadTargetParams {
                    thread_id: thread.id,
                    target: SessionTarget { provider: ProviderInstance::default_for(to), model: None, effort: None },
                    inherit_account: false,
                })
                .await
                .unwrap();
            fixture
                .orchestrator
                .update_session_fields(methods::ThreadsUpdateParams {
                    thread_id: thread.id,
                    title: None,
                    pinned: None,
                    permission_mode: Some(selected_mode),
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
                .unwrap();
            assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().permission_mode, old_mode);
            assert_eq!(fixture.orchestrator.thread_target(thread.id).unwrap().pending_permission_mode, Some(selected_mode));
            fixture.orchestrator.apply_pending_permission(thread.id, false).await.unwrap();
            assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().permission_mode, old_mode);
            if active {
                let id = Uuid::now_v7();
                fixture
                    .orchestrator
                    .enqueue(methods::QueuedMessage {
                        id,
                        thread_id: thread.id,
                        message: UserMessage::text("explicit receiving authority"),
                        paused: false,
                    })
                    .unwrap();
                assert_eq!(
                    fixture.store.meta_get(&format!("queue_permission:{id}")).unwrap().unwrap(),
                    serde_json::to_string(&selected_mode).unwrap()
                );
            }
            let selected = fixture.orchestrator.thread_target(thread.id).unwrap().target;
            thread.permission_mode = fixture.orchestrator.pending_permission_for(&thread, &selected.provider).unwrap().unwrap();
            fixture.orchestrator.admit_target(&mut thread, selected).unwrap();
            assert_eq!(thread.provider.kind, to);
            assert_eq!(thread.permission_mode, selected_mode);
        }
    }
}

#[tokio::test]
async fn outgoing_app_tool_requests_are_rejected_without_blocking_background_owner() {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Idle);
    let (live, _) = fixture.park(&thread, Instant::now()).await;
    fixture.orchestrator.inner.sessions.lock().await.remove(&thread.id);
    let mut live = Arc::try_unwrap(live).ok().unwrap();
    let responses = Arc::new(Mutex::new(Vec::new()));
    live.session = Box::new(TestSession { app_tool_responses: responses.clone(), ..Default::default() });
    let live = Arc::new(live);
    live.retained.store(true, Ordering::Relaxed);
    fixture
        .orchestrator
        .handle_driver_event(
            thread.id,
            &live,
            DriverEvent::AppToolRequest { request_id: "outgoing-request".into(), name: "koko_send_message".into(), arguments: json!({}) },
        )
        .await
        .unwrap();
    let responses = responses.lock().await;
    assert_eq!(responses.len(), 1);
    assert_eq!(responses[0].0, "outgoing-request");
    assert!(responses[0].1.is_err());
    assert!(fixture.store.events_for_thread(thread.id).unwrap().is_empty());
}

#[test]
fn current_cursor_legacy_binding_loses_compatibility_when_native_configuration_changes() {
    let fixture = Fixture::new();
    let mut thread = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Cursor);
    thread.provider_session_id = Some("legacy-acp-native".into());
    fixture.store.thread_upsert(&thread).unwrap();
    fixture.orchestrator.save_account_binding(&thread).unwrap();
    assert_eq!(fixture.orchestrator.thread_target(thread.id).unwrap().native_session_id.as_deref(), Some("legacy-acp-native"));
    let mut settings = fixture.orchestrator.inner.settings.get();
    settings
        .providers
        .entry(ProviderKind::Cursor)
        .or_default()
        .env
        .insert("KOKO_CURSOR_STATE_DIR".into(), "/changed-native-directory".into());
    fixture.orchestrator.inner.settings.set(settings).unwrap();
    assert!(fixture.orchestrator.thread_target(thread.id).unwrap().native_session_id.is_none());
    let target = SessionTarget { provider: thread.provider.clone(), model: thread.model.clone(), effort: thread.effort.clone() };
    assert!(fixture.orchestrator.admit_target(&mut thread, target).is_err());
    assert_eq!(thread.provider_session_id.as_deref(), Some("legacy-acp-native"));
    assert_eq!(thread.permission_mode, PermissionMode::Supervised);
}

#[tokio::test]
async fn returning_cursor_account_exposes_compatible_legacy_id_and_accepts_its_explicit_mode() {
    let fixture = Fixture::new();
    let mut thread = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Cursor);
    thread.provider_session_id = Some("legacy-acp-native".into());
    fixture.store.thread_upsert(&thread).unwrap();
    add_test_account(&fixture, ProviderKind::Cursor, "work");
    fixture.orchestrator.save_account_binding(&thread).unwrap();
    let work =
        SessionTarget { provider: ProviderInstance { kind: ProviderKind::Cursor, instance: "work".into() }, model: None, effort: None };
    fixture
        .orchestrator
        .set_thread_target(methods::ThreadTargetParams { thread_id: thread.id, target: work.clone(), inherit_account: false })
        .await
        .unwrap();
    assert!(fixture.orchestrator.thread_target(thread.id).unwrap().native_session_id.is_none());
    assert!(fixture.orchestrator.admit_target(&mut thread, work.clone()).is_err());
    thread.permission_mode = PermissionMode::Auto;
    fixture.orchestrator.admit_target(&mut thread, work).unwrap();
    thread.provider_session_id = Some("cursor-sdk:work-native".into());
    fixture.store.thread_upsert(&thread).unwrap();
    let original = SessionTarget { provider: ProviderInstance::default_for(ProviderKind::Cursor), model: None, effort: None };
    let selected = fixture
        .orchestrator
        .set_thread_target(methods::ThreadTargetParams { thread_id: thread.id, target: original.clone(), inherit_account: false })
        .await
        .unwrap();
    assert_eq!(selected.native_session_id.as_deref(), Some("legacy-acp-native"));
    fixture
        .orchestrator
        .update_session_fields(methods::ThreadsUpdateParams {
            thread_id: thread.id,
            title: None,
            pinned: None,
            permission_mode: Some(PermissionMode::Supervised),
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
        .unwrap();
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().permission_mode, PermissionMode::Auto);
    thread.permission_mode = fixture.orchestrator.pending_permission_for(&thread, &original.provider).unwrap().unwrap();
    fixture.orchestrator.admit_target(&mut thread, original).unwrap();
    assert_eq!(thread.provider_session_id.as_deref(), Some("legacy-acp-native"));
    assert_eq!(thread.permission_mode, PermissionMode::Supervised);
}

#[tokio::test]
async fn retained_child_output_keeps_its_owner_when_native_child_keys_are_reused() {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Idle);
    let (outgoing, _) = fixture.park(&thread, Instant::now()).await;
    let mut native = agent_task("reused-child", Some("reused-launch"), None);
    native.provider_thread_id = Some("reused-provider-child".into());
    let old = fixture.orchestrator.persist_runtime_task_start(thread.id, &outgoing, Some(Uuid::now_v7()), native.clone()).await.unwrap();
    let old_child = child_of(&fixture, thread.id, &old.id);
    outgoing.retained.store(true, Ordering::Relaxed);
    fixture
        .orchestrator
        .inner
        .retained_sessions
        .lock()
        .await
        .insert((thread.id, "retained".into()), (thread.provider.clone(), outgoing.clone()));
    let (incoming, _) = fixture.park(&thread, Instant::now()).await;
    let new = fixture.orchestrator.persist_runtime_task_start(thread.id, &incoming, Some(Uuid::now_v7()), native).await.unwrap();
    let new_child = child_of(&fixture, thread.id, &new.id);
    assert_ne!(old_child.id, new_child.id);
    let root_count = fixture.store.events_for_thread(thread.id).unwrap().len();
    let incoming_count = fixture.store.events_for_thread(new_child.id).unwrap().len();
    for (key, text) in
        [("reused-child", "raw child reply"), ("reused-provider-child", "provider child reply"), ("reused-launch", "launch child reply")]
    {
        fixture.orchestrator.handle_driver_event(thread.id, &outgoing, agent_text(key, key, text)).await.unwrap();
    }
    fixture.orchestrator.handle_driver_event(thread.id, &outgoing, agent_text("unknown-child", "unknown", "unowned reply")).await.unwrap();
    fixture
        .orchestrator
        .handle_driver_event(
            thread.id,
            &outgoing,
            DriverEvent::TextDelta { message_id: "outgoing-root".into(), origin: EventOrigin::Root, delta: "outgoing root reply".into() },
        )
        .await
        .unwrap();
    let old_events = fixture.store.events_for_thread(old_child.id).unwrap();
    for text in ["raw child reply", "provider child reply", "launch child reply"] {
        assert!(
            old_events
                .iter()
                .any(|event| matches!(&event.payload, EventPayload::AssistantMessageCompleted { text: actual, .. } if actual == text))
        );
    }
    assert!(
        !old_events
            .iter()
            .any(|event| matches!(&event.payload, EventPayload::AssistantMessageCompleted { text, .. } if text == "unowned reply"))
    );
    assert_eq!(fixture.store.events_for_thread(thread.id).unwrap().len(), root_count);
    assert_eq!(fixture.store.events_for_thread(new_child.id).unwrap().len(), incoming_count);
}

#[tokio::test]
async fn handoff_steering_freezes_target_and_permissions_and_retries_after_admission() {
    let fixture = Fixture::new();
    let thread = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Codex);
    let (live, _, messages) = fixture.park_recording(&thread, Instant::now()).await;
    fixture.orchestrator.send(thread.id, UserMessage::text("initial work")).await.unwrap();
    live.turn_ready.notified().await;
    let target = SessionTarget { provider: thread.provider.clone(), model: Some("reviewed-model".into()), effort: None };
    fixture.store.meta_set(&format!("target:{}", thread.id), &serde_json::to_string(&target).unwrap()).unwrap();
    fixture
        .store
        .meta_set(&format!("pending_permission:{}", thread.id), &serde_json::to_string(&PermissionMode::FullAccess).unwrap())
        .unwrap();
    let workspace = fixture.orchestrator.inner.workspace_ops.lock().await;
    let prompt =
        methods::QueuedMessage { id: Uuid::now_v7(), thread_id: thread.id, message: UserMessage::text("continue with the selected model"), paused: false };
    let actor = fixture.orchestrator.clone();
    let admitted = prompt.clone();
    let steering = tokio::spawn(async move { actor.steer(admitted).await });
    tokio::time::timeout(Duration::from_secs(2), async {
        while fixture.store.meta_get(&format!("steer_target:{}", prompt.id)).unwrap().is_none() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    // A later picker/permission change cannot retarget already admitted input.
    fixture
        .store
        .meta_set(
            &format!("target:{}", thread.id),
            &serde_json::to_string(&SessionTarget { model: Some("later-model".into()), ..target.clone() }).unwrap(),
        )
        .unwrap();
    fixture
        .store
        .meta_set(&format!("pending_permission:{}", thread.id), &serde_json::to_string(&PermissionMode::Supervised).unwrap())
        .unwrap();
    fixture.orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Interrupted)).await.unwrap();
    drop(workspace);
    let first = steering.await.unwrap().unwrap();
    live.turn_ready.notified().await;
    let saved = fixture.store.thread_get(thread.id).unwrap().unwrap();
    assert_eq!(saved.model.as_deref(), Some("reviewed-model"));
    assert_eq!(saved.permission_mode, PermissionMode::FullAccess);
    assert_eq!(fixture.orchestrator.pending_permission_for(&saved, &saved.provider).unwrap(), Some(PermissionMode::Supervised));
    let retry = fixture.orchestrator.steer(prompt.clone()).await.unwrap();
    assert_eq!(retry.turn_id, first.turn_id);
    assert_eq!(retry.message_id, prompt.id);
    assert_eq!(
        fixture
            .store
            .events_for_thread(thread.id)
            .unwrap()
            .iter()
            .filter(|event| matches!(event.payload, EventPayload::TurnStarted { .. }))
            .count(),
        2
    );
    assert_eq!(
        fixture
            .store
            .events_for_thread(thread.id)
            .unwrap()
            .iter()
            .filter(|event| matches!(event.payload, EventPayload::MessageSteered { .. }))
            .count(),
        0
    );
    assert!(fixture.orchestrator.steer(methods::QueuedMessage { message: UserMessage::text("different"), ..prompt }).await.is_err());
    tokio::time::timeout(Duration::from_secs(2), async {
        while messages.lock().await.len() < 2 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    let delivered = messages.lock().await;
    assert_eq!(delivered.len(), 2);
    let delivered_text = delivered[1].plain_text();
    assert!(delivered_text.contains("Selected model for this turn: \"reviewed-model\""), "{delivered_text}");
    assert!(delivered_text.ends_with("continue with the selected model"), "{delivered_text}");
}

#[tokio::test]
async fn target_mutations_wait_for_session_admission_and_keep_human_request_order() {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Running);
    add_test_account(&fixture, thread.provider.kind, "account-b");
    add_test_account(&fixture, thread.provider.kind, "account-c");
    let admission = fixture.orchestrator.session_admission(thread.id).await;
    let held = admission.lock().await;
    let select = |instance: &str| methods::ThreadTargetParams {
        thread_id: thread.id,
        target: SessionTarget {
            provider: ProviderInstance { kind: thread.provider.kind, instance: instance.into() },
            model: None,
            effort: None,
        },
        inherit_account: false,
    };
    let first_orchestrator = fixture.orchestrator.clone();
    let first = select("account-b");
    let (entered, waiting) = tokio::sync::oneshot::channel();
    let first = tokio::spawn(async move {
        entered.send(()).unwrap();
        first_orchestrator.set_thread_target(first).await
    });
    waiting.await.unwrap();
    assert!(!first.is_finished(), "target validation/persistence waits behind admission");
    let second_orchestrator = fixture.orchestrator.clone();
    let second = select("account-c");
    let second = tokio::spawn(async move { second_orchestrator.set_thread_target(second).await });
    tokio::task::yield_now().await;
    assert!(!second.is_finished());
    assert_eq!(fixture.orchestrator.thread_target(thread.id).unwrap().target.provider, thread.provider);
    drop(held);
    assert_eq!(first.await.unwrap().unwrap().target.provider.instance, "account-b");
    assert_eq!(second.await.unwrap().unwrap().target.provider.instance, "account-c");
    assert_eq!(fixture.orchestrator.thread_target(thread.id).unwrap().target.provider.instance, "account-c");
    assert_eq!(
        fixture.store.thread_get(thread.id).unwrap().unwrap().provider,
        thread.provider,
        "selection never changes the active native owner"
    );
}

#[tokio::test]
async fn new_thread_can_pin_cli_account_when_named_account_is_default() {
    let fixture = Fixture::new();
    add_test_account(&fixture, ProviderKind::ClaudeCode, "work");
    let mut settings = fixture.orchestrator.inner.settings.get();
    settings.providers.get_mut(&ProviderKind::ClaudeCode).unwrap().default_account = Some("work".into());
    fixture.orchestrator.inner.settings.set(settings).unwrap();
    for (pin, expected) in [(false, "work"), (true, "default")] {
        let params = serde_json::from_value(serde_json::json!({
            "project_id": fixture.project.id,
            "provider": {"kind":"claude-code", "instance":"default"},
            "pin_account": pin,
        })).unwrap();
        let thread = fixture.orchestrator.create_thread(params).await.unwrap();
        let target = fixture.orchestrator.thread_target(thread.id).unwrap();
        assert_eq!(target.target.provider.instance, expected);
        assert_eq!(target.account_override, pin);
        // A later settings broadcast cannot replace an explicitly selected CLI account.
        let mut settings = fixture.orchestrator.inner.settings.get();
        settings.providers.get_mut(&ProviderKind::ClaudeCode).unwrap().project_accounts.insert(fixture.project.path.clone(), "work".into());
        fixture.orchestrator.inner.settings.set(settings).unwrap();
        assert_eq!(fixture.orchestrator.thread_target(thread.id).unwrap().target.provider.instance, expected);
    }
}

#[test]
fn a_one_shot_helper_runs_with_the_threads_account_never_the_machines_login() {
    let fixture = Fixture::new();
    add_test_account(&fixture, ProviderKind::Codex, "work");
    let mut thread = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Codex);
    thread.provider.instance = "work".into();
    // Its own harness: the named account's home, so nothing is read from or written to ~/.codex.
    let env = fixture.orchestrator.one_shot_env(&thread, ProviderKind::Codex).unwrap();
    assert_eq!(env.get("CODEX_HOME"), Some(&fixture.root.join("work").to_string_lossy().into_owned()));
    // Another harness would run on that machine's default login: not for this thread.
    assert!(fixture.orchestrator.one_shot_env(&thread, ProviderKind::ClaudeCode).is_none());
    // A thread on the default account keeps the fallbacks.
    let thread = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Codex);
    assert!(fixture.orchestrator.one_shot_env(&thread, ProviderKind::Codex).is_some());
    assert!(fixture.orchestrator.one_shot_env(&thread, ProviderKind::ClaudeCode).is_some());
    std::fs::remove_dir_all(&fixture.root).ok();
}

#[tokio::test]
async fn a_pending_next_turn_pick_is_stored_shown_and_consumed_once() {
    let fixture = Fixture::new();
    let mut thread = fixture.thread(ThreadStatus::Idle);
    thread.model = Some("opus".into());
    fixture.store.thread_upsert(&thread).unwrap();
    // Nothing picked: the target is what the thread runs, not pending.
    assert!(!fixture.orchestrator.thread_target(thread.id).unwrap().pending_next_turn);
    let pick = SessionTarget { provider: thread.provider.clone(), model: Some("sonnet".into()), effort: None };
    let state = fixture
        .orchestrator
        .set_thread_target(methods::ThreadTargetParams { thread_id: thread.id, target: pick.clone(), inherit_account: true })
        .await
        .unwrap();
    assert!(state.pending_next_turn, "a same-harness model pick is pending");
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().model.as_deref(), Some("opus"), "current model untouched");
    // The record is in the store, so it survives a restart and is restored.
    assert!(fixture.store.meta_get(&format!("target:{}", thread.id)).unwrap().is_some_and(|saved| !saved.is_empty()));
    assert_eq!(fixture.orchestrator.thread_target(thread.id).unwrap().target, pick);
    // The thread list carries the same pending pick beside the current model.
    let mut listed = vec![fixture.store.thread_get(thread.id).unwrap().unwrap()];
    fixture.orchestrator.fill_next_turn_targets(&mut listed);
    assert_eq!(listed[0].next_turn_target.as_ref(), Some(&pick));
    assert_eq!(listed[0].model.as_deref(), Some("opus"));

    fixture
        .orchestrator
        .send_client_message(methods::ThreadsSendParams {
            thread_id: thread.id,
            message: UserMessage::text("use it"),
            message_id: None,
            interaction_mode: None,
            pal_mentions: Vec::new(),
            reply_to_consultation_id: None,
        })
        .await
        .unwrap();
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().model.as_deref(), Some("sonnet"));
    assert!(
        fixture.store.meta_get(&format!("target:{}", thread.id)).unwrap().is_none_or(|saved| saved.is_empty()),
        "the send consumed the pending record"
    );
    assert!(!fixture.orchestrator.thread_target(thread.id).unwrap().pending_next_turn);
    let mut listed = vec![fixture.store.thread_get(thread.id).unwrap().unwrap()];
    fixture.orchestrator.fill_next_turn_targets(&mut listed);
    assert_eq!(listed[0].next_turn_target, None, "a consumed pick leaves the list");
}

#[tokio::test]
async fn an_account_that_only_follows_the_default_is_not_a_pending_pick() {
    let fixture = Fixture::new();
    let mut thread = fixture.thread(ThreadStatus::Idle);
    thread.provider_session_id = None;
    fixture.store.thread_upsert(&thread).unwrap();
    add_test_account(&fixture, thread.provider.kind, "work");
    let mut settings = fixture.orchestrator.inner.settings.get();
    settings.providers.get_mut(&thread.provider.kind).unwrap().default_account = Some("work".into());
    fixture.orchestrator.inner.settings.set(settings).unwrap();

    // An empty chat takes the pick at once, so its row and the stored pick say the same thing.
    let pick = SessionTarget { provider: thread.provider.clone(), model: Some("sonnet".into()), effort: None };
    let state = fixture
        .orchestrator
        .set_thread_target(methods::ThreadTargetParams { thread_id: thread.id, target: pick, inherit_account: true })
        .await
        .unwrap();
    assert_eq!(state.target.provider.instance, "work", "the send still runs on the default account");
    assert!(!state.pending_next_turn, "following the default account is not a pick");
}

#[tokio::test]
async fn a_dead_pending_pick_queues_with_guidance_and_a_new_pick_releases_it() {
    let fixture = Fixture::new();
    let mut thread = fixture.thread(ThreadStatus::Idle);
    thread.model = Some("opus".into());
    fixture.store.thread_upsert(&thread).unwrap();
    fixture
        .orchestrator
        .set_thread_target(methods::ThreadTargetParams {
            thread_id: thread.id,
            target: SessionTarget { provider: thread.provider.clone(), model: Some("sonnet".into()), effort: None },
            inherit_account: true,
        })
        .await
        .unwrap();
    // The target dies before sending: its provider is disabled.
    let mut settings = fixture.orchestrator.inner.settings.get();
    settings.disabled_providers.insert(thread.provider.kind);
    fixture.orchestrator.inner.settings.set(settings).unwrap();

    let result = fixture
        .orchestrator
        .send_client_message(methods::ThreadsSendParams {
            thread_id: thread.id,
            message: UserMessage::text("held"),
            message_id: None,
            interaction_mode: None,
            pal_mentions: Vec::new(),
            reply_to_consultation_id: None,
        })
        .await
        .unwrap();
    assert!(result.queued, "the message stays queued");
    let queued = fixture.store.queue_list(Some(thread.id)).unwrap();
    assert_eq!(queued.len(), 1);
    assert_eq!(count(&fixture, thread.id, |p| matches!(p, EventPayload::TurnStarted { .. })), 0, "nothing was sent");
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().model.as_deref(), Some("opus"), "current model kept");
    let blocked = fixture.orchestrator.queue_blocked(&queued).await;
    assert_eq!(blocked.len(), 1);
    assert!(blocked[0].reason.contains("disabled"), "{}", blocked[0].reason);
    assert!(blocked[0].reason.contains("pick another model or account"), "{}", blocked[0].reason);
    // Dispatch holds it too, and reports waiting so the worker retries.
    assert!(fixture.orchestrator.drain_queues().await.unwrap());
    assert_eq!(fixture.store.queue_list(Some(thread.id)).unwrap().len(), 1);

    // Picking another harness releases the queued message onto that target.
    fixture
        .orchestrator
        .set_thread_target(methods::ThreadTargetParams {
            thread_id: thread.id,
            target: SessionTarget { provider: ProviderInstance::default_for(ProviderKind::Codex), model: None, effort: None },
            inherit_account: false,
        })
        .await
        .unwrap();
    fixture.orchestrator.drain_queues().await.unwrap();
    assert!(fixture.store.queue_list(Some(thread.id)).unwrap().is_empty(), "the held message dispatched");
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().provider.kind, ProviderKind::Codex);
    assert!(
        fixture.store.meta_get(&format!("target:{}", thread.id)).unwrap().is_none_or(|saved| saved.is_empty()),
        "the releasing send consumed the new pick"
    );
}

#[tokio::test]
async fn disabling_a_provider_interrupts_its_turn_and_holds_queued_work_after_reenable() {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Idle);
    let other = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Codex);
    let interrupts = Arc::new(AtomicUsize::new(0));
    let messages = Arc::new(Mutex::new(Vec::new()));
    let live = fixture
        .active_session(&thread, TestSession { interrupts: interrupts.clone(), messages: messages.clone(), ..Default::default() })
        .await;
    let other_interrupts = Arc::new(AtomicUsize::new(0));
    let _other_live = fixture
        .active_session(&other, TestSession { interrupts: other_interrupts.clone(), ..Default::default() })
        .await;
    let queued = methods::QueuedMessage {
        id: Uuid::now_v7(),
        thread_id: thread.id,
        message: UserMessage::text("queued before disable"),
        paused: false,
    };
    fixture.orchestrator.enqueue(queued.clone()).unwrap();
    for _ in 0..100 {
        if messages.lock().await.len() == 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(messages.lock().await.len(), 1, "the running turn was sent");

    // The person disables the provider mid-turn.
    let mut settings = fixture.orchestrator.inner.settings.get();
    settings.disabled_providers.insert(thread.provider.kind);
    fixture.orchestrator.inner.settings.set(settings).unwrap();
    let orchestrator = fixture.orchestrator.clone();
    let kind = thread.provider.kind;
    let revoke = tokio::spawn(async move { orchestrator.revoke_provider(kind, "the provider was disabled").await });
    tokio::time::timeout(Duration::from_secs(2), async {
        while interrupts.load(Ordering::SeqCst) == 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("disabling interrupts the running turn");
    assert_eq!(other_interrupts.load(Ordering::SeqCst), 0, "turns on other providers are untouched");
    // The provider settles the interrupted turn, as after a user stop.
    fixture.orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Interrupted)).await.unwrap();
    revoke.await.unwrap();
    assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::Idle, "recoverable, like a user stop");

    // Nothing queued sends while disabled, and the guidance says why.
    fixture.orchestrator.drain_queues().await.unwrap();
    assert_eq!(fixture.store.queue_list(Some(thread.id)).unwrap().len(), 1);
    assert_eq!(messages.lock().await.len(), 1, "no further request was written");
    let blocked = fixture.orchestrator.queue_blocked(std::slice::from_ref(&queued)).await;
    assert_eq!(blocked.len(), 1);
    assert!(blocked[0].reason.contains("disabled"), "{}", blocked[0].reason);

    // Re-enabling does not release work queued before the disable, but a
    // fresh send on the same account works.
    let mut settings = fixture.orchestrator.inner.settings.get();
    settings.disabled_providers.clear();
    fixture.orchestrator.inner.settings.set(settings).unwrap();
    fixture
        .orchestrator
        .send_client_message(methods::ThreadsSendParams {
            thread_id: thread.id,
            message: UserMessage::text("fresh after re-enable"),
            message_id: None,
            interaction_mode: None,
            pal_mentions: Vec::new(),
            reply_to_consultation_id: None,
        })
        .await
        .unwrap();
    for _ in 0..100 {
        if messages.lock().await.len() == 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(messages.lock().await.len(), 2, "the fresh send went out");
    fixture.orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Completed)).await.unwrap();

    // Automatic dispatch still refuses the pre-disable row.
    fixture.orchestrator.drain_queues().await.unwrap();
    assert_eq!(fixture.store.queue_list(Some(thread.id)).unwrap().len(), 1, "the old row stays queued");
    assert_eq!(messages.lock().await.len(), 2, "the old row was not sent after re-enable");
    let blocked = fixture.orchestrator.queue_blocked(std::slice::from_ref(&queued)).await;
    assert_eq!(blocked.len(), 1);
    assert!(blocked[0].reason.contains("turned off"), "{}", blocked[0].reason);

    // Editing the row is a fresh decision to send it, and releases it.
    fixture.orchestrator.update_queued(queued).unwrap();
    fixture.orchestrator.drain_queues().await.unwrap();
    assert!(fixture.store.queue_list(Some(thread.id)).unwrap().is_empty(), "the edited row dispatched");
    for _ in 0..100 {
        if messages.lock().await.len() == 3 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(messages.lock().await.len(), 3);
}

#[tokio::test]
async fn a_withdrawn_account_refuses_fresh_sends_and_queued_work_but_not_other_accounts() {
    let fixture = Fixture::new();
    let mut thread = fixture.thread(ThreadStatus::Idle);
    add_test_account(&fixture, thread.provider.kind, "work");
    thread.provider.instance = "work".into();
    fixture.store.thread_upsert(&thread).unwrap();
    let work = thread.provider.clone();
    let send = |text: &'static str| {
        fixture.orchestrator.send_client_message(methods::ThreadsSendParams {
            thread_id: thread.id,
            message: UserMessage::text(text),
            message_id: None,
            interaction_mode: None,
            pal_mentions: Vec::new(),
            reply_to_consultation_id: None,
        })
    };

    // Signed out, then disabled: a fresh send on the account the thread
    // already runs refuses with the reason, and starts nothing.
    fixture.orchestrator.mark_account_signed_out(&work, true).unwrap();
    let error = send("while signed out").await.unwrap_err().to_string();
    assert!(error.contains("signed out"), "{error}");
    fixture.orchestrator.mark_account_signed_out(&work, false).unwrap();
    let mut settings = fixture.orchestrator.inner.settings.get();
    settings.disabled_providers.insert(work.kind);
    fixture.orchestrator.inner.settings.set(settings.clone()).unwrap();
    let error = send("while disabled").await.unwrap_err().to_string();
    assert!(error.contains("disabled"), "{error}");
    settings.disabled_providers.clear();
    fixture.orchestrator.inner.settings.set(settings).unwrap();
    assert_eq!(count(&fixture, thread.id, |p| matches!(p, EventPayload::TurnStarted { .. })), 0, "nothing was sent");

    // Queued before the account is withdrawn, the row stays refused;
    // a queued row on another provider dispatches as usual.
    let queued = methods::QueuedMessage {
        id: Uuid::now_v7(),
        thread_id: thread.id,
        message: UserMessage::text("queued before removal"),
        paused: false,
    };
    fixture.orchestrator.enqueue(queued.clone()).unwrap();
    let other = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Codex);
    fixture
        .orchestrator
        .enqueue(methods::QueuedMessage {
            id: Uuid::now_v7(),
            thread_id: other.id,
            message: UserMessage::text("other account work"),
            paused: false,
        })
        .unwrap();
    fixture.orchestrator.revoke_account(&work, "the account was removed").await;
    fixture.orchestrator.drain_queues().await.unwrap();
    assert_eq!(fixture.store.queue_list(Some(thread.id)).unwrap().len(), 1, "the withdrawn account's row stays queued");
    assert!(fixture.store.queue_list(Some(other.id)).unwrap().is_empty(), "the other account's row dispatched");
    let blocked = fixture.orchestrator.queue_blocked(&[queued]).await;
    assert_eq!(blocked.len(), 1);
    assert!(blocked[0].reason.contains("turned off"), "{}", blocked[0].reason);
}
