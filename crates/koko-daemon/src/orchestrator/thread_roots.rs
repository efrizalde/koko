//! The additional folders a thread may use (#997).
//!
//! A thread's folders are fixed when it starts ([`snapshot`]) and stored with it. Every
//! launch after that ([`effective`]) uses only the folders the project still holds at the
//! same path, at the narrower of the two grants: a project edit, a parent or a later
//! choice can take access away, never add it. A harness that cannot keep a read-only
//! folder read-only is never handed one ([`launch_refusal`]).

use std::collections::HashSet;
use std::path::Path;

use anyhow::{Result, anyhow, bail};
use koko_protocol::methods::ThreadRootChoice;
use koko_protocol::{MemberStatus, PermissionMode, Project, ProjectRoot, ProviderKind, RootAccess, Thread, ThreadRoot};

/// The folders a new thread starts with.
///
/// With no `choices` the thread gets every reachable folder at the project's access, cut to
/// what `kind` and `mode` can honour. Explicit `choices` may only narrow access, and a choice
/// the harness or mode can't honour is refused rather than dropped. A thread that is not
/// [`Isolation::Shared`] never writes to a folder's shared checkout (see [`Isolation`]).
pub(crate) fn snapshot(
    project: &Project,
    choices: Option<&[ThreadRootChoice]>,
    isolation: Isolation,
    kind: ProviderKind,
    mode: PermissionMode,
) -> Result<Vec<ThreadRoot>> {
    let picked: Vec<(&ProjectRoot, RootAccess)> = match choices {
        None => project.roots.iter().filter(|root| reachable(root)).map(|root| (root, root.access)).collect(),
        Some(choices) => {
            let mut seen = HashSet::new();
            let mut picked = Vec::with_capacity(choices.len());
            for choice in choices {
                if !seen.insert(choice.root_id) {
                    bail!("A folder was chosen twice for this chat.");
                }
                let root = project.roots.iter().find(|root| root.id == choice.root_id).ok_or_else(|| {
                    anyhow!("A chosen folder is no longer part of {}. Reload the project and choose again.", project.name)
                })?;
                if !reachable(root) {
                    bail!("{} ({}) can’t be found. Reconnect it, or start the chat without it.", root.alias, root.path);
                }
                picked.push((root, choice.access.map_or(root.access, |access| root.access.narrowest(access))));
            }
            picked.sort_by_key(|(root, _)| project.roots.iter().position(|r| r.id == root.id));
            picked
        }
    };
    let mut roots: Vec<ThreadRoot> = picked
        .into_iter()
        .map(|(root, access)| ThreadRoot {
            root_id: root.id,
            alias: root.alias.clone(),
            source_path: root.path.clone(),
            effective_path: root.path.clone(),
            access: isolation.access(root, access),
            is_git: root.is_git,
            worktree: None,
            base_branch: None,
        })
        .collect();
    if choices.is_none() {
        // The default never fails a chat: it leaves out what this harness or mode can't keep.
        fit(kind, mode, &mut roots);
    }
    if let Some(refusal) = launch_refusal(kind, mode, &roots) {
        bail!(refusal);
    }
    Ok(roots)
}

/// How a thread's own checkout relates to its additional folders' checkouts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Isolation {
    /// A local chat works in the folders as they are.
    Shared,
    /// A worktree chat: each read-write Git folder gets the chat's own worktree
    /// (`Orchestrator::create_root_worktrees`); a plain folder can't be isolated, so it is read only.
    OwnWorktrees,
    /// A worktree thread whose folders get no worktrees of their own (a delegated child or a
    /// fork): it reads them and writes to none.
    ReadOnly,
}

impl Isolation {
    fn access(self, root: &ProjectRoot, access: RootAccess) -> RootAccess {
        match self {
            Isolation::Shared => access,
            Isolation::OwnWorktrees if root.is_git => access,
            Isolation::OwnWorktrees | Isolation::ReadOnly => RootAccess::ReadOnly,
        }
    }
}

/// A delegated child's folders: its own default, cut to the parent's at the narrower access,
/// less what the child's harness or mode can't keep.
pub(crate) fn inherit(parent: &[ThreadRoot], child: Vec<ThreadRoot>, kind: ProviderKind, mode: PermissionMode) -> Vec<ThreadRoot> {
    let mut roots: Vec<ThreadRoot> = child
        .into_iter()
        .filter_map(|mut root| {
            let from = parent.iter().find(|from| from.root_id == root.root_id)?;
            root.access = root.access.narrowest(from.access);
            Some(root)
        })
        .collect();
    fit(kind, mode, &mut roots);
    roots
}

