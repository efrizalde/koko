//! Additional folders of a project (#997): Git checkouts or plain folders anywhere on the machine,
//! attached to the main project by logical membership.
//!
//! Rows live in `project_roots`, ordered by `position`, and are attached to every project read, so
//! `Project.roots` is always the saved list. A removed folder keeps its row with `removed_at` set
//! (a tombstone): its id stays resolvable for history and is never reused. The daemon validates
//! paths before they get here; this module only guarantees that a save is atomic and that it
//! applies to the revision the editor started from.

use std::collections::{HashMap, HashSet};

use anyhow::Result;
use chrono::Utc;
use koko_protocol::{MemberStatus, Project, ProjectId, ProjectRoot, ProjectRootId, RootAccess};
use rusqlite::{Connection, OptionalExtension, params};

use crate::groups::status_str;
use crate::Store;

/// Why a [`Store::project_roots_apply`] saved nothing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RootsApplyRefused {
    /// The project is gone.
    NoProject,
    /// Another editor saved first; the project is now at this revision.
    Stale { revision: u64 },
    /// A kept root id is not one of the project's live folders.
    UnknownRoot(ProjectRootId),
}

impl Store {
    /// Replace a project's additional folders in one transaction, only when the project is still
    /// at `expected_revision`. `roots` is the complete new list in display order: a live folder
    /// left out becomes a tombstone, a kept id keeps its `added_at`, and a new id is inserted.
    /// Returns the new revision.
    pub fn project_roots_apply(
        &self,
        project_id: ProjectId,
        expected_revision: u64,
        roots: &[ProjectRoot],
    ) -> Result<std::result::Result<u64, RootsApplyRefused>> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            let id = project_id.to_string();
            let Some(revision) =
                tx.query_row("SELECT roots_revision FROM projects WHERE id = ?1", [&id], |r| r.get::<_, i64>(0)).optional()?
            else {
                return Ok(Err(RootsApplyRefused::NoProject));
            };
            let revision = revision.max(0) as u64;
            if revision != expected_revision {
                return Ok(Err(RootsApplyRefused::Stale { revision }));
            }
            let live = live_root_ids(&tx, &id)?;
            let mut fresh: HashSet<ProjectRootId> = HashSet::new();
            for root in roots {
                if !live.contains(&root.id) && tombstoned(&tx, root.id)? {
                    return Ok(Err(RootsApplyRefused::UnknownRoot(root.id)));
                }
                fresh.insert(root.id);
            }
            let now = Utc::now().to_rfc3339();
            for gone in live.iter().filter(|id| !fresh.contains(id)) {
                tx.execute(
                    "UPDATE project_roots SET removed_at = ?2 WHERE id = ?1 AND removed_at IS NULL",
                    params![gone.to_string(), now],
                )?;
            }
            for (position, root) in roots.iter().enumerate() {
                let root_id = root.id.to_string();
                if live.contains(&root.id) {
                    tx.execute(
                        "UPDATE project_roots SET alias = ?2, access = ?3, position = ?4, is_git = ?5, git_top_level = ?6, status = ?7, path = ?8
                         WHERE id = ?1",
                        params![
                            root_id,
                            root.alias,
                            root.access.as_str(),
                            position as i64,
                            root.is_git,
                            root.git_top_level,
                            status_str(root.status),
                            root.path
                        ],
                    )?;
                } else {
                    tx.execute(
                        "INSERT INTO project_roots(id, project_id, alias, path, is_git, git_top_level, access, position, status, added_at)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                        params![
                            root_id,
                            id,
                            root.alias,
                            root.path,
                            root.is_git,
                            root.git_top_level,
                            root.access.as_str(),
                            position as i64,
                            status_str(root.status),
                            now
                        ],
                    )?;
                }
            }
            let next = revision + 1;
            tx.execute("UPDATE projects SET roots_revision = ?2, updated_at = ?3 WHERE id = ?1", params![id, next as i64, now])?;
            tx.commit()?;
            Ok(Ok(next))
        })
    }

    /// Persist a folder probe. Returns whether the stored status changed.
    pub fn project_set_root_status(&self, root_id: ProjectRootId, status: MemberStatus) -> Result<bool> {
        self.with(|c| {
            Ok(c.execute(
                "UPDATE project_roots SET status = ?2 WHERE id = ?1 AND removed_at IS NULL AND status != ?2",
                params![root_id.to_string(), status_str(status)],
            )? > 0)
        })
    }

    /// A folder by id, removed ones included (history and thread records resolve tombstones).
    pub fn project_root_get(&self, root_id: ProjectRootId) -> Result<Option<(ProjectId, ProjectRoot, bool)>> {
        self.with(|c| {
            let row = c
                .query_row(
                    "SELECT project_id, id, alias, path, is_git, git_top_level, access, status, removed_at IS NOT NULL
                     FROM project_roots WHERE id = ?1",
                    [root_id.to_string()],
                    |r| Ok((r.get::<_, String>(0)?, row_to_root(r, 1)?, r.get::<_, bool>(8)?)),
                )
                .optional()?;
            row.map(|(project, root, removed)| Ok((crate::parse_uuid(project)?, root, removed))).transpose()
        })
    }
}

