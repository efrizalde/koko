//! Ordinary-thread cleanup, deliberately separate from delegation delivery.
use super::*;
use anyhow::ensure;
use koko_protocol::methods::*;
#[cfg(target_os = "macos")]
use koko_protocol::process::NoWindow;
use std::path::Path;

pub(super) fn recovery_ref(id: ThreadId) -> String {
    format!("refs/koko/worktree-recovery/{id}")
}

/// Store key for a removal that has started deleting but not yet recorded
/// that it finished. The value is the recovery commit the finished record
/// will carry. Written only after every recovery ref is saved and just
/// before the first folder is deleted, and cleared only after the finished
/// record is emitted, so a healthy checkout never carries one and a daemon
/// stop mid-removal leaves one behind.
fn removal_started_key(id: ThreadId) -> String {
    format!("worktree_removal_started:{id}")
}

/// Cleanup-dialog wording for a landing that ancestry alone would miss.
/// A plain ancestor merge needs no explanation.
pub(super) fn landing_explanation(landing: koko_git::Landing) -> Option<String> {
    match landing {
        koko_git::Landing::Ancestor => None,
        koko_git::Landing::TreeContained => Some(
            "The branch tip is not part of the project checkout's history, but merging it would change nothing: its changes are already there, as after a squash or rebase landing."
                .into(),
        ),
        koko_git::Landing::PatchEquivalent => Some(
            "The branch tip is not part of the project checkout's history, but every commit on it has an equivalent change already there, as after a rebase or cherry-pick landing."
                .into(),
        ),
    }
}

fn fast_forward_verdict(target: &str, commit_count: u32, is_ancestor: bool) -> (WorktreeMergeVerdict, String) {
    if is_ancestor {
        let noun = if commit_count == 1 { "commit" } else { "commits" };
        (WorktreeMergeVerdict::FastForward, format!("Fast-forward. {commit_count} {noun} will land on {target}."))
    } else {
        (WorktreeMergeVerdict::Diverged, format!("{target} has moved. A fast-forward is no longer possible."))
    }
}

impl Orchestrator {
    fn removal_started(&self, id: ThreadId) -> Result<Option<String>> {
        self.inner.store.meta_get(&removal_started_key(id))
    }

    fn mark_removal_started(&self, id: ThreadId, recovery_commit: &str) -> Result<()> {
        self.inner.store.meta_set(&removal_started_key(id), recovery_commit)
    }

    fn clear_removal_started(&self, id: ThreadId) -> Result<()> {
        self.inner.store.meta_delete_prefix(&removal_started_key(id))
    }

    /// Delete what a cut-short removal left, record that it finished, and
    /// clear its marker. Every recovery ref was saved before the marker was
    /// written, so deleting the remains loses nothing the refs do not keep.
    /// Safe to run again after a stop inside this step: the folders are
    /// already gone and the finished record is not emitted twice.
    async fn finish_interrupted_removal(&self, thread: &Thread, project: &Project, recovery_commit: &str) -> Result<()> {
        let wt = thread.worktree.as_ref().ok_or_else(|| anyhow!("This thread uses the shared checkout. It has no worktree to remove."))?;
        ensure!(
            self.is_managed_worktree(Path::new(&wt.path), &thread.id.to_string()) && thread.cwd == wt.path,
            "The saved worktree location changed. Restore its original folder before continuing."
        );
        let managed = std::fs::canonicalize(&self.inner.paths.worktrees)?;
        let delete_remains = |path: &Path| -> Result<()> {
            if std::fs::symlink_metadata(path).is_err() {
                return Ok(());
            }
            ensure!(
                !std::fs::symlink_metadata(path)?.file_type().is_symlink() && std::fs::canonicalize(path)?.starts_with(&managed),
                "This worktree points outside the managed folders. Inspect it with Git before cleanup."
            );
            std::fs::remove_dir_all(path)?;
            Ok(())
        };
        // Folder worktrees live beside the main one, never inside it.
        for root in &thread.roots {
            let Some(tree) = &root.worktree else { continue };
            let dir = Path::new(&tree.path);
            if dir == super::root_worktrees::root_worktree_dir(Path::new(&wt.path), root) {
                delete_remains(dir)?;
                Repo::new(&root.source_path).worktree_forget_missing(dir).await?;
            }
        }
        delete_remains(Path::new(&wt.path))?;
        if group_git::is_group(thread) {
            for member in thread.members.iter().filter(|m| m.included && m.worktree.is_some()) {
                let tree = Path::new(&member.worktree.as_ref().unwrap().path);
                Repo::new(&member.source_path).worktree_forget_missing(tree).await?;
            }
        } else {
            Repo::new(&project.path).worktree_forget_missing(Path::new(&wt.path)).await?;
        }
        let recorded = self.inner.store.events_for_thread(thread.id)?.iter().rev().find_map(|event| match &event.payload {
            EventPayload::WorktreeCleaned { recovery_commit, .. } => Some(recovery_commit.clone()),
            _ => None,
        });
        if recorded.as_deref() != Some(recovery_commit) {
            self.emit(
                thread.id,
                None,
                EventPayload::WorktreeCleaned { branch: wt.branch.clone(), recovery_commit: recovery_commit.to_string() },
            )?;
        }
        self.clear_removal_started(thread.id)
    }

    fn removal_interrupted_notice(&self, thread_id: ThreadId, text: &str) -> Result<()> {
        self.emit(
            thread_id,
            None,
            EventPayload::ProviderNotice { level: NoticeLevel::Warning, text: text.into(), data: None, problem: None },
        )?;
        Ok(())
    }

