//! Per-machine terminal command history (#113).
//!
//! Rows live only in this machine's database: nothing here is read by the
//! sync, sharing, or export paths. `command` is the text as typed, except
//! secret-like rows, which store only the masked `display_command` form in
//! both fields: the raw secret-looking text is never persisted. Retention
//! is bounded by
//! [`COMMAND_HISTORY_CAP`]: inserting past the cap drops the oldest rows.

use anyhow::Result;
use chrono::{DateTime, Utc};
use koko_protocol::{ProjectId, TerminalId, ThreadId};
use rusqlite::{OptionalExtension, params};

use crate::{Store, parse_time};

/// Most command-history rows kept on one machine.
pub const COMMAND_HISTORY_CAP: usize = 5_000;
/// Most rows one search returns.
pub const COMMAND_HISTORY_MAX_LIMIT: usize = 500;

/// A command as recorded when it starts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewCommandHistory {
    pub terminal_id: TerminalId,
    pub thread_id: Option<ThreadId>,
    pub project_id: Option<ProjectId>,
    pub project_name: Option<String>,
    pub cwd: String,
    pub command: String,
    pub display_command: String,
    pub secret_like: bool,
    pub started_at: DateTime<Utc>,
}

/// One recorded command.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandHistoryRow {
    pub id: i64,
    pub terminal_id: TerminalId,
    pub thread_id: Option<ThreadId>,
    pub project_id: Option<ProjectId>,
    pub project_name: Option<String>,
    pub cwd: String,
    pub command: String,
    pub display_command: String,
    pub secret_like: bool,
    pub exit_code: Option<i32>,
    pub started_at: DateTime<Utc>,
    pub finished_at: Option<DateTime<Utc>>,
}

const HISTORY_COLUMNS: &str =
    "id, terminal_id, thread_id, project_id, project_name, cwd, command, display_command, secret_like, exit_code, started_at, finished_at";

fn history_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<CommandHistoryRow> {
    Ok(CommandHistoryRow {
        id: r.get(0)?,
        terminal_id: crate::parse_uuid(r.get::<_, String>(1)?)?,
        thread_id: r.get::<_, Option<String>>(2)?.map(crate::parse_uuid).transpose()?,
        project_id: r.get::<_, Option<String>>(3)?.map(crate::parse_uuid).transpose()?,
        project_name: r.get(4)?,
        cwd: r.get(5)?,
        command: r.get(6)?,
        display_command: r.get(7)?,
        secret_like: r.get::<_, i64>(8)? != 0,
        exit_code: r.get(9)?,
        started_at: parse_time(r.get::<_, String>(10)?)?,
        finished_at: r.get::<_, Option<String>>(11)?.map(parse_time).transpose()?,
    })
}

fn escape_like(query: &str) -> String {
    query.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_")
}

impl Store {
    /// Record a started command and prune past the retention cap. Returns the row id.
    pub fn command_history_insert(&self, row: &NewCommandHistory) -> Result<i64> {
        // Defense in depth beside the daemon sink: a secret-like row can
        // only ever persist its masked form, whoever built the row.
        let command = if row.secret_like { &row.display_command } else { &row.command };
        self.with(|c| {
            c.execute(
                "INSERT INTO terminal_command_history(terminal_id, thread_id, project_id, project_name, cwd, command, display_command, secret_like, exit_code, started_at, finished_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL, ?9, NULL)",
                params![
                    row.terminal_id.to_string(),
                    row.thread_id.map(|id| id.to_string()),
                    row.project_id.map(|id| id.to_string()),
                    row.project_name,
                    row.cwd,
                    command,
                    row.display_command,
                    i64::from(row.secret_like),
                    row.started_at.to_rfc3339(),
                ],
            )?;
            let id = c.last_insert_rowid();
            c.execute(
                "DELETE FROM terminal_command_history WHERE id NOT IN (SELECT id FROM terminal_command_history ORDER BY id DESC LIMIT ?1)",
                params![COMMAND_HISTORY_CAP as i64],
            )?;
            Ok(id)
        })
    }

    /// Stamp a recorded command's exit. A row already finished keeps its first exit.
    pub fn command_history_finish(&self, id: i64, exit_code: Option<i32>, finished_at: DateTime<Utc>) -> Result<()> {
        self.with(|c| {
            c.execute(
                "UPDATE terminal_command_history SET exit_code = ?2, finished_at = ?3 WHERE id = ?1 AND finished_at IS NULL",
                params![id, exit_code, finished_at.to_rfc3339()],
            )?;
            Ok(())
        })
    }

