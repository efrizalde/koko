//! Clone a repository by its address into a new project (#461).
//!
//! `projects.clone.start` checks the address and folder, answers at once,
//! and clones in the background with the same helper group repositories use:
//! live progress, cancel that removes only the folder the clone made, failure
//! classes with a hint each, no total time limit while git makes progress, and
//! a clone intent so a shutdown mid-clone is cleaned up at the next start.
//! The project is added only once the clone finished. Jobs live in memory:
//! a restart forgets them (and the intent removes any partial folder).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{Result, anyhow};
use koko_protocol::SpaceId;
use koko_protocol::methods::{CloneProgress, ProjectClone, ProjectCloneStatus, ProjectsCloneStartParams};
use koko_protocol::rpc::{Problem, ProblemAction, ProblemKind};
use uuid::Uuid;

use super::Orchestrator;
use super::provision::{CloneFailure, CloneFailureKind, CloneOptions, clone_remote_with, physical, resolve_destination, strip_credentials};

/// Finished and failed clones kept for the list; the oldest settled ones go first.
const KEPT_CLONES: usize = 20;

pub(super) struct CloneJob {
    view: ProjectClone,
    /// The address as given, credentials included, for git only.
    url: String,
    space_id: Option<SpaceId>,
    name_given: bool,
    /// The clone itself finished and only adding the project failed, so the folder is kept and
    /// a retry tries the add again instead of cloning into a folder that now exists.
    cloned: bool,
    cancel: Option<tokio::sync::watch::Sender<bool>>,
}

#[derive(Default)]
pub(super) struct ProjectClones {
    jobs: HashMap<String, CloneJob>,
}

/// An address git may be handed: never a transport helper (`ext::…` runs a command), never an option.
fn plain_remote(url: &str) -> bool {
    !url.is_empty() && !url.contains("::") && !url.starts_with('-') && !url.chars().any(char::is_whitespace)
}

/// Pages that sit under a repository on an owner/repository host, never a repository
/// name themselves once two segments precede them.
const REPOSITORY_PAGES: &[&str] = &[
    "actions",
    "activity",
    "archive",
    "blame",
    "blob",
    "branches",
    "commit",
    "commits",
    "compare",
    "discussions",
    "downloads",
    "environments",
    "forks",
    "graphs",
    "issues",
    "labels",
    "milestones",
    "network",
    "packages",
    "projects",
    "pull",
    "pull-requests",
    "pulls",
    "pulse",
    "raw",
    "releases",
    "security",
    "settings",
    "src",
    "stargazers",
    "tags",
    "tree",
    "watchers",
    "wiki",
];

/// A pasted web page address for a repository, trimmed back to the repository itself:
/// heading links carry a fragment, tab links a query, and pages like stargazers or a
/// file view sit under the repository, so git handed the page address clones nothing
/// and the folder would be named after the page. Only http(s) addresses change. A
/// query on a `.git` address stays, since it can carry a token. Hosts with nested
/// groups keep every segment that could be a group: only the `/-/` page marker and
/// the `src/branch|tag|commit` file view are unambiguous there.
fn repository_address(url: &str) -> String {
    let Some((scheme, rest)) = url.split_once("://").filter(|(scheme, _)| matches!(*scheme, "http" | "https")) else {
        return url.to_string();
    };
    let (authority, path) = rest.split_once('/').map_or((rest, ""), |(authority, path)| (authority, path));
    let host = authority.rsplit_once('@').map_or(authority, |(_, host)| host).split(':').next().unwrap_or_default().to_ascii_lowercase();
    let path = path.split('#').next().unwrap_or_default();
    let (path, query) = match path.split_once('?') {
        Some((path, query)) if path.trim_end_matches('/').ends_with(".git") => (path, Some(query)),
        Some((path, _)) => (path, None),
        None => (path, None),
    };
    let segments: Vec<&str> = path.split('/').filter(|segment| !segment.is_empty()).collect();
    let owner_repository_host = matches!(host.as_str(), "github.com" | "www.github.com" | "bitbucket.org" | "codeberg.org");
    let keep = if let Some(marker) = segments.iter().position(|segment| *segment == "-").filter(|marker| *marker >= 2) {
        marker
    } else if segments.len() > 2 && owner_repository_host && REPOSITORY_PAGES.contains(&segments[2]) {
        2
    } else if segments.len() > 3 && segments[2] == "src" && matches!(segments[3], "branch" | "tag" | "commit") {
        2
    } else {
        segments.len()
    };
    let mut address = format!("{scheme}://{authority}");
    if keep > 0 {
        address.push('/');
        address.push_str(&segments[..keep].join("/"));
    }
    if let Some(query) = query {
        address.push('?');
        address.push_str(query);
    }
    address
}

