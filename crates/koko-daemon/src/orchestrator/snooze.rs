//! Snooze: a thread leaves the active and needs-attention lists until a deadline
//! (or indefinitely), then resurfaces. Snooze is metadata on the thread
//! (`snoozed_until` / `snoozed_indefinitely`), never a separate reminder object,
//! so it survives daemon restarts and every paired client reads the same state
//! from `threads.list` and `thread_updated` events.
//!
//! Wake paths, all of which clear the snooze exactly once:
//! - the deadline passes (`sweep_snoozed`, on the maintenance pass; a daemon
//!   asleep at wake time surfaces it on the next pass after start), stamping
//!   `snooze_woke_at` so clients restore unread and remind at most once;
//! - an approval, a question, a failure or a new message arrives
//!   (`wake_on_event`, from `emit`) — a snoozed thread never silently blocks;
//! - a person or agent wakes it through `threads.update`.
//!
//! Snoozing and waking are organizing, not activity: they publish quietly and
//! keep `updated_at`, so Undo restores the exact prior place in the lists.

use anyhow::{Result, anyhow, bail};
use chrono::{DateTime, Utc};
use koko_protocol::{EventPayload, Thread, ThreadId, ThreadStatus};
use serde::Deserialize;
use serde_json::{Value, json};

use super::Orchestrator;

pub(super) const TOOL: &str = "koko_thread_snooze";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SnoozeArgs {
    /// ISO 8601 deadline. Absent or null snoozes indefinitely, matching the
    /// menu's Indefinitely; `wake: true` wakes instead.
    #[serde(default)]
    until: Option<DateTime<Utc>>,
    #[serde(default)]
    wake: Option<bool>,
    #[serde(default)]
    thread_id: Option<ThreadId>,
}

/// Whether an event wakes a snoozed thread at once. A new message is a turn
/// starting or queueing (sending cancels the reminder); the thread's own reply
/// completing does not wake it — background work finishing is what snooze is for.
pub(super) fn wakes_snoozed(payload: &EventPayload) -> bool {
    matches!(
        payload,
        EventPayload::ApprovalRequested { .. }
            | EventPayload::UserInputRequested { .. }
            | EventPayload::TurnFailed { .. }
            | EventPayload::TurnStarted { .. }
            | EventPayload::MessageQueued { .. }
            | EventPayload::ThreadMessageHeld { .. }
    )
}

/// A deadline picked on a client's clock, moved onto this machine's: shift
/// it by how far the two clocks disagreed when the client sent it. A preset
/// keeps its length and a wall-clock pick keeps its wall time, whichever
/// clock ran ahead. Without the shift, a client behind this machine has its
/// short presets refused as already past and a client ahead snoozes for
/// longer than it picked.
fn rebased_deadline(until: DateTime<Utc>, client_now: DateTime<Utc>, daemon_now: DateTime<Utc>) -> DateTime<Utc> {
    until.checked_add_signed(daemon_now - client_now).unwrap_or(until)
}

impl Orchestrator {
    /// Apply a `threads.update` snooze patch. Returns whether the patch carried
    /// one. The caller publishes the thread quietly afterwards.
    pub(super) fn update_snooze_fields(
        &self,
        thread: &Thread,
        snoozed_until: Option<Option<DateTime<Utc>>>,
        snooze_indefinitely: Option<bool>,
        client_now: Option<DateTime<Utc>>,
    ) -> Result<bool> {
        if snoozed_until.is_none() && snooze_indefinitely.is_none() {
            return Ok(false);
        }
        let until = snoozed_until.flatten().map(|until| match client_now {
            Some(client_now) => rebased_deadline(until, client_now, Utc::now()),
            None => until,
        });
        let indefinite = snooze_indefinitely.unwrap_or(false);
        if until.is_some() && indefinite {
            return Err(anyhow!("Snooze either until a time or indefinitely, not both."));
        }
        let waking = until.is_none() && !indefinite;
        if !waking {
            if thread.status == ThreadStatus::Archived {
                return Err(anyhow!("An archived thread cannot be snoozed. Unarchive it first."));
            }
            if let Some(until) = until
                && until <= Utc::now()
            {
                return Err(anyhow!("That snooze time is already past. Pick a time in the future."));
            }
        }
        // Waking through the patch is a manual wake: no reminder marker.
        if waking {
            self.inner.store.thread_wake_snooze(thread.id, None)?;
        } else {
            self.inner.store.thread_set_snooze(thread.id, until, indefinite)?;
        }
        Ok(true)
    }

