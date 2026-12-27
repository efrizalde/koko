//! Worktrees in Storage (#1071): every Koko-managed thread worktree with its
//! project, the conversations that used it, a status, and the last size
//! estimate, plus a free-up that removes only the safe ones.
//!
//! "Safe" is the single-worktree dialog's own eligibility (unused, clean, its
//! branch landed) with one widening: git-ignored files are allowed when they are
//! all build output, which free-up cleans with the existing guarded cleaner
//! first. That covers every worktree removal would take: the main one, a group
//! container's member worktrees, and the worktrees of additional folders. Any
//! other ignored file in any of them keeps the row. A conversation made in the
//! last day keeps its worktree unless it is archived. Free-up checks each
//! worktree again just before removing it, never forces, and keeps the branch,
//! the recovery refs and the conversation, through `worktree_remove`.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use anyhow::Result;
use chrono::{Duration, Utc};
use koko_protocol::methods::{
    StorageWorktree, StorageWorktreesFreeParams, StorageWorktreesFreeResult, StorageWorktreesResult, WorktreeFreed, WorktreeHealth,
    WorktreeKept, WorktreeRemoveParams, WorktreeThreadRef,
};
use koko_protocol::{ProjectId, Thread, ThreadStatus};

use crate::state::AppState;

/// A conversation this new keeps its worktree from bulk free-up, unless archived.
const NEW_FOR: Duration = Duration::hours(24);
/// Worktrees checked at once while listing: each check runs a few git commands.
const CHECKS_AT_ONCE: usize = 4;

/// One managed worktree and the conversations that point at it.
struct Candidate {
    path: String,
    project_id: ProjectId,
    project_name: String,
    branch: String,
    threads: Vec<Thread>,
}

/// Group threads by worktree folder. Subagents and delegations use their own controls and are left out.
fn candidates(state: &AppState, project_id: Option<ProjectId>, allowed: Option<&[String]>) -> Result<Vec<Candidate>> {
    let projects: BTreeMap<ProjectId, String> =
        state.store.projects_list()?.into_iter().map(|project| (project.id, project.name)).collect();
    let mut by_path: BTreeMap<String, Candidate> = BTreeMap::new();
    for thread in state.store.threads_list(project_id, true)? {
        if thread.subagent.is_some()
            || thread.delegation.is_some()
            || allowed.is_some_and(|ids| !ids.contains(&thread.project_id.to_string()))
        {
            continue;
        }
        let Some(worktree) = thread.worktree.clone() else { continue };
        let Some(project_name) = projects.get(&thread.project_id) else { continue };
        let entry = by_path.entry(worktree.path.clone()).or_insert_with(|| Candidate {
            path: worktree.path.clone(),
            project_id: thread.project_id,
            project_name: project_name.clone(),
            branch: worktree.branch.clone(),
            threads: Vec::new(),
        });
        entry.threads.push(thread);
    }
    let mut out: Vec<Candidate> = by_path.into_values().collect();
    out.sort_by(|a, b| a.project_name.to_lowercase().cmp(&b.project_name.to_lowercase()).then_with(|| a.path.cmp(&b.path)));
    Ok(out)
}

/// The conversation whose controls own the worktree: the newest one that isn't archived, else the newest.
fn owner(candidate: &Candidate) -> Option<&Thread> {
    candidate.threads.iter().max_by_key(|thread| (thread.status != ThreadStatus::Archived, thread.updated_at))
}

/// One worktree removal would take, with the folders below it that belong to
/// another component (a group container's nested members).
struct Component {
    path: PathBuf,
    excluded: Vec<String>,
}

/// Every worktree of `thread` that removal would take: a group container's
/// member worktrees (or the main worktree), plus each additional folder's.
fn components(thread: &Thread, main: &str) -> Vec<Component> {
    let members: Vec<&koko_protocol::ThreadMember> =
        thread.members.iter().filter(|member| member.included && member.worktree.is_some()).collect();
    let mut out: Vec<Component> = if members.is_empty() {
        vec![Component { path: PathBuf::from(main), excluded: Vec::new() }]
    } else {
        members
            .iter()
            .map(|member| Component {
                path: PathBuf::from(&member.worktree.as_ref().unwrap().path),
                excluded: if member.path == "." {
                    members.iter().filter(|other| other.path != ".").map(|other| other.path.clone()).collect()
                } else {
                    Vec::new()
                },
            })
            .collect()
    };
    for root in &thread.roots {
        if let Some(tree) = &root.worktree {
            out.push(Component { path: PathBuf::from(&tree.path), excluded: Vec::new() });
        }
    }
    // A component already gone holds no ignored files and needs no cleaning.
    out.retain(|part| part.path.exists());
    out
}

