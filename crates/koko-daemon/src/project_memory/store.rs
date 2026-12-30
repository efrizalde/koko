//! The rows behind project memory: `<data_dir>/memory/projects.sqlite`, a file of its own so the
//! experiment never migrates Koko's main database and can be deleted without touching anything else.
//!
//! - `memories`: what is remembered. An edit by the memory rules never rewrites a row; a new version is
//!   inserted and the old row points at it with `superseded_by`.
//! - `lines`: the redacted, cut-down steps of recent turns the rules read. Kept [`LINE_DAYS`] days.

use std::path::Path;

use anyhow::Result;
use chrono::{DateTime, Utc};
use koko_protocol::{ProjectId, ProjectMemoryKind, ThreadId, TurnId};
use rusqlite::{Connection, OptionalExtension, Row, Transaction, params};

use super::wasm::{Draft, Line, Stored};

/// How long a turn's lines are kept: long enough for a command that fails one day and passes the next.
const LINE_DAYS: i64 = 7;
/// Lines of one chat the rules read again after each turn.
const LINE_WINDOW: usize = 300;
/// Rows kept per project. Past it the oldest finished work goes first; rules and decisions stay.
const ROWS_MAX: i64 = 500;
/// Finished work a rule saved and nobody read since is left out after this many days (the memory rules' own limit).
const UNUSED_DAYS: i64 = 60;
const COLUMNS: &str = "id, kind, title, body, automatic, created_at, updated_at, use_count, superseded_by, thread_id";

pub(super) struct Db {
    conn: Connection,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct MemoryRow {
    pub id: i64,
    pub kind: ProjectMemoryKind,
    pub title: String,
    pub body: String,
    pub automatic: bool,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub uses: u64,
    pub superseded_by: Option<i64>,
    pub thread_id: Option<ThreadId>,
}

/// Where a memory came from.
#[derive(Debug, Clone, Copy, Default)]
pub(super) struct Origin {
    pub thread_id: Option<ThreadId>,
    pub turn_id: Option<TurnId>,
    pub automatic: bool,
}

pub(super) fn kind_name(kind: ProjectMemoryKind) -> &'static str {
    match kind {
        ProjectMemoryKind::Preference => "preference",
        ProjectMemoryKind::Decision => "decision",
        ProjectMemoryKind::Fix => "fix",
        ProjectMemoryKind::Goal => "goal",
    }
}

pub(super) fn parse_kind(name: &str) -> Option<ProjectMemoryKind> {
    [ProjectMemoryKind::Preference, ProjectMemoryKind::Decision, ProjectMemoryKind::Fix, ProjectMemoryKind::Goal]
        .into_iter()
        .find(|kind| kind_name(*kind) == name)
}

impl MemoryRow {
    pub fn stored(&self) -> Stored {
        Stored {
            id: self.id,
            kind: kind_name(self.kind).into(),
            title: self.title.clone(),
            body: self.body.clone(),
            automatic: self.automatic,
            at: self.created_at.timestamp(),
            uses: self.uses,
            superseded_by: self.superseded_by.unwrap_or_default(),
        }
    }
}

fn row(row: &Row<'_>) -> rusqlite::Result<MemoryRow> {
    let kind: String = row.get(1)?;
    let time = |at: i64| DateTime::from_timestamp_millis(at).unwrap_or_default();
    Ok(MemoryRow {
        id: row.get(0)?,
        kind: parse_kind(&kind).unwrap_or(ProjectMemoryKind::Goal),
        title: row.get(2)?,
        body: row.get(3)?,
        automatic: row.get(4)?,
        created_at: time(row.get(5)?),
        updated_at: time(row.get(6)?),
        uses: row.get::<_, i64>(7)?.max(0).unsigned_abs(),
        superseded_by: row.get(8)?,
        thread_id: row.get::<_, Option<String>>(9)?.and_then(|id| id.parse().ok()),
    })
}

