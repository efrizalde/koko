//! Additional folders of a project (#997): `projects.roots.preview` and `projects.roots.apply`.
//!
//! The main folder (`Project.path`) stays the project's identity and default working directory.
//! Additional folders are Git checkouts or plain folders anywhere on this machine, joined by
//! logical membership: nothing is moved, linked or checked out under a common parent.
//!
//! Every path is resolved on this machine before it is compared: links are followed, Windows'
//! verbatim prefix is dropped, and containment is compared by component (so `/a/api` never
//! contains `/a/api-v2`) and without case where the platform's volumes usually ignore it. On Unix
//! the device and inode settle "same folder" even when two spellings differ. A selected subfolder of
//! a checkout keeps its own scope; it is never widened to the checkout's top level.
//!
//! This module decides membership only. Nothing here grants an agent access yet: threads keep the
//! scope they started with, and launching agents with these folders is a later step of #997.

use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};

use koko_git::Repo;
use koko_protocol::methods::{
    PROJECT_ROOTS_MAX, ProjectsLocateMainParams, ProjectsRootsApplyParams, ProjectsRootsPreviewParams, ProjectsRootsPreviewResult,
    RootCandidate, RootIssue, RootProblem, RootProblemKind,
};
use koko_protocol::rpc::{RpcError, codes};
use koko_protocol::{MemberStatus, Project, ProjectKind, ProjectRoot, ProjectRootId, RootAccess};
use koko_store::{RootsApplyRefused, folder_name};
use serde_json::json;
use uuid::Uuid;

use super::Orchestrator;

/// Longest alias, in characters.
const ALIAS_MAX_CHARS: usize = 64;

/// A folder resolved on this machine.
#[derive(Debug, Clone)]
pub(crate) struct Resolved {
    /// As the user reads it (no `\\?\` prefix).
    pub(crate) display: PathBuf,
    /// Compared for containment: components, case-folded where volumes usually ignore case.
    key: Vec<String>,
    /// Device and inode on Unix, for "same folder" across spellings.
    identity: Option<(u64, u64)>,
}

impl Resolved {
    fn same(&self, other: &Resolved) -> bool {
        match (self.identity, other.identity) {
            (Some(a), Some(b)) => a == b,
            _ => self.key == other.key,
        }
    }

    /// `self` is strictly inside `other`.
    fn inside(&self, other: &Resolved) -> bool {
        self.key.len() > other.key.len() && self.key.starts_with(&other.key)
    }
}

fn problem(kind: RootProblemKind, message: impl Into<String>, conflict: Option<&Path>) -> RootProblem {
    RootProblem { kind, message: message.into(), conflict_path: conflict.map(|path| path.to_string_lossy().into_owned()) }
}

fn fold_case() -> bool {
    cfg!(any(windows, target_os = "macos"))
}

fn path_key(path: &Path) -> Vec<String> {
    path.components()
        .filter(|component| !matches!(component, Component::CurDir))
        .map(|component| {
            let text = component.as_os_str().to_string_lossy();
            // Separators differ in a Windows prefix (`C:` vs `c:`); fold only where case is ignored.
            if fold_case() { text.to_lowercase() } else { text.into_owned() }
        })
        .collect()
}

#[cfg(unix)]
fn identity_of(path: &Path) -> Option<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    std::fs::metadata(path).ok().map(|meta| (meta.dev(), meta.ino()))
}

#[cfg(not(unix))]
fn identity_of(_path: &Path) -> Option<(u64, u64)> {
    None
}

/// Resolve one folder the user picked. Never guesses: a relative path, a file or a missing folder
/// is a problem, not a nearby folder.
pub(crate) fn resolve(raw: &str) -> Result<Resolved, RootProblem> {
    let trimmed = raw.trim();
    let path = Path::new(trimmed);
    if trimmed.is_empty() || !path.is_absolute() {
        return Err(problem(RootProblemKind::NotAbsolute, format!("Use a full folder path on this computer, not “{trimmed}”."), None));
    }
    let canonical = std::fs::canonicalize(path)
        .map_err(|_| problem(RootProblemKind::NotFound, format!("{trimmed} doesn’t exist or can’t be opened."), None))?;
    if !canonical.is_dir() {
        return Err(problem(RootProblemKind::NotDirectory, format!("{trimmed} is a file. Choose a folder."), None));
    }
    let display = koko_git::simplify_path(&canonical);
    Ok(Resolved { key: path_key(&display), identity: identity_of(&canonical), display })
}