/// The repository's own name in its address: `org/api.git` and `git@host:org/api` both give `api`.
pub(super) fn repo_name(url: &str) -> Option<String> {
    let last = url.trim_end_matches('/').rsplit(['/', ':', '\\']).next()?;
    let name = last.strip_suffix(".git").unwrap_or(last).trim();
    (!name.is_empty()).then(|| name.to_string())
}

/// The first free folder: `wanted`, else `wanted-2`, `wanted-3`… beside it.
fn free_folder(wanted: &Path) -> Option<PathBuf> {
    let stem = wanted.file_name()?.to_string_lossy().into_owned();
    (1..100)
        .map(|n| if n == 1 { wanted.to_path_buf() } else { wanted.with_file_name(format!("{stem}-{n}")) })
        .find(|candidate| std::fs::symlink_metadata(candidate).is_err())
}

/// One folder, one key, however it is spelled: links in the parent resolved, no trailing slash,
/// and no case difference on the filesystems that ignore case. Two listed clones never share it.
fn folder_key(path: &Path) -> String {
    let physical = physical(path).to_string_lossy().into_owned();
    if cfg!(any(windows, target_os = "macos")) { physical.to_lowercase() } else { physical }
}

/// Claim `destination` for one clone by creating it empty. Creating a folder is atomic, so of two
/// clones aimed at one folder, however spelled, exactly one gets it and the other is refused
/// before git runs. The clone helper treats the claimed folder as its own (see `claimed`).
fn claim_folder(destination: &Path) -> Result<()> {
    match std::fs::create_dir(destination) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            Err(anyhow!("{} already exists. Choose a new folder for the clone.", destination.display()))
        }
        Err(error) => Err(anyhow!("Koko couldn't create {}: {error}", destination.display())),
    }
}

/// The clone worked and adding it as a project did not. The folder is kept either way.
fn add_failure(error: anyhow::Error) -> CloneFailure {
    CloneFailure { kind: CloneFailureKind::Other, detail: format!("The clone finished, but adding it as a project failed: {error:#}") }
}

/// What a failed clone means for the person, by its class.
fn clone_problem(clone_id: &str, url: &str, failure: CloneFailure) -> Problem {
    let host = crate::network::git_transfer::normalize_remote(url)
        .and_then(|remote| remote.split('/').next().map(str::to_string))
        .unwrap_or_else(|| "its host".into());
    let (kind, hint) = match failure.kind {
        CloneFailureKind::Network => {
            (ProblemKind::Offline, format!("This machine couldn't reach {host}. Check its connection, then try again."))
        }
        CloneFailureKind::Authentication => {
            (ProblemKind::SignedOut, format!("Sign in to {host} with git on this machine, then try again."))
        }
        CloneFailureKind::NotFound => {
            (ProblemKind::NotFound, format!("{host} says that repository isn't there. Check its address, or your access to it."))
        }
        CloneFailureKind::Disk => {
            (ProblemKind::Internal, "This machine ran out of disk space for the clone. Free some space, then try again.".into())
        }
        CloneFailureKind::Cancelled => (ProblemKind::Conflict, "Clone cancelled. Nothing was added.".into()),
        CloneFailureKind::Other => {
            (ProblemKind::Internal, "Koko couldn't clone it. Try again, or clone it yourself and add the folder.".into())
        }
    };
    Problem {
        kind,
        subject: Some("project_clone".into()),
        title: Some("Couldn't clone the repository".into()),
        hint: Some(hint),
        action: Some(ProblemAction {
            id: "retry".into(),
            label: "Try again".into(),
            params: Some(serde_json::json!({ "clone_id": clone_id })),
        }),
        secondary: None,
        detail: Some(failure.detail).filter(|detail| !detail.is_empty()),
        retryable: true,
    }
}