impl Db {
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(folder) = path.parent() {
            std::fs::create_dir_all(folder)?;
        }
        Self::prepare(Connection::open(path)?)
    }

    fn prepare(conn: Connection) -> Result<Self> {
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        // A deleted memory is overwritten, not only unlinked.
        conn.pragma_update(None, "secure_delete", "ON")?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS memories(
                id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
                automatic INTEGER NOT NULL, thread_id TEXT, turn_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
                use_count INTEGER NOT NULL DEFAULT 0, superseded_by INTEGER);
             CREATE INDEX IF NOT EXISTS memories_newest ON memories(project, superseded_by, created_at);
             CREATE INDEX IF NOT EXISTS memories_replaced ON memories(superseded_by) WHERE superseded_by IS NOT NULL;
             CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(title, body, content='memories', content_rowid='id', tokenize='unicode61');
             CREATE TRIGGER IF NOT EXISTS memories_added AFTER INSERT ON memories BEGIN
                INSERT INTO memories_fts(rowid, title, body) VALUES (new.id, new.title, new.body); END;
             CREATE TRIGGER IF NOT EXISTS memories_removed AFTER DELETE ON memories BEGIN
                INSERT INTO memories_fts(memories_fts, rowid, title, body) VALUES ('delete', old.id, old.title, old.body); END;
             CREATE TRIGGER IF NOT EXISTS memories_edited AFTER UPDATE OF title, body ON memories BEGIN
                INSERT INTO memories_fts(memories_fts, rowid, title, body) VALUES ('delete', old.id, old.title, old.body);
                INSERT INTO memories_fts(rowid, title, body) VALUES (new.id, new.title, new.body); END;
             CREATE TABLE IF NOT EXISTS lines(
                id INTEGER PRIMARY KEY, project TEXT NOT NULL, thread_id TEXT NOT NULL, turn_id TEXT NOT NULL,
                kind TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL);
             CREATE INDEX IF NOT EXISTS lines_thread ON lines(thread_id, id);
             CREATE INDEX IF NOT EXISTS lines_age ON lines(at);
             INSERT INTO memories_fts(memories_fts, rank) VALUES ('secure-delete', 1);",
        )?;
        Ok(Self { conn })
    }

    pub fn transaction(&mut self) -> Result<Transaction<'_>> {
        Ok(self.conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?)
    }

    pub fn conn(&self) -> &Connection {
        &self.conn
    }

    /// Move everything out of the write-ahead log, so text that was just deleted does not wait there.
    pub fn flush(&self) -> Result<()> {
        self.conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))?;
        Ok(())
    }
}

fn collect(conn: &Connection, tail: &str, values: impl rusqlite::Params) -> Result<Vec<MemoryRow>> {
    let mut statement = conn.prepare_cached(&format!("SELECT {COLUMNS} FROM memories WHERE {tail}"))?;
    Ok(statement.query_map(values, row)?.collect::<rusqlite::Result<_>>()?)
}

/// Current memories of a project, newest first.
pub(super) fn current(conn: &Connection, project: ProjectId, limit: usize) -> Result<Vec<MemoryRow>> {
    collect(
        conn,
        "project = ?1 AND superseded_by IS NULL ORDER BY created_at DESC, id DESC LIMIT ?2",
        params![project.to_string(), i64::try_from(limit)?],
    )
}

/// Preferences and decisions, or finished work: the newest current ones.
pub(super) fn newest(conn: &Connection, project: ProjectId, rules: bool, limit: usize) -> Result<Vec<MemoryRow>> {
    let kinds = if rules { "'preference', 'decision'" } else { "'fix', 'goal'" };
    collect(
        conn,
        &format!("project = ?1 AND superseded_by IS NULL AND kind IN ({kinds}) ORDER BY created_at DESC, id DESC LIMIT ?2"),
        params![project.to_string(), i64::try_from(limit)?],
    )
}