/// How `candidate` collides with the main folder or an earlier selection; `None` when it doesn't.
fn conflict(candidate: &Resolved, main: Option<&Resolved>, earlier: &[&Resolved]) -> Option<RootProblem> {
    if let Some(main) = main {
        if candidate.same(main) {
            return Some(problem(
                RootProblemKind::IsMain,
                "This is the project’s main folder, which is always included.",
                Some(&main.display),
            ));
        }
        if candidate.inside(main) {
            return Some(problem(
                RootProblemKind::InsideMain,
                "This folder is inside the main folder, which the project already covers.",
                Some(&main.display),
            ));
        }
        if main.inside(candidate) {
            return Some(problem(
                RootProblemKind::ContainsMain,
                "This folder contains the main folder. Choose the specific folders you need instead.",
                Some(&main.display),
            ));
        }
    }
    for other in earlier {
        if candidate.same(other) {
            return Some(problem(RootProblemKind::Duplicate, "This folder is already selected.", Some(&other.display)));
        }
        if candidate.inside(other) || other.inside(candidate) {
            return Some(problem(
                RootProblemKind::Overlaps,
                format!("This folder overlaps {}. Keep one of the two.", other.display.display()),
                Some(&other.display),
            ));
        }
    }
    None
}

/// One project as the cycle check sees it: its main folder and its saved additional folders.
struct ProjectLink {
    id: koko_protocol::ProjectId,
    main: Resolved,
    roots: Vec<Resolved>,
}

/// Choosing an existing project attaches only its main folder, never its own additional folders.
/// That still must not grant access through a cycle: when the chosen project already reaches this
/// one through its folders (directly, or through other projects' main folders), refuse it.
fn project_cycle(candidate: &Resolved, project_id: koko_protocol::ProjectId, links: &[ProjectLink]) -> Option<RootProblem> {
    let mut visited: HashSet<koko_protocol::ProjectId> = HashSet::new();
    let mut queue: Vec<&ProjectLink> = links.iter().filter(|link| link.id != project_id && link.main.same(candidate)).collect();
    while let Some(link) = queue.pop() {
        if !visited.insert(link.id) {
            continue;
        }
        for root in &link.roots {
            for next in links.iter().filter(|next| next.main.same(root)) {
                if next.id == project_id {
                    return Some(problem(
                        RootProblemKind::ProjectCycle,
                        "That project already includes this one, so adding it would create a cycle. Add its folders one by one instead.",
                        Some(&candidate.display),
                    ));
                }
                if !visited.contains(&next.id) {
                    queue.push(next);
                }
            }
        }
    }
    None
}

/// Check an alias the user typed. Aliases are labels only, but they appear in agent instructions
/// and file mentions, so they stay short and free of separators.
fn alias_problem(alias: &str) -> Option<RootProblem> {
    let count = alias.chars().count();
    if count == 0 || count > ALIAS_MAX_CHARS || alias.contains(['/', '\\', ':']) || alias.chars().any(char::is_control) {
        return Some(problem(
            RootProblemKind::AliasInvalid,
            format!("Use a name of 1 to {ALIAS_MAX_CHARS} characters without / \\ or :."),
            None,
        ));
    }
    None
}

/// A name for `path` unused (ignoring case) in `taken`: the folder name, then `name-2`, `name-3`…
fn unique_alias(path: &Path, taken: &HashSet<String>) -> String {
    let base: String = {
        let name = folder_name(&path.to_string_lossy()).replace(['/', '\\', ':'], "-");
        let name = name.trim();
        if name.is_empty() { "folder".to_string() } else { name.chars().take(ALIAS_MAX_CHARS - 4).collect() }
    };
    if !taken.contains(&base.to_lowercase()) {
        return base;
    }
    (2..).map(|n| format!("{base}-{n}")).find(|alias| !taken.contains(&alias.to_lowercase())).unwrap_or(base)
}

