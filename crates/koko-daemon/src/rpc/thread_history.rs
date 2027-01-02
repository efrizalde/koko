//! Read-only thread discovery and message paging. The connection layer
//! authorizes the RPC, this module enforces project scope and keeps blocking
//! storage and list assembly off the WebSocket executor.
use super::*;

pub(super) async fn dispatch_thread_history(
    state: &AppState,
    ctx: &ConnectionCtx,
    method: &str,
    slot: &mut Option<Value>,
) -> Result<Value, RpcError> {
    let params = slot.take().unwrap_or_default();
    match method {
        ThreadsList::NAME => {
            let p = parse_or_default(params)?;
            let state = state.clone();
            let principal = ctx.principal.clone();
            tokio::task::spawn_blocking(move || ok(threads_list(&state, &principal, p)?)).await.map_err(internal)?
        }
        ThreadsSearch::NAME => {
            let p: ThreadsSearchParams = parse_or_default(params)?;
            let project_id = (!p.all_projects).then_some(p.project_id).flatten();
            if let Some(pid) = project_id {
                require_project(&ctx.principal, pid)?;
            }
            let preferred_project_id = p.all_projects.then_some(p.project_id).flatten();
            let filters = koko_store::ThreadSearchFilters {
                include_archived: p.include_archived,
                archived_only: p.archived_only,
                updated_after: p.updated_after,
                updated_before: p.updated_before,
                has_changes: p.has_changes,
            };
            let store = state.store.clone();
            let mut page = tokio::task::spawn_blocking(move || {
                store.search_thread_history(project_id, preferred_project_id, p.query.as_deref(), &filters, p.cursor.as_deref(), p.limit)
            })
            .await
            .map_err(internal)?
            .map_err(bad)?;
            if ctx.principal.allowed_projects.is_some() {
                page.threads.retain(|t| ctx.principal.allows_project(t.thread.project_id));
            }
            let hidden = state.orchestrator.pals().consultation_ids().map_err(internal)?;
            page.threads.retain(|t| !hidden.contains(&t.thread.id));
            ok(ThreadsSearchResult { threads: page.threads, next_cursor: page.next_cursor })
        }
        ThreadsRead::NAME => {
            let p: ThreadsReadParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            let store = state.store.clone();
            let page = tokio::task::spawn_blocking(move || {
                store.read_thread_history(p.thread_id, p.before_seq, p.through_seq, p.limit, p.message_seq, p.text_offset)
            })
            .await
            .map_err(internal)?
            .map_err(bad)?;
            let messages = page
                .messages
                .into_iter()
                .map(|message| ThreadReadMessage {
                    seq: message.seq,
                    turn_id: message.turn_id,
                    role: message.role,
                    text: message.text,
                    created_at: message.created_at,
                    attribution: message.attribution,
                    text_offset: message.text_offset,
                    next_text_offset: message.next_text_offset,
                    text_truncated: message.text_truncated,
                })
                .collect();
            ok(ThreadsReadResult { thread: page.thread, messages, next_before_seq: page.next_before_seq, through_seq: page.through_seq })
        }
        _ => {
            *slot = Some(params);
            Err(RpcError::method_not_found(method))
        }
    }
}

type PendingKinds = std::collections::HashMap<ThreadId, PendingRequestKind>;

