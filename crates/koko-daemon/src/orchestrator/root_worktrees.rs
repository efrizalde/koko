//! Worktrees of a project's additional folders (#997, phase 4).
//!
//! A worktree chat never writes to a folder's shared checkout. Each read-write Git folder
//! gets the chat's own worktree of its checkout, on the chat's `koko/<thread>` branch, and
//! the agent works there. A subfolder of a checkout keeps its scope: the worktree is of the
//! whole checkout, and the chat works in the same subfolder inside it. A plain folder can't
//! be isolated, so a worktree chat reads it only ([`super::thread_roots::snapshot`]).
//!
//! Removing the chat's worktree removes these too. Their work is first kept in recovery refs
//! of each folder's repository, as the main worktree's is.

use std::path::{Path, PathBuf};

use anyhow::{Result, anyhow};
use koko_git::Repo;
use koko_protocol::{Project, RootAccess, Thread, ThreadId, ThreadRoot, WorktreeInfo};

use super::Orchestrator;
use super::worktrees::recovery_ref;

/// Where `thread_id`'s worktree of one folder lives: beside its main worktree, never inside it,
/// so the main worktree's own checks and cleanup never see it.
pub(super) fn root_worktree_dir(main_dir: &Path, root: &ThreadRoot) -> PathBuf {
    let name = main_dir.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
    main_dir.with_file_name(format!("{name}.folders")).join(root.root_id.to_string())
}

/// The checkout a folder belongs to: its Git top level, which is the folder itself unless
/// the folder is a subfolder of a checkout.
fn checkout_of(project: &Project, root: &ThreadRoot) -> PathBuf {
    project
        .roots
        .iter()
        .find(|live| live.id == root.root_id)
        .and_then(|live| live.git_top_level.clone())
        .map_or_else(|| PathBuf::from(&root.source_path), PathBuf::from)
}

/// Whether a folder of an isolated chat gets its own worktree.
pub(super) fn wants_worktree(root: &ThreadRoot) -> bool {
    root.is_git && root.access == RootAccess::ReadWrite && root.worktree.is_none()
}

impl Orchestrator {
    /// Give an isolated chat its own worktree of each read-write Git folder. Either every
    /// worktree is made or none is: a failure removes those already made and names the folder.
    pub(super) async fn create_root_worktrees(
        &self,
        project: &Project,
        thread_id: ThreadId,
        main_dir: &Path,
        roots: &mut [ThreadRoot],
    ) -> Result<()> {
        let branch = format!("koko/{thread_id}");
        let mut made: Vec<(PathBuf, PathBuf, Option<String>)> = Vec::new();
        for root in roots.iter_mut().filter(|root| wants_worktree(root)) {
            let checkout = checkout_of(project, root);
            let dir = root_worktree_dir(main_dir, root);
            let result = async {
                std::fs::create_dir_all(dir.parent().ok_or_else(|| anyhow!("no parent folder")).map_err(|error| (error, None))?)
                    .map_err(|error| (anyhow!(error), None))?;
                let repo = Repo::new(&checkout);
                let base = repo.current_branch().await;
                if !dir.exists()
                    && let Ok(tip) = repo.rev_parse(&format!("refs/heads/{branch}")).await
                {
                    // A cancelled earlier attempt at this chat may have left
                    // its branch behind; the name derives from the chat id.
                    repo.delete_created_branch(&branch, &tip, Some(&dir)).await;
                }
                let source = repo.rev_parse("HEAD").await.ok();
                repo.worktree_add(&dir, &branch, None).await.map_err(|error| (error, source.clone()))?;
                Ok::<_, (anyhow::Error, Option<String>)>((base, source))
            }
            .await;
            match result {
                Ok((base, source)) => {
                    let inside = Path::new(&root.source_path).strip_prefix(&checkout).unwrap_or(Path::new(""));
                    let effective = if inside.as_os_str().is_empty() { dir.clone() } else { dir.join(inside) };
                    root.effective_path = effective.to_string_lossy().into_owned();
                    root.worktree = Some(WorktreeInfo { path: dir.to_string_lossy().into_owned(), branch: branch.clone() });
                    root.base_branch = base;
                    made.push((checkout, dir, source));
                }
                Err((error, source)) => {
                    // Leave nothing behind, so a retry with the same chat starts clean.
                    for (checkout, dir, source) in made.into_iter().chain([(checkout, dir, source)]) {
                        discard_tree(&checkout, &dir, &branch, source.as_deref()).await;
                    }
                    return Err(anyhow!(
                        "Couldn’t make this chat’s worktree of {} ({}): {error}. Start the chat without that folder, or without a worktree.",
                        root.alias,
                        root.source_path
                    ));
                }
            }
        }
        Ok(())
    }