/// Git facts of a folder: inside a work tree, its top level when that differs, and the branch.
async fn git_facts(dir: &Path) -> (bool, Option<String>, Option<String>) {
    let repo = Repo::new(dir);
    let Ok(top) = repo.toplevel().await else { return (false, None, None) };
    let top = koko_git::simplify_path(&std::fs::canonicalize(&top).unwrap_or(top));
    let top_level = (path_key(&top) != path_key(dir)).then(|| top.to_string_lossy().into_owned());
    let branch = match repo.current_branch().await {
        Some(branch) => Some(branch),
        None => repo
            .output(&["rev-parse", "--short", "HEAD"])
            .await
            .ok()
            .filter(|out| out.success && !out.stdout.is_empty())
            .map(|out| out.stdout),
    };
    (true, top_level, branch)
}

fn invalid(problems: Vec<RootIssue>) -> RpcError {
    let message = match problems.as_slice() {
        [one] => one.problem.message.clone(),
        many => format!("{} folders can’t be saved. Fix them, then save again.", many.len()),
    };
    RpcError::new(codes::INVALID_PARAMS, message).with_data(json!({ "problems": problems }))
}

impl Orchestrator {
    fn roots_project(&self, project_id: koko_protocol::ProjectId) -> Result<Project, RpcError> {
        if koko_protocol::is_free_chat_project(project_id) {
            return Err(RpcError::new(codes::INVALID_PARAMS, "Free chat has no project folders."));
        }
        self.inner.store.project_get(project_id).map_err(RpcError::internal)?.ok_or_else(|| RpcError::not_found("project"))
    }

    /// Every project on this machine as main folder plus saved folders, for the cycle check.
    /// A folder that no longer resolves cannot be matched, so it takes no part.
    fn project_links(&self) -> Result<Vec<ProjectLink>, RpcError> {
        Ok(self
            .inner
            .store
            .projects_list()
            .map_err(RpcError::internal)?
            .iter()
            .filter_map(|project| {
                resolve(&project.path).ok().map(|main| ProjectLink {
                    id: project.id,
                    main,
                    roots: project.roots.iter().filter_map(|root| resolve(&root.path).ok()).collect(),
                })
            })
            .collect::<Vec<_>>())
    }

    /// `projects.roots.preview`: check a batch of picked folders without saving anything.
    pub async fn preview_project_roots(&self, params: ProjectsRootsPreviewParams) -> Result<ProjectsRootsPreviewResult, RpcError> {
        let mut project = self.roots_project(params.project_id)?;
        if self.refresh_root_status(&project) {
            self.publish_projects();
            project = self.roots_project(params.project_id)?;
        }
        let main = resolve(&project.path).ok();
        let saved: Vec<(Resolved, &ProjectRoot)> =
            project.roots.iter().filter_map(|root| resolve(&root.path).ok().map(|resolved| (resolved, root))).collect();
        // The draft the editor holds; folders it removed no longer conflict.
        let draft: Vec<Resolved> = match &params.draft {
            Some(paths) => paths.iter().filter_map(|path| resolve(path).ok()).collect(),
            None => saved.iter().map(|(resolved, _)| resolved.clone()).collect(),
        };
        let links = self.project_links()?;
        let mut taken: HashSet<String> = project.roots.iter().map(|root| root.alias.to_lowercase()).collect();
        taken.extend(draft.iter().map(|resolved| folder_name(&resolved.display.to_string_lossy()).to_lowercase()));
        let mut accepted: Vec<Resolved> = Vec::new();
        let mut candidates = Vec::with_capacity(params.paths.len());
        let room = PROJECT_ROOTS_MAX.saturating_sub(draft.len());
        for raw in &params.paths {
            let mut candidate = RootCandidate {
                path: raw.clone(),
                canonical: None,
                alias: String::new(),
                is_git: false,
                git_top_level: None,
                branch: None,
                access: RootAccess::ReadOnly,
                existing_root_id: None,
                problem: None,
            };
            let resolved = match resolve(raw) {
                Ok(resolved) => resolved,
                Err(problem) => {
                    candidate.alias = unique_alias(Path::new(raw.trim()), &taken);
                    candidate.problem = Some(problem);
                    candidates.push(candidate);
                    continue;
                }
            };
            candidate.canonical = Some(resolved.display.to_string_lossy().into_owned());
            candidate.existing_root_id = saved.iter().find(|(saved, _)| saved.same(&resolved)).map(|(_, root)| root.id);
            let earlier: Vec<&Resolved> = draft.iter().chain(accepted.iter()).collect();
            candidate.problem = conflict(&resolved, main.as_ref(), &earlier).or_else(|| project_cycle(&resolved, project.id, &links));
            if candidate.problem.is_none() && accepted.len() >= room {
                candidate.problem = Some(problem(
                    RootProblemKind::TooMany,
                    format!("A project can have up to {PROJECT_ROOTS_MAX} additional folders."),
                    None,
                ));
            }
            let (is_git, top_level, branch) = git_facts(&resolved.display).await;
            (candidate.is_git, candidate.git_top_level, candidate.branch) = (is_git, top_level, branch);
            candidate.access = default_access(is_git);
            candidate.alias = unique_alias(&resolved.display, &taken);
            if candidate.problem.is_none() {
                taken.insert(candidate.alias.to_lowercase());
                accepted.push(resolved);
            }
            candidates.push(candidate);
        }
        let main_missing = !Path::new(&project.path).is_dir();
        Ok(ProjectsRootsPreviewResult { candidates, revision: project.roots_revision, main_missing })
    }

