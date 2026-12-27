//! Cancellation safety for worktree-backed thread creation (#597).
//!
//! A create that is cancelled (its future dropped) while git is still
//! checking out, or after the worktree exists but before the thread row is
//! committed, must leave nothing behind: no thread, no turn, no worktree or
//! branch. [`WorktreeCreateGuard`] is armed before preparation starts and
//! disarmed once the thread row exists; dropping it armed spawns the
//! cleanup. The cleanup registers itself in `worktree_settling` before the
//! cancelled future finishes unwinding, so a retry with the same identity
//! waits for it to settle instead of racing it or finding a half-made
//! worktree it then preserves forever. A worktree an earlier attempt left
//! behind anyway (a daemon stop mid-create) is reclaimed by the retry when
//! no thread row references it: the folder and branch names are derived
//! from the thread id, so they can only belong to that uncommitted attempt.

use super::*;

/// One worktree a guard may have to remove: the repository it was added
/// from, its folder, the branch created for it, and the source commit
/// that branch was created from. A missing folder or branch already
/// existed before the attempt and is never removed. A branch with no
/// known source commit is kept: rollback only undoes a branch it can
/// prove is still the one this attempt made.
pub(super) type GuardedTree = (PathBuf, Option<PathBuf>, Option<String>, Option<String>);

pub(super) struct WorktreeCreateGuard {
    orchestrator: Option<Orchestrator>,
    thread_id: ThreadId,
    trees: Vec<GuardedTree>,
    container: Option<PathBuf>,
}

impl WorktreeCreateGuard {
    pub(super) fn arm(orchestrator: &Orchestrator, thread_id: ThreadId, trees: Vec<GuardedTree>, container: Option<PathBuf>) -> Self {
        Self { orchestrator: Some(orchestrator.clone()), thread_id, trees, container }
    }

    /// The thread row is committed; the worktree is its now.
    pub(super) fn disarm(&mut self) {
        self.orchestrator = None;
    }
}

impl Drop for WorktreeCreateGuard {
    fn drop(&mut self) {
        let Some(orchestrator) = self.orchestrator.take() else { return };
        // Register the settling cleanup synchronously, while the cancelled
        // future is still unwinding: a retry that starts after this drop
        // always sees the entry and waits for it.
        let settled = Arc::new(Notify::new());
        orchestrator
            .inner
            .worktree_settling
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(self.thread_id, settled.clone());
        let (thread_id, trees, container) = (self.thread_id, std::mem::take(&mut self.trees), self.container.take());
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            orchestrator.finish_worktree_settling(thread_id, &settled);
            return;
        };
        handle.spawn(async move {
            orchestrator.discard_uncommitted_worktrees(thread_id, &trees, container.as_deref()).await;
            orchestrator.finish_worktree_settling(thread_id, &settled);
        });
    }
}

impl Orchestrator {
    fn finish_worktree_settling(&self, thread_id: ThreadId, settled: &Arc<Notify>) {
        let mut settling = self.inner.worktree_settling.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if settling.get(&thread_id).is_some_and(|current| Arc::ptr_eq(current, settled)) {
            settling.remove(&thread_id);
        }
        drop(settling);
        settled.notify_waiters();
    }

