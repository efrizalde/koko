//! `koko projects folders` and the `--folder` options (#997): a project's additional folders
//! anywhere on the daemon's machine, a new chat's choice of them, and Git on one of them.

use std::path::{Path, PathBuf};

use anyhow::{Result, anyhow, bail};
use clap::{Subcommand, ValueEnum};
use koko_client::Client;
use koko_protocol::methods::*;
use koko_protocol::*;

#[derive(Debug, Subcommand)]
pub enum FoldersCmd {
    /// List a project's additional folders with their access.
    List {
        /// A project id, name or path.
        project: String,
    },
    /// Add folders anywhere on the daemon's machine. Their files stay where they are.
    Add {
        /// A project id, name or path.
        project: String,
        /// Folders to add (relative paths are resolved against this directory).
        #[arg(required = true)]
        paths: Vec<PathBuf>,
        /// The access for the added folders. Default: read and write for a Git checkout, read only otherwise.
        #[arg(long, value_enum)]
        access: Option<AccessArg>,
        /// Shorthand for `--access read-only`.
        #[arg(long, conflicts_with = "access")]
        read_only: bool,
        /// The folder's name in Koko. Only with a single path; default: the folder's own name.
        #[arg(long)]
        alias: Option<String>,
    },
    /// Change the access new chats get to a folder.
    Access {
        /// A project id, name or path.
        project: String,
        /// The folder's alias or id.
        folder: String,
        #[arg(value_enum)]
        access: AccessArg,
    },
    /// Point a folder at its new home, keeping its name and access.
    Locate {
        /// A project id, name or path.
        project: String,
        /// The folder's alias or id.
        folder: String,
        /// The folder's new home (relative paths are resolved against this directory).
        path: PathBuf,
    },
    /// Point the project's main folder at its new home, when it is missing. The project, its
    /// chats and its additional folders stay as they are.
    LocateMain {
        /// A project id, name or path.
        project: String,
        /// The main folder's new home (relative paths are resolved against this directory).
        path: PathBuf,
    },
    /// Remove a folder from the project. Its files are not touched.
    Remove {
        /// A project id, name or path.
        project: String,
        /// The folder's alias or id.
        folder: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum AccessArg {
    ReadWrite,
    ReadOnly,
}

impl From<AccessArg> for RootAccess {
    fn from(access: AccessArg) -> Self {
        match access {
            AccessArg::ReadWrite => RootAccess::ReadWrite,
            AccessArg::ReadOnly => RootAccess::ReadOnly,
        }
    }
}

pub async fn run(client: &Client, project_id: ProjectId, cmd: FoldersCmd, json: bool) -> Result<()> {
    require_feature(client, features::PROJECT_ROOTS_V1).await?;
    let project = project(client, project_id).await?;
    let saved = match cmd {
        FoldersCmd::List { .. } => {
            if json {
                println!("{}", serde_json::to_string_pretty(&project.roots)?);
            } else {
                print!("{}", folder_table(&project.roots));
            }
            return Ok(());
        }
        FoldersCmd::Add { paths, access, read_only, alias, .. } => {
            if alias.is_some() && paths.len() > 1 {
                bail!("--alias names one folder. Add the folders one at a time to name each.");
            }
            let here = std::env::current_dir()?;
            let paths: Vec<String> = paths.iter().map(|path| absolute(&here, path)).collect();
            let preview = client.call::<ProjectsRootsPreview>(ProjectsRootsPreviewParams { project_id, paths, draft: None }).await?;
            let problems: Vec<String> = preview
                .candidates
                .iter()
                .filter_map(|candidate| candidate.problem.as_ref().map(|problem| format!("{}: {}", candidate.path, problem.message)))
                .collect();
            if !problems.is_empty() {
                bail!("Nothing was added.\n{}", problems.join("\n"));
            }
            let access = if read_only { Some(RootAccess::ReadOnly) } else { access.map(RootAccess::from) };
            let mut drafts = kept(&project.roots);
            drafts.extend(preview.candidates.into_iter().map(|candidate| RootDraft {
                id: None,
                path: candidate.canonical.unwrap_or(candidate.path),
                alias: Some(alias.clone().unwrap_or(candidate.alias)),
                access: access.unwrap_or(candidate.access),
            }));
            apply(client, project_id, preview.revision, drafts).await?
        }
        FoldersCmd::Access { folder, access, .. } => {
            let id = find(&project.roots, &folder)?.id;
            let mut drafts = kept(&project.roots);
            for draft in &mut drafts {
                if draft.id == Some(id) {
                    draft.access = access.into();
                }
            }
            apply(client, project_id, project.roots_revision, drafts).await?
        }
        FoldersCmd::Locate { folder, path, .. } => {
            require_feature(client, features::PROJECT_ROOTS_LOCATE_V1).await?;
            let id = find(&project.roots, &folder)?.id;
            let here = std::env::current_dir()?;
            let path = absolute(&here, &path);
            let others: Vec<String> = project.roots.iter().filter(|root| root.id != id).map(|root| root.path.clone()).collect();
            let preview = client
                .call::<ProjectsRootsPreview>(ProjectsRootsPreviewParams { project_id, paths: vec![path], draft: Some(others) })
                .await?;
            if let Some(problem) = preview.candidates.first().and_then(|candidate| candidate.problem.as_ref()) {
                bail!("Nothing was changed. {}", problem.message);
            }
            let canonical = preview.candidates.into_iter().next().and_then(|candidate| candidate.canonical);
            let mut drafts = kept(&project.roots);
            for draft in &mut drafts {
                if draft.id == Some(id) {
                    draft.path = canonical.clone().unwrap_or_else(|| draft.path.clone());
                }
            }
            apply(client, project_id, preview.revision, drafts).await?
        }
        FoldersCmd::LocateMain { path, .. } => {
            require_feature(client, features::PROJECT_ROOTS_LOCATE_MAIN_V1).await?;
            let here = std::env::current_dir()?;
            let saved = client
                .call::<ProjectsLocateMain>(ProjectsLocateMainParams { project_id, path: absolute(&here, &path), draft: None })
                .await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&saved)?);
            } else {
                println!("{} main folder: {}", saved.name, saved.path);
            }
            return Ok(());
        }
        FoldersCmd::Remove { folder, .. } => {
            let id = find(&project.roots, &folder)?.id;
            let drafts = kept(&project.roots).into_iter().filter(|draft| draft.id != Some(id)).collect();
            apply(client, project_id, project.roots_revision, drafts).await?
        }
    };
    if json {
        println!("{}", serde_json::to_string_pretty(&saved.roots)?);
    } else {
        print!("{}", folder_table(&saved.roots));
    }
    Ok(())
}