    /// `projects.roots.apply`: validate the complete list again and save it in one write, only
    /// when the project is still at `expected_revision`.
    pub async fn apply_project_roots(&self, params: ProjectsRootsApplyParams) -> Result<Project, RpcError> {
        let project = self.roots_project(params.project_id)?;
        if project.roots_revision != params.expected_revision {
            return Err(stale(project.roots_revision));
        }
        let links = self.project_links()?;
        let saved: HashMap<ProjectRootId, &ProjectRoot> = project.roots.iter().map(|root| (root.id, root)).collect();
        let main = resolve(&project.path).ok();
        let mut issues = Vec::new();
        if params.roots.len() > PROJECT_ROOTS_MAX {
            issues.push(RootIssue {
                index: PROJECT_ROOTS_MAX,
                root_id: None,
                problem: problem(
                    RootProblemKind::TooMany,
                    format!("A project can have up to {PROJECT_ROOTS_MAX} additional folders."),
                    None,
                ),
            });
            return Err(invalid(issues));
        }
        // Explicit aliases claim their names first, so a generated one never takes a typed one.
        let mut taken: HashSet<String> = HashSet::new();
        for (index, draft) in params.roots.iter().enumerate() {
            let Some(alias) = draft.alias.as_deref().map(str::trim) else { continue };
            if let Some(problem) = alias_problem(alias) {
                issues.push(RootIssue { index, root_id: draft.id, problem });
            } else if !taken.insert(alias.to_lowercase()) {
                issues.push(RootIssue {
                    index,
                    root_id: draft.id,
                    problem: problem(RootProblemKind::AliasTaken, format!("Another folder is already called “{alias}”."), None),
                });
            }
        }
        let mut resolved_all: Vec<Option<Resolved>> = Vec::with_capacity(params.roots.len());
        let mut roots: Vec<ProjectRoot> = Vec::with_capacity(params.roots.len());
        for (index, draft) in params.roots.iter().enumerate() {
            let (kept, path) = match draft.id {
                Some(id) => match saved.get(&id) {
                    // The saved path keeps the folder; a different path is Locate (see RootDraft).
                    Some(root) => (Some(*root), draft.path.clone()),
                    None => {
                        issues.push(RootIssue {
                            index,
                            root_id: Some(id),
                            problem: problem(
                                RootProblemKind::UnknownRoot,
                                "This folder was removed or changed in another window. Reload the list.",
                                None,
                            ),
                        });
                        resolved_all.push(None);
                        continue;
                    }
                },
                None => (None, draft.path.clone()),
            };
            let resolved = match resolve(&path) {
                Ok(resolved) => Some(resolved),
                // A saved folder that went missing stays as it is; a Locate target or a new folder must exist.
                Err(_) if kept.is_some_and(|root| root.path == path) => None,
                Err(problem) => {
                    issues.push(RootIssue { index, root_id: draft.id, problem });
                    resolved_all.push(None);
                    continue;
                }
            };
            if let Some(resolved) = &resolved {
                let earlier: Vec<&Resolved> = resolved_all.iter().flatten().collect();
                if let Some(problem) = conflict(resolved, main.as_ref(), &earlier).or_else(|| project_cycle(resolved, project.id, &links)) {
                    issues.push(RootIssue { index, root_id: draft.id, problem });
                }
            }
            let (is_git, git_top_level) = match (&resolved, kept) {
                (Some(resolved), _) => {
                    let (is_git, top, _) = git_facts(&resolved.display).await;
                    (is_git, top)
                }
                (None, Some(root)) => (root.is_git, root.git_top_level.clone()),
                (None, None) => (false, None),
            };
            roots.push(ProjectRoot {
                id: draft.id.unwrap_or_else(Uuid::now_v7),
                alias: draft.alias.as_deref().map(str::trim).unwrap_or_default().to_string(),
                path: match (&resolved, kept) {
                    // Unchanged keeps the saved spelling, so chats that started with it keep matching.
                    (_, Some(root)) if root.path == path => root.path.clone(),
                    (Some(resolved), _) => resolved.display.to_string_lossy().into_owned(),
                    (None, _) => path,
                },
                is_git,
                git_top_level,
                access: draft.access,
                status: if resolved.is_some() { MemberStatus::Ok } else { MemberStatus::Missing },
            });
            resolved_all.push(resolved);
        }
        if !issues.is_empty() {
            issues.sort_by_key(|issue| issue.index);
            return Err(invalid(issues));
        }
        for root in roots.iter_mut().filter(|root| root.alias.is_empty()) {
            root.alias = unique_alias(Path::new(&root.path), &taken);
            taken.insert(root.alias.to_lowercase());
        }
        match self.inner.store.project_roots_apply(project.id, params.expected_revision, &roots).map_err(RpcError::internal)? {
            Ok(_) => {}
            Err(RootsApplyRefused::Stale { revision }) => return Err(stale(revision)),
            Err(RootsApplyRefused::NoProject) => return Err(RpcError::not_found("project")),
            Err(RootsApplyRefused::UnknownRoot(id)) => {
                let index = roots.iter().position(|root| root.id == id).unwrap_or_default();
                return Err(invalid(vec![RootIssue {
                    index,
                    root_id: Some(id),
                    problem: problem(
                        RootProblemKind::UnknownRoot,
                        "A removed folder can’t come back under its old id. Add it again.",
                        None,
                    ),
                }]));
            }
        }
        self.publish_projects();
        self.inner.store.project_get(project.id).map_err(RpcError::internal)?.ok_or_else(|| RpcError::not_found("project"))
    }