pub(super) fn most_used(conn: &Connection, project: ProjectId, limit: usize) -> Result<Vec<MemoryRow>> {
    collect(
        conn,
        "project = ?1 AND superseded_by IS NULL AND use_count > 0 ORDER BY use_count DESC, id DESC LIMIT ?2",
        params![project.to_string(), i64::try_from(limit)?],
    )
}

pub(super) fn get(conn: &Connection, project: ProjectId, id: i64) -> Result<Option<MemoryRow>> {
    Ok(collect(conn, "project = ?1 AND id = ?2", params![project.to_string(), id])?.pop())
}

/// The versions `id` replaced, directly or through a version in between, newest first.
pub(super) fn older(conn: &Connection, id: i64) -> Result<Vec<MemoryRow>> {
    collect(
        conn,
        "id IN (WITH RECURSIVE chain(id) AS (SELECT id FROM memories WHERE superseded_by = ?1
           UNION SELECT memories.id FROM memories JOIN chain ON memories.superseded_by = chain.id) SELECT id FROM chain)
         ORDER BY created_at DESC, id DESC LIMIT 50",
        params![id],
    )
}

/// Candidates for a search: current memories any word matches, without work nobody read for [`UNUSED_DAYS`].
pub(super) fn matching(conn: &Connection, project: ProjectId, expression: &str, limit: usize) -> Result<Vec<MemoryRow>> {
    if expression.is_empty() {
        return Ok(Vec::new());
    }
    collect(
        conn,
        "id IN (SELECT m.id FROM memories_fts f JOIN memories m ON m.id = f.rowid
           WHERE memories_fts MATCH ?2 AND m.project = ?1 AND m.superseded_by IS NULL
             AND NOT (m.automatic AND m.use_count = 0 AND m.created_at < (SELECT max(created_at) FROM memories WHERE project = ?1) - ?4)
           ORDER BY bm25(memories_fts) LIMIT ?3)",
        params![project.to_string(), expression, i64::try_from(limit)?, UNUSED_DAYS * 86_400_000],
    )
}

pub(super) fn mark_used(conn: &Connection, ids: &[i64]) -> Result<()> {
    let mut statement = conn.prepare_cached("UPDATE memories SET use_count = use_count + 1 WHERE id = ?1")?;
    for id in ids {
        statement.execute([id])?;
    }
    Ok(())
}

/// The id a memory is current under now, following its replacements.
fn current_version(conn: &Connection, id: i64) -> Result<i64> {
    let mut id = id;
    // A chain is as long as the times one fact changed; the cap only stops a damaged one.
    for _ in 0..1_000 {
        let next: Option<Option<i64>> =
            conn.query_row("SELECT superseded_by FROM memories WHERE id = ?1", [id], |row| row.get(0)).optional()?;
        match next.flatten() {
            Some(next) => id = next,
            None => break,
        }
    }
    Ok(id)
}

pub(super) fn supersede(conn: &Connection, old: i64, new: i64) -> Result<()> {
    let old = current_version(conn, old)?;
    if old != new {
        conn.execute("UPDATE memories SET superseded_by = ?2 WHERE id = ?1", params![old, new])?;
    }
    Ok(())
}

/// The same title and body, in any version: saying it again changes nothing.
pub(super) fn find_same(conn: &Connection, project: ProjectId, draft: &Draft) -> Result<Option<(i64, bool)>> {
    Ok(conn
        .query_row(
            "SELECT id, superseded_by IS NULL FROM memories WHERE project = ?1 AND title = ?2 AND body = ?3 ORDER BY superseded_by IS NULL DESC, id DESC LIMIT 1",
            params![project.to_string(), draft.title, draft.body],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?)
}

/// Whether a rule already stored this title from this chat and something replaced it since.
pub(super) fn was_replaced(conn: &Connection, project: ProjectId, title: &str, thread_id: ThreadId) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM memories WHERE project = ?1 AND title = ?2 AND thread_id = ?3 AND superseded_by IS NOT NULL)
            AND NOT EXISTS(SELECT 1 FROM memories WHERE project = ?1 AND title = ?2 AND superseded_by IS NULL)",
        params![project.to_string(), title, thread_id.to_string()],
        |row| row.get(0),
    )?)
}