    pub async fn worktree_inspect(&self, id: ThreadId) -> Result<WorktreeInspectResult> {
        let thread = self.inner.store.thread_get(id)?.ok_or_else(|| anyhow!("thread not found"))?;
        ensure!(thread.delegation.is_none() && thread.subagent.is_none(), "Use this agent’s worktree controls instead.");
        let wt = thread.worktree.as_ref().ok_or_else(|| anyhow!("This thread uses the shared checkout. It has no worktree to remove."))?;
        let project = self.inner.store.project_get(thread.project_id)?.ok_or_else(|| anyhow!("project not found"))?;
        ensure!(
            self.is_managed_worktree(Path::new(&wt.path), &thread.id.to_string()) && thread.cwd == wt.path,
            "This folder is not a Koko-managed worktree. Remove it with Git after checking its owners."
        );
        let exists = Path::new(&wt.path).exists();
        if exists {
            let actual = std::fs::canonicalize(&wt.path)?;
            let managed = std::fs::canonicalize(&self.inner.paths.worktrees)?;
            ensure!(
                actual.starts_with(managed) && !std::fs::symlink_metadata(&wt.path)?.file_type().is_symlink(),
                "This worktree points outside the managed folders. Inspect it with Git before cleanup."
            );
            // A group container is checked member by member in `inspect_container`.
            if !group_git::is_group(&thread) {
                let source_common =
                    crate::github::run(Path::new(&project.path), "git", &["rev-parse", "--path-format=absolute", "--git-common-dir"])
                        .await?;
                let tree_common =
                    crate::github::run(Path::new(&wt.path), "git", &["rev-parse", "--path-format=absolute", "--git-common-dir"]).await?;
                ensure!(
                    std::fs::canonicalize(source_common)? == std::fs::canonicalize(tree_common)?,
                    "This folder belongs to another repository. Inspect it with Git before cleanup."
                );
            }
        }
        let mut blockers = Vec::new();
        if matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval) {
            blockers.push("Stop the running turn before removing its worktree.".into());
        }
        if !self.inner.store.queue_list(Some(id))?.is_empty() {
            blockers.push("Remove queued messages before removing the worktree.".into());
        }
        let owners = self.inner.store.threads_list(Some(thread.project_id), true)?;
        if owners.iter().any(|t| {
            t.id != id
                && t.subagent.is_none()
                && (Path::new(&t.cwd).starts_with(&wt.path) || t.worktree.as_ref().is_some_and(|w| w.branch == wt.branch))
        }) {
            blockers.push("Another conversation owns this folder or branch. Keep the worktree while it is shared.".into());
        }
        for owner in &owners {
            if Path::new(&owner.cwd).starts_with(&wt.path) && matches!(owner.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval)
            {
                blockers.push("Stop running sessions using this worktree first.".into());
            }
            if Path::new(&owner.cwd).starts_with(&wt.path)
                && self.inner.store.runtime_tasks_for_thread(owner.id)?.iter().any(|task| task.status.is_active())
            {
                blockers.push("Stop agents and background processes using this worktree first.".into());
                break;
            }
        }
        let live = self.inner.sessions.lock().await.get(&id).cloned();
        let idle_native_session = if let Some(live) = live {
            let parked = self.session_parked(id, &live).await? && live.app_tool_requests.lock().await.is_empty() && !live.is_released();
            if !parked {
                blockers.push("Wait for the agent session and its tools to finish first.".into());
            }
            parked
        } else {
            false
        };
        if self.inner.app_tools.terminals().iter().any(|t| t.alive && Path::new(&t.cwd).starts_with(&wt.path)) {
            blockers.push("Close terminals using this worktree first.".into());
        }
        let group = if group_git::is_group(&thread) { Some(self.inspect_container(&thread, &project).await?) } else { None };
        let (clean, ignored_files) = if let Some(group) = group.as_ref() {
            blockers.extend(group.blockers.iter().cloned());
            if exists && processes_use_path(Path::new(&wt.path)).await? && !idle_native_session {
                blockers.push("A process is using this worktree. Stop it or change its working directory first.".into());
            }
            (group.clean, group.ignored_files)
        } else if exists {
            if Repo::new(&wt.path).current_branch().await.as_deref() != Some(wt.branch.as_str()) {
                blockers.push("The checked-out branch changed outside Koko. Restore the conversation’s branch before cleanup.".into());
            }
            if let Some(operation) = crate::github::operation_in_progress(Path::new(&wt.path)).await {
                blockers.push(format!("Before cleanup, {} in this worktree.", crate::github::paused_operation_action(&operation)));
            }
            let repo = Repo::new(&wt.path);
            let clean = repo.is_clean().await?;
            let ignored =
                crate::github::run(Path::new(&wt.path), "git", &["ls-files", "--others", "--ignored", "--exclude-standard", "-z"]).await?;
            let count = ignored.bytes().filter(|b| *b == 0).count() as u32;
            if count > 0 {
                blockers.push("Move or delete ignored files (including build output) before removing this worktree.".into());
            }
            // An owned idle process may hold this cwd. Removal/checkout closes it
            // under admission, then performs an unconditional OS check before Git.
            // An external process still prevents the final mutation.
            if processes_use_path(Path::new(&wt.path)).await? && !idle_native_session {
                blockers.push("A process is using this worktree. Stop it or change its working directory first.".into());
            }
            (clean, count)
        } else {
            (true, 0)
        };
        let (merged, merged_explanation) = match group.as_ref() {
            Some(group) => (group.merged, group.merged_explanation.clone()),
            None => match Repo::new(&project.path).branch_landing(&wt.branch, "HEAD").await {
                Ok(Some(landing)) => (true, landing_explanation(landing)),
                _ => (false, None),
            },
        };
        // The chat's worktrees of its additional folders count too (#997),
        // ignored files included: removal deletes those silently.
        let (roots_clean, roots_merged, roots_ignored, root_blockers) = self.root_worktrees_state(&thread).await?;
        blockers.extend(root_blockers);
        let (clean, merged, ignored_files) = (clean && roots_clean, merged && roots_merged, ignored_files + roots_ignored);
        let eligible = exists && clean && merged && ignored_files == 0 && blockers.is_empty();
        Ok(WorktreeInspectResult {
            path: wt.path.clone(),
            branch: wt.branch.clone(),
            exists,
            clean,
            merged,
            merged_explanation,
            ignored_files,
            blockers,
            eligible,
        })
    }

    pub async fn worktree_remove(&self, p: WorktreeRemoveParams) -> Result<WorktreeInspectResult> {
        let _workspace = self.inner.workspace_ops.lock().await;
        let admission = self.session_admission(p.thread_id).await;
        let _session = admission.lock().await;
        // A finished turn's "after" snapshot may still be reading the worktree.
        let _checkpoint = self.checkpoint_lock(p.thread_id).lock_owned().await;
        self.worktree_remove_locked(p).await
    }

    async fn worktree_remove_locked(&self, p: WorktreeRemoveParams) -> Result<WorktreeInspectResult> {
        // A removal cut short left its marker behind. Asking to remove again
        // finishes that removal instead of inspecting a half-deleted folder.
        if let Some(commit) = self.removal_started(p.thread_id)? {
            let thread = self.inner.store.thread_get(p.thread_id)?.ok_or_else(|| anyhow!("thread not found"))?;
            ensure!(
                !matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval),
                "Stop the running turn before removing its worktree."
            );
            ensure!(self.inner.store.queue_list(Some(p.thread_id))?.is_empty(), "Remove queued messages before removing the worktree.");
            let project = self.inner.store.project_get(thread.project_id)?.ok_or_else(|| anyhow!("project not found"))?;
            let wt =
                thread.worktree.clone().ok_or_else(|| anyhow!("This thread uses the shared checkout. It has no worktree to remove."))?;
            self.finish_interrupted_removal(&thread, &project, &commit).await?;
            self.removal_interrupted_notice(
                thread.id,
                "Worktree removal was cut short. Koko finished removing the checkout. Its source is kept in the recovery refs.",
            )?;
            if p.delete_branch && !group_git::is_group(&thread) {
                Repo::new(&project.path).delete_branch_landed(&wt.branch, "HEAD").await?;
            }
            return Ok(WorktreeInspectResult {
                path: wt.path,
                branch: wt.branch,
                exists: false,
                clean: true,
                merged: false,
                merged_explanation: None,
                ignored_files: 0,
                blockers: Vec::new(),
                eligible: false,
            });
        }
        let state = self.worktree_inspect(p.thread_id).await?;
        ensure!(state.blockers.is_empty(), "{}", state.blockers.join(" "));
        ensure!(!p.delete_branch || state.merged, "Only a merged branch can be deleted. Keep the branch or merge it first.");
        if !state.exists {
            return Ok(state);
        }
        ensure!(
            p.force || (state.clean && state.merged),
            "This worktree has source changes or unmerged commits. Confirm Remove worktree anyway to keep its source in a recovery ref and remove the folder."
        );
        let thread = self.inner.store.thread_get(p.thread_id)?.ok_or_else(|| anyhow!("thread not found"))?;
        let project = self.inner.store.project_get(thread.project_id)?.ok_or_else(|| anyhow!("project not found"))?;
        // An idle native process must relinquish its directory before Git removes it.
        if let Some(live) = self.inner.sessions.lock().await.remove(&thread.id) {
            live.mark_released();
            self.revoke_native_session(&live);
            live.session.close().await?;
        }
        if group_git::is_group(&thread) {
            let mut thread = thread;
            let saved = self.save_container_recovery(&thread, &project).await?;
            let current = self.worktree_inspect(thread.id).await?;
            ensure!(current.blockers.is_empty(), "{}", current.blockers.join(" "));
            // Keep stray files and folder-worktree recovery refs before the
            // marker, so finishing a cut-short removal loses neither.
            self.preserve_leftovers(thread.id, Path::new(&thread.cwd), &group_git::container_leftovers(&thread, &project).await?)?;
            self.save_root_worktrees_recovery(&thread).await?;
            let commit = saved.first().map(|member| member.commit.clone()).unwrap_or_default();
            self.mark_removal_started(thread.id, &commit)?;
            self.remove_root_worktrees(&thread, p.force, p.delete_branch).await?;
            let commit = self.remove_container(&mut thread, &project, &saved, p.force).await?;
            self.update_thread(thread.clone())?;
            self.emit(thread.id, None, EventPayload::WorktreeCleaned { branch: state.branch.clone(), recovery_commit: commit })?;
            self.clear_removal_started(thread.id)?;
            if p.delete_branch {
                for member in thread.members.iter().filter(|m| m.included && m.worktree.is_some()) {
                    Repo::new(&member.source_path).delete_branch_landed(&state.branch, "HEAD").await?;
                }
            }
            return Ok(WorktreeInspectResult { exists: false, eligible: false, ..state });
        }
        let repo = Repo::new(&state.path);
        let head = repo.rev_parse("HEAD").await?;
        let commit = if state.clean { head.clone() } else { repo.snapshot("Koko worktree cleanup recovery").await? };
        let source = Repo::new(&project.path);
        source.update_ref(&format!("{}/head", recovery_ref(thread.id)), &head).await?;
        source.update_ref(&format!("{}/source", recovery_ref(thread.id)), &commit).await?;
        // Re-probe after session close/snapshot. Ignored files and active owners never
        // become permission to discard content, even when force is explicitly set.
        let current = self.worktree_inspect(thread.id).await?;
        ensure!(current.blockers.is_empty(), "{}", current.blockers.join(" "));
        self.save_root_worktrees_recovery(&thread).await?;
        // From here a stop leaves the marker behind, and the next message
        // or removal finishes the job instead of using a half-deleted folder.
        self.mark_removal_started(thread.id, &commit)?;
        self.remove_root_worktrees(&thread, p.force, p.delete_branch).await?;
        source.worktree_remove(Path::new(&state.path), p.force).await?;
        self.emit(thread.id, None, EventPayload::WorktreeCleaned { branch: state.branch.clone(), recovery_commit: commit })?;
        self.clear_removal_started(thread.id)?;
        if p.delete_branch {
            source.delete_branch_landed(&state.branch, "HEAD").await?;
        }
        Ok(WorktreeInspectResult { exists: false, eligible: false, ..state })
    }

    /// The thread, project and worktree a branch merge may act on. Every
    /// guard that does not depend on the chosen target lives here, so the
    /// preview and the confirm refuse the same way.
    async fn worktree_merge_context(&self, id: ThreadId) -> Result<(Thread, Project, WorktreeInfo)> {
        let thread = self.inner.store.thread_get(id)?.ok_or_else(|| anyhow!("thread not found"))?;
        ensure!(thread.delegation.is_none() && thread.subagent.is_none(), "Use this agent’s worktree controls instead.");
        let wt =
            thread.worktree.clone().ok_or_else(|| anyhow!("This thread uses the shared checkout. It has no worktree branch to merge."))?;
        ensure!(!group_git::is_group(&thread), "This chat spans several repositories. Merge each branch in its own project.");
        ensure!(
            !thread.roots.iter().any(|root| root.worktree.is_some()),
            "This chat also has worktrees of additional folders. Merge those branches with Git for now."
        );
        let project = self.inner.store.project_get(thread.project_id)?.ok_or_else(|| anyhow!("project not found"))?;
        ensure!(
            self.is_managed_worktree(Path::new(&wt.path), &thread.id.to_string()) && thread.cwd == wt.path,
            "This folder is not a Koko-managed worktree. Merge its branch with Git after checking its owners."
        );
        ensure!(Path::new(&wt.path).exists(), "This worktree folder is missing. Restore it before merging its branch.");
        let actual = std::fs::canonicalize(&wt.path)?;
        let managed = std::fs::canonicalize(&self.inner.paths.worktrees)?;
        ensure!(
            actual.starts_with(managed) && !std::fs::symlink_metadata(&wt.path)?.file_type().is_symlink(),
            "This worktree points outside the managed folders. Inspect it with Git before merging."
        );
        let source_common =
            crate::github::run(Path::new(&project.path), "git", &["rev-parse", "--path-format=absolute", "--git-common-dir"]).await?;
        let tree_common =
            crate::github::run(Path::new(&wt.path), "git", &["rev-parse", "--path-format=absolute", "--git-common-dir"]).await?;
        ensure!(
            std::fs::canonicalize(source_common)? == std::fs::canonicalize(tree_common)?,
            "This folder belongs to another repository. Inspect it with Git before merging."
        );
        ensure!(
            Repo::new(&wt.path).current_branch().await.as_deref() == Some(wt.branch.as_str()),
            "The checked-out branch changed outside Koko. Restore the conversation’s branch before merging."
        );
        ensure!(
            !matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval),
            "Stop the running turn before merging its branch."
        );
        ensure!(self.inner.store.queue_list(Some(id))?.is_empty(), "Remove queued messages before merging the branch.");
        let owners = self.inner.store.threads_list(Some(thread.project_id), true)?;
        ensure!(
            !owners.iter().any(|t| {
                t.id != id
                    && t.subagent.is_none()
                    && (Path::new(&t.cwd).starts_with(&wt.path) || t.worktree.as_ref().is_some_and(|w| w.branch == wt.branch))
            }),
            "Another conversation owns this folder or branch. Keep the worktree while it is shared."
        );
        Ok((thread, project, wt))
    }

    pub async fn worktree_merge_preview(&self, p: WorktreeMergePreviewParams) -> Result<WorktreeMergePreviewResult> {
        let (_thread, project, wt) = self.worktree_merge_context(p.thread_id).await?;
        let repo = Repo::new(&project.path);
        let source_head = repo.rev_parse(&format!("refs/heads/{}", wt.branch)).await?;
        let mut targets: Vec<String> = repo.branches().await?.into_iter().map(|b| b.name).filter(|name| name != &wt.branch).collect();
        // The branch the task tracks is the project checkout branch, the
        // same branch cleanup judges merged state against. It goes first.
        if let Some(current) = repo.current_branch().await
            && let Some(pos) = targets.iter().position(|name| name == &current)
        {
            let current = targets.remove(pos);
            targets.insert(0, current);
        }
        let chosen = match &p.target_branch {
            Some(target) => {
                ensure!(target == &wt.branch || targets.contains(target), "Choose a local branch in this repository.");
                Some(target.clone())
            }
            None => targets.first().cloned(),
        };
        let base = WorktreeMergePreviewResult {
            source_branch: wt.branch.clone(),
            targets,
            target_branch: chosen.clone(),
            commits: Vec::new(),
            commit_count: 0,
            verdict: WorktreeMergeVerdict::NoTarget,
            message: "There is no other local branch to merge into.".into(),
            source_head: source_head.clone(),
            target_head: None,
        };
        let Some(target) = chosen else { return Ok(base) };
        let target_head = repo.rev_parse(&format!("refs/heads/{target}")).await?;
        let (commits, commit_count) = repo.range_commits(&target_head, &source_head, 20).await?;
        let mut result = WorktreeMergePreviewResult {
            commits: commits.into_iter().map(|(id, subject)| WorktreeMergeCommit { id, subject }).collect(),
            commit_count,
            target_head: Some(target_head.clone()),
            ..base
        };
        let (verdict, message) = if target == wt.branch {
            (WorktreeMergeVerdict::SameBranch, "Choose a different branch to merge into.".into())
        } else if !Repo::new(&wt.path).is_clean().await? {
            (WorktreeMergeVerdict::DirtyWorktree, "This worktree has uncommitted changes. Commit or discard them first.".into())
        } else if repo.branch_landing(&source_head, &target_head).await?.is_some() {
            (WorktreeMergeVerdict::AlreadyMerged, format!("Already merged into {target}."))
        } else if let Some((folder, _)) = repo.checked_out_branches().await?.into_iter().find(|(_, branch)| branch == &target) {
            let project_dir = std::fs::canonicalize(&project.path)?;
            let folder = std::fs::canonicalize(&folder)?;
            if project_dir == folder || project_dir.starts_with(&folder) {
                if Repo::new(&project.path).is_clean().await? {
                    fast_forward_verdict(&target, commit_count, repo.is_ancestor(&target_head, &source_head).await?)
                } else {
                    (WorktreeMergeVerdict::DirtyTarget, format!("{target} has uncommitted changes in the project checkout."))
                }
            } else {
                (
                    WorktreeMergeVerdict::TargetCheckedOut,
                    format!("{target} is checked out in another worktree. Merge there or choose another branch."),
                )
            }
        } else {
            fast_forward_verdict(&target, commit_count, repo.is_ancestor(&target_head, &source_head).await?)
        };
        result.verdict = verdict;
        result.message = message;
        Ok(result)
    }

    pub async fn worktree_merge(&self, p: WorktreeMergeParams) -> Result<WorktreeMergeResult> {
        let _workspace = self.inner.workspace_ops.lock().await;
        let admission = self.session_admission(p.thread_id).await;
        let _session = admission.lock().await;
        let _checkpoint = self.checkpoint_lock(p.thread_id).lock_owned().await;
        // Preview is advisory: every check runs again here, under the locks.
        let preview = self
            .worktree_merge_preview(WorktreeMergePreviewParams { thread_id: p.thread_id, target_branch: Some(p.target_branch.clone()) })
            .await?;
        ensure!(
            preview.source_head == p.expected_source_head && preview.target_head.as_deref() == Some(p.expected_target_head.as_str()),
            "The branch moved since the preview. Refresh and try again."
        );
        let (_thread, project, _wt) = self.worktree_merge_context(p.thread_id).await?;
        let head = match preview.verdict {
            WorktreeMergeVerdict::FastForward => {
                Repo::new(&project.path)
                    .fast_forward_branch(&p.target_branch, &p.expected_target_head, &p.expected_source_head, Some(Path::new(&project.path)))
                    .await?
            }
            WorktreeMergeVerdict::AlreadyMerged => p.expected_target_head.clone(),
            _ => return Err(anyhow!("{}", preview.message)),
        };
        Ok(WorktreeMergeResult {
            target_branch: p.target_branch,
            head,
            already_merged: preview.verdict == WorktreeMergeVerdict::AlreadyMerged,
            inspect: self.worktree_inspect(p.thread_id).await?,
        })
    }

    /// Called under workspace_ops before admitting a send. A missing directory
    /// without our removal receipt is an error, never a switch to the main checkout.
    /// A folder still carrying a removal marker was being deleted when the
    /// daemon stopped: finish that removal, then restore the checkout whole
    /// from its recovery refs, so no turn runs in a half-deleted folder.
    pub(super) async fn restore_worktree_if_cleaned(&self, thread: &Thread) -> Result<()> {
        if thread.delegation.is_some() || thread.subagent.is_some() {
            return Ok(());
        }
        let Some(wt) = thread.worktree.as_ref() else {
            return Ok(());
        };
        let interrupted = self.removal_started(thread.id)?;
        if interrupted.is_none() && Path::new(&wt.path).exists() {
            return Ok(());
        }
        let project = self.inner.store.project_get(thread.project_id)?.ok_or_else(|| anyhow!("project not found"))?;
        ensure!(
            self.is_managed_worktree(Path::new(&wt.path), &thread.id.to_string()) && thread.cwd == wt.path,
            "The saved worktree location changed. Restore its original folder before continuing."
        );
        let receipt = match &interrupted {
            Some(commit) => {
                self.finish_interrupted_removal(thread, &project, commit).await?;
                commit.clone()
            }
            None => self
                .inner
                .store
                .events_for_thread(thread.id)?
                .iter()
                .rev()
                .find_map(|event| match &event.payload {
                    EventPayload::WorktreeCleaned { recovery_commit, .. } => Some(recovery_commit.clone()),
                    _ => None,
                })
                .ok_or_else(|| anyhow!("This worktree folder is missing. Restore it with Git before continuing this conversation."))?,
        };
        if group_git::is_group(thread) {
            let mut thread = thread.clone();
            self.restore_container(&mut thread, &project, &receipt).await?;
            let branch = wt.branch.clone();
            self.update_thread(thread.clone())?;
            self.emit(thread.id, None, EventPayload::WorktreeRestored { branch })?;
            if interrupted.is_some() {
                self.removal_interrupted_notice(
                    thread.id,
                    "Worktree removal was cut short. Koko restored the checkout whole from its recovery refs before this message.",
                )?;
            }
            return Ok(());
        }
        let expected = Path::new(&wt.path).to_path_buf();
        let source = Repo::new(&project.path);
        // The ref prevents Git GC from discarding recovered uncommitted source.
        let commit = source.rev_parse(&format!("{}/source", recovery_ref(thread.id))).await?;
        let head = source.rev_parse(&format!("{}/head", recovery_ref(thread.id))).await?;
        ensure!(commit == receipt, "The worktree recovery ref changed. Inspect it before continuing.");
        source.worktree_forget_missing(&expected).await?;
        std::fs::create_dir_all(expected.parent().unwrap())?;
        if source.rev_parse(&wt.branch).await.is_ok() {
            source.worktree_add_existing(&expected, &wt.branch).await?;
            if source.rev_parse(&wt.branch).await? != commit {
                Repo::new(&wt.path).restore(&commit).await?;
            }
        } else {
            source.worktree_add(&expected, &wt.branch, Some(&head)).await?;
            if head != commit {
                Repo::new(&wt.path).restore(&commit).await?;
            }
        }
        self.emit(thread.id, None, EventPayload::WorktreeRestored { branch: wt.branch.clone() })?;
        if interrupted.is_some() {
            self.removal_interrupted_notice(
                thread.id,
                "Worktree removal was cut short. Koko restored the checkout whole from its recovery refs before this message.",
            )?;
        }
        Ok(())
    }

    pub async fn cleanup_eligible_worktrees(&self) {
        if !self.inner.settings.get().automatic_worktree_cleanup {
            return;
        }
        let Ok(threads) = self.inner.store.threads_list(None, true) else { return };
        // Archive is the inactivity boundary: an idle open conversation remains
        // available for inspection/editing until its owner explicitly archives it.
        for thread in threads.into_iter().filter(|t| {
            t.status == ThreadStatus::Archived
                && t.worktree.as_ref().is_some_and(|w| Path::new(&w.path).exists())
                && t.delegation.is_none()
                && t.subagent.is_none()
        }) {
            if self.worktree_inspect(thread.id).await.is_ok_and(|s| s.eligible)
                && let Err(error) =
                    self.worktree_remove(WorktreeRemoveParams { thread_id: thread.id, force: false, delete_branch: false }).await
            {
                tracing::debug!(thread_id = %thread.id, %error, "worktree cleanup skipped");
            }
        }
    }

    /// How far a successful send has already checked this thread for an
    /// undelivered checkout notice, as an event sequence. Threads from
    /// before this was recorded have no saved position and check their
    /// whole notice history once, on their first send.
    fn workspace_transition_checked(&self, id: ThreadId) -> Result<EventSeq> {
        Ok(self.inner.store.meta_get(&format!("workspace_transition_checked:{id}"))?.and_then(|saved| saved.parse().ok()).unwrap_or(0))
    }

    /// Remember that no checkout was pending through `through`. Call only
    /// after a successful send, with the thread snapshot taken before
    /// delivery: a checkout notice appended while the provider started has
    /// a higher sequence and is still seen by the next send.
    pub(super) fn mark_workspace_transition_checked(&self, id: ThreadId, through: EventSeq) -> Result<()> {
        if through > self.workspace_transition_checked(id)? {
            self.inner.store.meta_set(&format!("workspace_transition_checked:{id}"), &through.to_string())?;
        }
        Ok(())
    }

    /// The newest checkout notice in the thread, with its sequence, reading
    /// only provider notices in bounded batches. `after` bounds the scan
    /// below; a delivery receipt for that checkout is reported beside it
    /// when one sits above it, however many batches separate the two.
    fn latest_workspace_transition(&self, id: ThreadId, after: EventSeq) -> Result<Option<(EventSeq, serde_json::Value, bool)>> {
        let mut before = i64::MAX;
        let mut delivered: Option<EventSeq> = None;
        loop {
            let (notices, next) = self.inner.store.provider_notice_data_batch(id, after, before)?;
            for (seq, data) in notices {
                let Some(data) = data else { continue };
                if let Some(sequence) = data.get("workspace_transition_delivered").and_then(serde_json::Value::as_i64) {
                    delivered = Some(delivered.map_or(sequence, |seen| seen.max(sequence)));
                }
                if let Some(change) = data.get("workspace_transition") {
                    let is_delivered = delivered.is_some_and(|sequence| sequence >= seq);
                    return Ok(Some((seq, change.clone(), is_delivered)));
                }
            }
            match next {
                Some(next) if next > after => {
                    before = next;
                    // The store mutex is not fair: re-locking at once would
                    // win against a waiting thread nearly every time.
                    std::thread::yield_now();
                }
                _ => return Ok(None),
            }
        }
    }

    /// Provider-only context. Keep the human’s original message and the native
    /// conversation identity; clear this durable marker only after delivery.
    /// Only notices newer than the last successful send's checked position
    /// are read, so a long thread's history costs nothing per send.
    pub(super) fn workspace_transition_message(&self, thread: &Thread, message: &UserMessage) -> Result<(UserMessage, Option<EventSeq>)> {
        let checked = self.workspace_transition_checked(thread.id)?;
        if let Some((seq, change, delivered)) = self.latest_workspace_transition(thread.id, checked)?
            && !delivered
        {
            let checkout = if change["verified"].as_bool() == Some(false) {
                "attempted checkout (PR identity was not verified) for"
            } else {
                "checked out"
            };
            let mut text = format!(
                "Koko workspace update requested by the human: {checkout} pull request #{} on branch {} at {}. This is the same conversation and working directory. Earlier discussion may describe the previous checkout; inspect the current branch and files before editing.\n\n",
                change["number"],
                change["branch"].as_str().unwrap_or("unknown"),
                change["head"].as_str().unwrap_or("unknown")
            );
            truncate_utf8(&mut text, 4096);
            let mut message = message.clone();
            message.parts.insert(0, ContentPart::Text { text });
            return Ok((message, Some(seq)));
        }
        Ok((message.clone(), None))
    }

    pub(super) fn workspace_transition_delivered(&self, id: ThreadId, sequence: EventSeq) -> Result<()> {
        self.emit(
            id,
            None,
            EventPayload::ProviderNotice {
                level: NoticeLevel::Info,
                text: "Checkout context delivered to the agent.".into(),
                data: Some(serde_json::json!({"workspace_transition_delivered":sequence})),
                problem: None,
            },
        )?;
        Ok(())
    }

    pub async fn pr_checkout(&self, p: &PrActionParams) -> Result<()> {
        let _workspace = self.inner.workspace_ops.lock().await;
        let id = p
            .thread_id
            .ok_or_else(|| anyhow!("Choose a linked conversation with its own worktree before checking out this pull request."))?;
        let admission = self.session_admission(id).await;
        let _session = admission.lock().await;
        let _checkpoint = self.checkpoint_lock(id).lock_owned().await;
        let thread = self.inner.store.thread_get(id)?.ok_or_else(|| anyhow!("thread not found"))?;
        ensure!(
            thread.project_id == p.project_id && thread.status != ThreadStatus::Archived,
            "Choose an open conversation in this project."
        );
        ensure!(
            !group_git::is_group(&thread),
            "This chat spans several repositories, so a pull request can't be checked out into it. Use a chat in that repository's own project."
        );
        let project = self.inner.store.project_get(p.project_id)?.ok_or_else(|| anyhow!("project not found"))?;
        // Check the remote identity before even recreating a cleaned directory.
        let current = crate::github_review::head_sha(Path::new(&project.path), p.number).await?;
        self.pr_checkout_at_head(p, &current, thread).await
    }

    /// The remote head is read by the admitted RPC immediately before this step.
    /// Split out so scratch Git fixtures can verify identity without live GitHub.
    pub(super) async fn pr_checkout_at_head(&self, p: &PrActionParams, remote_head: &str, mut thread: Thread) -> Result<()> {
        crate::github_review::validate_checkout_head(&p.head_sha, remote_head)?;
        ensure!(
            thread.project_id == p.project_id && thread.status != ThreadStatus::Archived,
            "Choose an open conversation in this project."
        );
        ensure!(
            !matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval),
            "Finish the running conversation before preparing checkout or repair."
        );
        ensure!(self.inner.store.queue_list(Some(thread.id))?.is_empty(), "Remove queued messages before preparing checkout or repair.");
        self.restore_worktree_if_cleaned(&thread).await?;
        let state = self.worktree_inspect(thread.id).await?;
        if p.for_repair && self.pr_repair_receipt_matches(&thread, p).await? {
            self.ensure_pr_repair_inactive(&thread).await?;
            // No native restart or Git mutation: retain this PR's staged source,
            // untracked source and local repair commits exactly as they are.
            return Ok(());
        }
        ensure!(
            state.clean && state.blockers.is_empty(),
            "Finish running work, close terminals and keep the worktree clean before checkout. {}",
            state.blockers.join(" ")
        );
        if let Some(live) = self.inner.sessions.lock().await.remove(&thread.id) {
            live.mark_released();
            self.revoke_native_session(&live);
            live.session.close().await?;
        }
        let final_state = self.worktree_inspect(thread.id).await?;
        ensure!(final_state.clean && final_state.blockers.is_empty(), "{}", final_state.blockers.join(" "));
        let repo = Repo::new(&thread.cwd);
        let previous_branch = repo.current_branch().await;
        let previous_head = repo.rev_parse("HEAD").await?;
        let result = crate::github_review::action(Path::new(&thread.cwd), p).await;
        // gh can change the worktree before returning an error, or a PR can move
        // between its preflight and fetch. Always record the actual changed state.
        let branch = repo.current_branch().await;
        let head = repo.rev_parse("HEAD").await?;
        if result.is_ok() || branch != previous_branch || head != previous_head {
            let verified = result.is_ok() && head == p.head_sha && branch.is_some();
            self.record_pr_checkout_state(&mut thread, p, branch.as_deref(), &head, verified)?;
        }
        result?;
        ensure!(
            branch.is_some() && head == p.head_sha,
            "The pull request changed during checkout. The actual checkout is saved; refresh and inspect it before sending repair findings."
        );
        Ok(())
    }

    pub(super) fn record_pr_checkout_state(
        &self,
        thread: &mut Thread,
        p: &PrActionParams,
        branch: Option<&str>,
        head: &str,
        verified: bool,
    ) -> Result<()> {
        thread.worktree.as_mut().ok_or_else(|| anyhow!("This conversation has no managed worktree."))?.branch =
            branch.unwrap_or("HEAD").to_owned();
        self.update_thread(thread.clone())?;
        self.emit(thread.id, None, EventPayload::ProviderNotice {
            level: if verified { NoticeLevel::Info } else { NoticeLevel::Warning },
            text: if verified {
                format!("Checked out pull request #{} on {}. The next message continues this conversation with the new checkout.", p.number, thread.worktree.as_ref().unwrap().branch)
            } else {
                format!("Pull request #{} checkout changed the workspace but did not verify the reviewed commit. Refresh and inspect it before sending repair findings.", p.number)
            },
            data: Some(serde_json::json!({"workspace_transition":{"number":p.number,"branch":thread.worktree.as_ref().unwrap().branch,"head":head,"verified":verified}})),
            problem: None,
        })?;
        Ok(())
    }

    pub(super) async fn pr_repair_receipt_matches(&self, thread: &Thread, p: &PrActionParams) -> Result<bool> {
        // Repair matches the latest checkout even after its context was
        // delivered and later sends checked past it, so this scan ignores
        // the checked position and the delivery receipt alike.
        let Some((_, receipt, _)) = self.latest_workspace_transition(thread.id, 0)? else { return Ok(false) };
        let repo = Repo::new(&thread.cwd);
        let branch = repo.current_branch().await;
        Ok(receipt["number"].as_u64() == Some(p.number)
            && receipt["head"].as_str() == Some(p.head_sha.as_str())
            && receipt["verified"].as_bool() != Some(false)
            && branch.as_deref() == receipt["branch"].as_str()
            && branch.as_deref() == thread.worktree.as_ref().map(|tree| tree.branch.as_str())
            && repo.is_ancestor(&p.head_sha, "HEAD").await.unwrap_or(false))
    }

    async fn ensure_pr_repair_inactive(&self, thread: &Thread) -> Result<()> {
        ensure!(
            !matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval | ThreadStatus::Archived),
            "Finish the running conversation before sending repair findings."
        );
        ensure!(self.inner.store.queue_list(Some(thread.id))?.is_empty(), "Remove queued messages before preparing this repair.");
        let owners = self.inner.store.threads_list(Some(thread.project_id), true)?;
        ensure!(
            !owners.iter().any(|owner| owner.id != thread.id
                && owner.subagent.is_none()
                && (Path::new(&owner.cwd).starts_with(&thread.cwd)
                    || owner.worktree.as_ref().is_some_and(|tree| tree.branch == thread.worktree.as_ref().unwrap().branch))),
            "Another conversation owns this folder or branch. Choose its own repair worktree."
        );
        for owner in owners.iter().filter(|owner| Path::new(&owner.cwd).starts_with(&thread.cwd)) {
            ensure!(
                !matches!(owner.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval),
                "Finish foreground agents using this worktree before preparing repair."
            );
            let active_foreground = self.inner.store.runtime_tasks_for_thread(owner.id)?.iter().any(|task| {
                task.status.is_active() && !(task.backgrounded && matches!(task.kind, RuntimeTaskKind::Process | RuntimeTaskKind::Monitor))
            });
            ensure!(!active_foreground, "Finish foreground tasks using this worktree before preparing repair.");
        }
        if let Some(live) = self.inner.sessions.lock().await.get(&thread.id).cloned() {
            ensure!(
                live.turn.lock().await.is_none() && live.app_tool_requests.lock().await.is_empty(),
                "Wait for the foreground session and tools to finish before preparing repair."
            );
            ensure!(
                !live.tasks.lock().await.values().any(|task| task.status.is_active()
                    && !(task.backgrounded && matches!(task.kind, RuntimeTaskKind::Process | RuntimeTaskKind::Monitor))),
                "Finish foreground tasks before preparing repair."
            );
        }
        Ok(())
    }
}