/// The project a command names, with its folders.
pub async fn project(client: &Client, project_id: ProjectId) -> Result<Project> {
    let list = client.call::<ProjectsList>(ProjectsListParams { refresh_git: Some(false) }).await?;
    list.projects.into_iter().find(|project| project.id == project_id).ok_or_else(|| anyhow!("project not found"))
}

/// Fails with a plain message when the daemon predates a folder feature, before anything is sent.
pub async fn require_feature(client: &Client, feature: &str) -> Result<()> {
    let info = client.call::<DaemonInfoMethod>(Empty {}).await?;
    if !info.features.iter().any(|f| f == feature) {
        bail!("This daemon ({}) has no project folders support ({feature}). Update Koko on that machine first.", info.version);
    }
    Ok(())
}

async fn apply(client: &Client, project_id: ProjectId, revision: u64, roots: Vec<RootDraft>) -> Result<Project> {
    client.call::<ProjectsRootsApply>(ProjectsRootsApplyParams { project_id, expected_revision: revision, roots }).await
}

/// The saved folders as an apply list that keeps each one as it is.
fn kept(roots: &[ProjectRoot]) -> Vec<RootDraft> {
    roots
        .iter()
        .map(|root| RootDraft { id: Some(root.id), path: root.path.clone(), alias: Some(root.alias.clone()), access: root.access })
        .collect()
}

fn absolute(here: &Path, path: &Path) -> String {
    let path = if path.is_absolute() { path.to_path_buf() } else { here.join(path) };
    path.to_string_lossy().into_owned()
}

/// A folder by id, or by alias ignoring case.
pub fn find<'a, T: Folder>(folders: &'a [T], key: &str) -> Result<&'a T> {
    folders.iter().find(|folder| folder.id().to_string() == key || folder.alias().eq_ignore_ascii_case(key)).ok_or_else(|| {
        let known: Vec<&str> = folders.iter().map(Folder::alias).collect();
        if known.is_empty() {
            anyhow!("No folder \"{key}\": there are no additional folders here.")
        } else {
            anyhow!("No folder \"{key}\". Folders: {}.", known.join(", "))
        }
    })
}

/// A project folder or a thread's folder, found by id or alias.
pub trait Folder {
    fn id(&self) -> ProjectRootId;
    fn alias(&self) -> &str;
}

impl Folder for ProjectRoot {
    fn id(&self) -> ProjectRootId {
        self.id
    }
    fn alias(&self) -> &str {
        &self.alias
    }
}

impl Folder for ThreadRoot {
    fn id(&self) -> ProjectRootId {
        self.root_id
    }
    fn alias(&self) -> &str {
        &self.alias
    }
}

