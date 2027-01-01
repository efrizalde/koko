//! A rewound reply must never return (#556).
//!
//! Rewinding refuses a running thread and closes its session, but a reply
//! delta or completion can already be queued in that session's event pump
//! when the rewind commits. Without a check it would be written after the
//! rewind event, unscoped, and fold back onto the removed turn (or empty a
//! replacement reply that reused the provider item id). The rewind records
//! the removed turn ids on its own event; this module keeps a bounded
//! recent set of them so the pump can skip obsolete text and completions
//! without querying history per fragment, and derives the same set from a
//! stored log for restart recovery. Rewinds recorded before the ids were
//! kept derive them from turn order at the rewind point. Output with no
//! turn attribution at all cannot be matched reliably and is left as is.

use std::collections::{HashSet, VecDeque};

use koko_drivers::DriverEvent;
use koko_protocol::{EventPayload, ThreadEvent, ThreadId, TurnId};

use super::Orchestrator;

/// How many (thread, turn) removals the daemon remembers for the pump
/// check. Late output arrives within moments of a rewind; the stored log
/// (and the transcript fold over it) remains the durable guard.
const RECENT_REMOVED_CAP: usize = 512;

#[derive(Default)]
pub(super) struct RecentRemovedTurns {
    order: VecDeque<(ThreadId, TurnId)>,
    set: HashSet<(ThreadId, TurnId)>,
}

impl RecentRemovedTurns {
    pub(super) fn record(&mut self, thread_id: ThreadId, turn_ids: impl IntoIterator<Item = TurnId>) {
        for turn_id in turn_ids {
            if self.set.insert((thread_id, turn_id)) {
                self.order.push_back((thread_id, turn_id));
            }
        }
        while self.order.len() > RECENT_REMOVED_CAP {
            if let Some(oldest) = self.order.pop_front() {
                self.set.remove(&oldest);
            }
        }
    }

    pub(super) fn contains(&self, thread_id: ThreadId, turn_id: TurnId) -> bool {
        self.set.contains(&(thread_id, turn_id))
    }
}

/// Every turn a stored log's rewinds removed. A rewind that recorded its
/// removed ids uses them; an older one removes the target and every turn
/// that had started after it when the rewind was recorded, so a turn that
/// started after the rewind (the replacement) is never included.
pub(super) fn removed_turn_ids(events: &[ThreadEvent]) -> HashSet<TurnId> {
    let mut order: Vec<TurnId> = Vec::new();
    let mut removed = HashSet::new();
    for event in events {
        match &event.payload {
            EventPayload::TurnStarted { .. } => {
                if let Some(turn_id) = event.turn_id
                    && !order.contains(&turn_id)
                {
                    order.push(turn_id);
                }
            }
            EventPayload::WorkspaceReverted { to_turn_id, removed_turn_ids, .. } => {
                if removed_turn_ids.is_empty() {
                    match order.iter().position(|turn| turn == to_turn_id) {
                        Some(position) => removed.extend(order[position..].iter().copied()),
                        None => {
                            removed.insert(*to_turn_id);
                        }
                    }
                } else {
                    removed.extend(removed_turn_ids.iter().copied());
                }
            }
            _ => {}
        }
    }
    removed
}

/// Assistant text, completions, and async questions: the output a rewind
/// makes obsolete. Tools, notices, and task settlement still fold and
/// still settle.
/// Assistant text, images, and completions: the output a rewind makes obsolete.
/// Tools, notices, and task settlement still fold and still settle.
pub(super) fn is_obsolete_assistant_event(event: &DriverEvent) -> bool {
    match event {
        DriverEvent::TextDelta { origin, .. }
        | DriverEvent::ImageReceived { origin, .. }
        | DriverEvent::ThinkingDelta { origin, .. }
        | DriverEvent::ThinkingCompleted { origin, .. }
        | DriverEvent::MessageCompleted { origin, .. } => origin.is_root(),
        DriverEvent::AsyncQuestions(_) => true,
        _ => false,
    }
}

