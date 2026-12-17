//! Archiving a thread with its finished children (#457).
//!
//! A person's archive (`threads.archive`) takes the thread and every finished
//! delegated child below it, nested included, in one batch. A child that is
//! pinned, snoozed, in another project, still running or starting, waiting
//! on an approval or a question, waiting for a usage limit to reset, queued,
//! or never started stays active, and its whole subtree stays with it. Each
//! child that goes carries `archived_with` naming the thread the person
//! archived, so restoring that thread brings back exactly that set: a child
//! archived on its own, before or after, has no marker and stays archived.
//!
//! Cleanup archives (deleting a schedule's sessions, rolling back a run that
//! never started, retention) are not this: they keep the stop-everything
//! cascade in `archive_thread_for_cleanup`, and an agent has no archive tool.

use std::collections::HashSet;

use anyhow::{Result, anyhow};
use koko_protocol::{DelegationStatus, Thread, ThreadId, ThreadStatus};

use super::Orchestrator;

impl Orchestrator {
    /// `threads.archive`: archive `thread_id` and its finished children.
    /// Returns the children archived with it, for the count a client names.
    /// Archiving an already archived thread is a no-op (a bulk archive naming
    /// a parent and its child together does not error, and the child's
    /// marker, if it went with the parent, is kept).
    pub async fn archive_thread(&self, thread_id: ThreadId) -> Result<Vec<ThreadId>> {
        let root = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread not found"))?;
        if root.status == ThreadStatus::Archived {
            return Ok(Vec::new());
        }
        // The parent is flagged first so it cannot delegate more while the
        // batch is planned; running children are left running, not stopped.
        let _stopping = self.delegation_flag_stopping(thread_id);
        self.delegation_creation_barrier(thread_id).await;
        let planned = self.archive_cascade_plan(&root)?;
        self.delegation_mark_cancelled(thread_id, true)?;
        self.archive_single(thread_id).await?;
        let mut archived = Vec::new();
        for child_id in planned {
            // Re-read: a child that started, was pinned or was archived on
            // its own while the parent went no longer belongs in the batch.
            let Some(child) = self.inner.store.thread_get(child_id)? else { continue };
            if child.status == ThreadStatus::Archived || child.pinned || self.archive_child_stays(&child)? {
                continue;
            }
            match self.archive_single(child_id).await {
                Ok(()) => {
                    self.inner.store.thread_set_archived_with(child_id, Some(thread_id))?;
                    archived.push(child_id);
                }
                Err(error) => {
                    tracing::warn!(thread_id = %child_id, %error, "could not archive a finished child with its parent");
                }
            }
        }
        for id in archived.iter().copied().chain([thread_id]) {
            self.delegation_cleanup_on_archive(id).await;
        }
        self.cleanup_eligible_worktrees().await;
        Ok(archived)
    }

    /// `threads.archive_preview`: the children archiving would take, for a
    /// confirmation count. Archives nothing.
    pub fn archive_preview(&self, thread_id: ThreadId) -> Result<Vec<ThreadId>> {
        let root = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread not found"))?;
        if root.status == ThreadStatus::Archived {
            return Ok(Vec::new());
        }
        self.archive_cascade_plan(&root)
    }

    /// The finished descendants of `root` an archive takes, deepest first.
    /// A stay-active child is a barrier: its subtree stays with it. A child
    /// already archived on its own is not counted, but the walk continues
    /// below it so a finished grandchild still goes with the root.
    fn archive_cascade_plan(&self, root: &Thread) -> Result<Vec<ThreadId>> {
        let mut planned = Vec::new();
        let mut seen = HashSet::from([root.id]);
        let mut frontier = vec![root.id];
        while let Some(parent) = frontier.pop() {
            for child in self.inner.store.delegation_children(parent)? {
                if !seen.insert(child.id) {
                    continue;
                }
                if child.pinned || child.project_id != root.project_id {
                    continue;
                }
                if child.status == ThreadStatus::Archived {
                    frontier.push(child.id);
                    continue;
                }
                if self.archive_child_stays(&child)? {
                    continue;
                }
                planned.push(child.id);
                frontier.push(child.id);
            }
        }
        planned.reverse();
        Ok(planned)
    }

    /// Whether a child is not finished, so an archive leaves it (and its
    /// subtree) active: snoozed, running or starting, awaiting approval or
    /// input, waiting on a usage limit, queued, or never started. A timed
    /// snooze whose deadline has passed is finished business again, even
    /// before the wake sweep clears it.
    fn archive_child_stays(&self, child: &Thread) -> Result<bool> {
        if child.snoozed_indefinitely || child.snoozed_until.is_some_and(|until| until > chrono::Utc::now()) {
            return Ok(true);
        }
        if matches!(child.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval) {
            return Ok(true);
        }
        match child.delegation.as_ref().map(|info| info.status) {
            // Running covers starting: a delegation is running from creation
            // until its outcome lands, so a never-started child stays too.
            Some(DelegationStatus::Running) | None => return Ok(true),
            Some(_) => {}
        }
        if self.pending_wait(child.id)?.is_some() {
            return Ok(true);
        }
        if !self.inner.store.queue_list(Some(child.id))?.is_empty() {
            return Ok(true);
        }
        Ok(self.inner.store.approvals_pending(Some(child.id))?.iter().any(|approval| approval.thread_id == child.id))
    }
}