/// Whether the current memory of this title was saved by an agent or edited by the user.
pub(super) fn written_by_hand(conn: &Connection, project: ProjectId, title: &str) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM memories WHERE project = ?1 AND title = ?2 AND superseded_by IS NULL AND NOT automatic)",
        params![project.to_string(), title],
        |row| row.get(0),
    )?)
}

/// Insert a version. A current memory with the same title becomes its older version.
pub(super) fn insert(conn: &Connection, project: ProjectId, draft: &Draft, origin: Origin, now: DateTime<Utc>) -> Result<i64> {
    let previous: Option<i64> = conn
        .query_row(
            "SELECT id FROM memories WHERE project = ?1 AND title = ?2 AND superseded_by IS NULL",
            params![project.to_string(), draft.title],
            |row| row.get(0),
        )
        .optional()?;
    conn.execute(
        "INSERT INTO memories(project, kind, title, body, automatic, thread_id, turn_id, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)",
        params![
            project.to_string(),
            draft.kind,
            draft.title,
            draft.body,
            origin.automatic,
            origin.thread_id.map(|id| id.to_string()),
            origin.turn_id.map(|id| id.to_string()),
            now.timestamp_millis()
        ],
    )?;
    let id = conn.last_insert_rowid();
    if let Some(previous) = previous {
        supersede(conn, previous, id)?;
    }
    Ok(id)
}

/// A user's edit: the row itself changes and stops counting as written by a rule.
pub(super) fn edit(conn: &Connection, id: i64, title: &str, body: &str, now: DateTime<Utc>) -> Result<()> {
    conn.execute(
        "UPDATE memories SET title = ?2, body = ?3, automatic = 0, updated_at = ?4 WHERE id = ?1",
        params![id, title, body, now.timestamp_millis()],
    )?;
    Ok(())
}

/// Delete a memory with every version it replaced, so an outdated one never comes back in its place.
pub(super) fn delete(conn: &Connection, id: i64) -> Result<()> {
    conn.execute(
        "DELETE FROM memories WHERE id = ?1 OR id IN (WITH RECURSIVE chain(id) AS (SELECT id FROM memories WHERE superseded_by = ?1
           UNION SELECT memories.id FROM memories JOIN chain ON memories.superseded_by = chain.id) SELECT id FROM chain)",
        [id],
    )?;
    Ok(())
}

