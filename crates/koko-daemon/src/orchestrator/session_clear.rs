//! `/clear` (`threads.session.clear`) and the model/effort change markers (issue #297, "Transcript basics").
//!
//! A clear closes the thread's agent process and forgets its provider session, so the next turn spawns a
//! fresh one with the same harness, account, model, effort and mode. Nothing is carried over: the portable
//! handoff is emptied and never reaches back past the clear. The transcript keeps every turn, with a
//! `SessionCleared` divider. A rewind to a turn before the divider resumes the session that turn ran in
//! (`session_for_rewind`), since each clear records the id it replaced.
//!
//! Every turn records its model and effort (`turn_settings:<turn>`); when they differ from the previous
//! turn's on the same account, a `TurnSettingsChanged` line goes before the turn. A harness or account
//! change already says so with `SessionTransitioned`, so it gets no second line.
//!
//! Each turn also records its permission mode and branch; when either differs from the previous turn's (and both
//! turns recorded it), a `TurnContextChanged` line goes before the turn, whatever the harness or account.

use super::*;
use serde::{Deserialize, Serialize};

/// Why a clear was refused. `problem::typed` reads it, so the client words the headline from its subject.
#[derive(Debug)]
pub(crate) struct ClearRefused(pub(crate) koko_protocol::rpc::Problem);

impl std::fmt::Display for ClearRefused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0.detail.as_deref().unwrap_or("the session can't be cleared now"))
    }
}

impl std::error::Error for ClearRefused {}

fn refused(subject: &str, title: &str, hint: &str, detail: &str) -> anyhow::Error {
    use koko_protocol::rpc::{Problem, ProblemKind};
    ClearRefused(Problem::new(ProblemKind::Conflict, detail).with_subject(subject).with_copy(title, hint)).into()
}

/// The model and effort a turn ran with, on which account, and the context around it: its permission mode and the
/// branch its working copy was on. The context fields are absent on records from before they were kept; a change is
/// only marked against a record that has them.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(super) struct TurnSettings {
    provider: ProviderInstance,
    model: Option<String>,
    effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    permission_mode: Option<PermissionMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    branch: Option<String>,
}

/// The branch a thread's working copy is on: its worktree's, else the checkout's `HEAD` read from disk (`.git` as a
/// directory, or a linked worktree's `gitdir:` file). `None` for a detached head or a folder that is not a checkout.
fn thread_branch(thread: &Thread) -> Option<String> {
    if let Some(worktree) = &thread.worktree {
        return Some(worktree.branch.clone()).filter(|branch| !branch.is_empty());
    }
    let cwd = std::path::Path::new(&thread.cwd);
    let dot_git = cwd.join(".git");
    let git_dir = if dot_git.is_dir() {
        dot_git
    } else {
        let pointer = std::fs::read_to_string(&dot_git).ok()?;
        let target = pointer.trim().strip_prefix("gitdir:")?.trim();
        cwd.join(target)
    };
    let head = std::fs::read_to_string(git_dir.join("HEAD")).ok()?;
    head.trim().strip_prefix("ref: refs/heads/").map(str::to_owned)
}

fn turn_settings_key(turn_id: TurnId) -> String {
    format!("turn_settings:{turn_id}")
}

fn last_settings_key(thread_id: ThreadId) -> String {
    format!("last_turn_settings:{thread_id}")
}

/// The provider session a clear, or a switch to a background compaction copy (issue #386), replaced.
struct Clear {
    seq: EventSeq,
    previous_session_id: Option<String>,
    provider: ProviderInstance,
    /// A switch to a compacted copy: the copy carries the turns before it, as a summary.
    switch: bool,
}

fn clears(events: &[ThreadEvent]) -> Vec<Clear> {
    let mut clears: Vec<Clear> = events
        .iter()
        .filter_map(|event| match &event.payload {
            EventPayload::SessionCleared { previous_session_id, provider } => {
                Some(Clear { seq: event.seq, previous_session_id: previous_session_id.clone(), provider: provider.clone(), switch: false })
            }
            // A switch is recorded on the first turn that ran in the copy, after that turn started: it
            // stands where that turn starts.
            EventPayload::BackgroundCompactionSwitched { previous_session_id, provider, .. } => Some(Clear {
                seq: event.turn_id.and_then(|turn| turn_started_seq(events, turn)).unwrap_or(event.seq),
                previous_session_id: Some(previous_session_id.clone()),
                provider: provider.clone(),
                switch: true,
            }),
            _ => None,
        })
        .collect();
    clears.sort_by_key(|clear| clear.seq);
    clears
}

