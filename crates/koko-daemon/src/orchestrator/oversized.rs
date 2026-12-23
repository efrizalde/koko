//! Continuing a thread whose last request was refused for its size (issue #562), for an image the
//! provider could not read (issue #868), or for one tool call in its history the provider rejects
//! (issue #1051).
//!
//! An image the provider can't read (corrupt, empty, mislabelled) that entered the session's history
//! fails every later request the same way, text-only follow-ups included. It is recovered exactly like
//! an oversized history: the fresh session reads the history as text, so the image is not resent, nor
//! named as a file the agent could read back; the visible thread keeps it.
//!
//! After several large images enter a provider session's history, the provider
//! can refuse the whole request as too large. The session still holds that
//! history, so an ordinary follow-up would resend it and fail the same way:
//! the thread looks stuck even though the person only wants to continue in
//! text. When the previous turn ended in an explicit request-too-large
//! rejection (`koko_drivers::failure::is_request_too_large`), the next
//! ordinary message instead leaves that session behind: the process is
//! closed, the native session id is forgotten, and a fresh session gets the
//! bounded portable handoff (`accounts::portable_message`: the original
//! request and the progress so far as text, attachments as placeholders,
//! activity outcomes summarized) in front of the new message, which is sent
//! exactly once. The visible history keeps every turn, attachments included.
//!
//! What never triggers it: an explicit retry of the same turn
//! (`regenerate` passes `recover_oversized: false`, and a replayed
//! `message_id` returns before a turn starts), a compact request, an
//! unrelated failure, a newer turn that already answered, and a thread whose
//! session already changed after the failure (a clear, a rotation, a switch,
//! a rewind, or a handoff already waiting). A session with background work
//! still running is left alone rather than closed from under it; that
//! follow-up goes to the same session as before.
//!
//! A rejected tool call is the same lock with a name on it: the provider
//! refuses the whole request because one call in the history is malformed or
//! unpaired, and names that call's id (`failure::rejected_tool_call_ids`).
//! No driver here serializes the provider history itself, each harness owns
//! its session, so the precise removal happens in the history Koko resends:
//! the fresh session's portable handoff. Exactly the evidenced call and its
//! result are left out of that text, with a plain note saying so; sibling
//! calls, later calls reusing the same id, and cancelled work stay as they
//! were, and the note rides only that one handoff. Because the handoff is
//! plain text, removal cannot leave an empty tool-call list or an orphaned
//! thinking block behind. When the rejection lands mid-turn, the turn is
//! sent again once on the fresh session straight away
//! ([`Orchestrator::plan_rejected_tool_call`]); when that cannot happen, the
//! next ordinary send recovers the same way as an oversized history.

use super::*;

/// Why the previous request was refused, when it was refused for something its history keeps resending.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Poisoned {
    TooLarge,
    UnreadableImage,
    /// The ids the provider named, in the order it named them.
    RejectedToolCall(Vec<String>),
}

impl Poisoned {
    /// What the thread says when a new session takes over.
    fn transition_text(&self) -> &'static str {
        match self {
            Self::TooLarge => {
                "The last request was too large, so a new session continues this thread with a text summary and without the oversized attachments."
            }
            Self::UnreadableImage => {
                "The agent couldn't read an image in this thread, so a new session continues it with a text summary and without the earlier images. They are still shown here."
            }
            Self::RejectedToolCall(_) => {
                "The provider rejected a tool call in this thread, so a new session continues it with a text summary and without that tool call. It is still shown here."
            }
        }
    }
}

/// The `meta` key holding which tool calls a waiting handoff leaves out:
/// `(through, ids)`, where `through` is the handoff range's end. A handoff
/// with a different end is a different handoff, so a stale exclusion left by
/// a switch or a rewind is dropped instead of applied to it.
pub(super) fn rejected_tool_key(thread_id: ThreadId) -> String {
    format!("handoff_rejected_tool:{thread_id}")
}

