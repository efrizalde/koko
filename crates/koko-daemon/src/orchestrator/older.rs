//! Settled threads and unarchive. A scheduled check that finds nothing also lands here at once
//! (`quiet_settled:` meta, set in `schedules.rs`): the same Settled place, without waiting
//! out the inactivity period, until a new turn or a safeguard (pin, opt-out, waiting work) lifts
//! it out; lifting a safeguard afterwards does not settle it again for that check.
//!
//! A top-level thread settles when the person settles it, or when it has had no turn for the `older_after`
//! auto-settle setting's time (`threads.older_at`; `settled_manually` marks the person's own settle, which the
//! sweep keeps whatever the setting says). It is only a place in the list: nothing is archived or removed,
//! its worktree is left alone, and stopping what it started stays the project opt-in cleanup choice. Pinned,
//! busy, waiting and opted-out threads never auto-settle; a
//! new turn, reopening and unarchive take a thread back out. [`plan`] is the pure rule; the background sweep
//! applies it at most every [`SWEEP_EVERY`], or at once after the setting changed. Whether a thread is unread
//! is the client's to know: clients keep an unread thread out of the Settled group until it is read
//! (`packages/koko-client/src/older.ts`).

use std::sync::Mutex;
use std::time::{Duration, Instant};

use anyhow::{Result, anyhow};
use chrono::{DateTime, Utc};
use koko_protocol::{EventPayload, OlderAfter, Thread, ThreadId, ThreadStatus};
use koko_store::OlderRow;

use super::{Orchestrator, inbound, subagents};

/// How often the sweep re-reads every thread. Inactivity is counted in days, so this only bounds how late a move is.
pub(super) const SWEEP_EVERY: Duration = Duration::from_secs(10 * 60);

/// The auto-settle choices one sweep ran with: the global setting, plus each project's own override.
type OlderChoices = (OlderAfter, Vec<(String, OlderAfter)>);

/// When the Older sweep last ran, and with which choices.
#[derive(Default)]
pub(super) struct OlderSweeps(Mutex<Option<(Instant, OlderChoices)>>);

impl OlderSweeps {
    /// Whether a sweep is due now: never ran, a choice changed, or [`SWEEP_EVERY`] passed. Records this run.
    fn due(&self, choices: OlderChoices, now: Instant) -> bool {
        let mut last = self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let due = last.as_ref().is_none_or(|(at, previous)| previous != &choices || now.duration_since(*at) >= SWEEP_EVERY);
        if due {
            *last = Some((now, choices));
        }
        due
    }
}

/// Whether a thread belongs in Settled under `after`: settled by hand (until something needs it again),
/// or idle past the auto-settle time.
fn belongs_in_older(row: &OlderRow, after: Option<chrono::Duration>, now: DateTime<Utc>) -> bool {
    if row.pinned || row.keep_out_of_older || row.waiting || !matches!(row.status, ThreadStatus::Idle | ThreadStatus::Failed) {
        return false;
    }
    if row.settled_manually {
        // A turn or reopening after the settle starts the clock again; that activity wins.
        return row.older_at.is_some_and(|settled_at| row.active_at <= settled_at);
    }
    // A quiet scheduled check settles at once, even when auto-settle itself is set to Never: the
    // setting governs inactivity, not a check that had nothing to report.
    if row.quiet_settled {
        return true;
    }
    after.is_some_and(|after| now.signed_duration_since(row.active_at) >= after)
}

/// The moves one sweep makes: each thread whose place changes, with its new `older_at` (`None`: out of Older).
/// A thread already in Older keeps the time it moved.
pub(super) fn plan(rows: &[OlderRow], after: Option<chrono::Duration>, now: DateTime<Utc>) -> Vec<(ThreadId, Option<DateTime<Utc>>)> {
    rows.iter()
        .filter_map(|row| match (belongs_in_older(row, after, now), row.older_at.is_some()) {
            (true, false) => Some((row.thread_id, Some(now))),
            (false, true) => Some((row.thread_id, None)),
            _ => None,
        })
        .collect()
}