fn turn_started_seq(events: &[ThreadEvent], turn_id: TurnId) -> Option<EventSeq> {
    events
        .iter()
        .find(|event| event.turn_id == Some(turn_id) && matches!(event.payload, EventPayload::TurnStarted { .. }))
        .map(|event| event.seq)
}

/// The sequence of the newest clear at or before `through` (0 when there is none): a portable handoff
/// never carries what came before it.
pub(super) fn cleared_through(events: &[ThreadEvent], through: EventSeq) -> EventSeq {
    events
        .iter()
        .rev()
        .find(|event| event.seq <= through && matches!(event.payload, EventPayload::SessionCleared { .. }))
        .map_or(0, |event| event.seq)
}

/// What a rewind to `target` (with `previous` the turn before it) does about clears that came after it.
pub(super) enum ClearedRewind {
    /// No clear between the target and now: the current session holds the target.
    Unaffected,
    /// The target was the first turn after a clear: start fresh, as that clear did.
    Fresh,
    /// The target ran in the session that a later clear replaced.
    Resume { session_id: Option<String>, provider: ProviderInstance },
}

pub(super) fn session_for_rewind(events: &[ThreadEvent], target: TurnId, previous: Option<TurnId>) -> ClearedRewind {
    let Some(target_seq) = turn_started_seq(events, target) else { return ClearedRewind::Unaffected };
    let clears = clears(events);
    let previous_seq = previous.and_then(|turn| turn_started_seq(events, turn));
    if let Some(previous_seq) = previous_seq
        && clears.iter().any(|clear| !clear.switch && clear.seq > previous_seq && clear.seq < target_seq)
    {
        return ClearedRewind::Fresh;
    }
    // The rewind keeps everything through the end of the turn before the target. A clear after the target
    // replaced the session holding it; a switch to a compacted copy after that kept turn did too, since the
    // copy holds a summary, not the turns the fork must cut at. Either way the replaced session comes back.
    let kept_through = previous_seq.unwrap_or(target_seq);
    let boundary = clears.into_iter().find(|clear| if clear.switch { clear.seq > kept_through } else { clear.seq > target_seq });
    match boundary {
        Some(clear) => ClearedRewind::Resume { session_id: clear.previous_session_id, provider: clear.provider },
        None => ClearedRewind::Unaffected,
    }
}

fn left_key(thread_id: ThreadId) -> String {
    format!("cleared_sessions:{thread_id}")
}

/// Remember that `thread` left `session_id` of `provider`, so "Import all" and the session picker don't offer
/// it as another thread. The newest few are kept.
pub(super) fn remember_left_session(
    store: &koko_store::Store,
    thread_id: ThreadId,
    provider: &ProviderInstance,
    session_id: &str,
) -> Result<()> {
    const KEEP: usize = 32;
    let mut left: Vec<(ProviderInstance, String)> =
        store.meta_get(&left_key(thread_id))?.and_then(|saved| serde_json::from_str(&saved).ok()).unwrap_or_default();
    if left.iter().any(|(owner, id)| owner == provider && id == session_id) {
        return Ok(());
    }
    left.push((provider.clone(), session_id.to_string()));
    let excess = left.len().saturating_sub(KEEP);
    left.drain(..excess);
    store.meta_set(&left_key(thread_id), &serde_json::to_string(&left)?)
}

/// Every session a thread left with `/clear`, as `pi_sessions::session_owners` keys them.
pub(crate) fn cleared_sessions_by_thread(store: &koko_store::Store) -> HashMap<ThreadId, Vec<crate::pi_sessions::SessionKey>> {
    let mut out: HashMap<ThreadId, Vec<crate::pi_sessions::SessionKey>> = HashMap::new();
    for (key, saved) in store.meta_list_prefix("cleared_sessions:").unwrap_or_default() {
        let Some(thread_id) = key.strip_prefix("cleared_sessions:").and_then(|id| id.parse::<ThreadId>().ok()) else { continue };
        let Ok(left) = serde_json::from_str::<Vec<(ProviderInstance, String)>>(&saved) else { continue };
        out.entry(thread_id).or_default().extend(left.into_iter().map(|(provider, id)| (provider.kind, provider.instance, id)));
    }
    out
}