/// `threads.create`'s `roots` for `koko new`: absent with no flags (every reachable folder at the
/// project's access), `[]` with `--no-folders`, otherwise the named ones; `NAME:ro` narrows one
/// to read only.
pub fn create_roots(project: &Project, folders: &[String], none: bool) -> Result<Option<Vec<ThreadRootChoice>>> {
    if none {
        return Ok(Some(Vec::new()));
    }
    if folders.is_empty() {
        return Ok(None);
    }
    folders
        .iter()
        .map(|spec| {
            let (key, access) = match spec.rsplit_once(':') {
                Some((key, "ro")) => (key, Some(RootAccess::ReadOnly)),
                Some((key, "rw")) => (key, Some(RootAccess::ReadWrite)),
                _ => (spec.as_str(), None),
            };
            Ok(ThreadRootChoice { root_id: find(&project.roots, key)?.id, access })
        })
        .collect::<Result<Vec<_>>>()
        .map(Some)
}

/// The `root_id` of a thread's folder for `koko git --folder`, `koko commit --folder` and
/// `koko pr create --folder`, each gated on the feature that makes the daemon honor it.
pub async fn thread_folder(client: &Client, thread_id: ThreadId, key: Option<&str>, feature: &str) -> Result<Option<ProjectRootId>> {
    let Some(key) = key else { return Ok(None) };
    require_feature(client, feature).await?;
    let thread = client.call::<ThreadsGet>(ThreadsGetParams { thread_id, transcript_limit: Some(0), ..Default::default() }).await?.thread;
    Ok(Some(find(&thread.roots, key)?.root_id))
}

fn folder_table(roots: &[ProjectRoot]) -> String {
    if roots.is_empty() {
        return "No additional folders.\n".into();
    }
    let width = roots.iter().map(|root| root.alias.chars().count()).max().unwrap_or(0);
    roots
        .iter()
        .map(|root| {
            let access = match root.access {
                RootAccess::ReadWrite => "read-write",
                RootAccess::ReadOnly => "read-only ",
            };
            let kind = if root.is_git { "git  " } else { "plain" };
            let missing = if root.status == MemberStatus::Missing { "  (missing)" } else { "" };
            format!("{:width$}  {access}  {kind}  {}{missing}\n", root.alias, root.path)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    fn root(alias: &str, access: RootAccess, is_git: bool) -> ProjectRoot {
        ProjectRoot {
            id: Uuid::now_v7(),
            alias: alias.into(),
            path: format!("/src/{alias}"),
            is_git,
            git_top_level: None,
            access,
            status: MemberStatus::Ok,
        }
    }

    #[test]
    fn a_folder_is_found_by_id_or_by_alias_ignoring_case() {
        let roots = [root("api", RootAccess::ReadWrite, true), root("Specs", RootAccess::ReadOnly, false)];
        assert_eq!(find(&roots, "specs").unwrap().alias, "Specs");
        assert_eq!(find(&roots, &roots[0].id.to_string()).unwrap().alias, "api");
        let missing = find(&roots, "web").unwrap_err().to_string();
        assert!(missing.contains("Folders: api, Specs."), "{missing}");
    }

    #[test]
    fn new_chat_folders_default_to_the_project_and_can_be_named_or_narrowed() {
        let mut project: Project = serde_json::from_value(serde_json::json!({
            "id": Uuid::now_v7(),
            "name": "web",
            "path": "/src/web",
            "is_git": true,
            "created_at": "2026-01-01T00:00:00Z",
            "updated_at": "2026-01-01T00:00:00Z",
        }))
        .unwrap();
        project.roots = vec![root("api", RootAccess::ReadWrite, true), root("specs", RootAccess::ReadOnly, false)];
        assert!(create_roots(&project, &[], false).unwrap().is_none(), "no flags: the daemon's default");
        assert_eq!(create_roots(&project, &[], true).unwrap(), Some(Vec::new()), "--no-folders: only the main folder");
        let picked = create_roots(&project, &["api:ro".into(), "SPECS".into()], false).unwrap().unwrap();
        assert_eq!(
            picked,
            [
                ThreadRootChoice { root_id: project.roots[0].id, access: Some(RootAccess::ReadOnly) },
                ThreadRootChoice { root_id: project.roots[1].id, access: None },
            ]
        );
        assert!(create_roots(&project, &["web".into()], false).is_err());
    }

    #[test]
    fn the_list_shows_alias_access_kind_and_a_missing_folder() {
        let mut gone = root("specs", RootAccess::ReadOnly, false);
        gone.status = MemberStatus::Missing;
        let table = folder_table(&[root("api", RootAccess::ReadWrite, true), gone]);
        assert_eq!(table, "api    read-write  git    /src/api\nspecs  read-only   plain  /src/specs  (missing)\n");
        assert_eq!(folder_table(&[]), "No additional folders.\n");
    }
}