    /// `koko_thread_snooze`: an agent snoozes its own thread (until a deadline,
    /// or indefinitely with no end time, matching the menu), or wakes it. Like
    /// the rename tool it takes no thread identifier locally; a forwarded call
    /// names its thread, and the gateway rules have already judged it.
    pub(super) fn execute_thread_snooze(&self, caller: &Thread, arguments: Value) -> Result<Value> {
        let args: SnoozeArgs = crate::app_tools::parse(arguments)?;
        let target_id = match (caller.inbound.is_some(), args.thread_id) {
            (false, None) => caller.id,
            (false, Some(_)) => bail!(
                "{TOOL} snoozes your own thread, so it takes no thread_id here. To snooze a thread on another machine, pass `machine` with that thread's thread_id."
            ),
            (true, Some(thread_id)) => thread_id,
            (true, None) => bail!("A forwarded {TOOL} call needs thread_id: name the thread on this machine to snooze."),
        };
        let target = self.inner.store.thread_get(target_id)?.ok_or_else(|| anyhow!("thread not found"))?;
        self.ensure_not_subagent(target_id)?;
        self.ensure_not_inbound(target_id)?;
        if args.wake == Some(true) {
            self.update_snooze_fields(&target, Some(None), Some(false), None)?;
        } else if let Some(until) = args.until {
            self.update_snooze_fields(&target, Some(Some(until)), None, None)?;
        } else {
            self.update_snooze_fields(&target, None, Some(true), None)?;
        }
        let thread = self.publish_thread_quietly(target_id)?;
        Ok(json!({
            "thread_id": target_id,
            "snoozed_until": thread.snoozed_until,
            "snoozed_indefinitely": thread.snoozed_indefinitely,
        }))
    }

    /// Wake every timed snooze whose deadline has passed. Returns how many woke.
    /// Each wake stamps `snooze_woke_at` and publishes quietly; clients turn the
    /// marker into unread plus at most one reminder.
    pub fn sweep_snoozed(&self) -> Result<usize> {
        self.sweep_snoozed_at(Utc::now())
    }

    pub(super) fn sweep_snoozed_at(&self, now: DateTime<Utc>) -> Result<usize> {
        let mut woke = 0;
        for thread_id in self.inner.store.threads_snooze_due(now)? {
            match self.wake_snoozed(thread_id, Some(now)) {
                Ok(true) => woke += 1,
                Ok(false) => {}
                Err(error) => tracing::warn!(%thread_id, %error, "could not wake a snoozed thread"),
            }
        }
        Ok(woke)
    }

    /// An event that must never wait behind a snooze arrived (`emit`).
    pub(super) fn wake_on_event(&self, thread_id: ThreadId, payload: &EventPayload) {
        if !wakes_snoozed(payload) {
            return;
        }
        if let Err(error) = self.wake_snoozed(thread_id, None) {
            tracing::warn!(%thread_id, %error, "could not wake a snoozed thread early");
        }
    }

    /// Clear a snooze and publish the thread as stored, keeping `updated_at`.
    /// False when the thread was not snoozed (the wake already happened).
    fn wake_snoozed(&self, thread_id: ThreadId, woke_at: Option<DateTime<Utc>>) -> Result<bool> {
        // `emit` can run under the thread-updates lock on some paths; never
        // deadlock behind it. Clearing the store alone still wakes the thread:
        // the next list read or thread update carries the cleared state.
        let Ok(_updates) = self.inner.thread_updates.try_lock() else {
            return self.inner.store.thread_wake_snooze(thread_id, woke_at);
        };
        if !self.inner.store.thread_wake_snooze(thread_id, woke_at)? {
            return Ok(false);
        }
        let mut thread = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread not found"))?;
        let event = self.emit(thread.id, None, EventPayload::ThreadUpdated { thread: thread.clone() })?;
        thread.last_seq = event.seq;
        self.inner.store.thread_upsert(&thread)?;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_deadline_from_a_skewed_client_clock_keeps_its_length() {
        let daemon_now = DateTime::from_timestamp(1_800_000_000, 0).unwrap();
        // Client two hours behind: its 30 minute preset is already past here.
        let behind = daemon_now - chrono::Duration::hours(2);
        let until = behind + chrono::Duration::minutes(30);
        assert_eq!(rebased_deadline(until, behind, daemon_now), daemon_now + chrono::Duration::minutes(30));
        // Client three hours ahead: the same preset must not stretch.
        let ahead = daemon_now + chrono::Duration::hours(3);
        let until = ahead + chrono::Duration::minutes(30);
        assert_eq!(rebased_deadline(until, ahead, daemon_now), daemon_now + chrono::Duration::minutes(30));
        // Clocks agreeing leaves the deadline alone.
        let until = daemon_now + chrono::Duration::hours(9);
        assert_eq!(rebased_deadline(until, daemon_now, daemon_now), until);
    }

    #[test]
    fn only_blocking_or_incoming_events_wake_a_snooze() {
        assert!(wakes_snoozed(&EventPayload::TurnFailed { error: "boom".into(), problem: None, usage: None, cost_usd: None }));
        // A reply completing in the background, an archive and a plain update
        // never wake: the deadline (or a manual Wake) still governs.
        assert!(!wakes_snoozed(&EventPayload::ThreadArchived));
        assert!(!wakes_snoozed(&EventPayload::TurnResumed));
    }
}