/// Forget what a rule learned from turns that were rewound. What they replaced is current again.
pub(super) fn delete_turns(conn: &Connection, thread_id: ThreadId, turns: &[TurnId]) -> Result<bool> {
    let mut changed = false;
    for turn in turns {
        conn.execute("DELETE FROM lines WHERE thread_id = ?1 AND turn_id = ?2", params![thread_id.to_string(), turn.to_string()])?;
        let mut statement =
            conn.prepare_cached("SELECT id, superseded_by FROM memories WHERE thread_id = ?1 AND turn_id = ?2 AND automatic")?;
        let rows = statement
            .query_map(params![thread_id.to_string(), turn.to_string()], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<Vec<(i64, Option<i64>)>>>()?;
        for (id, next) in rows {
            conn.execute("UPDATE memories SET superseded_by = ?2 WHERE superseded_by = ?1", params![id, next])?;
            conn.execute("DELETE FROM memories WHERE id = ?1", [id])?;
            changed = true;
        }
    }
    Ok(changed)
}

/// The recent lines of a project. Dropped after a delete or an edit, or the next turn would read the
/// same words and save them again.
pub(super) fn drop_lines(conn: &Connection, project: ProjectId) -> Result<()> {
    conn.execute("DELETE FROM lines WHERE project = ?1", [project.to_string()])?;
    Ok(())
}

pub(super) fn drop_all_lines(conn: &Connection) -> Result<()> {
    conn.execute("DELETE FROM lines", [])?;
    Ok(())
}

pub(super) fn drop_thread_lines(conn: &Connection, thread_id: ThreadId) -> Result<()> {
    conn.execute("DELETE FROM lines WHERE thread_id = ?1", [thread_id.to_string()])?;
    Ok(())
}

/// Forget everything about a project. Returns whether there was a memory.
pub(super) fn clear(conn: &Connection, project: ProjectId) -> Result<bool> {
    drop_lines(conn, project)?;
    Ok(conn.execute("DELETE FROM memories WHERE project = ?1", [project.to_string()])? > 0)
}

/// Replace a turn's lines (a resumed turn ends twice), drop old ones, and return the window the rules
/// read: the chat's newest lines, from the start of a turn.
pub(super) fn record_lines(
    conn: &Connection,
    project: ProjectId,
    thread_id: ThreadId,
    turn_id: TurnId,
    lines: &[Line],
    now: DateTime<Utc>,
) -> Result<Vec<Line>> {
    conn.execute("DELETE FROM lines WHERE at < ?1", [now.timestamp_millis() - LINE_DAYS * 86_400_000])?;
    conn.execute("DELETE FROM lines WHERE thread_id = ?1 AND turn_id = ?2", params![thread_id.to_string(), turn_id.to_string()])?;
    let mut statement =
        conn.prepare_cached("INSERT INTO lines(project, thread_id, turn_id, kind, body, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")?;
    for line in lines {
        statement.execute(params![
            project.to_string(),
            thread_id.to_string(),
            turn_id.to_string(),
            line.kind,
            line.body,
            now.timestamp_millis()
        ])?;
    }
    let mut statement = conn.prepare_cached("SELECT turn_id, kind, body FROM lines WHERE thread_id = ?1 ORDER BY id DESC LIMIT ?2")?;
    let mut window = statement
        .query_map(params![thread_id.to_string(), i64::try_from(LINE_WINDOW)? + 1], |row| {
            Ok((row.get::<_, String>(0)?, Line { kind: row.get(1)?, body: row.get(2)? }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if window.len() > LINE_WINDOW {
        // The oldest turn in view is cut somewhere: leave it out, unless it is the only one.
        let cut = window.last().map(|(turn, _)| turn.clone());
        if window.iter().any(|(turn, _)| Some(turn) != cut.as_ref()) {
            window.retain(|(turn, _)| Some(turn) != cut.as_ref());
        }
    }
    window.reverse();
    Ok(window.into_iter().map(|(_, line)| line).collect())
}

pub(super) fn has_lines(conn: &Connection, thread_id: ThreadId, turn_id: TurnId) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM lines WHERE thread_id = ?1 AND turn_id = ?2)",
        params![thread_id.to_string(), turn_id.to_string()],
        |row| row.get(0),
    )?)
}

/// Keep a project under [`ROWS_MAX`]: the oldest finished work goes first.
pub(super) fn prune(conn: &Connection, project: ProjectId) -> Result<()> {
    let rows: i64 = conn.query_row("SELECT count(*) FROM memories WHERE project = ?1", [project.to_string()], |row| row.get(0))?;
    if rows > ROWS_MAX {
        conn.execute(
            "DELETE FROM memories WHERE id IN (SELECT id FROM memories WHERE project = ?1 AND automatic AND kind IN ('goal', 'fix') ORDER BY created_at, id LIMIT ?2)",
            params![project.to_string(), rows - ROWS_MAX],
        )?;
    }
    Ok(())
}

/// Projects with something saved, and how many current memories each has.
pub(super) fn counts(conn: &Connection) -> Result<Vec<(ProjectId, u32)>> {
    let mut statement = conn.prepare_cached("SELECT project, count(*) FROM memories WHERE superseded_by IS NULL GROUP BY project")?;
    let rows =
        statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, u32>(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows.into_iter().filter_map(|(project, count)| Some((project.parse().ok()?, count))).collect())
}