/// The moves one sweep makes when each project can carry its own auto-settle time: rows group by
/// their effective time, and [`plan`] decides each group.
fn moves_by_project(
    rows: &[OlderRow],
    after_for: impl Fn(&OlderRow) -> Option<chrono::Duration>,
    now: DateTime<Utc>,
) -> Vec<(ThreadId, Option<DateTime<Utc>>)> {
    let mut groups: Vec<(Option<chrono::Duration>, Vec<OlderRow>)> = Vec::new();
    for row in rows {
        let after = after_for(row);
        match groups.iter_mut().find(|(group_after, _)| *group_after == after) {
            Some((_, group)) => group.push(row.clone()),
            None => groups.push((after, vec![row.clone()])),
        }
    }
    groups.iter().flat_map(|(after, group)| plan(group, *after, now)).collect()
}

impl Orchestrator {
    /// One pass of the Older rule, when one is due. Returns how many threads moved.
    pub async fn sweep_older(&self) -> Result<usize> {
        let settings = self.inner.settings.get();
        let overrides = settings
            .thread_cleanup
            .iter()
            .filter_map(|(project_id, cleanup)| cleanup.older_after.map(|after| (project_id.clone(), after)))
            .collect();
        if !self.inner.older_sweeps.due((settings.older_after, overrides), Instant::now()) {
            return Ok(0);
        }
        let rows = self.inner.store.older_candidates()?;
        let moves = moves_by_project(&rows, |row| settings.older_after_for(&row.project_id.to_string()).duration(), Utc::now());
        self.apply_moves(&moves)
    }

    /// Apply [`plan`] to every candidate thread as of `now`, under one auto-settle time for all.
    #[cfg(test)]
    pub(super) fn apply_older(&self, after: Option<chrono::Duration>, now: DateTime<Utc>) -> Result<usize> {
        let moves = plan(&self.inner.store.older_candidates()?, after, now);
        self.apply_moves(&moves)
    }

    fn apply_moves(&self, moves: &[(ThreadId, Option<DateTime<Utc>>)]) -> Result<usize> {
        for (thread_id, older_at) in moves {
            if older_at.is_none() {
                // Leaving Settled spends the quiet check: lifting the safeguard that took it
                // out does not settle it again for that check.
                let _ = self.inner.store.meta_delete_prefix(&format!("quiet_settled:{thread_id}"));
            }
            if let Err(error) = self.publish_older(*thread_id, |store| store.thread_set_older(*thread_id, *older_at).map(drop)) {
                tracing::warn!(%thread_id, %error, "could not move a thread to or from Older");
            }
        }
        if !moves.is_empty() {
            tracing::debug!(count = moves.len(), "moved threads to or from Older");
        }
        Ok(moves.len())
    }

