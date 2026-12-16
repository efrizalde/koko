//! The base branch a person picked for a project, remembered on this machine
//! (the store is per machine, so a pick never leaks to a machine whose
//! remotes differ), and the fresh start commit a new worktree forks from.
//! Only a composer create (`fresh_base`) reads or writes the memory: agents,
//! schedules and handoffs keep choosing their starting commit as they did.
use super::*;
use std::time::Duration;

/// How long creating a worktree may wait for the base branch fetch. A slow
/// or unreachable remote delays creation by at most this, then the worktree
/// starts from the last fetched tip; the fetch never fails creation.
pub(crate) const BASE_FETCH_BOUND: Duration = Duration::from_secs(5);

fn key(project_id: ProjectId, member: Option<&str>) -> String {
    match member {
        Some(member) => format!("worktree_base_branch:{project_id}:{member}"),
        None => format!("worktree_base_branch:{project_id}"),
    }
}

impl Orchestrator {
    /// The remembered base branch for a project (one member of a group),
    /// while it still exists in `dir`. A deleted branch is forgotten and
    /// answers `None`, so the chat falls back to the checked-out branch.
    pub(crate) async fn remembered_base(&self, project: &Project, member: Option<&str>, dir: &Path) -> Option<String> {
        let key = key(project.id, member);
        let branch = self.inner.store.meta_get(&key).ok().flatten().map(|b| b.trim().to_string()).filter(|b| !b.is_empty())?;
        let repo = Repo::new(dir);
        let exists = repo.rev_parse(&format!("refs/heads/{branch}")).await.is_ok()
            || repo.rev_parse(&format!("refs/remotes/{branch}")).await.is_ok();
        if !exists {
            let _ = self.inner.store.meta_set(&key, "");
            return None;
        }
        Some(branch)
    }

    /// Remember a base branch the person picked, for later chats in this
    /// project (this member of a group) on this machine.
    pub(crate) fn remember_base(&self, project: &Project, member: Option<&str>, branch: &str) {
        if let Err(error) = self.inner.store.meta_set(&key(project.id, member), branch) {
            tracing::warn!(%error, "could not remember the base branch");
        }
    }

    /// `git.branches` with the remembered base branch filled in, for a
    /// single project or one member of a group.
    pub(crate) async fn branches_with_remembered(
        &self,
        project: &Project,
        repo: Option<&str>,
        fetch: bool,
        include_remote: bool,
    ) -> Result<methods::GitBranchesResult> {
        let (member, dir) = if project.kind == ProjectKind::Group {
            let member = match repo {
                Some(repo) => project
                    .members
                    .iter()
                    .find(|m| m.path == repo)
                    .ok_or_else(|| anyhow!("{repo} isn't a repository of {}.", project.name))?,
                None => {
                    project.members.first().ok_or_else(|| anyhow!("{} has no repositories yet. Add one in its settings.", project.name))?
                }
            };
            (Some(member.path.clone()), group_git::member_dir(Path::new(&project.path), &member.path))
        } else {
            (None, PathBuf::from(&project.path))
        };
        let mut result = crate::github::branches(&dir, fetch, include_remote).await?;
        result.remembered = self.remembered_base(project, member.as_deref(), &dir).await;
        Ok(result)
    }
}

/// The start commit for a worktree forked from `base` (the checked-out
/// branch when none is picked) in `dir`: fetched first when the setting is
/// on, as `Repo::fresh_base_start` decides. `None` keeps today's start
/// (HEAD, detached or not) when no branch names it.
pub(crate) async fn fresh_start(dir: &Path, base: Option<&str>, fetch: bool) -> Option<String> {
    let repo = Repo::new(dir);
    let base = match base {
        Some(base) => base.to_string(),
        None => repo.current_branch().await?,
    };
    Some(repo.fresh_base_start(&base, fetch, BASE_FETCH_BOUND).await)
}