/// `threads.list`. `head_seq` is read before the rows, so a change the rows miss has a later `change_seq` and
/// is returned by the next `since_seq` call.
fn threads_list(state: &AppState, principal: &crate::auth::Principal, p: ThreadsListParams) -> Result<ThreadsListResult, RpcError> {
    if let Some(pid) = p.project_id {
        require_project(principal, pid)?;
    }
    // Only an unrestricted, unbounded, all-kinds read proves a missing thread is gone (deleted while a
    // client was closed). A project-restricted caller never sees other projects' rows, so absence in
    // their list must not read as deletion.
    let complete = principal.allowed_projects.is_none()
        && p.project_id.is_none()
        && p.parent_thread_id.is_none()
        && p.include_archived
        && p.include_subagents
        && p.include_inbound
        && p.since_seq.is_none()
        && p.settled_limit.is_none();
    let head_seq = state.store.events_head_seq().map_err(internal)?;
    let mut threads = match p.since_seq {
        // Archived rows come back too: the client drops them.
        Some(since) => state.store.threads_changed_since(since, p.project_id).map_err(internal)?,
        None => state.store.threads_list(p.project_id, p.include_archived).map_err(internal)?,
    };
    if principal.allowed_projects.is_some() {
        threads.retain(|thread| principal.allows_project(thread.project_id));
    }
    // A parent whose delegated children still run must say so, or a client that starts while they work never
    // lists them. Counted in the store, before the children are filtered out below.
    let mut running_children = state.store.delegations_running_by_parent().map_err(internal)?;
    // Children on other machines count too: a client reads their records (`delegations.remote_list`) for these parents.
    for child in state.store.remote_children_active().map_err(internal)? {
        if !child.state.is_terminal() {
            *running_children.entry(child.parent_thread_id).or_default() += 1;
        }
    }
    let changed: Vec<ThreadId> = threads.iter().map(|thread| thread.id).collect();
    // Subagent and delegated threads are opt-in: older clients must never list one as a normal thread.
    if let Some(parent) = p.parent_thread_id {
        threads.retain(|thread| (thread.subagent.is_some() || thread.delegation.is_some()) && thread.parent_thread_id == Some(parent));
    } else if !p.include_subagents {
        // A child another machine delegated here has no parent on this machine, so it lists as a thread of its own;
        // clients nest it under the thread that started it (`Thread::origin`).
        threads.retain(|thread| (thread.subagent.is_none() && thread.delegation.is_none()) || thread.is_remote_child());
    }
    // A tagged Pal replies on the source thread. Its execution session is never a chat.
    let hidden = state.orchestrator.pals().consultation_ids().map_err(internal)?;
    threads.retain(|thread| !hidden.contains(&thread.id));
    // The hidden threads that record other machines' tool calls are opt-in too.
    if !p.include_inbound {
        threads.retain(|thread| thread.inbound.is_none());
    }
    let (own_pending, child_pending) = pending_request_kinds(state).map_err(internal)?;
    let mut activity: Vec<ThreadActivitySummary> = threads
        .iter()
        .map(|thread| {
            let mut summary = state.store.thread_activity(thread.id).map_err(internal)?;
            summary.active_children = running_children.get(&thread.id).copied().unwrap_or(0);
            summary.pending_request = own_pending.get(&thread.id).copied();
            summary.pending_child_request = child_pending.get(&thread.id).copied();
            Ok(summary)
        })
        .collect::<Result<Vec<_>, RpcError>>()?
        .into_iter()
        .filter(|summary| {
            summary.state.is_some()
                || summary.active_children > 0
                || summary.pending_request.is_some()
                || summary.pending_child_request.is_some()
        })
        .collect();
    let mut omitted = Vec::new();
    if let (Some(limit), None) = (p.settled_limit, p.since_seq) {
        omitted = limit_settled(&mut threads, &activity, limit, p.settled_offset.unwrap_or(0));
        activity.retain(|summary| threads.iter().any(|thread| thread.id == summary.thread_id));
    }
    // Delegated agents are left out of the list, but their rows say what they wait on: add their kinds alone. A
    // cursor result adds them only for changed agents, so it never replaces a listed row's summary.
    let mut waiting: Vec<_> = own_pending
        .iter()
        .filter(|(id, _)| !threads.iter().any(|thread| thread.id == **id))
        .filter(|(id, _)| p.since_seq.is_none() || changed.contains(id))
        .filter(|(id, _)| principal.allowed_projects.is_none() || require_thread_project(state, principal, **id).is_ok())
        .collect();
    waiting.sort_by_key(|(id, _)| **id);
    activity.extend(waiting.into_iter().map(|(id, kind)| ThreadActivitySummary {
        thread_id: *id,
        state: None,
        active_agents: 0,
        active_processes: 0,
        active_monitors: 0,
        active_children: 0,
        pending_request: Some(*kind),
        pending_child_request: child_pending.get(id).copied(),
    }));
    state.store.fill_reply_previews(&mut threads).map_err(internal)?;
    state.orchestrator.fill_next_turn_targets(&mut threads);
    let mut archived = if p.parent_thread_id.is_none() && !p.include_archived {
        state
            .store
            .archived_thread_counts(p.project_id)
            .map_err(internal)?
            .into_iter()
            .map(|(project_id, count)| ProjectThreadCount { project_id, count })
            .collect()
    } else {
        Vec::new()
    };
    if principal.allowed_projects.is_some() {
        archived.retain(|count| principal.allows_project(count.project_id));
    }
    Ok(ThreadsListResult { threads, activity, head_seq: Some(head_seq), omitted, archived, complete })
}