    /// Search newest first. `query` matches the display text case-insensitively,
    /// so a secret value is never a search oracle;
    /// `project_id` narrows to one project; `allowed_projects` (when set) also
    /// drops rows outside it, for project-attenuated callers.
    pub fn command_history_search(
        &self,
        query: &str,
        project_id: Option<ProjectId>,
        failures_only: bool,
        allowed_projects: Option<&[ProjectId]>,
        limit: usize,
    ) -> Result<Vec<CommandHistoryRow>> {
        let limit = limit.clamp(1, COMMAND_HISTORY_MAX_LIMIT);
        self.with(|c| {
            let mut sql = format!("SELECT {HISTORY_COLUMNS} FROM terminal_command_history WHERE 1 = 1");
            let mut binds: Vec<rusqlite::types::Value> = Vec::new();
            if !query.trim().is_empty() {
                sql.push_str(" AND display_command LIKE ? ESCAPE '\\'");
                binds.push(format!("%{}%", escape_like(query.trim())).into());
            }
            if let Some(project) = project_id {
                sql.push_str(" AND project_id = ?");
                binds.push(project.to_string().into());
            }
            if failures_only {
                sql.push_str(" AND exit_code IS NOT NULL AND exit_code != 0");
            }
            if let Some(allowed) = allowed_projects {
                if allowed.is_empty() {
                    return Ok(Vec::new());
                }
                let marks = vec!["?"; allowed.len()].join(", ");
                sql.push_str(&format!(" AND project_id IN ({marks})"));
                binds.extend(allowed.iter().map(|id| rusqlite::types::Value::from(id.to_string())));
            }
            sql.push_str(" ORDER BY id DESC LIMIT ?");
            binds.push((limit as i64).into());
            let mut statement = c.prepare(&sql)?;
            let rows = statement.query_map(rusqlite::params_from_iter(binds.iter()), history_row)?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    pub fn command_history_count(&self) -> Result<usize> {
        self.with(|c| Ok(c.query_row("SELECT COUNT(*) FROM terminal_command_history", [], |r| r.get::<_, i64>(0))? as usize))
    }

    /// Delete every row, or only rows in `only_projects` when set. Returns how many went.
    pub fn command_history_clear(&self, only_projects: Option<&[ProjectId]>) -> Result<usize> {
        self.with(|c| {
            let deleted = match only_projects {
                None => c.execute("DELETE FROM terminal_command_history", [])?,
                Some([]) => 0,
                Some(projects) => {
                    let marks = vec!["?"; projects.len()].join(", ");
                    let binds: Vec<String> = projects.iter().map(|id| id.to_string()).collect();
                    c.execute(
                        &format!("DELETE FROM terminal_command_history WHERE project_id IN ({marks})"),
                        rusqlite::params_from_iter(binds.iter()),
                    )?
                }
            };
            Ok(deleted)
        })
    }

    /// One row by id (tests and diagnostics). Looks the row up directly, so
    /// a row older than the newest search window is still found.
    pub fn command_history_get(&self, id: i64) -> Result<Option<CommandHistoryRow>> {
        self.with(|c| {
            Ok(c.query_row(&format!("SELECT {HISTORY_COLUMNS} FROM terminal_command_history WHERE id = ?1"), [id], history_row)
                .optional()?)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    fn row(command: &str, project: Option<ProjectId>) -> NewCommandHistory {
        NewCommandHistory {
            terminal_id: Uuid::now_v7(),
            thread_id: None,
            project_id: project,
            project_name: project.map(|_| "demo".to_string()),
            cwd: "/work/demo".into(),
            command: command.into(),
            display_command: command.into(),
            secret_like: false,
            started_at: Utc::now(),
        }
    }

    #[test]
    fn history_records_finishes_searches_and_clears() {
        let store = Store::open_in_memory().unwrap();
        let project = Uuid::now_v7();
        let other = Uuid::now_v7();
        let build = store.command_history_insert(&row("cargo build --release", Some(project))).unwrap();
        let test = store.command_history_insert(&row("cargo test 100%_done", Some(project))).unwrap();
        store.command_history_insert(&row("git status", Some(other))).unwrap();
        store.command_history_finish(build, Some(0), Utc::now()).unwrap();
        store.command_history_finish(test, Some(101), Utc::now()).unwrap();
        // A second finish keeps the first exit.
        store.command_history_finish(test, Some(0), Utc::now()).unwrap();

        let all = store.command_history_search("cargo", None, false, None, 10).unwrap();
        assert_eq!(all.iter().map(|r| r.command.as_str()).collect::<Vec<_>>(), vec!["cargo test 100%_done", "cargo build --release"]);
        assert_eq!(all[0].exit_code, Some(101));
        assert!(all[0].finished_at.is_some());

        // LIKE wildcards in the query match literally.
        let literal = store.command_history_search("100%_done", None, false, None, 10).unwrap();
        assert_eq!(literal.len(), 1);

        let failures = store.command_history_search("", None, true, None, 10).unwrap();
        assert_eq!(failures.iter().map(|r| r.id).collect::<Vec<_>>(), vec![test]);

        let scoped = store.command_history_search("", Some(other), false, None, 10).unwrap();
        assert_eq!(scoped.len(), 1);
        let attenuated = store.command_history_search("", None, false, Some(&[project]), 10).unwrap();
        assert_eq!(attenuated.len(), 2);

        assert_eq!(store.command_history_count().unwrap(), 3);
        assert_eq!(store.command_history_clear(Some(&[other])).unwrap(), 1);
        assert_eq!(store.command_history_clear(None).unwrap(), 2);
        assert_eq!(store.command_history_count().unwrap(), 0);
    }

    #[test]
    fn get_finds_a_row_older_than_the_search_window() {
        let store = Store::open_in_memory().unwrap();
        let first = store.command_history_insert(&row("oldest command", None)).unwrap();
        for _ in 0..COMMAND_HISTORY_MAX_LIMIT {
            store.command_history_insert(&row("newer command", None)).unwrap();
        }
        // The oldest row is outside the newest search window, but it is
        // still stored, so a lookup by id must find it.
        assert!(store.command_history_search("", None, false, None, COMMAND_HISTORY_MAX_LIMIT).unwrap().iter().all(|r| r.id != first));
        assert_eq!(store.command_history_get(first).unwrap().map(|r| r.command), Some("oldest command".to_string()));
        assert_eq!(store.command_history_get(first + 10_000).unwrap(), None);
    }

    #[test]
    fn secret_like_rows_never_store_or_match_the_raw_text() {
        let store = Store::open_in_memory().unwrap();
        let mut secret = row("API_TOKEN=sample-value make", None);
        secret.display_command = "API_TOKEN=•••• make".into();
        secret.secret_like = true;
        let id = store.command_history_insert(&secret).unwrap();
        let stored = store.command_history_get(id).unwrap().unwrap();
        assert_eq!(stored.command, stored.display_command);
        assert!(!stored.command.contains("sample-value"));
        assert!(store.command_history_search("sample-value", None, false, None, 10).unwrap().is_empty());
        assert_eq!(store.command_history_search("API_TOKEN", None, false, None, 10).unwrap().len(), 1);
    }

    #[test]
    fn the_scrub_migration_masks_rows_recorded_with_raw_secret_text() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        // Stop just before the scrub, found by its text so later migrations do not move it.
        let before_scrub = crate::schema::migrations_before("SET command = display_command").unwrap();
        crate::schema::migrate_to(&conn, before_scrub).unwrap();
        conn.execute(
            "INSERT INTO terminal_command_history(terminal_id, cwd, command, display_command, secret_like, started_at)
             VALUES (?1, '/work', 'API_TOKEN=sample-value make', 'API_TOKEN=•••• make', 1, '2026-12-25T00:00:00Z')",
            [Uuid::now_v7().to_string()],
        )
        .unwrap();
        crate::schema::migrate(&conn).unwrap();
        let command: String = conn.query_row("SELECT command FROM terminal_command_history", [], |r| r.get(0)).unwrap();
        assert_eq!(command, "API_TOKEN=•••• make");
    }

    #[test]
    fn the_migration_adds_the_history_table_to_an_existing_database() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::schema::migrate(&conn).unwrap();
        conn.query_row("SELECT COUNT(*) FROM terminal_command_history", [], |r| r.get::<_, i64>(0)).unwrap();
        crate::schema::migrate(&conn).unwrap();
    }
}