    /// Change a thread's Older columns with `write` and publish the row. Its place in the list says when it last
    /// changed (`updated_at`), so a move that the person did not ask for keeps that time.
    fn publish_older(&self, thread_id: ThreadId, write: impl FnOnce(&koko_store::Store) -> Result<()>) -> Result<Thread> {
        let _updates = self.inner.thread_updates.lock().map_err(|_| anyhow!("thread update lock poisoned"))?;
        write(&self.inner.store)?;
        let mut thread = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("Thread not found."))?;
        let event = self.emit(thread.id, None, EventPayload::ThreadUpdated { thread: thread.clone() })?;
        thread.last_seq = event.seq;
        self.inner.store.thread_upsert(&thread)?;
        Ok(thread)
    }

    /// A turn is starting: the thread reopens. The caller then writes the thread, which publishes it.
    pub(super) fn older_turn_started(&self, thread: &mut Thread) -> Result<()> {
        // A new turn un-settles normally, quiet check or not.
        self.inner.store.meta_delete_prefix(&format!("quiet_settled:{}", thread.id))?;
        if thread.older_at.take().is_some() {
            self.inner.store.thread_set_older(thread.id, None)?;
        }
        Ok(())
    }

    /// Settle, "Never auto-settle" and reopening (`threads.update`). The caller then writes the thread, which
    /// publishes it and brings it to the top of its list. `pinned` is the pin state after this update, so
    /// unpinning and settling in one call works.
    pub(super) fn update_older_fields(
        &self,
        thread: &Thread,
        keep_out: Option<bool>,
        settle: bool,
        move_out: bool,
        pinned: bool,
    ) -> Result<()> {
        if settle {
            if thread.coordinator_project_id.is_some() {
                return Err(anyhow!("A Coordinator thread cannot be settled."));
            }
            if !matches!(thread.status, ThreadStatus::Idle | ThreadStatus::Failed) {
                return Err(anyhow!("A thread that is working or waiting for you cannot be settled."));
            }
            if pinned {
                return Err(anyhow!("Unpin the thread before settling it."));
            }
            let waiting = self.inner.store.older_candidates()?.iter().any(|row| row.thread_id == thread.id && row.waiting);
            if waiting {
                return Err(anyhow!("A thread with work waiting on it cannot be settled."));
            }
            self.inner.store.thread_settle_manually(thread.id, Utc::now())?;
            return Ok(());
        }
        if pinned || keep_out == Some(true) {
            // Pinning or opting out lifts a quiet settlement for good: undoing it later does
            // not settle the thread again for that check.
            self.inner.store.meta_delete_prefix(&format!("quiet_settled:{}", thread.id))?;
            if pinned && thread.older_at.is_some() {
                self.inner.store.thread_set_older(thread.id, None)?;
            }
        }
        if let Some(keep) = keep_out {
            self.inner.store.thread_set_keep_out_of_older(thread.id, keep)?;
        }
        if move_out && thread.older_at.is_some() {
            self.inner.store.meta_delete_prefix(&format!("quiet_settled:{}", thread.id))?;
            self.inner.store.thread_restart_older_clock(thread.id, Utc::now())?;
        }
        Ok(())
    }

    /// `threads.unarchive`: the thread is idle again, at the top of its project's list, reopened with its
    /// inactivity clock restarted. A worktree that cleanup removed comes back with the next message
    /// (`restore_worktree_if_cleaned`). Finished children archived with it come back with it, exactly
    /// that set (#457); children archived separately and subagent threads stay archived.
    #[cfg(test)]
    pub fn unarchive_thread(&self, thread_id: ThreadId) -> Result<Thread> {
        self.unarchive_thread_restoring(thread_id, None)
    }

    /// `threads.unarchive` with an optional pre-archive `updated_at` to restore
    /// (the archive Undo): the thread keeps its exact prior place in the lists
    /// until it genuinely changes again, instead of jumping to the top. An
    /// explicit Unarchive passes `None` and keeps the go-to-top behavior.
    pub fn unarchive_thread_restoring(&self, thread_id: ThreadId, restore_updated_at: Option<DateTime<Utc>>) -> Result<Thread> {
        let current = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("Thread not found."))?;
        if current.subagent.is_some() {
            return Err(subagents::subagent_thread_refused(&self.inner.store, &current));
        }
        if current.inbound.is_some() {
            return Err(inbound::record_thread_refused(&current));
        }
        if current.status != ThreadStatus::Archived {
            return Ok(current);
        }
        let _command = self.inner.commands.lock().map_err(|_| anyhow!("command lock poisoned"))?;
        let restored = match restore_updated_at {
            Some(updated_at) => {
                self.inner.store.thread_unarchive_restoring_place(thread_id, Utc::now(), updated_at)?;
                // Publish as stored, keeping the restored time (and place).
                self.publish_thread_quietly(thread_id)?
            }
            None => {
                self.inner.store.thread_unarchive(thread_id, Utc::now())?;
                self.update_thread(self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("Thread not found."))?)?
            }
        };
        // Exactly the batch that went with it (#457): each carries this
        // thread's id in `archived_with`; a child archived on its own, before
        // or after, does not and stays archived.
        for child in self.inner.store.threads_archived_with(thread_id)? {
            if self.inner.store.thread_unarchive(child.id, Utc::now())? {
                let child = self.inner.store.thread_get(child.id)?.ok_or_else(|| anyhow!("Thread not found."))?;
                self.update_thread(child)?;
            }
        }
        Ok(restored)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    fn row(days_idle: i64, now: DateTime<Utc>) -> OlderRow {
        OlderRow {
            thread_id: Uuid::now_v7(),
            project_id: Uuid::now_v7(),
            pinned: false,
            status: ThreadStatus::Idle,
            keep_out_of_older: false,
            older_at: None,
            active_at: now - chrono::Duration::days(days_idle),
            waiting: false,
            settled_manually: false,
            quiet_settled: false,
        }
    }

    const WEEK: Option<chrono::Duration> = Some(chrono::Duration::days(7));

    #[test]
    fn a_thread_moves_once_it_has_had_no_turn_for_the_whole_period() {
        let now = Utc::now();
        let mut almost = row(7, now);
        almost.active_at += chrono::Duration::seconds(1);
        let exactly = row(7, now);
        let long = row(40, now);
        let moves = plan(&[almost.clone(), exactly.clone(), long.clone()], WEEK, now);
        assert_eq!(moves, vec![(exactly.thread_id, Some(now)), (long.thread_id, Some(now))], "a second short of 7 days stays");
        assert!(plan(std::slice::from_ref(&long), None, now).is_empty(), "Never moves nothing");
        assert_eq!(plan(std::slice::from_ref(&long), Some(chrono::Duration::days(30)), now).len(), 1);
        assert!(plan(&[row(29, now)], Some(chrono::Duration::days(30)), now).is_empty());
        assert_eq!(plan(&[row(3, now)], Some(chrono::Duration::days(3)), now).len(), 1);
    }

    #[test]
    fn pinned_busy_waiting_and_opted_out_threads_never_move() {
        let now = Utc::now();
        let mut pinned = row(30, now);
        pinned.pinned = true;
        let mut kept = row(30, now);
        kept.keep_out_of_older = true;
        let mut waiting = row(30, now);
        waiting.waiting = true;
        let mut running = row(30, now);
        running.status = ThreadStatus::Running;
        let mut asking = row(30, now);
        asking.status = ThreadStatus::AwaitingApproval;
        assert!(plan(&[pinned, kept, waiting, running, asking], WEEK, now).is_empty());
        let mut failed = row(30, now);
        failed.status = ThreadStatus::Failed;
        assert_eq!(plan(&[failed], WEEK, now).len(), 1, "a failed thread is as idle as any");
    }

    #[test]
    fn a_thread_in_older_keeps_its_time_and_leaves_when_it_no_longer_belongs() {
        let now = Utc::now();
        let moved_at = now - chrono::Duration::days(2);
        let mut settled = row(9, now);
        settled.older_at = Some(moved_at);
        assert!(plan(std::slice::from_ref(&settled), WEEK, now).is_empty(), "already there");
        let mut pinned = settled.clone();
        pinned.pinned = true;
        let mut turned = settled.clone();
        turned.active_at = now - chrono::Duration::hours(1);
        assert_eq!(plan(&[pinned.clone(), turned.clone()], WEEK, now), vec![(pinned.thread_id, None), (turned.thread_id, None)]);
        assert_eq!(plan(std::slice::from_ref(&settled), None, now), vec![(settled.thread_id, None)], "turning it off empties Older");
        assert_eq!(plan(std::slice::from_ref(&settled), Some(chrono::Duration::days(30)), now), vec![(settled.thread_id, None)]);
    }

    #[test]
    fn a_thread_settled_by_hand_stays_settled_whatever_the_setting_says() {
        let now = Utc::now();
        let mut manual = row(0, now);
        manual.older_at = Some(now);
        manual.settled_manually = true;
        assert!(plan(std::slice::from_ref(&manual), None, now).is_empty(), "auto-settle off keeps a manual settle");
        assert!(plan(std::slice::from_ref(&manual), WEEK, now).is_empty(), "not idle long enough, still settled");
        let mut pinned = manual.clone();
        pinned.pinned = true;
        let mut waiting = manual.clone();
        waiting.waiting = true;
        let mut turned = manual.clone();
        turned.active_at = now + chrono::Duration::minutes(1);
        assert_eq!(
            plan(&[pinned.clone(), waiting.clone(), turned.clone()], None, now),
            vec![(pinned.thread_id, None), (waiting.thread_id, None), (turned.thread_id, None)],
            "pinning, waiting work and new activity reopen it"
        );
    }

    #[test]
    fn a_quiet_check_settles_at_once_and_safeguards_lift_it_out() {
        let now = Utc::now();
        let mut quiet = row(0, now);
        quiet.quiet_settled = true;
        assert_eq!(plan(std::slice::from_ref(&quiet), WEEK, now), vec![(quiet.thread_id, Some(now))], "no inactivity wait");
        assert_eq!(plan(std::slice::from_ref(&quiet), None, now).len(), 1, "even when Older is Never");
        let mut settled = quiet.clone();
        settled.older_at = Some(now);
        assert!(plan(std::slice::from_ref(&settled), WEEK, now).is_empty(), "already settled");
        for lift in [
            |row: &mut OlderRow| row.pinned = true,
            |row: &mut OlderRow| row.keep_out_of_older = true,
            |row: &mut OlderRow| row.waiting = true,
            |row: &mut OlderRow| row.status = ThreadStatus::Running,
        ] {
            let mut lifted = settled.clone();
            lift(&mut lifted);
            assert_eq!(plan(std::slice::from_ref(&lifted), WEEK, now), vec![(lifted.thread_id, None)]);
        }
    }

    #[test]
    fn a_project_override_settles_on_its_own_time() {
        let now = Utc::now();
        let fast_project = Uuid::now_v7();
        let mut fast = row(2, now);
        fast.project_id = fast_project;
        let mut kept = row(40, now);
        kept.project_id = fast_project;
        kept.older_at = Some(now - chrono::Duration::days(1));
        let slow = row(2, now);
        let moves = moves_by_project(
            &[fast.clone(), kept.clone(), slow],
            |row| {
                if row.project_id == fast_project { Some(chrono::Duration::days(1)) } else { WEEK }
            },
            now,
        );
        assert_eq!(moves, vec![(fast.thread_id, Some(now))], "the fast project settles at a day, the rest wait out the week");
        let never = moves_by_project(std::slice::from_ref(&kept), |_| None, now);
        assert_eq!(never, vec![(kept.thread_id, None)], "a Never override reopens an auto-settled thread");
    }

    #[test]
    fn the_sweep_runs_again_after_its_interval_or_a_setting_change() {
        let sweeps = OlderSweeps::default();
        let start = Instant::now();
        let week = (OlderAfter::SevenDays, Vec::new());
        assert!(sweeps.due(week.clone(), start), "the first pass runs");
        assert!(!sweeps.due(week, start + Duration::from_secs(30)));
        let three = (OlderAfter::ThreeDays, Vec::new());
        assert!(sweeps.due(three.clone(), start + Duration::from_secs(60)), "a new setting applies at once");
        assert!(!sweeps.due(three.clone(), start + Duration::from_secs(90)));
        let overridden = (OlderAfter::ThreeDays, vec![("p".to_string(), OlderAfter::Never)]);
        assert!(sweeps.due(overridden, start + Duration::from_secs(120)), "a project override applies at once");
        assert!(sweeps.due(three, start + Duration::from_secs(60) + SWEEP_EVERY));
    }
}