fn live_root_ids(c: &Connection, project_id: &str) -> Result<HashSet<ProjectRootId>> {
    let mut st = c.prepare("SELECT id FROM project_roots WHERE project_id = ?1 AND removed_at IS NULL")?;
    let rows = st.query_map([project_id], |r| r.get::<_, String>(0))?;
    let mut ids = HashSet::new();
    for row in rows {
        ids.insert(crate::parse_uuid(row?)?);
    }
    Ok(ids)
}

/// The id exists as a tombstone (or belongs to another project): it can never be revived.
fn tombstoned(c: &Connection, root_id: ProjectRootId) -> Result<bool> {
    Ok(c.query_row("SELECT 1 FROM project_roots WHERE id = ?1", [root_id.to_string()], |_| Ok(())).optional()?.is_some())
}

fn row_to_root(r: &rusqlite::Row<'_>, at: usize) -> rusqlite::Result<ProjectRoot> {
    let access: String = r.get(at + 5)?;
    let status: String = r.get(at + 6)?;
    Ok(ProjectRoot {
        id: crate::parse_uuid(r.get::<_, String>(at)?)?,
        alias: r.get(at + 1)?,
        path: r.get(at + 2)?,
        is_git: r.get(at + 3)?,
        git_top_level: r.get(at + 4)?,
        // An unknown value from a newer build reads as the narrower grant.
        access: RootAccess::parse(&access).unwrap_or_default(),
        status: if status == "missing" { MemberStatus::Missing } else { MemberStatus::Ok },
    })
}