impl Orchestrator {
    pub(super) fn record_removed_turns(&self, thread_id: ThreadId, turn_ids: &[TurnId]) {
        // The gate serializes recording against the assistant write path:
        // a delta either writes before the removal is recorded (and so
        // before the rewind event) or sees the removal and is skipped.
        let _gate = self.inner.rewind_gate.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        self.inner.recent_removed_turns.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).record(thread_id, turn_ids.iter().copied());
    }

    pub(super) fn turn_was_removed(&self, thread_id: ThreadId, turn_id: Option<TurnId>) -> bool {
        turn_id.is_some_and(|turn_id| {
            self.inner.recent_removed_turns.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).contains(thread_id, turn_id)
        })
    }
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use koko_protocol::{MessageId, RewindConversation, UserMessage};
    use uuid::Uuid;

    use super::*;

    fn event(seq: i64, turn_id: TurnId, payload: EventPayload) -> ThreadEvent {
        ThreadEvent { seq, thread_id: Uuid::nil(), turn_id: Some(turn_id), at: Utc::now(), payload }
    }

    fn started(seq: i64, turn_id: TurnId) -> ThreadEvent {
        event(
            seq,
            turn_id,
            EventPayload::TurnStarted {
                message_id: MessageId::now_v7(),
                message: UserMessage::text("prompt"),
                interaction_mode: Default::default(),
            },
        )
    }

    fn reverted(seq: i64, to_turn_id: TurnId, removed_turn_ids: Vec<TurnId>) -> ThreadEvent {
        event(
            seq,
            to_turn_id,
            EventPayload::WorkspaceReverted {
                to_turn_id,
                commit: String::new(),
                files_restored: false,
                conversation: RewindConversation::Forked,
                removed_turn_ids,
            },
        )
    }

    #[test]
    fn removed_turns_come_from_the_recorded_ids_or_the_turn_order_at_the_rewind() {
        let (t1, t2, t3, replacement) = (Uuid::now_v7(), Uuid::now_v7(), Uuid::now_v7(), Uuid::now_v7());
        // Recorded ids win, and the replacement that started after the
        // rewind is not removed by it.
        let recorded = vec![started(1, t1), started(2, t2), started(3, t3), reverted(4, t2, vec![t2, t3]), started(5, replacement)];
        assert_eq!(removed_turn_ids(&recorded), HashSet::from([t2, t3]));
        // A rewind recorded before ids were kept derives the same set.
        let derived = vec![started(1, t1), started(2, t2), started(3, t3), reverted(4, t2, Vec::new()), started(5, replacement)];
        assert_eq!(removed_turn_ids(&derived), HashSet::from([t2, t3]));
        // A second rewind removes the replacement too.
        let twice =
            vec![started(1, t1), started(2, t2), reverted(3, t2, vec![t2]), started(4, replacement), reverted(5, replacement, Vec::new())];
        assert_eq!(removed_turn_ids(&twice), HashSet::from([t2, replacement]));
    }

    #[test]
    fn the_recent_set_is_bounded_and_scoped_by_thread() {
        let thread = Uuid::now_v7();
        let other = Uuid::now_v7();
        let mut recent = RecentRemovedTurns::default();
        let turns: Vec<TurnId> = (0..RECENT_REMOVED_CAP + 8).map(|_| Uuid::now_v7()).collect();
        recent.record(thread, turns.iter().copied());
        assert!(!recent.contains(thread, turns[0]), "the oldest removal is evicted past the cap");
        assert!(recent.contains(thread, *turns.last().unwrap()));
        assert!(!recent.contains(other, *turns.last().unwrap()), "a removal never matches another thread");
        // Recording the same turn again does not grow the set.
        recent.record(thread, [*turns.last().unwrap()]);
        assert!(recent.contains(thread, turns[8]));
    }
}