impl Orchestrator {
    /// A rewind across a clear moves the thread off its current session: keep that one owned too.
    pub(super) fn leave_current_session(&self, thread: &Thread) -> Result<()> {
        match &thread.provider_session_id {
            Some(id) => remember_left_session(&self.inner.store, thread.id, &thread.provider, id),
            None => Ok(()),
        }
    }

    /// `threads.session.clear`: start the thread's next turn in a fresh provider session.
    pub async fn clear_session(&self, thread_id: ThreadId) -> Result<()> {
        self.ensure_not_subagent(thread_id)?;
        let admission = self.session_admission(thread_id).await;
        let _admission = admission.lock().await;
        let thread = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("Thread not found."))?;
        if matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval) || self.is_rotating(thread_id) {
            return Err(refused(
                "turn_running",
                "Stop the current turn first",
                "Then type /clear again to start a new session.",
                "a turn is running in this thread",
            ));
        }
        if self.inner.store.runtime_tasks_for_thread(thread_id)?.iter().any(|task| task.status.is_active()) {
            return Err(refused(
                "background_work",
                "Stop the background work first",
                "Agents or processes this session started are still running. Stop them, then type /clear again.",
                "background work is active in this thread",
            ));
        }
        if thread.status == ThreadStatus::Archived {
            return Err(anyhow!("This chat is archived. Start a new chat to keep working."));
        }
        // Nothing to clear before the first turn.
        if self.inner.store.latest_event_of_kinds(thread_id, &["turn_started"])?.is_none() {
            return Ok(());
        }

        let (live, retained) = {
            let mut sessions = self.inner.sessions.lock().await;
            let live = sessions.remove(&thread_id);
            let mut retained_sessions = self.inner.retained_sessions.lock().await;
            let keys: Vec<_> = retained_sessions.keys().filter(|(id, _)| *id == thread_id).cloned().collect();
            let retained: Vec<_> = keys.into_iter().filter_map(|key| retained_sessions.remove(&key)).map(|(_, live)| live).collect();
            (live, retained)
        };
        self.inner.pending_rewinds.lock().await.remove(&thread_id);
        for live in live.iter().chain(retained.iter()) {
            live.mark_released();
            self.revoke_native_session(live);
            if let Err(error) = live.session.close().await {
                tracing::warn!(%thread_id, %error, "the cleared agent process did not close cleanly");
            }
        }

        let mut thread = self.inner.store.thread_get(thread_id)?.unwrap_or(thread);
        self.leave_current_session(&thread)?;
        let previous_session_id = thread.provider_session_id.take();
        let provider = thread.provider.clone();
        let thread = self.update_thread(thread)?;
        // Every account's saved session of this thread predates the clear: none is resumed again, and a later
        // switch hands over only what follows the clear.
        self.forget_native_bindings(&thread)?;
        self.inner.store.meta_set(&format!("handoff:{thread_id}"), "")?;
        self.emit(thread_id, None, EventPayload::SessionCleared { previous_session_id, provider })?;
        self.reset_background_compaction(thread_id, None, BackgroundCompactionDiscard::Cleared)?;
        Ok(())
    }

    /// At the start of `turn_id`: remember its model, effort, permission mode and branch, and mark a change since the
    /// previous turn.
    pub(super) fn record_turn_settings(&self, thread: &Thread, turn_id: TurnId) -> Result<()> {
        let current = TurnSettings {
            provider: thread.provider.clone(),
            model: thread.model.clone(),
            effort: thread.effort.clone(),
            permission_mode: Some(thread.permission_mode),
            branch: thread_branch(thread),
        };
        let encoded = serde_json::to_string(&current)?;
        let previous = self
            .inner
            .store
            .meta_get(&last_settings_key(thread.id))?
            .filter(|saved| !saved.is_empty())
            .and_then(|saved| serde_json::from_str::<TurnSettings>(&saved).ok());
        self.inner.store.meta_set_many(&[(&turn_settings_key(turn_id), &encoded), (&last_settings_key(thread.id), &encoded)])?;
        let Some(previous) = previous else { return Ok(()) };
        self.record_context_change(thread.id, &previous, &current)?;
        // Another harness or account says so with its own notice.
        if previous.provider != current.provider || (previous.model == current.model && previous.effort == current.effort) {
            return Ok(());
        }
        self.emit(
            thread.id,
            None,
            EventPayload::TurnSettingsChanged {
                provider: current.provider,
                model: current.model,
                effort: current.effort,
                previous_model: previous.model,
                previous_effort: previous.effort,
            },
        )?;
        Ok(())
    }

    /// A `TurnContextChanged` line when the permission mode or branch differs from the previous turn's. Either part
    /// counts only when both turns recorded it, so the first turn after an upgrade marks nothing.
    fn record_context_change(&self, thread_id: ThreadId, previous: &TurnSettings, current: &TurnSettings) -> Result<()> {
        let mode = match (previous.permission_mode, current.permission_mode) {
            (Some(before), Some(now)) if before != now => Some((before, now)),
            _ => None,
        };
        let branch = match (&previous.branch, &current.branch) {
            (Some(before), Some(now)) if before != now => Some((before.clone(), now.clone())),
            _ => None,
        };
        if mode.is_none() && branch.is_none() {
            return Ok(());
        }
        let (branch, previous_branch) = branch.map_or((None, None), |(before, now)| (Some(now), Some(before)));
        self.emit(
            thread_id,
            None,
            EventPayload::TurnContextChanged {
                permission_mode: mode.map(|(_, now)| now),
                previous_permission_mode: mode.map(|(before, _)| before),
                branch,
                previous_branch,
            },
        )?;
        Ok(())
    }

    /// The session reported the model it runs (`claude-opus-5-5` for the selection `opus`): the turn's saved settings
    /// take that name, so the next turn, which starts with it, is not marked as a model change.
    pub(super) fn note_bound_model(&self, thread: &Thread, turn_id: Option<TurnId>, model: &str) -> Result<()> {
        let mut keys = vec![last_settings_key(thread.id)];
        keys.extend(turn_id.map(turn_settings_key));
        for key in keys {
            let Some(mut saved) = self
                .inner
                .store
                .meta_get(&key)?
                .filter(|saved| !saved.is_empty())
                .and_then(|saved| serde_json::from_str::<TurnSettings>(&saved).ok())
            else {
                continue;
            };
            if saved.provider != thread.provider || saved.model.as_deref() == Some(model) {
                continue;
            }
            saved.model = Some(model.to_owned());
            self.inner.store.meta_set(&key, &serde_json::to_string(&saved)?)?;
        }
        Ok(())
    }

    /// After a rewind that drops `turn_id` and later turns: the next turn compares with the turn before it.
    pub(super) fn rewind_turn_settings(&self, thread_id: ThreadId, kept: Option<TurnId>) -> Result<()> {
        let saved = match kept {
            Some(turn) => self.inner.store.meta_get(&turn_settings_key(turn))?.unwrap_or_default(),
            None => String::new(),
        };
        self.inner.store.meta_set(&last_settings_key(thread_id), &saved)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(seq: EventSeq, turn_id: Option<TurnId>, payload: EventPayload) -> ThreadEvent {
        ThreadEvent { seq, thread_id: ThreadId::nil(), turn_id, at: chrono::Utc::now(), payload }
    }

    fn started(seq: EventSeq, turn: TurnId) -> ThreadEvent {
        event(
            seq,
            Some(turn),
            EventPayload::TurnStarted {
                message_id: MessageId::now_v7(),
                message: UserMessage::text("hi"),
                interaction_mode: Default::default(),
            },
        )
    }

    fn cleared(seq: EventSeq, session: &str) -> ThreadEvent {
        event(
            seq,
            None,
            EventPayload::SessionCleared {
                previous_session_id: Some(session.into()),
                provider: ProviderInstance::default_for(ProviderKind::ClaudeCode),
            },
        )
    }

    #[test]
    fn a_rewind_before_a_clear_resumes_the_session_the_turn_ran_in() {
        let (t1, t2, t3, t4) = (TurnId::now_v7(), TurnId::now_v7(), TurnId::now_v7(), TurnId::now_v7());
        // t1, t2 in "a"; clear; t3 in "b"; clear; t4 in the current session.
        let events = vec![started(1, t1), started(2, t2), cleared(3, "a"), started(4, t3), cleared(5, "b"), started(6, t4)];
        assert!(matches!(session_for_rewind(&events, t2, Some(t1)), ClearedRewind::Resume { session_id: Some(ref id), .. } if id == "a"));
        // t3 was the first turn after the first clear: rewinding to it starts fresh, as that clear did.
        assert!(matches!(session_for_rewind(&events, t3, Some(t2)), ClearedRewind::Fresh));
        // Likewise t4, the first turn of the current session: its predecessor is in another session.
        assert!(matches!(session_for_rewind(&events, t4, Some(t3)), ClearedRewind::Fresh));
        let t5 = TurnId::now_v7();
        let mut later = events.clone();
        later.push(started(7, t5));
        assert!(matches!(session_for_rewind(&later, t5, Some(t4)), ClearedRewind::Unaffected));
        assert_eq!(cleared_through(&events, 6), 5);
        assert_eq!(cleared_through(&events, 4), 3);
        assert_eq!(cleared_through(&events, 2), 0);
    }

    fn switched(seq: EventSeq, turn: TurnId, from: &str) -> ThreadEvent {
        event(
            seq,
            Some(turn),
            EventPayload::BackgroundCompactionSwitched {
                provider: ProviderInstance::default_for(ProviderKind::ClaudeCode),
                previous_session_id: from.into(),
                session_id: format!("{from}-copy"),
                context_tokens_before: 700_000,
                context_tokens_after: Some(40_000),
                tail_turns: 0,
                cost_usd: None,
            },
        )
    }

    #[test]
    fn a_rewind_that_keeps_a_turn_before_a_background_switch_resumes_the_source_session() {
        let (t1, t2, t3, t4) = (TurnId::now_v7(), TurnId::now_v7(), TurnId::now_v7(), TurnId::now_v7());
        // t1, t2 in "a"; t3 is the first turn in the compacted copy (its switch is recorded after it started); t4 too.
        let events = vec![started(1, t1), started(2, t2), started(3, t3), switched(4, t3, "a"), started(5, t4)];
        // Before the switch: "a" holds the kept turns, the copy only a summary of them.
        assert!(matches!(session_for_rewind(&events, t2, Some(t1)), ClearedRewind::Resume { session_id: Some(ref id), .. } if id == "a"));
        // The first turn in the copy: what is kept (t2) is in "a", so it comes back. Unlike a clear, not fresh.
        assert!(matches!(session_for_rewind(&events, t3, Some(t2)), ClearedRewind::Resume { session_id: Some(ref id), .. } if id == "a"));
        // Both turns in the copy: the copy holds t3, nothing to change.
        assert!(matches!(session_for_rewind(&events, t4, Some(t3)), ClearedRewind::Unaffected));
    }

    #[test]
    fn a_clear_after_a_background_switch_still_resumes_the_copy_for_turns_in_it() {
        let (t1, t2, t3, t4, t5) = (TurnId::now_v7(), TurnId::now_v7(), TurnId::now_v7(), TurnId::now_v7(), TurnId::now_v7());
        // t1 in "a"; t2, t3 in the copy "a-copy"; clear; t4, t5 fresh.
        let events = vec![
            started(1, t1),
            started(2, t2),
            switched(3, t2, "a"),
            started(4, t3),
            cleared(5, "a-copy"),
            started(6, t4),
            started(7, t5),
        ];
        assert!(
            matches!(session_for_rewind(&events, t3, Some(t2)), ClearedRewind::Resume { session_id: Some(ref id), .. } if id == "a-copy")
        );
        assert!(matches!(session_for_rewind(&events, t2, Some(t1)), ClearedRewind::Resume { session_id: Some(ref id), .. } if id == "a"));
        assert!(matches!(session_for_rewind(&events, t4, Some(t3)), ClearedRewind::Fresh));
        assert!(matches!(session_for_rewind(&events, t5, Some(t4)), ClearedRewind::Unaffected));
        // A clear is still where a portable handoff stops; a switch is not.
        assert_eq!(cleared_through(&events, 7), 5);
        assert_eq!(cleared_through(&events, 4), 0);
    }
}