/// Leave out the folders `kind` can't be given, and in Full access the read-only ones.
fn fit(kind: ProviderKind, mode: PermissionMode, roots: &mut Vec<ThreadRoot>) {
    if !koko_drivers::supports_additional_dirs(kind) {
        roots.clear();
    } else if mode == PermissionMode::FullAccess {
        roots.retain(|root| root.access == RootAccess::ReadWrite);
    }
}

/// The folders a launch of `thread` gets: its own, less any the project removed, moved or
/// lost, each at the narrower of the thread's and the project's current access.
pub(crate) fn effective(thread: &Thread, project: &Project) -> Vec<ThreadRoot> {
    thread
        .roots
        .iter()
        .filter_map(|root| {
            let live = project.roots.iter().find(|live| live.id == root.root_id && live.path == root.source_path)?;
            if !Path::new(&root.effective_path).is_dir() {
                return None;
            }
            let mut root = root.clone();
            root.access = root.access.narrowest(live.access);
            root.alias = live.alias.clone();
            Some(root)
        })
        .collect()
}

/// Why `kind` in `mode` can't run with `roots`, or `None` when it can.
pub(crate) fn launch_refusal(kind: ProviderKind, mode: PermissionMode, roots: &[ThreadRoot]) -> Option<String> {
    if roots.is_empty() {
        return None;
    }
    if !koko_drivers::supports_additional_dirs(kind) {
        return Some(format!(
            "{} can’t be given this chat’s additional folders. Use Claude Code or Codex, or start a new chat with only the main folder.",
            kind.display_name()
        ));
    }
    if mode == PermissionMode::FullAccess
        && let Some(root) = roots.iter().find(|root| root.access == RootAccess::ReadOnly)
    {
        return Some(format!(
            "Full access can’t keep {} read-only. Choose another mode, or start a new chat without that folder.",
            root.alias
        ));
    }
    None
}

/// What the session is told about its additional folders, or `None` without any.
pub(crate) fn note(roots: &[ThreadRoot]) -> Option<String> {
    if roots.is_empty() {
        return None;
    }
    let mut text = String::from("## Additional folders\n\nBesides your working directory, this chat may use these folders:\n\n");
    for root in roots {
        let access = match root.access {
            RootAccess::ReadWrite => "read and write",
            RootAccess::ReadOnly => "read only",
        };
        let kind = if root.is_git { "Git repository" } else { "folder" };
        text.push_str(&format!("- `{}`: {} ({kind}, {access})\n", root.alias, root.effective_path));
    }
    text.push_str(
        "\nUse each folder by its full path. Read-only folders are for reference: never change files in them. \
         Each Git repository is separate: run git commands in the repository they are for.",
    );
    Some(text)
}

fn reachable(root: &ProjectRoot) -> bool {
    root.status == MemberStatus::Ok && Path::new(&root.path).is_dir()
}

#[cfg(test)]
mod tests {
    use super::*;
    use koko_protocol::methods::ThreadRootChoice;
    use uuid::Uuid;

    struct Scratch(std::path::PathBuf);
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn project_with(roots: &[(&str, RootAccess, bool)]) -> (Scratch, Project) {
        let dir = std::env::temp_dir().join(format!("koko-thread-roots-{}", Uuid::new_v4()));
        let mut project_roots = Vec::new();
        for (alias, access, exists) in roots {
            let path = dir.join(alias);
            if *exists {
                std::fs::create_dir_all(&path).unwrap();
            }
            project_roots.push(ProjectRoot {
                id: Uuid::new_v4(),
                alias: (*alias).into(),
                path: path.to_string_lossy().into_owned(),
                is_git: *access == RootAccess::ReadWrite,
                git_top_level: None,
                access: *access,
                status: MemberStatus::Ok,
            });
        }
        let now = chrono::Utc::now();
        let project = Project {
            repo: None,
            repos: Vec::new(),
            id: Uuid::now_v7(),
            name: "web".into(),
            path: dir.join("main").to_string_lossy().into_owned(),
            is_git: true,
            worktrees_default: None,
            task_prefix: None,
            brief_in_all_threads: false,
            coordinator: None,
            space_id: None,
            created_at: now,
            updated_at: now,
            kind: Default::default(),
            members: Vec::new(),
            worktree_copy: Vec::new(),
            roots: project_roots,
            roots_revision: 1,
            worktree_seed: true,
            instructions_offer_dismissed: false,
        };
        (Scratch(dir), project)
    }