/// Fill `roots` for `projects` with one query. Projects without additions stay empty.
/// One folder record that no longer decodes (a damaged id, for example after a
/// partial write or a hand-edited database) is skipped and logged by its stored
/// id, so it cannot hide every project from the list. Database errors still
/// surface; only the damaged record is isolated, and it stays stored untouched.
pub(crate) fn attach_roots(c: &Connection, projects: &mut [Project]) -> Result<()> {
    if projects.is_empty() {
        return Ok(());
    }
    let mut by_project: HashMap<String, Vec<ProjectRoot>> = HashMap::new();
    let mut st = c.prepare(
        "SELECT project_id, id, alias, path, is_git, git_top_level, access, status FROM project_roots
         WHERE removed_at IS NULL ORDER BY project_id, position",
    )?;
    let rows = st
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, row_to_root(r, 1))))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (project, id, row) in rows {
        match row {
            Ok(root) => by_project.entry(project).or_default().push(root),
            Err(rusqlite::Error::FromSqlConversionFailure(_, _, error)) => {
                tracing::warn!(target: "koko::store", id = %id, %error, "skipped a project folder record that could not be read");
            }
            Err(error) => return Err(error.into()),
        }
    }
    for project in projects.iter_mut() {
        project.roots = by_project.remove(&project.id.to_string()).unwrap_or_default();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    fn root(alias: &str, path: &str) -> ProjectRoot {
        ProjectRoot {
            id: Uuid::new_v4(),
            alias: alias.into(),
            path: path.into(),
            is_git: false,
            git_top_level: None,
            access: RootAccess::ReadOnly,
            status: MemberStatus::Ok,
        }
    }

    fn store_with_project() -> (Store, Project) {
        let store = Store::open_in_memory().unwrap();
        let now = Utc::now();
        let project = Project {
            repo: None,
            repos: Vec::new(),
            id: Uuid::now_v7(),
            name: "Checkout".into(),
            path: "/work/web".into(),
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
            roots: Vec::new(),
            roots_revision: 0,
            worktree_seed: true,
            instructions_offer_dismissed: false,
        };
        store.project_insert(&project).unwrap();
        (store, project)
    }

    #[test]
    fn a_project_without_additions_reads_exactly_as_before() {
        let (store, project) = store_with_project();
        let read = store.project_get(project.id).unwrap().unwrap();
        assert!(read.roots.is_empty());
        assert_eq!(read.roots_revision, 0);
        let json = serde_json::to_value(&read).unwrap();
        assert!(json.get("roots").is_none() && json.get("roots_revision").is_none(), "legacy wire shape: {json}");
    }

    #[test]
    fn apply_saves_in_order_and_bumps_the_revision() {
        let (store, project) = store_with_project();
        let api = root("api", "/srv/api");
        let mut specs = root("specs", "/design/specs");
        specs.access = RootAccess::ReadWrite;
        assert_eq!(store.project_roots_apply(project.id, 0, &[api.clone(), specs.clone()]).unwrap(), Ok(1));
        let read = store.project_get(project.id).unwrap().unwrap();
        assert_eq!(read.roots, vec![api.clone(), specs.clone()]);
        assert_eq!(read.roots_revision, 1);
        assert_eq!(read.path, "/work/web", "the main folder never changes");
        assert_eq!(store.projects_list().unwrap().iter().find(|p| p.id == project.id).unwrap().roots.len(), 2);
    }

    #[test]
    fn one_damaged_folder_record_does_not_block_the_rest() {
        let (store, project) = store_with_project();
        let good = root("api", "/srv/api");
        let damaged = root("specs", "/design/specs");
        store.project_roots_apply(project.id, 0, &[good.clone(), damaged.clone()]).unwrap().unwrap();
        store
            .with(|c| {
                c.execute("UPDATE project_roots SET id = 'damaged' WHERE id = ?1", params![damaged.id.to_string()])?;
                Ok(())
            })
            .unwrap();

        assert_eq!(store.project_get(project.id).unwrap().unwrap().roots, vec![good]);
        assert_eq!(store.projects_list().unwrap().len(), 1, "the project itself still lists");
    }

    #[test]
    fn a_stale_editor_saves_nothing() {
        let (store, project) = store_with_project();
        store.project_roots_apply(project.id, 0, &[root("api", "/srv/api")]).unwrap().unwrap();
        let refused = store.project_roots_apply(project.id, 0, &[]).unwrap();
        assert_eq!(refused, Err(RootsApplyRefused::Stale { revision: 1 }));
        assert_eq!(store.project_get(project.id).unwrap().unwrap().roots.len(), 1, "omitted membership is never a deletion");
    }

    #[test]
    fn removal_leaves_a_tombstone_that_cannot_be_revived() {
        let (store, project) = store_with_project();
        let api = root("api", "/srv/api");
        store.project_roots_apply(project.id, 0, std::slice::from_ref(&api)).unwrap().unwrap();
        assert_eq!(store.project_roots_apply(project.id, 1, &[]).unwrap(), Ok(2));
        let read = store.project_get(project.id).unwrap().unwrap();
        assert!(read.roots.is_empty());
        let (owner, saved, removed) = store.project_root_get(api.id).unwrap().unwrap();
        assert_eq!((owner, saved.path.as_str(), removed), (project.id, "/srv/api", true));
        let revived = store.project_roots_apply(project.id, 2, std::slice::from_ref(&api)).unwrap();
        assert_eq!(revived, Err(RootsApplyRefused::UnknownRoot(api.id)));
        // The same path comes back under a fresh id.
        assert_eq!(store.project_roots_apply(project.id, 2, &[root("api", "/srv/api")]).unwrap(), Ok(3));
    }

    #[test]
    fn a_kept_root_takes_its_new_path_alias_access_and_order() {
        let (store, project) = store_with_project();
        let a = root("api", "/srv/api");
        let b = root("specs", "/design/specs");
        store.project_roots_apply(project.id, 0, &[a.clone(), b.clone()]).unwrap().unwrap();
        let mut moved = a.clone();
        moved.alias = "backend".into();
        moved.access = RootAccess::ReadWrite;
        moved.path = "/elsewhere".into();
        store.project_roots_apply(project.id, 1, &[b.clone(), moved]).unwrap().unwrap();
        let read = store.project_get(project.id).unwrap().unwrap();
        assert_eq!(read.roots[0].id, b.id);
        assert_eq!(
            (read.roots[1].alias.as_str(), read.roots[1].access, read.roots[1].path.as_str()),
            // Locate: the daemon validated the new home, the store records it under the same id.
            ("backend", RootAccess::ReadWrite, "/elsewhere")
        );
    }

    #[test]
    fn project_update_never_touches_the_folder_list() {
        let (store, project) = store_with_project();
        store.project_roots_apply(project.id, 0, &[root("api", "/srv/api")]).unwrap().unwrap();
        // An old client's edit carries no roots at all.
        let mut stale = store.project_get(project.id).unwrap().unwrap();
        stale.roots.clear();
        stale.roots_revision = 0;
        stale.name = "Renamed".into();
        store.project_update(&stale).unwrap();
        let read = store.project_get(project.id).unwrap().unwrap();
        assert_eq!((read.name.as_str(), read.roots.len(), read.roots_revision), ("Renamed", 1, 1));
    }

    #[test]
    fn removing_the_project_removes_its_folders() {
        let (store, project) = store_with_project();
        let api = root("api", "/srv/api");
        store.project_roots_apply(project.id, 0, std::slice::from_ref(&api)).unwrap().unwrap();
        store.project_delete(project.id).unwrap();
        assert!(store.project_root_get(api.id).unwrap().is_none());
        assert_eq!(store.project_roots_apply(project.id, 0, &[]).unwrap(), Err(RootsApplyRefused::NoProject));
    }

    #[test]
    fn upgrading_a_populated_store_keeps_every_project_as_it_was() {
        let conn = Connection::open_in_memory().unwrap();
        crate::schema::migrate_to(&conn, crate::schema::migration_count() - 1).unwrap();
        let (single, group) = (Uuid::now_v7(), Uuid::now_v7());
        let at = "2026-01-01T00:00:00+00:00";
        conn.execute(
            "INSERT INTO projects(id, name, path, is_git, created_at, updated_at) VALUES (?1, 'web', '/work/web', 1, ?2, ?2)",
            params![single.to_string(), at],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO projects(id, name, path, is_git, kind, created_at, updated_at) VALUES (?1, 'grp', '/work/grp', 1, 'group', ?2, ?2)",
            params![group.to_string(), at],
        )
        .unwrap();
        for (position, path) in [".", "api"].iter().enumerate() {
            conn.execute(
                "INSERT INTO project_members(project_id, path, position, status, added_at) VALUES (?1, ?2, ?3, 'ok', ?4)",
                params![group.to_string(), path, position as i64, at],
            )
            .unwrap();
        }
        // Migrating twice (two restarts) is a no-op the second time.
        crate::schema::migrate(&conn).unwrap();
        crate::schema::migrate(&conn).unwrap();
        let store = Store::init(conn).unwrap();
        let web = store.project_get(single).unwrap().unwrap();
        assert_eq!((web.path.as_str(), web.roots.len(), web.roots_revision), ("/work/web", 0, 0));
        let grp = store.project_get(group).unwrap().unwrap();
        assert_eq!(grp.members.iter().map(|m| m.path.as_str()).collect::<Vec<_>>(), [".", "api"]);
        assert!(grp.roots.is_empty());
        // An extended legacy group keeps its members when folders come and go.
        store.project_roots_apply(group, 0, &[root("specs", "/design/specs")]).unwrap().unwrap();
        store.project_roots_apply(group, 1, &[]).unwrap().unwrap();
        let grp = store.project_get(group).unwrap().unwrap();
        assert_eq!((grp.members.len(), grp.roots.len(), grp.id), (2, 0, group));
    }

    #[test]
    fn a_thread_keeps_the_folders_it_started_with() {
        use koko_protocol::{PermissionMode, ProviderInstance, ProviderKind, Thread, ThreadRoot, ThreadStatus};
        let (store, project) = store_with_project();
        let now = Utc::now();
        let started = ThreadRoot {
            root_id: Uuid::new_v4(),
            alias: "docs".into(),
            source_path: "/elsewhere/docs".into(),
            effective_path: "/elsewhere/docs".into(),
            access: RootAccess::ReadOnly,
            is_git: false,
            worktree: None,
            base_branch: None,
        };
        let mut thread = Thread {
            roots: vec![started.clone()],
            id: Uuid::now_v7(),
            project_id: project.id,
            title: "Folders".into(),
            provider: ProviderInstance::default_for(ProviderKind::Codex),
            model: None,
            effort: None,
            permission_mode: PermissionMode::Supervised,
            status: ThreadStatus::Idle,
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
        };
        store.thread_upsert(&thread).unwrap();
        assert_eq!(store.thread_get(thread.id).unwrap().unwrap().roots, vec![started.clone()]);

        // A later write, even one claiming wider access, never changes what the thread was given.
        thread.roots[0].access = RootAccess::ReadWrite;
        thread.title = "Renamed".into();
        store.thread_upsert(&thread).unwrap();
        let read = store.thread_get(thread.id).unwrap().unwrap();
        assert_eq!((read.title.as_str(), read.roots), ("Renamed", vec![started]));
    }
}