/// The transcript entries a handoff leaves out for the rejected `ids`: one
/// occurrence per id, the earliest that never completed cleanly (the
/// malformed or unpaired one), else the earliest. A later legitimate call
/// reusing the id, and every sibling call, stays. A cancelled call is
/// already absent from the handoff's activity outcomes, so excluding it
/// resurrects nothing.
pub(super) fn excluded_tool_seqs(entries: &[TranscriptEntry], ids: &[String]) -> Vec<EventSeq> {
    let mut excluded = Vec::new();
    for id in ids {
        let candidates = entries.iter().filter_map(|entry| match entry {
            TranscriptEntry::ToolCall { seq, call, is_error, complete, .. } if &call.id == id => Some((*seq, *complete && !*is_error)),
            _ => None,
        });
        let mut first = None;
        let mut first_unclean = None;
        for (seq, clean) in candidates {
            if excluded.contains(&seq) {
                continue;
            }
            first.get_or_insert(seq);
            if !clean {
                first_unclean.get_or_insert(seq);
                break;
            }
        }
        if let Some(seq) = first_unclean.or(first) {
            excluded.push(seq);
        }
    }
    excluded
}

/// The plain note a handoff carries in place of the rejected calls. It rides
/// only that handoff: the exclusion is cleared when the handoff is
/// delivered, so a later turn never sees it again.
pub(super) fn rejected_tool_note(entries: &[TranscriptEntry], ids: &[String], excluded: &[EventSeq]) -> String {
    let named: Vec<String> = ids
        .iter()
        .map(|id| {
            let name = entries.iter().find_map(|entry| match entry {
                TranscriptEntry::ToolCall { seq, call, .. } if excluded.contains(seq) && &call.id == id => Some(call.name.as_str()),
                _ => None,
            });
            match name {
                Some(name) => format!("{name} (id {id})"),
                None => format!("id {id}"),
            }
        })
        .collect();
    let (call, verb) = if named.len() == 1 { ("one earlier tool call", "is") } else { ("earlier tool calls", "are") };
    format!(
        "Note: the provider rejected {call}, {}, so that call and its result {verb} left out of the history in this message. Everything else is as it happened. Do not repeat that call as it was.",
        named.join(", ")
    )
}

/// The handoff range alone; see [`poisoned_handoff`].
#[cfg(test)]
fn oversized_handoff(events: &[ThreadEvent], current_turn: TurnId) -> Option<(EventSeq, EventSeq)> {
    poisoned_handoff(events, current_turn).map(|(range, _)| range)
}

/// The handoff range for `current_turn` when the turn before it ended in an
/// explicit rejection that its history would repeat (too large, or an image
/// the provider could not read) and nothing has moved the thread to
/// another session since: `(0, through)` with `through` the last event
/// before the current turn started, so the portable handoff carries the
/// failed turn's request and everything before it, and the new message is
/// not part of its own context, with why it was refused. `None` when the thread
/// continues as it is.
fn poisoned_handoff(events: &[ThreadEvent], current_turn: TurnId) -> Option<((EventSeq, EventSeq), Poisoned)> {
    let current_start = events
        .iter()
        .find(|event| event.turn_id == Some(current_turn) && matches!(event.payload, EventPayload::TurnStarted { .. }))
        .map(|event| event.seq)?;
    let (previous_turn, previous_start) =
        events.iter().filter(|event| event.seq < current_start).rev().find_map(|event| match &event.payload {
            EventPayload::TurnStarted { .. } => event.turn_id.map(|turn| (turn, event.seq)),
            _ => None,
        })?;
    // The previous turn's end: only an explicit size refusal counts. A
    // completed turn (a newer successful reply, or an interrupt), an
    // unrelated failure, or a turn that never ended leaves the session be.
    let failure = events.iter().find(|event| {
        event.seq > previous_start
            && event.seq < current_start
            && event.turn_id == Some(previous_turn)
            && matches!(event.payload, EventPayload::TurnFailed { .. } | EventPayload::TurnCompleted { .. })
    })?;
    let EventPayload::TurnFailed { error, problem, .. } = &failure.payload else { return None };
    let subject = problem.as_ref().and_then(|problem| problem.subject.as_deref());
    // A rejected tool call is named by the error, or by the problem's detail
    // when the error itself was shortened. No named id, no recovery: which
    // call to remove must be evidence, never a guess.
    let rejected_ids = {
        let mut ids = koko_drivers::failure::rejected_tool_call_ids(error);
        if ids.is_empty()
            && let Some(detail) = problem.as_ref().and_then(|problem| problem.detail.as_deref())
        {
            ids = koko_drivers::failure::rejected_tool_call_ids(detail);
        }
        ids
    };
    let cause = if subject == Some("request_too_large") || koko_drivers::failure::is_request_too_large(error) {
        Poisoned::TooLarge
    } else if subject == Some("image_rejected") || koko_drivers::failure::is_image_rejected(error) {
        Poisoned::UnreadableImage
    } else if !rejected_ids.is_empty() {
        Poisoned::RejectedToolCall(rejected_ids)
    } else {
        return None;
    };
    // The session already changed after the failure, or the person already
    // rewound: that move owns what the next session sees, and the oversized
    // history is no longer what would be resent.
    let moved = events.iter().any(|event| {
        event.seq > failure.seq
            && event.seq < current_start
            && matches!(
                event.payload,
                EventPayload::SessionCleared { .. }
                    | EventPayload::SessionTransitioned { .. }
                    | EventPayload::ContextRotated { .. }
                    | EventPayload::BackgroundCompactionSwitched { .. }
                    | EventPayload::WorkspaceReverted { .. }
            )
    });
    (!moved).then_some(((0, current_start - 1), cause))
}