    fn thread_for(project: &Project) -> Thread {
        let now = chrono::Utc::now();
        Thread {
            roots: Vec::new(),
            id: Uuid::now_v7(),
            project_id: project.id,
            title: "Folders".into(),
            provider: koko_protocol::ProviderInstance::default_for(CLAUDE),
            model: None,
            effort: None,
            permission_mode: SUPERVISED,
            status: koko_protocol::ThreadStatus::Idle,
            worktree: None,
            cwd: project.path.clone(),
            provider_session_id: None,
            pinned: false,
            created_at: now,
            updated_at: now,
            last_seq: 0,
            parent_thread_id: None,
            coordinator_project_id: None,
            origin: None,
            inbound: None,
            moved: None,
            older_at: None,
            keep_out_of_older: false,
            snoozed_until: None,
            snoozed_indefinitely: false,
            snooze_woke_at: None,
            last_turn_attention: None,
            recap: None,
            problem: None,
            archived_with: None,
            latest_reply_preview: None,
            next_turn_target: None,
            read_only: false,
            subagent: None,
            delegation: None,
            members: Vec::new(),
            forked_from: None,
            diff_layout: None,
            interaction_mode: Default::default(),
            branch: None,
            tags: Vec::new(),
            quoted_from: None,
            comparison_group_id: None,
        }
    }

    const CLAUDE: ProviderKind = ProviderKind::ClaudeCode;
    const SUPERVISED: PermissionMode = PermissionMode::Supervised;

    #[test]
    fn by_default_a_chat_gets_every_reachable_folder_at_project_access() {
        let (_dir, project) = project_with(&[
            ("api", RootAccess::ReadWrite, true),
            ("specs", RootAccess::ReadOnly, true),
            ("gone", RootAccess::ReadWrite, false),
        ]);
        let roots = snapshot(&project, None, Isolation::Shared, CLAUDE, SUPERVISED).unwrap();
        let got: Vec<_> = roots.iter().map(|root| (root.alias.as_str(), root.access)).collect();
        assert_eq!(got, [("api", RootAccess::ReadWrite), ("specs", RootAccess::ReadOnly)]);
        assert_eq!(roots[0].effective_path, project.roots[0].path);
    }

    #[test]
    fn a_choice_narrows_but_never_widens_and_keeps_project_order() {
        let (_dir, project) = project_with(&[("api", RootAccess::ReadWrite, true), ("specs", RootAccess::ReadOnly, true)]);
        let choices = [
            ThreadRootChoice { root_id: project.roots[1].id, access: Some(RootAccess::ReadWrite) },
            ThreadRootChoice { root_id: project.roots[0].id, access: Some(RootAccess::ReadOnly) },
        ];
        let roots = snapshot(&project, Some(&choices), Isolation::Shared, CLAUDE, SUPERVISED).unwrap();
        let got: Vec<_> = roots.iter().map(|root| (root.alias.as_str(), root.access)).collect();
        assert_eq!(got, [("api", RootAccess::ReadOnly), ("specs", RootAccess::ReadOnly)]);
        assert!(snapshot(&project, Some(&[]), Isolation::Shared, CLAUDE, SUPERVISED).unwrap().is_empty(), "empty means only Main");
    }

    #[test]
    fn unknown_repeated_or_missing_choices_are_refused() {
        let (_dir, project) = project_with(&[("api", RootAccess::ReadWrite, true), ("gone", RootAccess::ReadOnly, false)]);
        let unknown = [ThreadRootChoice { root_id: Uuid::new_v4(), access: None }];
        assert!(snapshot(&project, Some(&unknown), Isolation::Shared, CLAUDE, SUPERVISED).is_err());
        let twice = [project.roots[0].id; 2].map(|root_id| ThreadRootChoice { root_id, access: None });
        assert!(snapshot(&project, Some(&twice), Isolation::Shared, CLAUDE, SUPERVISED).is_err());
        let missing = [ThreadRootChoice { root_id: project.roots[1].id, access: None }];
        assert!(
            snapshot(&project, Some(&missing), Isolation::Shared, CLAUDE, SUPERVISED).unwrap_err().to_string().contains("can’t be found")
        );
    }

    #[test]
    fn a_worktree_chat_reads_the_folders_without_writing_to_their_checkouts() {
        let (_dir, mut project) = project_with(&[("api", RootAccess::ReadWrite, true), ("notes", RootAccess::ReadWrite, true)]);
        project.roots[1].is_git = false;
        let roots = snapshot(&project, None, Isolation::ReadOnly, CLAUDE, SUPERVISED).unwrap();
        assert_eq!(roots.iter().map(|root| root.access).collect::<Vec<_>>(), [RootAccess::ReadOnly; 2]);
        // With worktrees of its own, a Git folder stays writable (in the chat's worktree of it);
        // a plain folder has no worktree to write to.
        let roots = snapshot(&project, None, Isolation::OwnWorktrees, CLAUDE, SUPERVISED).unwrap();
        assert_eq!(roots.iter().map(|root| root.access).collect::<Vec<_>>(), [RootAccess::ReadWrite, RootAccess::ReadOnly]);
    }