impl Orchestrator {
    fn project_clones(&self) -> std::sync::MutexGuard<'_, ProjectClones> {
        self.inner.project_clones.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn clone_start(&self, params: ProjectsCloneStartParams) -> Result<ProjectClone> {
        let url = repository_address(params.url.trim());
        if !plain_remote(&url) {
            return Err(anyhow!("Enter a repository address, like https://github.com/org/repo or git@github.com:org/repo."));
        }
        // Checked before git runs: a clone that finishes into a space that is not there could
        // only fail at the add step, with its folder kept and nothing a retry could fix.
        if let Some(space_id) = params.space_id
            && self.inner.store.space_get(space_id)?.is_none()
        {
            return Err(anyhow!("That space no longer exists. Choose another space."));
        }
        let destination = match params.path.as_deref().map(str::trim).filter(|path| !path.is_empty()) {
            Some(path) => {
                let dir = resolve_destination(path, &self.inner.paths.root).map_err(|message| anyhow!(message))?;
                if std::fs::symlink_metadata(&dir).is_ok() {
                    return Err(anyhow!("{} already exists. Choose a new folder for the clone.", dir.display()));
                }
                dir
            }
            None => {
                let name = repo_name(&url).ok_or_else(|| anyhow!("Koko couldn't tell the repository's name from that address."))?;
                let parent = self.default_projects_parent()?;
                let wanted =
                    resolve_destination(&parent.join(super::provision::folder_name(&name)).to_string_lossy(), &self.inner.paths.root)
                        .map_err(|message| anyhow!(message))?;
                free_folder(&wanted).ok_or_else(|| anyhow!("Every folder name for it is taken in {}.", parent.display()))?
            }
        };
        // A free-chat folder can never become a project, so refuse it here instead of after
        // the clone. The physical spelling is checked, so a linked parent cannot hide it.
        if !matches!(self.classify_free_chat_path(&physical(&destination)), Ok(None)) {
            return Err(anyhow!("Free-chat folders can't be added as a project. Choose another folder."));
        }
        let parent = destination.parent().ok_or_else(|| anyhow!("That folder has no parent."))?;
        std::fs::create_dir_all(parent).map_err(|error| anyhow!("Koko couldn't create {}: {error}", parent.display()))?;
        let key = folder_key(&destination);
        {
            let clones = self.project_clones();
            if clones.jobs.values().any(|job| folder_key(Path::new(&job.view.path)) == key && job.view.status != ProjectCloneStatus::Done) {
                return Err(anyhow!("A clone into {} is already listed. Try it again or dismiss it there.", destination.display()));
            }
        }
        claim_folder(&destination)?;
        // The claimed folder exists now, so this classification is exact. A refusal hands the
        // claim back: the folder was empty and made by this start alone.
        if !matches!(self.classify_free_chat_path(&destination), Ok(None)) {
            let _ = std::fs::remove_dir(&destination);
            return Err(anyhow!("Free-chat folders can't be added as a project. Choose another folder."));
        }
        let name_given = params.name.as_deref().is_some_and(|name| !name.trim().is_empty());
        let name = params
            .name
            .map(|name| name.trim().to_string())
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| destination.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default());
        let id = Uuid::now_v7().to_string();
        let view = ProjectClone {
            id: id.clone(),
            url: strip_credentials(&url),
            path: destination.to_string_lossy().into_owned(),
            name,
            shallow: params.shallow,
            status: ProjectCloneStatus::Cloning,
            progress: None,
            problem: None,
            project_id: None,
            started_at: chrono::Utc::now(),
        };
        {
            let mut clones = self.project_clones();
            // Rechecked under the lock: a clone listed while this start claimed its folder
            // (a failed one whose folder was removed, spelled another way) still wins.
            if clones.jobs.values().any(|job| folder_key(Path::new(&job.view.path)) == key && job.view.status != ProjectCloneStatus::Done) {
                drop(clones);
                let _ = std::fs::remove_dir(&destination);
                return Err(anyhow!("A clone into {} is already listed. Try it again or dismiss it there.", view.path));
            }
            clones.jobs.insert(
                id.clone(),
                CloneJob { view: view.clone(), url, space_id: params.space_id, name_given, cloned: false, cancel: None },
            );
            prune(&mut clones);
        }
        self.run_clone(id);
        Ok(view)
    }

    pub fn clone_list(&self) -> Vec<ProjectClone> {
        let mut clones: Vec<_> = self.project_clones().jobs.values().map(|job| job.view.clone()).collect();
        clones.sort_by_key(|clone| std::cmp::Reverse(clone.started_at));
        clones
    }

    pub fn clone_cancel(&self, clone_id: &str) -> Result<()> {
        let clones = self.project_clones();
        let job = clones.jobs.get(clone_id).ok_or_else(|| anyhow!("That clone is no longer listed."))?;
        match &job.cancel {
            Some(cancel) if job.view.status == ProjectCloneStatus::Cloning => {
                // A clone that finished meanwhile has no receiver left; nothing remains to stop.
                let _ = cancel.send(true);
                Ok(())
            }
            _ => Err(anyhow!("That clone is not running.")),
        }
    }

    pub fn clone_retry(&self, clone_id: &str, shallow: bool) -> Result<ProjectClone> {
        // A clone that finished but could not be added keeps its folder: retrying tries the
        // add again, never a second clone into the folder that is already there. Any other
        // failed clone claims its folder again, atomically, before git runs.
        let (view, add_only, problem) = {
            let mut clones = self.project_clones();
            let job = clones.jobs.get_mut(clone_id).ok_or_else(|| anyhow!("That clone is no longer listed."))?;
            if job.view.status != ProjectCloneStatus::Failed {
                return Err(anyhow!("Only a failed or cancelled clone can be tried again."));
            }
            let add_only = job.cloned && std::fs::symlink_metadata(&job.view.path).is_ok();
            if !add_only {
                // The kept folder is gone (moved away since), so this is a fresh clone.
                job.cloned = false;
                job.view.shallow = shallow;
            }
            job.view.status = ProjectCloneStatus::Cloning;
            let problem = job.view.problem.take();
            job.view.progress = None;
            (job.view.clone(), add_only, problem)
        };
        if add_only {
            let added = self.add_cloned_project(clone_id, Path::new(&view.path));
            let mut clones = self.project_clones();
            let Some(job) = clones.jobs.get_mut(clone_id) else { return Ok(view) };
            job.view.progress = None;
            match added {
                Ok(project_id) => {
                    job.view.status = ProjectCloneStatus::Done;
                    job.view.project_id = Some(project_id);
                }
                Err(error) => {
                    job.view.status = ProjectCloneStatus::Failed;
                    job.view.problem = Some(clone_problem(clone_id, &job.view.url, add_failure(error)));
                }
            }
            return Ok(job.view.clone());
        }
        let destination = PathBuf::from(&view.path);
        let claimed = destination
            .parent()
            .map(|parent| std::fs::create_dir_all(parent).map_err(|error| anyhow!("Koko couldn't create {}: {error}", parent.display())))
            .transpose()
            .and_then(|_| {
                claim_folder(&destination).map_err(|error| {
                    if std::fs::symlink_metadata(&destination).is_ok() {
                        anyhow!("{} exists now. Move it away, or start a new clone into another folder.", view.path)
                    } else {
                        error
                    }
                })
            });
        if let Err(error) = claimed {
            // Nothing started: the clone goes back to failed, with the problem it had.
            let mut clones = self.project_clones();
            if let Some(job) = clones.jobs.get_mut(clone_id) {
                job.view.status = ProjectCloneStatus::Failed;
                job.view.problem = problem;
            }
            return Err(error);
        }
        self.run_clone(clone_id.to_string());
        Ok(view)
    }

    pub fn clone_dismiss(&self, clone_id: &str) -> Result<()> {
        let mut clones = self.project_clones();
        match clones.jobs.get(clone_id).map(|job| job.view.status) {
            None => Ok(()),
            Some(ProjectCloneStatus::Cloning) => Err(anyhow!("That clone is still running. Cancel it first.")),
            Some(_) => {
                clones.jobs.remove(clone_id);
                Ok(())
            }
        }
    }

    fn default_projects_parent(&self) -> Result<PathBuf> {
        let projects = self.inner.store.projects_list()?;
        super::provision::projects_parent(&projects, &self.inner.paths.root)
            .ok_or_else(|| anyhow!("This machine has no home folder to clone into. Enter a full folder path."))
    }

    fn run_clone(&self, id: String) {
        let (cancel_tx, cancel_rx) = tokio::sync::watch::channel(false);
        let (url, dir, shallow) = {
            let mut clones = self.project_clones();
            let Some(job) = clones.jobs.get_mut(&id) else { return };
            job.cancel = Some(cancel_tx);
            (job.url.clone(), PathBuf::from(&job.view.path), job.view.shallow)
        };
        let this = self.clone();
        tokio::spawn(async move {
            let progress_owner = this.clone();
            let progress_id = id.clone();
            let progress: koko_git::CheckoutProgressCallback = Arc::new(move |report| {
                if let Some(job) = progress_owner.project_clones().jobs.get_mut(&progress_id) {
                    job.view.progress = Some(CloneProgress {
                        phase: report.phase.to_string(),
                        percent: report.percent,
                        bytes_done: report.bytes_done,
                        bytes_per_sec: report.bytes_per_sec,
                    });
                }
            });
            let options = CloneOptions {
                shallow,
                progress: Some(progress),
                cancel: Some(cancel_rx),
                stall_timeout: None,
                data_dir: Some(this.inner.paths.root.clone()),
                // Start and retry claim the folder before spawning, so it is this clone's to remove.
                claimed: true,
            };
            let result = clone_remote_with(&dir, &url, options).await;
            let (added, cloned) = match result {
                Ok(()) => (this.add_cloned_project(&id, &dir).map_err(add_failure), true),
                Err(failure) => (Err(failure), false),
            };
            let mut clones = this.project_clones();
            let Some(job) = clones.jobs.get_mut(&id) else { return };
            job.cancel = None;
            job.cloned = cloned;
            job.view.progress = None;
            match added {
                Ok(project_id) => {
                    job.view.status = ProjectCloneStatus::Done;
                    job.view.project_id = Some(project_id);
                }
                Err(failure) => {
                    job.view.status = ProjectCloneStatus::Failed;
                    job.view.problem = Some(clone_problem(&id, &job.view.url, failure));
                }
            }
        });
    }

    fn add_cloned_project(&self, id: &str, dir: &Path) -> Result<koko_protocol::ProjectId> {
        let (name, space_id) = {
            let clones = self.project_clones();
            let job = clones.jobs.get(id).ok_or_else(|| anyhow!("the clone was dismissed"))?;
            (job.name_given.then(|| job.view.name.clone()), job.space_id)
        };
        Ok(self.add_project(dir.to_string_lossy().into_owned(), name, space_id)?.id)
    }
}