    /// Wait for a cancelled creation of `thread_id` to finish removing what
    /// it made, so this attempt starts from a clean slate (or finds the
    /// thread the earlier attempt did commit).
    pub(super) async fn wait_worktree_settling(&self, thread_id: ThreadId) {
        loop {
            let settled = self.inner.worktree_settling.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).get(&thread_id).cloned();
            let Some(settled) = settled else { return };
            // Enable before re-checking, so a cleanup finishing between the
            // lookup and the wait is not missed.
            let notified = settled.notified();
            tokio::pin!(notified);
            if notified.as_mut().enable() {
                continue;
            }
            if !self.inner.worktree_settling.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).contains_key(&thread_id) {
                return;
            }
            notified.await;
        }
    }

    /// Whether the committed thread row for `thread_id` owns one of these
    /// folders. A row that owns none of them (a retry that committed
    /// without a worktree, say) does not protect an orphan.
    pub(super) fn thread_owns_worktrees(&self, thread_id: ThreadId, trees: &[GuardedTree], container: Option<&Path>) -> bool {
        let Ok(Some(thread)) = self.inner.store.thread_get(thread_id) else { return false };
        let mut owned: Vec<&str> = vec![thread.cwd.as_str()];
        if let Some(worktree) = &thread.worktree {
            owned.push(worktree.path.as_str());
        }
        owned.extend(thread.members.iter().filter_map(|member| member.worktree.as_ref().map(|tree| tree.path.as_str())));
        trees.iter().filter_map(|(_, dir, _, _)| dir.as_deref()).chain(container).any(|dir| owned.iter().any(|path| Path::new(path) == dir))
    }

    /// Remove worktrees made for a creation that never committed. A thread
    /// row that references one of them means an attempt did commit; that
    /// worktree stays.
    pub(super) async fn discard_uncommitted_worktrees(&self, thread_id: ThreadId, trees: &[GuardedTree], container: Option<&Path>) {
        if self.thread_owns_worktrees(thread_id, trees, container) {
            return;
        }
        // Nested member worktrees first, then the container folder.
        for (repo, dir, branch, expected) in trees.iter().rev() {
            let repo = Repo::new(repo);
            if let Some(dir) = dir
                && dir.exists()
            {
                let _ = repo.worktree_remove(dir, true).await;
                let _ = std::fs::remove_dir_all(dir);
            }
            if let Some(dir) = dir {
                let _ = repo.worktree_forget_missing(dir).await;
            }
            if let (Some(branch), Some(expected)) = (branch, expected) {
                repo.delete_created_branch(branch, expected, dir.as_deref()).await;
            }
        }
        if let Some(container) = container {
            let _ = std::fs::remove_dir_all(container);
        }
    }

    /// Reclaim the folder and branch an earlier uncommitted attempt at
    /// `thread_id` left behind, so a retry can create them again instead of
    /// failing on its own leftovers. Nothing is touched when the thread
    /// row references the folder: then the worktree is that thread's.
    pub(super) async fn reclaim_unreferenced_worktree(&self, thread_id: ThreadId, repo_path: &Path, dir: &Path, branch: &str) {
        self.wait_worktree_settling(thread_id).await;
        if self.thread_owns_worktrees(
            thread_id,
            &[(repo_path.to_path_buf(), Some(dir.to_path_buf()), Some(branch.to_string()), None)],
            None,
        ) {
            return;
        }
        let repo = Repo::new(repo_path);
        // The folder and branch names derive from the thread id and no
        // thread row references them, so this leftover is this identity's
        // own uncommitted attempt; its current tip is the expected value.
        let tip = repo.rev_parse(&format!("refs/heads/{branch}")).await.ok();
        if dir.exists() || tip.is_some() {
            self.discard_uncommitted_worktrees(
                thread_id,
                &[(repo_path.to_path_buf(), Some(dir.to_path_buf()), Some(branch.to_string()), tip)],
                None,
            )
            .await;
        }
    }

    /// The guard for a creation whose worktree (and group members) already
    /// exist, covering the window until the thread row is committed.
    pub(super) async fn guard_created_worktree(
        &self,
        thread_id: ThreadId,
        project_path: &Path,
        worktree: &WorktreeInfo,
        members: &[ThreadMember],
    ) -> WorktreeCreateGuard {
        let mut trees: Vec<GuardedTree> = Vec::new();
        for member in members.iter().filter(|member| member.included) {
            if let Some(tree) = &member.worktree {
                // The member's recorded base is the source commit; without
                // one, the branch tip now is the expected value, so a later
                // move still keeps the branch.
                let expected = match &member.base_commit {
                    Some(base) => Some(base.clone()),
                    None => Repo::new(&member.source_path).rev_parse(&format!("refs/heads/{}", tree.branch)).await.ok(),
                };
                trees.push((PathBuf::from(&member.source_path), Some(PathBuf::from(&tree.path)), Some(tree.branch.clone()), expected));
            }
        }
        let container = if trees.is_empty() {
            let expected = Repo::new(project_path).rev_parse(&format!("refs/heads/{}", worktree.branch)).await.ok();
            trees.push((project_path.to_path_buf(), Some(PathBuf::from(&worktree.path)), Some(worktree.branch.clone()), expected));
            None
        } else {
            Some(PathBuf::from(&worktree.path))
        };
        WorktreeCreateGuard::arm(self, thread_id, trees, container)
    }
}