    /// `projects.locate_main`: point a project whose main folder is gone at its new home. The
    /// project record itself moves, so its id, name, icon, chats, settings and additional
    /// folders all stay; only `path` and the Git probe change. A main folder that is still
    /// there never rebinds, and the new home must not overlap a saved or drafted additional
    /// folder or already be another project's main folder.
    pub async fn locate_project_main(&self, params: ProjectsLocateMainParams) -> Result<Project, RpcError> {
        let mut project = self.roots_project(params.project_id)?;
        if Path::new(&project.path).is_dir() {
            return Err(RpcError::new(codes::INVALID_PARAMS, "The main folder is still on this computer, so it stays where it is."));
        }
        let refuse = |problem: RootProblem| invalid(vec![RootIssue { index: 0, root_id: None, problem }]);
        let resolved = resolve(&params.path).map_err(refuse)?;
        if self.classify_free_chat_path(&resolved.display).map_err(RpcError::internal)?.is_some() {
            return Err(RpcError::new(
                codes::INVALID_PARAMS,
                "Free-chat folders can't become a project's main folder. Choose the project's own folder.",
            ));
        }
        let mut earlier: Vec<Resolved> = project.roots.iter().filter_map(|root| resolve(&root.path).ok()).collect();
        if let Some(draft) = &params.draft {
            earlier.extend(draft.iter().filter_map(|path| resolve(path).ok()));
        }
        for other in &earlier {
            if resolved.same(other) {
                return Err(refuse(problem(
                    RootProblemKind::Duplicate,
                    "This folder is already an additional folder of the project. Remove it there first, or choose the main folder's new home.",
                    Some(&other.display),
                )));
            }
            if resolved.inside(other) || other.inside(&resolved) {
                return Err(refuse(problem(
                    RootProblemKind::Overlaps,
                    format!("This folder overlaps {}. Keep one of the two.", other.display.display()),
                    Some(&other.display),
                )));
            }
        }
        for other in self.inner.store.projects_list().map_err(RpcError::internal)? {
            if other.id == project.id {
                continue;
            }
            if resolve(&other.path).is_ok_and(|main| main.same(&resolved)) {
                return Err(RpcError::new(codes::INVALID_PARAMS, format!("That folder is already the main folder of {}.", other.name)));
            }
        }
        project.path = resolved.display.to_string_lossy().into_owned();
        project.is_git = project.kind != ProjectKind::Group && Repo::is_repo(&resolved.display).await;
        project.updated_at = chrono::Utc::now();
        self.inner.store.project_update(&project).map_err(RpcError::internal)?;
        if project.kind == ProjectKind::Group {
            // Members are relative to the main folder: probe them at the new home.
            self.refresh_group_members(&project).map_err(RpcError::internal)?;
        }
        self.spawn_repo_identity(project.id);
        self.publish_projects();
        self.inner.store.project_get(project.id).map_err(RpcError::internal)?.ok_or_else(|| RpcError::not_found("project"))
    }