/// Keep at most [`KEPT_CLONES`]: running clones always stay; the oldest settled ones go.
fn prune(clones: &mut ProjectClones) {
    let mut settled: Vec<_> = clones
        .jobs
        .values()
        .filter(|job| job.view.status != ProjectCloneStatus::Cloning)
        .map(|job| (job.view.started_at, job.view.id.clone()))
        .collect();
    if clones.jobs.len() <= KEPT_CLONES {
        return;
    }
    settled.sort();
    for (_, id) in settled.into_iter().take(clones.jobs.len() - KEPT_CLONES) {
        clones.jobs.remove(&id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_come_from_the_address_and_helpers_never_run() {
        assert_eq!(repo_name("https://github.com/org/api.git").as_deref(), Some("api"));
        assert_eq!(repo_name("git@github.com:org/web").as_deref(), Some("web"));
        assert_eq!(repo_name("ssh://host/org/tool/").as_deref(), Some("tool"));
        assert_eq!(repo_name("file:///srv/repo.git").as_deref(), Some("repo"));
        assert_eq!(repo_name("https://host/"), Some("host".into()));
        assert!(!plain_remote("ext::sh -c touch% /tmp/x"));
        assert!(!plain_remote("--upload-pack=touch /tmp/x"));
        assert!(!plain_remote("https://host/a b"));
        assert!(plain_remote("git@github.com:org/web.git"));
    }

    #[test]
    fn a_pasted_page_address_clones_the_repository_itself() {
        for page in [
            "https://github.com/org/api/stargazers",
            "https://github.com/org/api/watchers",
            "https://github.com/org/api/issues/12",
            "https://github.com/org/api/tree/main/src",
            "https://github.com/org/api/blob/main/README.md#install",
            "https://github.com/org/api/pull/3",
            "https://github.com/org/api#install",
            "https://github.com/org/api?tab=readme-ov-file",
            "https://bitbucket.org/org/api/src/main/README.md",
            "https://bitbucket.org/org/api/pull-requests/3",
            "https://codeberg.org/org/api/src/branch/main/README.md",
            "https://forge.example.org/org/api/src/branch/main/README.md#install",
            "https://gitlab.example.org/group/sub/api/-/issues/12",
        ] {
            let address = repository_address(page);
            assert!(address.ends_with("/api"), "{page} gave {address}");
            assert_eq!(repo_name(&address).as_deref(), Some("api"), "{page}");
        }
        assert_eq!(repository_address("https://gitlab.example.org/group/sub/api/-/issues/12"), "https://gitlab.example.org/group/sub/api");
        // Credentials stay for git, and a token query on a .git address stays too.
        assert_eq!(repository_address("https://user:secret@github.com/org/api/stargazers"), "https://user:secret@github.com/org/api");
        assert_eq!(repository_address("https://host.example.org/org/api.git?token=abc"), "https://host.example.org/org/api.git?token=abc");
        // A repository can be named like a page, and nested groups keep their segments.
        for address in [
            "https://github.com/org/issues",
            "https://gitlab.example.org/group/sub/issues",
            "https://host.example.org/group/sub/api",
            "git@github.com:org/api.git",
            "ssh://git@host.example.org/org/api.git",
            "file:///srv/api.git",
        ] {
            assert_eq!(repository_address(address), address);
        }
    }
}