/// `settled_limit`: per project keep every active thread (pinned, running, awaiting approval, or with an activity
/// summary, the client's `threadListCursor` definition) and the `limit` newest settled ones after `offset`. The
/// rows arrive newest first. Returns how many older settled threads each project left out.
fn limit_settled(threads: &mut Vec<Thread>, activity: &[ThreadActivitySummary], limit: u32, offset: u32) -> Vec<ProjectThreadCount> {
    let active: std::collections::HashSet<ThreadId> = activity.iter().map(|summary| summary.thread_id).collect();
    let is_settled = |thread: &Thread| {
        !thread.pinned && !matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval) && !active.contains(&thread.id)
    };
    let mut seen: std::collections::HashMap<ProjectId, u32> = std::collections::HashMap::new();
    let mut omitted: Vec<ProjectThreadCount> = Vec::new();
    threads.retain(|thread| {
        if !is_settled(thread) {
            return true;
        }
        let index = seen.entry(thread.project_id).or_default();
        let position = *index;
        *index += 1;
        if position < offset {
            return false;
        }
        if position - offset < limit {
            return true;
        }
        match omitted.iter_mut().find(|count| count.project_id == thread.project_id) {
            Some(count) => count.count += 1,
            None => omitted.push(ProjectThreadCount { project_id: thread.project_id, count: 1 }),
        }
        false
    });
    omitted
}

/// Each thread's oldest waiting request kind and the highest priority request below each parent.
fn pending_request_kinds(state: &AppState) -> anyhow::Result<(PendingKinds, PendingKinds)> {
    let store = &state.store;
    let mut own = PendingKinds::new();
    let mut below = PendingKinds::new();
    for approval in store.approvals_pending(None)? {
        // Activity is keyed to live threads: a request left on an archived
        // or deleted thread changes nothing and must not bring the thread
        // back into activity lists as needing attention.
        let target = state.orchestrator.consultation_source(approval.thread_id).map_or(approval.thread_id, |s| s.thread_id);
        let Some(owner) = store.thread_get(target)? else { continue };
        if owner.status == ThreadStatus::Archived {
            continue;
        }
        let kind = approval.pending_kind();
        own.entry(target).or_insert(kind);
        let mut cursor = Some(owner);
        for _ in 0..16 {
            let Some(thread) = cursor.filter(|thread| thread.delegation.is_some()) else { break };
            let Some(parent) = thread.parent_thread_id else { break };
            cursor = store.thread_get(parent)?;
            // An archived ancestor does not collect its children's attention.
            if cursor.as_ref().is_none_or(|thread| thread.status == ThreadStatus::Archived) {
                continue;
            }
            let entry = below.entry(parent).or_insert(kind);
            *entry = (*entry).max(kind);
        }
    }
    for (start, _) in store.pending_pal_questions()? {
        if store.thread_get(start.thread_id)?.is_some_and(|t| t.status != ThreadStatus::Archived) {
            own.entry(start.thread_id).or_insert(PendingRequestKind::Question);
        }
    }
    Ok((own, below))
}