/// Sort the dialog's blockers: what is busy now, and what Koko can't check at all.
fn sort_blockers(blockers: &[String]) -> (Vec<String>, Vec<String>) {
    let busy_words = ["running", "queued", "Another conversation", "process", "terminal", "session", "agents"];
    let mut busy = Vec::new();
    let mut blocked = Vec::new();
    for blocker in blockers {
        // The dialog's ignored-file refusal, plain for the main worktree and
        // named per member or additional folder ("api: move or delete...").
        // Storage widens it below, so it never sorts as busy or blocked here.
        if blocker.to_lowercase().contains("move or delete ignored files") {
            continue;
        }
        if busy_words.iter().any(|word| blocker.contains(word)) {
            busy.push(blocker.clone());
        } else {
            blocked.push(blocker.clone());
        }
    }
    (busy, blocked)
}

/// Check one worktree now. The ignored-file check needs the project's build output names.
async fn check(state: &AppState, candidate: &Candidate) -> (WorktreeHealth, Vec<String>, u32) {
    let Some(thread) = owner(candidate) else {
        return (WorktreeHealth::Blocked, vec!["No conversation uses it.".into()], 0);
    };
    let inspection = match state.orchestrator.worktree_inspect(thread.id).await {
        Ok(inspection) => inspection,
        Err(error) => return (WorktreeHealth::Blocked, vec![format!("{error:#}")], 0),
    };
    if !inspection.exists {
        return (WorktreeHealth::Missing, vec!["The folder is already gone.".into()], 0);
    }
    let (busy, blocked) = sort_blockers(&inspection.blockers);
    if !busy.is_empty() {
        return (WorktreeHealth::InUse, busy, inspection.ignored_files);
    }
    if !blocked.is_empty() {
        return (WorktreeHealth::Blocked, blocked, inspection.ignored_files);
    }
    if !inspection.clean {
        return (WorktreeHealth::Dirty, vec!["It has uncommitted changes.".into()], inspection.ignored_files);
    }
    if !inspection.merged {
        return (
            WorktreeHealth::Unmerged,
            vec![format!("{} has commits that haven't landed yet.", inspection.branch)],
            inspection.ignored_files,
        );
    }
    if inspection.ignored_files > 0 {
        let names = state.settings.get().cleanup_for(&candidate.project_id.to_string()).folders();
        let parts = components(thread, &candidate.path);
        let outside = tokio::task::spawn_blocking(move || {
            parts.iter().any(|part| crate::settle::build_output::ignored_outside_build_output_excluding(&part.path, &names, &part.excluded))
        })
        .await
        .unwrap_or(true);
        if outside {
            return (
                WorktreeHealth::IgnoredFiles,
                vec!["It has ignored files besides build output, like a local settings file.".into()],
                inspection.ignored_files,
            );
        }
    }
    let archived = candidate.threads.iter().any(|thread| thread.status == ThreadStatus::Archived);
    let created = candidate.threads.iter().map(|thread| thread.created_at).min().unwrap_or_else(Utc::now);
    if !archived && Utc::now() - created < NEW_FOR {
        return (WorktreeHealth::New, vec!["Its conversation started in the last day.".into()], inspection.ignored_files);
    }
    (WorktreeHealth::Safe, Vec::new(), inspection.ignored_files)
}

fn row(candidate: &Candidate, health: WorktreeHealth, reasons: Vec<String>) -> StorageWorktree {
    let usage = crate::settle::cached_usage(Path::new(&candidate.path));
    StorageWorktree {
        path: candidate.path.clone(),
        project_id: candidate.project_id,
        project_name: candidate.project_name.clone(),
        branch: candidate.branch.clone(),
        health,
        reasons,
        threads: candidate
            .threads
            .iter()
            .map(|thread| WorktreeThreadRef {
                thread_id: thread.id,
                title: thread.title.clone(),
                archived: thread.status == ThreadStatus::Archived,
            })
            .collect(),
        estimated_bytes: usage.as_ref().map(|usage| usage.total_bytes),
        build_output_bytes: usage.as_ref().map(|usage| usage.build_output_bytes),
        created_at: candidate.threads.iter().map(|thread| thread.created_at).min().unwrap_or_else(Utc::now),
    }
}