    /// Whether every folder worktree of `thread` is clean, whether each one's branch has
    /// landed in its checkout, and the ignored files in them. A folder whose worktree is
    /// gone counts as clean and landed, with no ignored files. Ignored files block removal
    /// exactly as the main worktree's do: `git worktree remove` without force deletes them
    /// silently, so a local `.env` in a folder worktree must keep it.
    pub(super) async fn root_worktrees_state(&self, thread: &Thread) -> Result<(bool, bool, u32, Vec<String>)> {
        let (mut clean, mut merged, mut ignored_files, mut blockers) = (true, true, 0, Vec::new());
        for root in &thread.roots {
            let Some(tree) = &root.worktree else { continue };
            if !Path::new(&tree.path).exists() {
                continue;
            }
            clean &= Repo::new(&tree.path).is_clean().await?;
            // Blocker only, like the main path: the source can be clean, and
            // force cannot bypass a blocker, so `clean` stays the source state.
            if let Some(operation) = crate::github::operation_in_progress(Path::new(&tree.path)).await {
                blockers.push(format!(
                    "{}: {} in this folder worktree before removing it.",
                    root.alias,
                    crate::github::paused_operation_action(&operation)
                ));
            }
            let landed = Repo::new(&root.source_path).branch_landing(&tree.branch, "HEAD").await;
            merged &= matches!(landed, Ok(Some(_)));
            let ignored =
                crate::github::run(Path::new(&tree.path), "git", &["ls-files", "--others", "--ignored", "--exclude-standard", "-z"])
                    .await?;
            let count = ignored.bytes().filter(|b| *b == 0).count() as u32;
            if count > 0 {
                blockers
                    .push(format!("{}: move or delete ignored files (including build output) before removing this worktree.", root.alias));
            }
            ignored_files += count;
        }
        Ok((clean, merged, ignored_files, blockers))
    }

    /// Keep each folder worktree's work in recovery refs of its repository,
    /// without removing anything. Removal saves these before its marker, so
    /// finishing a cut-short removal never deletes a folder whose recovery
    /// refs were not yet written.
    pub(super) async fn save_root_worktrees_recovery(&self, thread: &Thread) -> Result<()> {
        for root in &thread.roots {
            let Some(tree) = &root.worktree else { continue };
            let dir = Path::new(&tree.path);
            if !dir.exists() {
                continue;
            }
            let repo = Repo::new(dir);
            let head = repo.rev_parse("HEAD").await?;
            let commit = if repo.is_clean().await? { head.clone() } else { repo.snapshot("Koko folder worktree cleanup recovery").await? };
            let source = Repo::new(&root.source_path);
            let base = format!("{}/folders/{}", recovery_ref(thread.id), root.root_id);
            source.update_ref(&format!("{base}/head"), &head).await?;
            source.update_ref(&format!("{base}/source"), &commit).await?;
        }
        Ok(())
    }

    /// Remove `thread`'s folder worktrees, keeping each one's work in recovery refs of its
    /// repository first. Called after the main worktree's own checks passed.
    pub(super) async fn remove_root_worktrees(&self, thread: &Thread, force: bool, delete_branch: bool) -> Result<()> {
        self.save_root_worktrees_recovery(thread).await?;
        for root in &thread.roots {
            let Some(tree) = &root.worktree else { continue };
            let dir = Path::new(&tree.path);
            if !dir.exists() {
                continue;
            }
            let source = Repo::new(&root.source_path);
            source.worktree_remove(dir, force).await.map_err(|error| anyhow!("Couldn’t remove the worktree of {}: {error}", root.alias))?;
            if delete_branch {
                source.delete_branch_landed(&tree.branch, "HEAD").await?;
            }
        }
        Ok(())
    }
}

/// Best-effort removal of a worktree this module just made, and of its branch.
async fn discard_tree(checkout: &Path, dir: &Path, branch: &str, source: Option<&str>) {
    let repo = Repo::new(checkout);
    if dir.exists() {
        let _ = repo.worktree_remove(dir, true).await;
        let _ = std::fs::remove_dir_all(dir);
    }
    let _ = repo.worktree_forget_missing(dir).await;
    if let Some(source) = source {
        repo.delete_created_branch(branch, source, Some(dir)).await;
    }
}
