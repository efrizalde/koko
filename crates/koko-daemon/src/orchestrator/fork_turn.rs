//! Fork a thread from a settled turn (`threads.fork`, issue #277).
//!
//! The fork is a new thread on this machine whose log is the source's log
//! copied through the chosen turn, closed by a `ThreadForked` boundary
//! event. The source is never written. Where the fork runs is the caller's
//! choice: its own worktree at the boundary checkpoint, or the source's
//! current folder. The provider conversation forks natively when the
//! driver supports it and the boundary anchors and session line up (the
//! same `RewindPoint` machinery a rewind uses, applied at the fork's first
//! send); otherwise the first send reconstructs context from the retained
//! transcript through the portable handoff. A native fork that fails at
//! spawn falls back to reconstruction instead of failing the send.

use std::collections::BTreeMap;

use super::*;

/// The turns still in the conversation, in order: the log with reverted
/// turns cut away, as the transcript shows it.
fn live_turns(events: &[ThreadEvent]) -> Vec<TurnId> {
    let through = events.last().map_or(0, |event| event.seq);
    turn_order(&antigravity_rules::events_without_reverted(events, through))
}

/// A turn is settled when its last word is a completion: a later
/// `TurnResumed` reopens it until it completes again, and a failure is not
/// an assistant turn to fork from. Returns the completion's sequence.
fn settled_at(events: &[ThreadEvent], turn_id: TurnId) -> Option<EventSeq> {
    let mut settled = None;
    for event in events.iter().filter(|event| event.turn_id == Some(turn_id)) {
        match &event.payload {
            EventPayload::TurnCompleted { .. } => settled = Some(event.seq),
            EventPayload::TurnStarted { .. } | EventPayload::TurnResumed | EventPayload::TurnFailed { .. } => settled = None,
            _ => {}
        }
    }
    settled
}

fn turn_started_seq(events: &[ThreadEvent], turn_id: TurnId) -> Option<EventSeq> {
    events
        .iter()
        .find(|event| event.turn_id == Some(turn_id) && matches!(event.payload, EventPayload::TurnStarted { .. }))
        .map(|event| event.seq)
}

fn anchors(checkpoint: &Checkpoint) -> TurnAnchors {
    TurnAnchors { turn_id: checkpoint.provider_turn_id.clone(), previous_end: checkpoint.provider_turn_end.clone() }
}

/// The provider session the chosen turn ran in, when a native fork may use
/// it: the current session when no clear or harness/account transition
/// came after the turn, or the session a later clear replaced. Anything
/// else reconstructs.
fn native_session(events: &[ThreadEvent], source: &Thread, chosen_start: EventSeq) -> Option<String> {
    let mut cleared: Option<(Option<String>, ProviderInstance)> = None;
    for event in events.iter().filter(|event| event.seq > chosen_start) {
        match &event.payload {
            EventPayload::SessionTransitioned { .. } => return None,
            EventPayload::SessionCleared { previous_session_id, provider } => {
                cleared = Some((previous_session_id.clone(), provider.clone()));
                break;
            }
            _ => {}
        }
    }
    match cleared {
        Some((session_id, provider)) if provider == source.provider => session_id,
        Some(_) => None,
        None => source.provider_session_id.clone(),
    }
}

