//! Turn recaps for the attention list (#178). When a top-level thread's turn ends, Koko writes a
//! one-line account of it a few seconds later: how it ended (done, waiting on you, failed,
//! stopped), how many files it changed and how long it ran. Every part is a recorded fact of the
//! turn; no model is asked, so a recap costs no tokens and adds no latency.
//!
//! - **Replace, not stack.** The wait ([`RECAP_DELAY`]) lets a quick follow-up start first: a turn
//!   that is no longer the thread's latest, or a thread running again, writes nothing, and the new
//!   turn's own end writes its recap. A new turn clears the old recap when it starts.
//! - **Stale turns.** The wait lives in memory, so a turn that ended before a restart is never
//!   recapped, and a wait that wakes long after the turn ended (the machine slept) drops it.
//! - **Automation.** A turn a schedule started, or one in an inbound thread, writes at most one recap
//!   per [`AUTOMATION_INTERVAL`] for that thread.
//! - A quiet scheduled check (#492) settled silently and gets no recap.

use std::time::Duration;

use anyhow::Result;
use chrono::{DateTime, Utc};
use koko_protocol::{StopReason, Thread, ThreadId, ThreadStatus, TurnId, TurnRecap, TurnRecapOutcome};

use super::Orchestrator;

/// How long after a turn ends its recap is written.
pub(super) const RECAP_DELAY: Duration = Duration::from_secs(3);
/// A recap whose turn ended longer ago than this when it comes to be written is dropped.
const STALE_AFTER: chrono::Duration = chrono::Duration::minutes(2);
/// The fewest minutes between two recaps of an automation-driven thread.
const AUTOMATION_INTERVAL: chrono::Duration = chrono::Duration::minutes(10);

/// What a turn's end event says, captured when it is stored.
#[derive(Debug, Clone, Copy)]
pub(super) struct TurnEnd {
    pub(super) turn_id: TurnId,
    /// `None` for a failure: the outcome is Failed.
    pub(super) stop_reason: Option<StopReason>,
    pub(super) duration_ms: Option<u64>,
    pub(super) at: DateTime<Utc>,
    pub(super) automation: bool,
}

/// The recap a thread gets for a turn end, before the waiting check: a stop reason maps to its outcome.
fn outcome_of(stop_reason: Option<StopReason>) -> TurnRecapOutcome {
    match stop_reason {
        None | Some(StopReason::Error) => TurnRecapOutcome::Failed,
        Some(StopReason::Interrupted) => TurnRecapOutcome::Stopped,
        Some(StopReason::Completed | StopReason::MaxTurns) => TurnRecapOutcome::Completed,
    }
}

/// Only a plain top-level conversation is listed for attention.
fn recaps(thread: &Thread) -> bool {
    thread.parent_thread_id.is_none()
        && thread.subagent.is_none()
        && thread.delegation.is_none()
        && thread.coordinator_project_id.is_none()
        && thread.status != ThreadStatus::Archived
}

impl Orchestrator {
    /// From `emit`, once a turn's end is stored: write its recap after [`RECAP_DELAY`], off the turn path.
    pub(super) fn schedule_turn_recap(&self, thread_id: ThreadId, end: TurnEnd) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        let this = self.clone();
        runtime.spawn(async move {
            tokio::time::sleep(RECAP_DELAY).await;
            if let Err(error) = this.write_turn_recap(thread_id, end, Utc::now()).await {
                tracing::warn!(%thread_id, error = format!("{error:#}"), "could not write a turn recap");
            }
        });
    }

    /// Write `end`'s recap as of `now`, unless a rule above says not to. Returns whether it wrote one.
    pub(super) async fn write_turn_recap(&self, thread_id: ThreadId, end: TurnEnd, now: DateTime<Utc>) -> Result<bool> {
        let store = &self.inner.store;
        let Some(thread) = store.thread_get(thread_id)? else { return Ok(false) };
        if !recaps(&thread) || thread.status == ThreadStatus::Running || now.signed_duration_since(end.at) > STALE_AFTER {
            return Ok(false);
        }
        if store.latest_turn_id(thread_id)? != Some(end.turn_id) {
            return Ok(false);
        }
        if end.automation && thread.recap.as_ref().is_some_and(|recap| end.at.signed_duration_since(recap.at) < AUTOMATION_INTERVAL) {
            return Ok(false);
        }
        let mut outcome = outcome_of(end.stop_reason);
        if outcome == TurnRecapOutcome::Completed && !store.approvals_pending(Some(thread_id))?.is_empty() {
            outcome = TurnRecapOutcome::Waiting;
        }
        let files_changed = self.turn_files_changed(&thread, end.turn_id).await;
        let recap = TurnRecap { turn_id: end.turn_id, outcome, files_changed, duration_ms: end.duration_ms, at: end.at };
        self.publish_older(thread_id, |store| store.thread_set_recap(thread_id, Some(&recap)).map(drop))?;
        Ok(true)
    }

    /// Files the turn changed, from its own checkpoint. `None` when there is no finished checkpoint for
    /// it, for a group thread (its members change apart), or when git cannot say.
    async fn turn_files_changed(&self, thread: &Thread, turn_id: TurnId) -> Option<u32> {
        let checkpoint = self.inner.store.checkpoint_get(thread.id, turn_id).ok().flatten()?;
        if !checkpoint.repos.is_empty() {
            return None;
        }
        let after = checkpoint.after?;
        match koko_git::Repo::new(&thread.cwd).changed_paths(&checkpoint.before, &after).await {
            Ok(paths) => u32::try_from(paths.len()).ok(),
            Err(error) => {
                tracing::debug!(thread_id = %thread.id, %error, "could not count a turn's changed files");
                None
            }
        }
    }

    /// A turn is starting: the thread's previous recap no longer describes it. The caller then writes
    /// and publishes the thread.
    pub(super) fn recap_turn_started(&self, thread: &mut Thread) -> Result<()> {
        if thread.recap.take().is_some() {
            self.inner.store.thread_set_recap(thread.id, None)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stop_reasons_map_to_outcomes() {
        assert_eq!(outcome_of(Some(StopReason::Completed)), TurnRecapOutcome::Completed);
        assert_eq!(outcome_of(Some(StopReason::MaxTurns)), TurnRecapOutcome::Completed);
        assert_eq!(outcome_of(Some(StopReason::Interrupted)), TurnRecapOutcome::Stopped);
        assert_eq!(outcome_of(Some(StopReason::Error)), TurnRecapOutcome::Failed);
        assert_eq!(outcome_of(None), TurnRecapOutcome::Failed, "a failure with no reply still gets a recap");
    }
}