/// Detect processes beyond Koko’s own terminals/tasks as well. Failure to
/// inspect the OS is an error; it must not imply a worktree is unused.
async fn processes_use_path(path: &Path) -> Result<bool> {
    let path = std::fs::canonicalize(path)?;
    #[cfg(target_os = "macos")]
    {
        let output = tokio::process::Command::new("/usr/sbin/lsof").no_window().args(["-d", "cwd", "-Fn"]).output().await?;
        ensure!(output.status.success(), "Unable to check processes using this worktree. Try again after closing its terminals.");
        Ok(String::from_utf8_lossy(&output.stdout)
            .lines()
            .filter_map(|line| line.strip_prefix("n"))
            .any(|cwd| std::fs::canonicalize(cwd).is_ok_and(|cwd| cwd.starts_with(&path))))
    }
    #[cfg(target_os = "linux")]
    {
        for entry in std::fs::read_dir("/proc")? {
            let entry = entry?;
            if entry.file_name().to_string_lossy().parse::<u32>().is_ok()
                && let Ok(cwd) = std::fs::read_link(entry.path().join("cwd"))
                && cwd.starts_with(&path)
            {
                return Ok(true);
            }
        }
        Ok(false)
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = path;
        Err(anyhow!("Worktree cleanup is unavailable until this platform supports process ownership checks."))
    }
}