impl Orchestrator {
    /// Before `turn_id`'s session starts: when the previous turn was refused
    /// for its size, leave the oversized session behind and record the
    /// portable handoff the fresh session reads. Returns the thread as it
    /// stands afterwards; any doubt keeps the thread exactly as it was.
    pub(super) async fn recover_oversized_history(&self, thread: Thread, turn_id: TurnId) -> Thread {
        let recovered = self.leave_oversized_session(&thread, turn_id).await;
        match recovered {
            Ok(Some(thread)) => thread,
            Ok(None) => thread,
            Err(error) => {
                tracing::warn!(thread_id = %thread.id, %error, "could not leave the oversized session; sending as usual");
                thread
            }
        }
    }

    async fn leave_oversized_session(&self, thread: &Thread, turn_id: TurnId) -> Result<Option<Thread>> {
        let events = self.inner.store.events_for_thread(thread.id)?;
        let Some((range, cause)) = poisoned_handoff(&events, turn_id) else { return Ok(None) };
        // A handoff already waiting (a switch, a missing conversation, a
        // rewind) is what the next session reads; never replace it.
        if self.inner.store.meta_get(&format!("handoff:{}", thread.id))?.is_some_and(|saved| !saved.is_empty()) {
            return Ok(None);
        }
        if self.inner.pending_rewinds.lock().await.contains_key(&thread.id) || self.is_rotating(thread.id) {
            return Ok(None);
        }
        // Background work still runs in this session, in the foreground
        // process or a retained one: closing it would pull the work from
        // under it, so the session is left alone.
        if self.inner.store.runtime_tasks_for_thread(thread.id)?.iter().any(|task| task.status.is_active()) {
            return Ok(None);
        }
        let live = self.inner.sessions.lock().await.get(&thread.id).cloned();
        if let Some(live) = &live
            && (live.tasks.lock().await.values().any(|task| task.status.is_active())
                || live.turn.lock().await.as_ref().is_some_and(|turn| !turn.completed && turn.id != turn_id))
        {
            return Ok(None);
        }
        if self.inner.retained_sessions.lock().await.keys().any(|(id, _)| *id == thread.id) {
            return Ok(None);
        }

        tracing::info!(thread_id = %thread.id, ?cause, "the last request was refused for its history; continuing on a fresh session with a text handoff");
        if let Some(live) = live {
            {
                let mut sessions = self.inner.sessions.lock().await;
                if sessions.get(&thread.id).is_some_and(|current| Arc::ptr_eq(current, &live)) {
                    sessions.remove(&thread.id);
                }
            }
            live.mark_released();
            self.revoke_native_session(&live);
            if let Err(error) = live.session.close().await {
                tracing::warn!(thread_id = %thread.id, %error, "the oversized session did not close cleanly");
            }
        }
        let mut thread = self.inner.store.thread_get(thread.id)?.unwrap_or_else(|| thread.clone());
        // The left session is not offered back as another thread to import.
        self.leave_current_session(&thread)?;
        thread.provider_session_id = None;
        self.inner.store.meta_set(&format!("handoff:{}", thread.id), &serde_json::to_string(&range)?)?;
        // The rejected calls this handoff leaves out, with its note. Any
        // other cause clears a stale exclusion instead of inheriting it.
        let exclusion = match &cause {
            Poisoned::RejectedToolCall(ids) => serde_json::to_string(&(range.1, ids))?,
            _ => String::new(),
        };
        self.inner.store.meta_set(&rejected_tool_key(thread.id), &exclusion)?;
        let thread = self.update_thread(thread)?;
        self.save_account_binding(&thread)?;
        self.emit(
            thread.id,
            None,
            EventPayload::SessionTransitioned {
                from: thread.provider.clone(),
                to: thread.provider.clone(),
                native_resume: false,
                text: cause.transition_text().into(),
                handoff_summary: None,
                handoff_source: None,
                carried_facts: None,
            },
        )?;
        Ok(Some(thread))
    }