    #[test]
    fn the_default_leaves_out_what_the_harness_or_mode_cannot_keep_but_a_choice_is_refused() {
        let (_dir, project) = project_with(&[("api", RootAccess::ReadWrite, true), ("specs", RootAccess::ReadOnly, true)]);
        assert!(snapshot(&project, None, Isolation::Shared, ProviderKind::Cursor, SUPERVISED).unwrap().is_empty());
        let full = snapshot(&project, None, Isolation::Shared, CLAUDE, PermissionMode::FullAccess).unwrap();
        assert_eq!(full.iter().map(|root| root.alias.as_str()).collect::<Vec<_>>(), ["api"]);

        let specs = [ThreadRootChoice { root_id: project.roots[1].id, access: None }];
        assert!(snapshot(&project, Some(&specs), Isolation::Shared, CLAUDE, PermissionMode::FullAccess).is_err());
        assert!(snapshot(&project, Some(&specs), Isolation::Shared, ProviderKind::Cursor, SUPERVISED).is_err());
        assert_eq!(snapshot(&project, Some(&specs), Isolation::Shared, ProviderKind::Codex, SUPERVISED).unwrap().len(), 1);
    }

    #[test]
    fn a_launch_uses_only_folders_the_project_still_holds_at_the_narrower_access() {
        let (_dir, mut project) = project_with(&[
            ("api", RootAccess::ReadWrite, true),
            ("specs", RootAccess::ReadWrite, true),
            ("docs", RootAccess::ReadWrite, true),
        ]);
        let roots = snapshot(&project, None, Isolation::Shared, CLAUDE, SUPERVISED).unwrap();
        let thread = Thread { roots, ..thread_for(&project) };
        project.roots[0].access = RootAccess::ReadOnly; // narrowed: follows
        project.roots[1].path.push_str("-moved"); // a different folder now: dropped
        project.roots[2].alias = "guides".into(); // renamed: follows
        let live = effective(&thread, &project);
        let got: Vec<_> = live.iter().map(|root| (root.alias.as_str(), root.access)).collect();
        assert_eq!(got, [("api", RootAccess::ReadOnly), ("guides", RootAccess::ReadWrite)]);

        // A project edit that widens access never widens a running thread.
        project.roots[0].access = RootAccess::ReadWrite;
        let narrowed = Thread { roots: live, ..thread };
        assert_eq!(effective(&narrowed, &project)[0].access, RootAccess::ReadOnly);
    }

    #[test]
    fn a_child_gets_no_folder_and_no_access_its_parent_lacks() {
        let (_dir, project) = project_with(&[("api", RootAccess::ReadWrite, true), ("specs", RootAccess::ReadWrite, true)]);
        let mut parent = snapshot(&project, None, Isolation::Shared, CLAUDE, SUPERVISED).unwrap();
        parent[0].access = RootAccess::ReadOnly;
        parent.pop();
        let child = inherit(&parent, snapshot(&project, None, Isolation::Shared, CLAUDE, SUPERVISED).unwrap(), CLAUDE, SUPERVISED);
        assert_eq!(child.iter().map(|root| (root.alias.as_str(), root.access)).collect::<Vec<_>>(), [("api", RootAccess::ReadOnly)]);
        // In Full access a folder the parent may only read is left out, not loosened.
        let full = PermissionMode::FullAccess;
        assert!(inherit(&parent, snapshot(&project, None, Isolation::Shared, CLAUDE, full).unwrap(), CLAUDE, full).is_empty());
    }

    #[test]
    fn the_session_is_told_each_folder_and_its_access() {
        assert_eq!(note(&[]), None);
        let (_dir, project) = project_with(&[("api", RootAccess::ReadWrite, true), ("specs", RootAccess::ReadOnly, true)]);
        let text = note(&snapshot(&project, None, Isolation::Shared, CLAUDE, SUPERVISED).unwrap()).unwrap();
        assert!(text.contains(&format!("- `api`: {} (Git repository, read and write)", project.roots[0].path)), "{text}");
        assert!(text.contains(&format!("- `specs`: {} (folder, read only)", project.roots[1].path)), "{text}");
        assert!(text.contains("never change files in them"), "{text}");
    }
}
