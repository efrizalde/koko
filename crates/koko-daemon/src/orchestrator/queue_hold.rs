//! Paused queued follow-ups: when the latest turn stops, fails, or hits a
//! usage limit, the queue waits for the person instead of firing into that
//! state. The daemon is authoritative: the hold is derived here from the
//! latest turn's settlement (never a stale earlier turn), and the only
//! stored state is the acknowledgement of that turn, kept in meta so it
//! survives reload and restart. Resuming, sending manually (a newer turn
//! supersedes the settlement), or emptying the queue clears the hold.
//! Clients only render `queue.list`'s holds and call `queue.resume`; a
//! cached conversation can never dispatch queued work by itself.

use super::*;

/// A thread's queue hold as dispatch sees it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum QueueHoldState {
    /// Paused until the named settled turn is acknowledged.
    Held(methods::QueueHold),
    /// The latest bad settlement was acknowledged (resume or emptying):
    /// a failed thread may dispatch its queue again.
    Acknowledged,
    /// Nothing pauses this queue.
    None,
}

fn ack_key(thread_id: ThreadId) -> String {
    format!("queue_hold_ack:{thread_id}")
}

impl Orchestrator {
    /// The hold on `thread`'s queue, from its latest turn only: a terminal
    /// event naming an older turn (a stale limit or failure landing late)
    /// never pauses a newer turn's queue.
    pub(super) fn queue_hold_state(&self, thread: &Thread) -> Result<QueueHoldState> {
        if !matches!(thread.status, ThreadStatus::Idle | ThreadStatus::Failed) {
            return Ok(QueueHoldState::None);
        }
        let events = self.inner.store.latest_turn_quota_events(thread.id)?;
        let Some(start) = events.iter().rposition(|event| matches!(event.payload, EventPayload::TurnStarted { .. })) else {
            return Ok(QueueHoldState::None);
        };
        let Some(turn_id) = events[start].turn_id else {
            return Ok(QueueHoldState::None);
        };
        let reason = events[start..]
            .iter()
            .filter(|event| event.turn_id == Some(turn_id))
            .rev()
            .find_map(|event| match &event.payload {
                EventPayload::TurnFailed { .. } => Some(Some(methods::QueueHoldReason::Failed)),
                EventPayload::TurnCompleted { stop_reason: StopReason::Interrupted, .. } => Some(Some(methods::QueueHoldReason::Stopped)),
                EventPayload::TurnCompleted { stop_reason: StopReason::Error, .. } => Some(Some(methods::QueueHoldReason::Failed)),
                // A resumed segment or a normal ending settles the question:
                // nothing before it pauses the queue.
                EventPayload::TurnResumed | EventPayload::TurnCompleted { .. } => Some(None),
                _ => None,
            })
            .flatten();
        let Some(reason) = reason else {
            return Ok(QueueHoldState::None);
        };
        // A usage limit is the specific case of a stopped or failed turn:
        // the same latest-turn attribution the limit recovery uses.
        let reason = if self.thread_quota_limited(thread)? { methods::QueueHoldReason::UsageLimit } else { reason };
        let acknowledged =
            self.inner.store.meta_get(&ack_key(thread.id))?.is_some_and(|saved| saved.parse::<TurnId>().is_ok_and(|ack| ack == turn_id));
        if acknowledged {
            Ok(QueueHoldState::Acknowledged)
        } else {
            Ok(QueueHoldState::Held(methods::QueueHold { thread_id: thread.id, turn_id, reason }))
        }
    }

    /// The holds among `messages`' threads, for `queue.list`: one per
    /// thread with queued follow-ups paused, in first-seen order.
    pub(crate) fn queue_holds(&self, messages: &[methods::QueuedMessage]) -> Result<Vec<methods::QueueHold>> {
        let mut seen = HashSet::new();
        let mut holds = Vec::new();
        for message in messages {
            if !seen.insert(message.thread_id) {
                continue;
            }
            let Some(thread) = self.inner.store.thread_get(message.thread_id)? else { continue };
            if let QueueHoldState::Held(hold) = self.queue_hold_state(&thread)? {
                holds.push(hold);
            }
        }
        Ok(holds)
    }

    /// `queue.resume`: acknowledge the named settled turn and let the queue
    /// dispatch in order. A stale turn id (another client resumed, a manual
    /// send superseded it, or a newer turn settled since) changes nothing,
    /// so two clients resuming converge instead of acknowledging a hold
    /// neither of them saw. Returns whether a hold was resumed.
    pub fn resume_queue(&self, thread_id: ThreadId, turn_id: TurnId) -> Result<bool> {
        let Some(thread) = self.inner.store.thread_get(thread_id)? else {
            return Err(anyhow!("thread not found"));
        };
        let QueueHoldState::Held(hold) = self.queue_hold_state(&thread)? else {
            return Ok(false);
        };
        if hold.turn_id != turn_id {
            return Ok(false);
        }
        self.inner.store.meta_set(&ack_key(thread_id), &turn_id.to_string())?;
        // Resuming is the person deciding to send now: a wait for the limit
        // to reset no longer applies, exactly as with a manual send. It is
        // also the explicit release for rows held by a revocation (#720).
        self.restamp_queued(thread_id, None);
        self.cancel_account_wait(thread_id, "Stopped waiting: the queued messages were resumed.")?;
        // A failed thread dispatches from Idle; re-read so a newer turn's
        // state is never overwritten by this acknowledgement.
        if let Some(mut current) = self.inner.store.thread_get(thread_id)?
            && current.status == ThreadStatus::Failed
        {
            current.status = ThreadStatus::Idle;
            self.update_thread(current)?;
        }
        self.inner.queue_wakeup.notify_one();
        Ok(true)
    }

    /// Acknowledge a turn by id, before it settles: `pal_join.rs` uses it for
    /// a turn a Koko restart cut off.
    pub(super) fn acknowledge_turn_hold(&self, thread_id: ThreadId, turn_id: TurnId) -> Result<()> {
        self.inner.store.meta_set(&ack_key(thread_id), &turn_id.to_string())?;
        Ok(())
    }

    /// Emptying the queue acknowledges the hold: follow-ups queued later
    /// are new work, not the paused ones, and dispatch normally.
    pub(super) fn acknowledge_queue_hold(&self, thread_id: ThreadId) {
        let acknowledged = (|| -> Result<()> {
            let Some(thread) = self.inner.store.thread_get(thread_id)? else { return Ok(()) };
            if let QueueHoldState::Held(hold) = self.queue_hold_state(&thread)? {
                self.inner.store.meta_set(&ack_key(thread_id), &hold.turn_id.to_string())?;
            }
            Ok(())
        })();
        if let Err(error) = acknowledged {
            tracing::warn!(%thread_id, %error, "could not acknowledge the queue hold after the queue emptied");
        }
    }
}