/// `storage.worktrees`.
pub async fn list(state: &AppState, project_id: Option<ProjectId>, allowed: Option<&[String]>) -> Result<StorageWorktreesResult> {
    let found = candidates(state, project_id, allowed)?;
    let mut worktrees = Vec::with_capacity(found.len());
    for chunk in found.chunks(CHECKS_AT_ONCE) {
        let checked = futures::future::join_all(chunk.iter().map(|candidate| check(state, candidate))).await;
        for (candidate, (health, reasons, _)) in chunk.iter().zip(checked) {
            worktrees.push(row(candidate, health, reasons));
        }
    }
    Ok(StorageWorktreesResult { worktrees })
}

/// `storage.worktrees.free`.
pub async fn free(state: &AppState, params: StorageWorktreesFreeParams, allowed: Option<&[String]>) -> Result<StorageWorktreesFreeResult> {
    let found = candidates(state, params.project_id, allowed)?;
    let mut result = StorageWorktreesFreeResult { removed: Vec::new(), kept: Vec::new() };
    for path in params.paths {
        let keep = |health, reason: String| WorktreeKept { path: path.clone(), health, reason };
        let Some(candidate) = found.iter().find(|candidate| candidate.path == path) else {
            result.kept.push(keep(WorktreeHealth::Blocked, "It isn't one of the worktrees listed for this view.".into()));
            continue;
        };
        let (health, reasons, ignored) = check(state, candidate).await;
        if health != WorktreeHealth::Safe {
            result.kept.push(keep(health, reasons.join(" ")));
            continue;
        }
        let estimated_bytes = crate::settle::cached_usage(Path::new(&path)).map(|usage| usage.total_bytes);
        let Some(thread) = owner(candidate) else { continue };
        // Clean build output in every component, not just the listed path: a
        // group member's or an additional folder's ignored build output would
        // otherwise block removal, and anything else ignored already kept the
        // row above. Cleaning may keep a folder a process holds; the dialog's
        // own check refuses removal then.
        if ignored > 0 {
            let names = state.settings.get().cleanup_for(&candidate.project_id.to_string()).folders();
            let parts = components(thread, &candidate.path);
            let cleaned = tokio::task::spawn_blocking(move || {
                parts
                    .iter()
                    .map(|part| crate::settle::build_output::clean_excluding(&part.path, &names, &part.excluded))
                    .collect::<Vec<_>>()
            })
            .await;
            match cleaned {
                Ok(cleaned) => {
                    let skipped: usize = cleaned.iter().map(|cleaned| cleaned.skipped.len()).sum();
                    if skipped > 0 {
                        tracing::debug!(%path, skipped, "some build output was kept before free-up");
                    }
                }
                Err(error) => tracing::debug!(%path, %error, "build output was not cleaned before free-up"),
            }
        }
        let removed =
            state.orchestrator.worktree_remove(WorktreeRemoveParams { thread_id: thread.id, force: false, delete_branch: false }).await;
        match removed {
            Ok(_) => result.removed.push(WorktreeFreed { path, estimated_bytes }),
            Err(error) => result.kept.push(keep(WorktreeHealth::Blocked, format!("{error:#}"))),
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn busy_and_unknown_blockers_sort_apart() {
        let blockers = [
            "Stop the running turn before removing its worktree.".to_string(),
            "Move or delete ignored files (including build output) before removing this worktree.".to_string(),
            "api: move or delete ignored files (including build output) before removing this worktree.".to_string(),
            "docs: move or delete ignored files (including build output) before removing this worktree.".to_string(),
            "The checked-out branch changed outside Koko. Restore the conversation’s branch before cleanup.".to_string(),
            "Move or delete notes.md from this chat’s folder first: they are outside every repository, so Koko can’t keep them."
                .to_string(),
            "Close terminals using this worktree first.".to_string(),
        ];
        let (busy, blocked) = sort_blockers(&blockers);
        assert_eq!(busy.len(), 2);
        assert_eq!(blocked, vec![blockers[4].clone(), blockers[5].clone()]);
    }
}