    /// Probe every saved folder and persist changed statuses; true when one changed.
    pub(crate) fn refresh_root_status(&self, project: &Project) -> bool {
        let mut changed = false;
        for root in &project.roots {
            let status = if Path::new(&root.path).is_dir() { MemberStatus::Ok } else { MemberStatus::Missing };
            changed |= self.inner.store.project_set_root_status(root.id, status).unwrap_or(false);
        }
        changed
    }
}

fn stale(revision: u64) -> RpcError {
    RpcError::new(codes::CONFLICT, "The project’s folders changed in another window. Reload them, then try again.")
        .with_data(json!({ "revision": revision }))
}

/// Default access for a folder that joins a project: Git checkouts the user picked are writable
/// like the main folder; plain folders are references and start read-only (#997, "Review").
pub(crate) fn default_access(is_git: bool) -> RootAccess {
    if is_git { RootAccess::ReadWrite } else { RootAccess::ReadOnly }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Removes the scratch tree when the test ends.
    struct Scratch(PathBuf);
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn dirs() -> (Scratch, PathBuf) {
        let tmp = std::env::temp_dir().join(format!("koko-roots-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&tmp).unwrap();
        let root = koko_git::simplify_path(&std::fs::canonicalize(&tmp).unwrap());
        let tmp = Scratch(tmp);
        for dir in ["web", "web/sub", "api", "api-v2", "design/specs", "other/api"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
        }
        std::fs::write(root.join("notes.txt"), "x").unwrap();
        (tmp, root)
    }

    fn at(root: &Path, rel: &str) -> String {
        root.join(rel).to_string_lossy().into_owned()
    }

    #[test]
    fn sibling_prefixes_never_overlap() {
        let (_tmp, root) = dirs();
        let api = resolve(&at(&root, "api")).unwrap();
        let v2 = resolve(&at(&root, "api-v2")).unwrap();
        assert!(conflict(&v2, None, &[&api]).is_none());
    }

    #[test]
    fn main_and_overlaps_are_named() {
        let (_tmp, root) = dirs();
        let main = resolve(&at(&root, "web")).unwrap();
        let kind = |rel: &str, earlier: &[&Resolved]| conflict(&resolve(&at(&root, rel)).unwrap(), Some(&main), earlier).map(|p| p.kind);
        assert_eq!(kind("web", &[]), Some(RootProblemKind::IsMain));
        assert_eq!(kind("web/sub", &[]), Some(RootProblemKind::InsideMain));
        assert_eq!(kind(".", &[]), Some(RootProblemKind::ContainsMain));
        let design = resolve(&at(&root, "design")).unwrap();
        assert_eq!(kind("design/specs", &[&design]), Some(RootProblemKind::Overlaps));
        let api = resolve(&at(&root, "api")).unwrap();
        assert_eq!(kind("api", &[&api]), Some(RootProblemKind::Duplicate));
        assert_eq!(kind("other/api", &[&api]), None, "same basename, different folder");
    }

    #[test]
    fn bad_paths_are_problems_not_guesses() {
        let (_tmp, root) = dirs();
        assert_eq!(resolve("api").unwrap_err().kind, RootProblemKind::NotAbsolute);
        assert_eq!(resolve("").unwrap_err().kind, RootProblemKind::NotAbsolute);
        assert_eq!(resolve(&at(&root, "missing")).unwrap_err().kind, RootProblemKind::NotFound);
        assert_eq!(resolve(&at(&root, "notes.txt")).unwrap_err().kind, RootProblemKind::NotDirectory);
    }

    #[cfg(unix)]
    #[test]
    fn a_link_resolves_to_the_folder_it_names() {
        let (_tmp, root) = dirs();
        std::os::unix::fs::symlink(root.join("api"), root.join("link")).unwrap();
        let api = resolve(&at(&root, "api")).unwrap();
        let link = resolve(&at(&root, "link")).unwrap();
        assert_eq!(conflict(&link, None, &[&api]).map(|p| p.kind), Some(RootProblemKind::Duplicate));
        // A link inside the main folder that points out of it is judged by its target, not its spelling.
        std::os::unix::fs::symlink(root.join("api"), root.join("web/escape")).unwrap();
        let main = resolve(&at(&root, "web")).unwrap();
        let escape = resolve(&at(&root, "web/escape")).unwrap();
        assert_eq!(escape.display, root.join("api"));
        assert!(conflict(&escape, Some(&main), &[]).is_none());
    }

    #[test]
    fn aliases_stay_unique_and_plain() {
        let taken: HashSet<String> = ["api".to_string(), "api-2".to_string()].into();
        assert_eq!(unique_alias(Path::new("/srv/API"), &taken), "API-3");
        assert_eq!(unique_alias(Path::new("/design/specs"), &taken), "specs");
        assert!(alias_problem("a/b").is_some());
        assert!(alias_problem("").is_some());
        assert!(alias_problem(&"x".repeat(65)).is_some());
        assert!(alias_problem("Specs (read-only)").is_none());
    }

    #[test]
    fn a_project_that_already_reaches_this_one_is_a_cycle() {
        let (_tmp, root) = dirs();
        let (a, b, c) = (Uuid::now_v7(), Uuid::now_v7(), Uuid::now_v7());
        let link = |id, main: &str, roots: &[&str]| ProjectLink {
            id,
            main: resolve(&at(&root, main)).unwrap(),
            roots: roots.iter().map(|rel| resolve(&at(&root, rel)).unwrap()).collect(),
        };
        // B holds A's main folder: A adding B is a direct cycle.
        let links = vec![link(a, "web", &[]), link(b, "api", &["web"])];
        let api = resolve(&at(&root, "api")).unwrap();
        assert_eq!(project_cycle(&api, a, &links).map(|p| p.kind), Some(RootProblemKind::ProjectCycle));
        // B holds C and C holds A: the cycle is transitive, and still refused.
        let links = vec![link(a, "web", &[]), link(b, "api", &["design"]), link(c, "design", &["web"])];
        assert_eq!(project_cycle(&api, a, &links).map(|p| p.kind), Some(RootProblemKind::ProjectCycle));
        // B holds C only: adding B attaches B's main folder alone, C is not imported with it.
        let links = vec![link(a, "web", &[]), link(b, "api", &["design"]), link(c, "design", &[])];
        assert!(project_cycle(&api, a, &links).is_none());
        // A plain folder that is no project's main folder is never a cycle.
        let specs = resolve(&at(&root, "design/specs")).unwrap();
        assert!(project_cycle(&specs, a, &links).is_none());
    }

    #[test]
    fn plain_folders_default_to_read_only() {
        assert_eq!(default_access(false), RootAccess::ReadOnly);
        assert_eq!(default_access(true), RootAccess::ReadWrite);
    }
}