impl Orchestrator {
    /// `threads.fork`: branch `params.thread_id` from a settled turn.
    pub async fn fork_thread(&self, params: ThreadsForkParams) -> Result<ThreadsForkResult> {
        self.ensure_not_subagent(params.thread_id)?;
        self.ensure_not_inbound(params.thread_id)?;
        let admission = self.session_admission(params.thread_id).await;
        let _admission = admission.lock().await;

        if let Some(operation_id) = params.operation_id
            && let Some(existing) = self
                .inner
                .store
                .meta_get(&format!("fork_op:{operation_id}"))?
                .and_then(|id| id.parse::<ThreadId>().ok())
                .and_then(|id| self.inner.store.thread_get(id).ok().flatten())
            && let Some(lineage) = &existing.forked_from
        {
            return Ok(ThreadsForkResult { conversation: lineage.conversation, thread: existing });
        }

        let source = self.inner.store.thread_get(params.thread_id)?.ok_or_else(|| anyhow!("thread not found"))?;
        if let Some(moved) = &source.moved
            && matches!(moved.state, MoveState::Departing | MoveState::Departed)
        {
            return Err(anyhow!("This thread moved to another machine. Fork it there instead."));
        }
        let project = self.inner.store.project_get(source.project_id)?.ok_or_else(|| anyhow!("project not found"))?;
        let free_chat = is_free_chat_project(source.project_id);
        let group = group_git::is_group(&source);

        let events = self.inner.store.events_for_thread(source.id)?;
        let live = live_turns(&events);
        let chosen = match params.turn_id {
            Some(turn_id) => {
                if !live.contains(&turn_id) {
                    return Err(anyhow!("That turn is not in this thread's conversation anymore, so it can't be forked from."));
                }
                turn_id
            }
            None => live
                .iter()
                .rev()
                .find(|turn| settled_at(&events, **turn).is_some())
                .copied()
                .ok_or_else(|| anyhow!("This thread has no finished reply to fork from yet."))?,
        };
        if settled_at(&events, chosen).is_none() {
            return Err(anyhow!("Fork from a finished reply: this turn hasn't settled yet."));
        }
        let chosen_index = live.iter().position(|turn| *turn == chosen).unwrap();
        let next_turn = live.get(chosen_index + 1).copied();
        let chosen_start = turn_started_seq(&events, chosen).ok_or_else(|| anyhow!("That turn is not in this thread."))?;
        // The boundary: everything before the next live turn starts, so the
        // chosen turn's trailing records (checkpoint, pull request, outside
        // changes) come along and nothing of later turns does.
        let boundary = next_turn
            .and_then(|turn| turn_started_seq(&events, turn))
            .map(|seq| seq.saturating_sub(1))
            .unwrap_or_else(|| events.last().map_or(0, |event| event.seq));

        let checkpoints = self.inner.store.checkpoints_for_thread(source.id)?;
        let chosen_checkpoint = checkpoints.iter().find(|c| c.turn_id == chosen).cloned();
        let next_checkpoint = next_turn.and_then(|turn| checkpoints.iter().find(|c| c.turn_id == turn).cloned());

        // Environment first: a refused worktree must not leave a thread behind.
        let fork_id = Uuid::now_v7();
        let (worktree, cwd, members) = match params.environment {
            ForkEnvironment::Local => (source.worktree.clone(), source.cwd.clone(), source.members.clone()),
            ForkEnvironment::Worktree => {
                if free_chat {
                    return Err(anyhow!("Free chats don't use worktrees. Fork into the same folder instead."));
                }
                if !project.is_git && !group {
                    return Err(anyhow!("This project is not a git repository, so the fork can't get its own worktree."));
                }
                // A finished turn's "after" snapshot may still be writing.
                let _checkpoint = self
                    .checkpoint_lock(source.id)
                    .try_lock_owned()
                    .map_err(|_| anyhow!("A checkpoint is still being written for this thread. Wait a moment, then fork again."))?;
                let Some(checkpoint) = &chosen_checkpoint else {
                    return Err(anyhow!(
                        "There's no checkpoint for this turn, so the fork can't start from its files. Fork into the same folder instead."
                    ));
                };
                if group {
                    if checkpoint.incomplete {
                        return Err(anyhow!(
                            "This turn's checkpoint is incomplete, so the fork can't start from its files. Fork into the same folder instead."
                        ));
                    }
                    let mut starts = BTreeMap::new();
                    for member in source.members.iter().filter(|m| m.included) {
                        let after = checkpoint
                            .repos
                            .iter()
                            .find(|repo| repo.repo == member.path)
                            .and_then(|repo| repo.after.clone())
                            .ok_or_else(|| {
                                anyhow!("There's no checkpoint for {} at this turn, so the fork can't start from its files.", member.name)
                            })?;
                        starts.insert(member.path.clone(), after);
                    }
                    let (worktree, members) =
                        self.create_group_workspace(&project, fork_id, source.members.clone(), &starts, None, None).await?;
                    let cwd = worktree.path.clone();
                    (Some(worktree), cwd, members)
                } else {
                    let Some(after) = &checkpoint.after else {
                        return Err(anyhow!(
                            "There's no checkpoint for this turn, so the fork can't start from its files. Fork into the same folder instead."
                        ));
                    };
                    let worktree = self.create_worktree(&project, fork_id, Some(after), None).await?;
                    let cwd = worktree.path.clone();
                    (Some(worktree), cwd, Vec::new())
                }
            }
        };

        // The fork carries the source's current provider, model and effort.
        // Its permission mode is the caller's when named and the source's
        // otherwise, except a side chat: read-only by default (#51), so an
        // unnamed mode starts supervised instead of inheriting a parent
        // that may mutate without approval. Naming a mode stays the
        // explicit opt-in, like promoting the chat later.
        let target = self.thread_target(source.id)?.target;
        let mut permission_mode = params
            .permission_mode
            .unwrap_or_else(|| if params.side_chat == Some(true) { PermissionMode::Supervised } else { source.permission_mode });
        // Muse Code never asks before an edit, so its side chat is read-only the other way: in Plan mode.
        let mut interaction_mode = InteractionMode::default();
        if params.side_chat == Some(true) && target.provider.kind == ProviderKind::Muse && permission_mode == PermissionMode::Supervised {
            permission_mode = PermissionMode::AcceptEdits;
            interaction_mode = InteractionMode::Plan;
        }
        self.validate_mode(&target.provider, None, permission_mode)?;
        let title = params.title.filter(|t| !t.trim().is_empty()).unwrap_or_else(|| format!("{} (fork)", source.title));

        // Native fork eligibility: driver support, boundary anchors, the
        // session the turn ran in, and a source that is not mid-turn.
        let source_busy = matches!(source.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval)
            || self.inner.store.runtime_tasks_for_thread(source.id)?.iter().any(|task| task.status.is_active());
        let driver_supports_fork = self.inner.drivers.get(target.provider.kind).is_some_and(|d| d.supports_fork());
        let anchors_present = chosen_checkpoint.as_ref().is_some_and(|c| c.provider_turn_end.is_some())
            || next_checkpoint.as_ref().is_some_and(|c| c.provider_turn_id.is_some());
        let pi_ok = chosen_checkpoint.as_ref().is_none_or(|_| {
            let position = checkpoints.iter().position(|c| c.turn_id == chosen).unwrap_or(0);
            crate::pi_sessions::ensure_rewindable(&self.inner.store, source.id, &checkpoints, position).is_ok()
        });
        let native_session_id = if driver_supports_fork && anchors_present && pi_ok && !source_busy && target.provider == source.provider {
            native_session(&events, &source, chosen_start)
        } else {
            None
        };
        let conversation = if native_session_id.is_some() { ForkConversation::Native } else { ForkConversation::Reconstructed };
        let lineage = ForkLineage {
            thread_id: source.id,
            turn_id: chosen,
            title: source.title.clone(),
            conversation,
            environment: params.environment,
            side_chat: params.side_chat,
        };

        // A fork keeps the source's folders, narrowed like a delegated child's (#997); a fork
        // into its own worktree reads them without writing to their shared checkouts.
        let roots = super::thread_roots::inherit(
            &super::thread_roots::effective(&source, &project),
            super::thread_roots::snapshot(
                &project,
                None,
                if worktree.is_some() { super::thread_roots::Isolation::ReadOnly } else { super::thread_roots::Isolation::Shared },
                target.provider.kind,
                permission_mode,
            )?,
            target.provider.kind,
            permission_mode,
        );
        let now = Utc::now();
        let mut thread = Thread {
            roots,
            id: fork_id,
            project_id: source.project_id,
            title,
            model: target.model.clone(),
            effort: target.effort.clone(),
            permission_mode,
            provider: target.provider.clone(),
            status: ThreadStatus::Idle,
            worktree,
            cwd,
            provider_session_id: native_session_id.clone(),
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
            latest_reply_preview: None,
            read_only: false,
            subagent: None,
            delegation: None,
            members,
            forked_from: Some(lineage),
            diff_layout: None,
            interaction_mode,
            branch: None,
            // The fork starts with a copy of the source's tags, then edits its own.
            tags: source.tags.clone(),
            quoted_from: None,
            comparison_group_id: None,
        };
        self.inner.store.thread_upsert(&thread)?;
        self.inner.store.thread_set_tags(thread.id, &thread.tags)?;
        if target.provider.instance != "default" {
            self.inner.store.meta_set(&format!("account_override:{}", thread.id), &target.provider.instance)?;
        }
        if native_session_id.is_some() {
            self.save_account_binding(&thread)?;
        }

        // Copy the log through the boundary. Store appends, not `emit`:
        // copied events are history, and their live side effects (queue
        // wakeups, schedule tracking, child questions) belong to the source.
        // Thread-record mirrors stay behind; the fork writes its own.
        self.inner.store.event_append(thread.id, None, EventPayload::ThreadCreated { thread: thread.clone() })?;
        let mut last_copied_seq = 0;
        let mut pin_targets = BTreeMap::new();
        for event in events.iter().filter(|event| event.seq <= boundary) {
            let mut payload = event.payload.clone();
            let mut target = None;
            match &mut payload {
                // Queue operations belong to the source. Delivered text is already in TurnStarted or MessageSteered.
                EventPayload::ThreadCreated { .. }
                | EventPayload::ThreadUpdated { .. }
                | EventPayload::ProviderSessionBound { .. }
                | EventPayload::MessageQueued { .. }
                | EventPayload::MessageQueueUpdated { .. }
                | EventPayload::MessageQueueMoved { .. }
                | EventPayload::MessageQueueMerged { .. }
                | EventPayload::MessageRemoved { .. } => continue,
                // Steering receipts are keyed globally, not by thread.
                EventPayload::MessageSteered { message_id, .. } => {
                    let original = *message_id;
                    *message_id = Uuid::now_v7();
                    target = Some((original, *message_id));
                }
                EventPayload::TurnStarted { message_id, .. }
                | EventPayload::AsyncQuestionsAnswered { message_id, .. }
                | EventPayload::AssistantMessageCompleted { message_id, .. } => target = Some((*message_id, *message_id)),
                EventPayload::MessagePinUpdated { message_id, pin, .. } => {
                    if let Some(&(id, seq)) = pin_targets.get(message_id) {
                        *message_id = id;
                        if let Some(pin) = pin {
                            pin.message_id = id;
                            pin.seq = seq;
                        }
                    }
                }
                EventPayload::CheckpointUpdated { checkpoint } => checkpoint.thread_id = thread.id,
                EventPayload::RuntimeTaskStarted { task }
                | EventPayload::RuntimeTaskUpdated { task }
                | EventPayload::RuntimeTaskCompleted { task } => task.thread_id = thread.id,
                EventPayload::ApprovalRequested { approval }
                | EventPayload::UserInputRequested { approval }
                | EventPayload::ApprovalAutoAllowed { approval } => approval.thread_id = thread.id,
                _ => {}
            }
            last_copied_seq = self.inner.store.event_append(thread.id, event.turn_id, payload)?.seq;
            // Even messages retaining their ID have a new transcript position in the fork.
            if let Some((original, id)) = target {
                pin_targets.insert(original, (id, last_copied_seq));
            }
        }
        // Checkpoints for the kept live turns, so diffs and rewinds work in
        // the fork exactly as in the source.
        for checkpoint in checkpoints.iter().filter(|c| live[..=chosen_index].contains(&c.turn_id)) {
            let mut copy = checkpoint.clone();
            copy.thread_id = thread.id;
            self.inner.store.checkpoint_upsert(&copy)?;
        }
        // Work still open at the boundary belongs to the source, not the
        // fork: settle it here the way a restart settles orphaned work, so
        // the fork never shows immortal tasks or unanswerable approvals.
        for mut task in self.inner.store.runtime_tasks_for_thread(thread.id)?.into_iter().filter(|task| task.status.is_active()) {
            task.status = RuntimeTaskStatus::Interrupted;
            task.detail = Some("This fork branched before the work finished".into());
            task.capabilities = RuntimeTaskCapabilities::default();
            task.updated_at = Utc::now();
            task.completed_at = Some(task.updated_at);
            self.inner.store.event_append(thread.id, Some(task.origin_turn_id), EventPayload::RuntimeTaskCompleted { task })?;
        }
        let mut unresolved: Vec<(ApprovalId, TurnId)> = Vec::new();
        for event in events.iter().filter(|event| event.seq <= boundary) {
            match &event.payload {
                EventPayload::ApprovalRequested { approval } | EventPayload::UserInputRequested { approval } => {
                    unresolved.push((approval.id, approval.turn_id));
                }
                EventPayload::ApprovalResolved { approval_id, .. } => unresolved.retain(|(id, _)| id != approval_id),
                EventPayload::ApprovalAutoAllowed { approval } => unresolved.retain(|(id, _)| id != &approval.id),
                _ => {}
            }
        }
        for (approval_id, turn_id) in unresolved {
            self.inner.store.event_append(
                thread.id,
                Some(turn_id),
                EventPayload::ApprovalResolved {
                    approval_id,
                    decision: ApprovalDecision::Deny { reason: Some("forked before it was answered".into()) },
                    answered_by: None,
                },
            )?;
        }

        // The fork inherits the source's current goal (#114) as its own
        // copy, even when the goal was set after the fork boundary.
        self.inherit_thread_goal(source.id, thread.id)?;

        // Per-turn settings the transcript markers and handoff labels read.
        for turn in &live[..=chosen_index] {
            for key in [format!("turn_settings:{turn}"), format!("turn_target:{turn}")] {
                if let Some(value) = self.inner.store.meta_get(&key)? {
                    self.inner.store.meta_set(&key, &value)?;
                }
            }
        }

        // Conversation carry-over: the native fork point for the first send,
        // or the portable handoff over the copied range. The handoff range
        // is recorded either way, so a failed native fork can fall back.
        let fork_events = self.inner.store.events_for_thread(thread.id)?;
        let after = session_clear::cleared_through(&fork_events, last_copied_seq);
        let handoff = serde_json::to_string(&(after, last_copied_seq))?;
        self.inner.store.meta_set(&format!("fork_handoff:{}", thread.id), &handoff)?;
        match conversation {
            ForkConversation::Native => {
                let point = RewindPoint {
                    drop_from: next_checkpoint.as_ref().map(anchors).unwrap_or_default(),
                    keep_through: chosen_checkpoint.as_ref().map(anchors),
                };
                self.inner.pending_rewinds.lock().await.insert(thread.id, point);
                self.inner.store.meta_set(&format!("fork_native:{}", thread.id), "1")?;
            }
            ForkConversation::Reconstructed => {
                self.inner.store.meta_set(&format!("handoff:{}", thread.id), &handoff)?;
            }
        }

        self.inner.store.event_append(
            thread.id,
            Some(chosen),
            EventPayload::ThreadForked {
                source_thread_id: source.id,
                source_turn_id: chosen,
                source_title: source.title.clone(),
                conversation,
                environment: params.environment,
            },
        )?;
        thread.last_seq = self.inner.store.events_for_thread(thread.id)?.last().map_or(0, |event| event.seq);
        let thread = self.update_thread(thread)?;
        if let Some(operation_id) = params.operation_id {
            self.inner.store.meta_set(&format!("fork_op:{operation_id}"), &thread.id.to_string())?;
        }
        Ok(ThreadsForkResult { thread, conversation })
    }
}