    /// The provider rejected one tool call in this turn's history and named
    /// it: every retry against the same session is refused the same way.
    /// Leave that session, record the portable handoff of the turns before
    /// this one with exactly that call and its result left out, and plan one
    /// retry of the same message on a fresh session through the shared
    /// resend guard (`resend.rs`). Call while holding `live.turn`, then
    /// [`Orchestrator::run_resend`] once it is released. `None` leaves the
    /// turn to fail as it would have; the next ordinary send then recovers
    /// through [`Self::recover_oversized_history`] instead.
    pub(super) fn plan_rejected_tool_call(
        &self,
        thread_id: ThreadId,
        live: &Arc<LiveSession>,
        turn_id: TurnId,
        retiring: bool,
        error: &str,
        problem: Option<&koko_protocol::rpc::Problem>,
    ) -> Option<resend::PlannedResend> {
        let mut ids = koko_drivers::failure::rejected_tool_call_ids(error);
        if ids.is_empty()
            && let Some(detail) = problem.and_then(|problem| problem.detail.as_deref())
        {
            ids = koko_drivers::failure::rejected_tool_call_ids(detail);
        }
        if ids.is_empty() || retiring || live.is_released() {
            return None;
        }
        let mut thread = self.inner.store.thread_get(thread_id).ok().flatten()?;
        if thread.status == ThreadStatus::Archived {
            return None;
        }
        // Background work still runs in this session: closing it would pull
        // the work from under it, so the session is left alone.
        if self.inner.store.runtime_tasks_for_thread(thread_id).ok()?.iter().any(|task| task.status.is_active()) {
            return None;
        }
        if live.tasks.try_lock().is_ok_and(|tasks| tasks.values().any(|task| task.status.is_active())) {
            return None;
        }
        // A handoff already waiting is what the next session reads; never replace it.
        if self.inner.store.meta_get(&format!("handoff:{thread_id}")).ok().flatten().is_some_and(|saved| !saved.is_empty()) {
            return None;
        }
        // Once per turn: a second rejection on the fresh session stands, and
        // the next send recovers from there.
        let recovery_key = format!("tool_call_recovery:{turn_id}");
        if self.inner.store.meta_get(&recovery_key).ok().flatten().is_some() {
            return None;
        }
        let (message_id, mut message) = self.inner.store.turn_started_message(thread_id, turn_id).ok().flatten()?;
        let events = self.inner.store.events_for_thread(thread_id).ok()?;
        let through = super::antigravity_rules::seq_before_turn(&events, turn_id);
        self.inner.store.meta_set(&recovery_key, "1").ok()?;
        // The left session is not offered back as another thread to import.
        let _ = self.leave_current_session(&thread);
        thread.provider_session_id = None;
        // The handoff is recorded even with no earlier turns, so the note
        // about the rejected call still rides the resent message.
        self.inner.store.meta_set(&format!("handoff:{thread_id}"), &serde_json::to_string(&(0, through)).ok()?).ok()?;
        self.inner.store.meta_set(&rejected_tool_key(thread_id), &serde_json::to_string(&(through, &ids)).ok()?).ok()?;
        let thread = self.update_thread(thread).ok()?;
        self.save_account_binding(&thread).ok()?;
        // The stored prompt holds large images as references; the agent gets them inline again.
        self.resolve_attachments(&mut message);
        tracing::info!(%thread_id, %turn_id, ?ids, "the provider rejected a tool call in the history; retrying once on a fresh session without it");
        let guard = self.begin_resend(thread_id, turn_id, resend::ResendReason::RejectedToolCall);
        Some(resend::PlannedResend { guard, message_id, message, login: None })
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

    fn failed(seq: EventSeq, turn: TurnId, error: &str) -> ThreadEvent {
        event(seq, Some(turn), EventPayload::TurnFailed { error: error.into(), problem: None, usage: None, cost_usd: None })
    }

    #[test]
    fn only_the_previous_turns_size_refusal_hands_off() {
        let (t1, t2, t3) = (TurnId::now_v7(), TurnId::now_v7(), TurnId::now_v7());
        let too_large = vec![started(1, t1), failed(2, t1, "API Error: 413 request_too_large"), started(3, t2)];
        assert_eq!(oversized_handoff(&too_large, t2), Some((0, 2)));
        // The current turn is not its own previous turn.
        assert_eq!(oversized_handoff(&too_large, t1), None);
        // An unrelated failure and a completed turn never hand off.
        let unrelated = vec![started(1, t1), failed(2, t1, "connection reset by peer"), started(3, t2)];
        assert_eq!(oversized_handoff(&unrelated, t2), None);
        let answered = vec![
            started(1, t1),
            failed(2, t1, "413 Payload Too Large"),
            started(3, t2),
            event(
                4,
                Some(t2),
                EventPayload::TurnCompleted {
                    stop_reason: StopReason::Completed,
                    usage: Usage::default(),
                    cost_usd: None,
                    duration_ms: 1,
                    terminal_message_id: None,
                    quiet: false,
                },
            ),
            started(5, t3),
        ];
        assert_eq!(oversized_handoff(&answered, t3), None, "a newer successful reply ends the recovery");
        // A session move after the failure already left the oversized history.
        let cleared = vec![
            started(1, t1),
            failed(2, t1, "413 Payload Too Large"),
            event(
                3,
                None,
                EventPayload::SessionCleared {
                    previous_session_id: Some("old".into()),
                    provider: ProviderInstance::default_for(ProviderKind::ClaudeCode),
                },
            ),
            started(4, t2),
        ];
        assert_eq!(oversized_handoff(&cleared, t2), None);
    }

    #[test]
    fn an_image_the_provider_could_not_read_hands_off_like_an_oversized_request() {
        let (t1, t2) = (TurnId::now_v7(), TurnId::now_v7());
        let rejected = vec![started(1, t1), failed(2, t1, "API Error: 400 Could not process image"), started(3, t2)];
        assert_eq!(poisoned_handoff(&rejected, t2), Some(((0, 2), Poisoned::UnreadableImage)));
        // Named by the problem's subject alone, whatever the raw words.
        let problem = Problem::new(ProblemKind::InvalidInput, "400").with_subject("image_rejected");
        let named = vec![
            started(1, t1),
            event(
                2,
                Some(t1),
                EventPayload::TurnFailed { error: "400 Bad Request".into(), problem: Some(problem), usage: None, cost_usd: None },
            ),
            started(3, t2),
        ];
        assert_eq!(poisoned_handoff(&named, t2).map(|(_, cause)| cause), Some(Poisoned::UnreadableImage));
        assert_eq!(
            poisoned_handoff(&[started(1, t1), failed(2, t1, "413 Payload Too Large"), started(3, t2)], t2).map(|(_, cause)| cause),
            Some(Poisoned::TooLarge)
        );
        // An error that only mentions an image is not a refusal of one.
        assert_eq!(poisoned_handoff(&[started(1, t1), failed(2, t1, "the screenshot tool crashed"), started(3, t2)], t2), None);
        assert!(Poisoned::UnreadableImage.transition_text().contains("without the earlier images"));
    }

    #[test]
    fn a_rejected_tool_call_hands_off_with_its_id_and_an_unnamed_one_does_not() {
        let (t1, t2) = (TurnId::now_v7(), TurnId::now_v7());
        let error = "API Error: 400 messages.2.content.0: `tool_use` ids were found without `tool_result` blocks immediately after: toolu_bad1. Each `tool_use` block must have a corresponding `tool_result` block in the next message.";
        let rejected = vec![started(1, t1), failed(2, t1, error), started(3, t2)];
        assert_eq!(poisoned_handoff(&rejected, t2), Some(((0, 2), Poisoned::RejectedToolCall(vec!["toolu_bad1".into()]))));
        // Named only in the problem's detail, when the error was shortened.
        let problem = Problem::new(ProblemKind::InvalidInput, error).with_subject("tool_call_rejected");
        let named = vec![
            started(1, t1),
            event(
                2,
                Some(t1),
                EventPayload::TurnFailed { error: "400 Bad Request".into(), problem: Some(problem), usage: None, cost_usd: None },
            ),
            started(3, t2),
        ];
        assert_eq!(poisoned_handoff(&named, t2).map(|(_, cause)| cause), Some(Poisoned::RejectedToolCall(vec!["toolu_bad1".into()])));
        // A tool-shaped rejection that names no call never guesses one.
        let unnamed =
            vec![started(1, t1), failed(2, t1, "messages.1.content.1.tool_use.input: Input should be a valid dictionary"), started(3, t2)];
        assert_eq!(poisoned_handoff(&unnamed, t2), None);
        assert!(Poisoned::RejectedToolCall(vec![]).transition_text().contains("without that tool call"));
    }

    fn tool_entry(seq: EventSeq, id: &str, name: &str, complete: bool, is_error: bool) -> TranscriptEntry {
        TranscriptEntry::ToolCall {
            turn_id: TurnId::now_v7(),
            seq,
            origin: EventOrigin::Root,
            call: ToolCall { id: id.into(), name: name.into(), input: serde_json::json!({}), parent_id: None },
            output: complete.then(|| serde_json::json!("done")),
            output_omitted: false,
            stream_omitted: false,
            is_error,
            result_unknown: false,
            complete,
            at: chrono::Utc::now(),
            mcp_app: None,
        }
    }

    #[test]
    fn only_the_evidenced_call_is_left_out_and_same_id_calls_survive() {
        // The rejected call never completed; a sibling succeeded beside it and
        // a later legitimate call reused the same id and succeeded.
        let entries = vec![
            tool_entry(10, "toolu_bad1", "Bash", false, false),
            tool_entry(11, "toolu_ok1", "Read", true, false),
            tool_entry(20, "toolu_bad1", "Bash", true, false),
        ];
        let ids = vec!["toolu_bad1".to_string()];
        let excluded = excluded_tool_seqs(&entries, &ids);
        assert_eq!(excluded, vec![10], "the sibling and the same-id later call stay");
        let note = rejected_tool_note(&entries, &ids, &excluded);
        assert!(note.contains("Bash (id toolu_bad1)"), "{note}");
        assert!(note.contains("left out of the history"), "{note}");
        assert!(!note.contains('\u{2014}'), "plain copy, no em dash: {note}");

        // Every occurrence completed cleanly: the earliest is the evidenced
        // one, the later same-id call still stays.
        let clean = vec![tool_entry(10, "call_1", "Bash", true, false), tool_entry(20, "call_1", "Bash", true, false)];
        assert_eq!(excluded_tool_seqs(&clean, &["call_1".into()]), vec![10]);

        // A cancelled call sharing the id is the unclean occurrence, so the
        // completed same-id call is preserved and nothing is resurrected.
        let cancelled = vec![tool_entry(10, "call_1", "Bash", false, true), tool_entry(20, "call_1", "Bash", true, false)];
        assert_eq!(excluded_tool_seqs(&cancelled, &["call_1".into()]), vec![10]);

        // An id with no call in the transcript (an orphaned result) excludes
        // nothing and is still named in the note.
        assert_eq!(excluded_tool_seqs(&entries, &["toolu_gone".into()]), Vec::<EventSeq>::new());
        assert!(rejected_tool_note(&entries, &["toolu_gone".into()], &[]).contains("id toolu_gone"));
    }
}
