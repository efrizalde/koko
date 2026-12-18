//! Continuing a thread whose last request was refused for its size (issue #562) or for an image the
//! provider could not read (issue #868).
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

use super::*;

/// Why the previous request was refused, when it was refused for something its history keeps resending.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Poisoned {
    TooLarge,
    UnreadableImage,
}

impl Poisoned {
    /// What the thread says when a new session takes over.
    fn transition_text(self) -> &'static str {
        match self {
            Self::TooLarge => {
                "The last request was too large, so a new session continues this thread with a text summary and without the oversized attachments."
            }
            Self::UnreadableImage => {
                "The agent couldn't read an image in this thread, so a new session continues it with a text summary and without the earlier images. They are still shown here."
            }
        }
    }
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
    let EventPayload::TurnFailed { error, problem } = &failure.payload else { return None };
    let subject = problem.as_ref().and_then(|problem| problem.subject.as_deref());
    let cause = if subject == Some("request_too_large") || koko_drivers::failure::is_request_too_large(error) {
        Poisoned::TooLarge
    } else if subject == Some("image_rejected") || koko_drivers::failure::is_image_rejected(error) {
        Poisoned::UnreadableImage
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
        event(seq, Some(turn), EventPayload::TurnFailed { error: error.into(), problem: None })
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
            event(2, Some(t1), EventPayload::TurnFailed { error: "400 Bad Request".into(), problem: Some(problem) }),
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
}
