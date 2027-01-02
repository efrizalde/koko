// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.

//! The Pals database, `<data dir>/pals/pals.sqlite`, ported from the upstream bot tables
//! (`bot_profiles`, `bot_profile_versions`, `bot_session_links`, `bot_runtime_snapshots`,
//! `bot_lifecycle_events`). Kept apart from the main store so Pals never touch its schema.

use std::path::Path;

use chrono::{DateTime, Utc};
use koko_protocol::{PalAttention, PalId, PalProfile, PalStatus, PalVersionSource, PalVersionSummary, ThreadId};
use rusqlite::{Connection, OptionalExtension, params};

use super::PalError;

const SCHEMA: &str = "
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS pals (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    built_in INTEGER NOT NULL DEFAULT 0,
    hidden INTEGER NOT NULL DEFAULT 0,
    pinned INTEGER NOT NULL DEFAULT 0,
    current_version INTEGER NOT NULL,
    canonical_thread_id TEXT,
    attention TEXT,
    avatar_revision INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS pals_one_built_in ON pals(built_in) WHERE built_in = 1;
CREATE TABLE IF NOT EXISTS pal_profile_versions (
    pal_id TEXT NOT NULL REFERENCES pals(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    profile TEXT NOT NULL,
    source TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (pal_id, version)
);
CREATE TABLE IF NOT EXISTS pal_session_links (
    thread_id TEXT PRIMARY KEY,
    pal_id TEXT NOT NULL REFERENCES pals(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    pinned_version INTEGER NOT NULL,
    created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS pal_one_canonical ON pal_session_links(pal_id) WHERE role = 'canonical';
CREATE TABLE IF NOT EXISTS pal_runtime_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id TEXT NOT NULL,
    pal_id TEXT NOT NULL REFERENCES pals(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    identity_hash TEXT NOT NULL,
    user_context_hash TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pal_lifecycle_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pal_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    detail TEXT,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pal_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pal_thread_consultations (
    parent_thread_id TEXT NOT NULL,
    pal_id TEXT NOT NULL REFERENCES pals(id) ON DELETE CASCADE,
    lane_thread_id TEXT NOT NULL,
    last_seen_seq INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (parent_thread_id, pal_id)
);
";

/// What a thread is to its Pal.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LinkRole {
    /// The Pal's one continuous conversation.
    Canonical,
    /// An earlier canonical conversation, kept as searchable history.
    History,
    /// A side thread the user started with the Pal.
    Thread,
    /// A conversation a routine runs in.
    Routine,
    /// The Pal's conversation for one group chat (its "lane").
    Group,
    /// The hidden conversation its nightly learning review and weekly tidy run in.
    Review,
    /// The Pal's conversation for one chat on Slack, Telegram or Discord.
    Channel,
    /// A consultation lane created when the Pal is tagged in a regular thread.
    ThreadConsultation,
}

impl LinkRole {
    fn as_str(self) -> &'static str {
        match self {
            LinkRole::Canonical => "canonical",
            LinkRole::History => "history",
            LinkRole::Thread => "thread",
            LinkRole::Routine => "routine",
            LinkRole::Group => "group",
            LinkRole::Review => "review",
            LinkRole::Channel => "channel",
            LinkRole::ThreadConsultation => "thread_consultation",
        }
    }

    fn parse(value: &str) -> Self {
        match value {
            "canonical" => LinkRole::Canonical,
            "history" => LinkRole::History,
            "routine" => LinkRole::Routine,
            "group" => LinkRole::Group,
            "review" => LinkRole::Review,
            "channel" => LinkRole::Channel,
            "thread_consultation" => LinkRole::ThreadConsultation,
            _ => LinkRole::Thread,
        }
    }
}

/// One row of `pals` with its current profile.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct PalRow {
    pub id: PalId,
    pub status: PalStatus,
    pub built_in: bool,
    pub hidden: bool,
    pub pinned: bool,
    pub version: u32,
    pub canonical_thread_id: Option<ThreadId>,
    pub attention: Option<PalAttention>,
    pub avatar_revision: u32,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub profile: PalProfile,
}

pub(crate) struct PalDb {
    pub(super) conn: Connection,
}

fn status_str(status: PalStatus) -> &'static str {
    match status {
        PalStatus::Active => "active",
        PalStatus::Paused => "paused",
        PalStatus::Error => "error",
        PalStatus::Archived => "archived",
        PalStatus::Deleting => "deleting",
    }
}

fn parse_status(value: &str) -> PalStatus {
    match value {
        "paused" => PalStatus::Paused,
        "error" => PalStatus::Error,
        "archived" => PalStatus::Archived,
        "deleting" => PalStatus::Deleting,
        _ => PalStatus::Active,
    }
}

fn source_str(source: PalVersionSource) -> &'static str {
    match source {
        PalVersionSource::Create => "create",
        PalVersionSource::Edit => "edit",
        PalVersionSource::Folder => "folder",
        PalVersionSource::Duplicate => "duplicate",
    }
}

fn parse_source(value: &str) -> PalVersionSource {
    match value {
        "create" => PalVersionSource::Create,
        "folder" => PalVersionSource::Folder,
        "duplicate" => PalVersionSource::Duplicate,
        _ => PalVersionSource::Edit,
    }
}

fn time(value: &str) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(value).map(|time| time.with_timezone(&Utc)).unwrap_or_default()
}

fn uuid(value: &str) -> Option<uuid::Uuid> {
    uuid::Uuid::parse_str(value).ok()
}

impl From<rusqlite::Error> for PalError {
    fn from(error: rusqlite::Error) -> Self {
        PalError::Internal(format!("Pals database: {error}"))
    }
}

impl From<serde_json::Error> for PalError {
    fn from(error: serde_json::Error) -> Self {
        PalError::Internal(format!("Pals data: {error}"))
    }
}

impl PalDb {
    pub(crate) fn open(path: &Path) -> Result<Self, PalError> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|error| PalError::Internal(format!("Pals folder: {error}")))?;
        }
        let conn = Connection::open(path)?;
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.execute_batch(SCHEMA)?;
        conn.execute_batch(super::groups_store::GROUP_SCHEMA)?;
        conn.execute_batch(super::heartbeat::SCHEMA)?;
        conn.execute_batch(super::learning::LEARNING_SCHEMA)?;
        conn.execute_batch(super::channels::store::CHANNEL_SCHEMA)?;
        super::groups_store::ensure_group_columns(&conn)?;
        Ok(Self { conn })
    }

    #[cfg(test)]
    pub(crate) fn in_memory() -> Result<Self, PalError> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch(SCHEMA)?;
        conn.execute_batch(super::groups_store::GROUP_SCHEMA)?;
        conn.execute_batch(super::heartbeat::SCHEMA)?;
        conn.execute_batch(super::learning::LEARNING_SCHEMA)?;
        conn.execute_batch(super::channels::store::CHANNEL_SCHEMA)?;
        super::groups_store::ensure_group_columns(&conn)?;
        Ok(Self { conn })
    }

    pub(crate) fn meta(&self, key: &str) -> Result<Option<String>, PalError> {
        Ok(self.conn.query_row("SELECT value FROM pal_meta WHERE key = ?1", [key], |row| row.get(0)).optional()?)
    }

    pub(crate) fn set_meta(&self, key: &str, value: &str) -> Result<(), PalError> {
        self.conn.execute(
            "INSERT INTO pal_meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }

    /// Insert a Pal and its first version in one transaction.
    pub(crate) fn insert(&mut self, row: &PalRow, source: PalVersionSource) -> Result<(), PalError> {
        let tx = self.conn.transaction()?;
        tx.execute(
            "INSERT INTO pals (id, status, built_in, hidden, pinned, current_version, canonical_thread_id, attention, avatar_revision, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, NULL, ?7, ?8, ?8)",
            params![
                row.id.to_string(),
                status_str(row.status),
                row.built_in,
                row.hidden,
                row.pinned,
                row.version,
                row.avatar_revision,
                row.created_at.to_rfc3339()
            ],
        )
        .map_err(|error| match error {
            rusqlite::Error::SqliteFailure(failure, _) if failure.code == rusqlite::ErrorCode::ConstraintViolation => {
                PalError::Conflict("The built-in Pal already exists.".into())
            }
            other => other.into(),
        })?;
        tx.execute(
            "INSERT INTO pal_profile_versions (pal_id, version, profile, source, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![row.id.to_string(), row.version, serde_json::to_string(&row.profile)?, source_str(source), row.created_at.to_rfc3339()],
        )?;
        tx.execute(
            "INSERT INTO pal_lifecycle_events (pal_id, kind, detail, created_at) VALUES (?1, 'created', ?2, ?3)",
            params![row.id.to_string(), source_str(source), row.created_at.to_rfc3339()],
        )?;
        tx.commit()?;
        Ok(())
    }

    fn read_row(&self, row: &rusqlite::Row<'_>) -> rusqlite::Result<(String, PalRow)> {
        let id: String = row.get(0)?;
        let attention: Option<String> = row.get(7)?;
        let canonical: Option<String> = row.get(6)?;
        let profile: String = row.get(11)?;
        Ok((
            profile,
            PalRow {
                id: uuid(&id).unwrap_or_default(),
                status: parse_status(&row.get::<_, String>(1)?),
                built_in: row.get(2)?,
                hidden: row.get(3)?,
                pinned: row.get(4)?,
                version: row.get(5)?,
                canonical_thread_id: canonical.as_deref().and_then(uuid),
                attention: attention.and_then(|text| serde_json::from_str(&text).ok()),
                avatar_revision: row.get(8)?,
                created_at: time(&row.get::<_, String>(9)?),
                updated_at: time(&row.get::<_, String>(10)?),
                profile: PalProfile::default(),
            },
        ))
    }

    const SELECT: &str = "SELECT p.id, p.status, p.built_in, p.hidden, p.pinned, p.current_version, p.canonical_thread_id, p.attention,
            p.avatar_revision, p.created_at, p.updated_at, v.profile
         FROM pals p JOIN pal_profile_versions v ON v.pal_id = p.id AND v.version = p.current_version";

    pub(crate) fn list(&self) -> Result<Vec<PalRow>, PalError> {
        let mut statement = self.conn.prepare(&format!("{} ORDER BY p.created_at", Self::SELECT))?;
        let rows = statement.query_map([], |row| self.read_row(row))?;
        let mut pals = Vec::new();
        for row in rows {
            let (profile, mut pal) = row?;
            pal.profile = serde_json::from_str(&profile)?;
            pals.push(pal);
        }
        Ok(pals)
    }

    pub(crate) fn get(&self, id: PalId) -> Result<PalRow, PalError> {
        let found =
            self.conn.query_row(&format!("{} WHERE p.id = ?1", Self::SELECT), [id.to_string()], |row| self.read_row(row)).optional()?;
        let (profile, mut pal) = found.ok_or_else(|| PalError::NotFound("This Pal no longer exists.".into()))?;
        pal.profile = serde_json::from_str(&profile)?;
        Ok(pal)
    }

    /// Store `profile` as the next version when it differs from the current one. Refused
    /// with a conflict when `expected` is not the current version. Returns the new version,
    /// or the current one when nothing changed.
    pub(crate) fn write_version(
        &mut self,
        id: PalId,
        expected: Option<u32>,
        profile: &PalProfile,
        source: PalVersionSource,
    ) -> Result<u32, PalError> {
        let tx = self.conn.transaction()?;
        let (current, stored): (u32, String) = tx
            .query_row(
                "SELECT p.current_version, v.profile FROM pals p JOIN pal_profile_versions v ON v.pal_id = p.id AND v.version = p.current_version WHERE p.id = ?1",
                [id.to_string()],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?
            .ok_or_else(|| PalError::NotFound("This Pal no longer exists.".into()))?;
        if let Some(expected) = expected
            && expected != current
        {
            return Err(PalError::Conflict(format!(
                "This Pal changed since you opened it (version {current}, you had {expected}). Reload and try again."
            )));
        }
        let stored: PalProfile = serde_json::from_str(&stored)?;
        if &stored == profile {
            return Ok(current);
        }
        let next = current + 1;
        let now = Utc::now().to_rfc3339();
        tx.execute(
            "INSERT INTO pal_profile_versions (pal_id, version, profile, source, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![id.to_string(), next, serde_json::to_string(profile)?, source_str(source), now],
        )?;
        tx.execute("UPDATE pals SET current_version = ?2, updated_at = ?3 WHERE id = ?1", params![id.to_string(), next, now])?;
        // Every link follows the new version except kept history (upstream keeps delegation and history pinned).
        tx.execute(
            "UPDATE pal_session_links SET pinned_version = ?2 WHERE pal_id = ?1 AND role != 'history'",
            params![id.to_string(), next],
        )?;
        tx.commit()?;
        Ok(next)
    }

    pub(crate) fn set_flags(&self, id: PalId, hidden: Option<bool>, pinned: Option<bool>) -> Result<(), PalError> {
        let now = Utc::now().to_rfc3339();
        let changed = self.conn.execute(
            "UPDATE pals SET hidden = COALESCE(?2, hidden), pinned = COALESCE(?3, pinned), updated_at = ?4 WHERE id = ?1",
            params![id.to_string(), hidden, pinned, now],
        )?;
        if changed == 0 {
            return Err(PalError::NotFound("This Pal no longer exists.".into()));
        }
        Ok(())
    }

    pub(crate) fn set_status(&self, id: PalId, status: PalStatus) -> Result<(), PalError> {
        let now = Utc::now().to_rfc3339();
        self.conn
            .execute("UPDATE pals SET status = ?2, updated_at = ?3 WHERE id = ?1", params![id.to_string(), status_str(status), now])?;
        self.event(id, status_str(status), None)
    }

    pub(crate) fn set_attention(&self, id: PalId, attention: Option<&PalAttention>) -> Result<(), PalError> {
        let value = attention.map(serde_json::to_string).transpose()?;
        self.conn.execute("UPDATE pals SET attention = ?2 WHERE id = ?1", params![id.to_string(), value])?;
        Ok(())
    }

    pub(crate) fn bump_avatar(&self, id: PalId) -> Result<u32, PalError> {
        self.conn.execute("UPDATE pals SET avatar_revision = avatar_revision + 1 WHERE id = ?1", [id.to_string()])?;
        Ok(self.conn.query_row("SELECT avatar_revision FROM pals WHERE id = ?1", [id.to_string()], |row| row.get(0))?)
    }

    pub(crate) fn delete(&self, id: PalId) -> Result<(), PalError> {
        self.event(id, "deleted", None)?;
        self.conn.execute("DELETE FROM pals WHERE id = ?1", [id.to_string()])?;
        Ok(())
    }

    pub(crate) fn event(&self, id: PalId, kind: &str, detail: Option<&str>) -> Result<(), PalError> {
        self.conn.execute(
            "INSERT INTO pal_lifecycle_events (pal_id, kind, detail, created_at) VALUES (?1, ?2, ?3, ?4)",
            params![id.to_string(), kind, detail, Utc::now().to_rfc3339()],
        )?;
        Ok(())
    }

    pub(crate) fn versions(&self, id: PalId) -> Result<Vec<PalVersionSummary>, PalError> {
        let mut statement =
            self.conn.prepare("SELECT version, source, created_at FROM pal_profile_versions WHERE pal_id = ?1 ORDER BY version DESC")?;
        let rows = statement.query_map([id.to_string()], |row| {
            Ok(PalVersionSummary {
                version: row.get(0)?,
                source: parse_source(&row.get::<_, String>(1)?),
                created_at: time(&row.get::<_, String>(2)?),
            })
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// Link `thread_id` to the Pal. A new canonical link demotes the old one to history.
    pub(crate) fn link(&mut self, id: PalId, thread_id: ThreadId, role: LinkRole) -> Result<(), PalError> {
        let tx = self.conn.transaction()?;
        let version: u32 = tx
            .query_row("SELECT current_version FROM pals WHERE id = ?1", [id.to_string()], |row| row.get(0))
            .optional()?
            .ok_or_else(|| PalError::NotFound("This Pal no longer exists.".into()))?;
        let now = Utc::now().to_rfc3339();
        if role == LinkRole::Canonical {
            tx.execute(
                "UPDATE pal_session_links SET role = 'history' WHERE pal_id = ?1 AND role = 'canonical' AND thread_id != ?2",
                params![id.to_string(), thread_id.to_string()],
            )?;
            if !tx.query_row(
                "SELECT canonical_thread_id IS ?2 FROM pals WHERE id = ?1",
                params![id.to_string(), thread_id.to_string()],
                |r| r.get::<_, bool>(0),
            )? {
                super::heartbeat::reset_chat(&tx, id)?;
            }
            tx.execute(
                "UPDATE pals SET canonical_thread_id = ?2, updated_at = ?3 WHERE id = ?1",
                params![id.to_string(), thread_id.to_string(), now],
            )?;
        }
        tx.execute(
            "INSERT INTO pal_session_links (thread_id, pal_id, role, pinned_version, created_at) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(thread_id) DO UPDATE SET pal_id = excluded.pal_id, role = excluded.role, pinned_version = excluded.pinned_version",
            params![thread_id.to_string(), id.to_string(), role.as_str(), version, now],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub(crate) fn unlink(&self, thread_id: ThreadId) -> Result<(), PalError> {
        if let Some((id, LinkRole::Canonical)) = self.link_of(thread_id)? {
            super::heartbeat::reset_chat(&self.conn, id)?;
        }
        self.conn.execute("UPDATE pals SET canonical_thread_id = NULL WHERE canonical_thread_id = ?1", [thread_id.to_string()])?;
        self.conn.execute("DELETE FROM pal_session_links WHERE thread_id = ?1", [thread_id.to_string()])?;
        Ok(())
    }

    /// The Pal and role of a linked thread.
    pub(crate) fn link_of(&self, thread_id: ThreadId) -> Result<Option<(PalId, LinkRole)>, PalError> {
        let found: Option<(String, String)> = self
            .conn
            .query_row("SELECT pal_id, role FROM pal_session_links WHERE thread_id = ?1", [thread_id.to_string()], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .optional()?;
        Ok(found.and_then(|(pal, role)| uuid(&pal).map(|pal| (pal, LinkRole::parse(&role)))))
    }

    pub(crate) fn consultation_ids(&self) -> Result<std::collections::HashSet<ThreadId>, PalError> {
        let mut statement = self.conn.prepare("SELECT thread_id FROM pal_session_links WHERE role = 'thread_consultation'")?;
        let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
        let mut ids = std::collections::HashSet::new();
        for row in rows {
            if let Some(id) = uuid(&row?) {
                ids.insert(id);
            }
        }
        Ok(ids)
    }

    pub(crate) fn threads(&self, id: PalId) -> Result<Vec<(ThreadId, LinkRole)>, PalError> {
        let mut statement = self.conn.prepare("SELECT thread_id, role FROM pal_session_links WHERE pal_id = ?1 ORDER BY created_at")?;
        let rows = statement.query_map([id.to_string()], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?;
        let mut threads = Vec::new();
        for row in rows {
            let (thread, role) = row?;
            if let Some(thread) = uuid(&thread) {
                threads.push((thread, LinkRole::parse(&role)));
            }
        }
        Ok(threads)
    }

    pub(crate) fn snapshot(
        &self,
        id: PalId,
        thread_id: ThreadId,
        version: u32,
        identity_hash: &str,
        user_context_hash: &str,
        status: &str,
    ) -> Result<(), PalError> {
        self.conn.execute(
            "INSERT INTO pal_runtime_snapshots (thread_id, pal_id, version, identity_hash, user_context_hash, status, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![thread_id.to_string(), id.to_string(), version, identity_hash, user_context_hash, status, Utc::now().to_rfc3339()],
        )?;
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn snapshots(&self, thread_id: ThreadId) -> Result<Vec<(u32, String)>, PalError> {
        let mut statement =
            self.conn.prepare("SELECT version, identity_hash FROM pal_runtime_snapshots WHERE thread_id = ?1 ORDER BY id")?;
        let rows = statement.query_map([thread_id.to_string()], |row| Ok((row.get(0)?, row.get(1)?)))?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    pub(crate) fn thread_consultation_lane(
        &self,
        parent_thread_id: ThreadId,
        pal_id: PalId,
    ) -> Result<Option<(ThreadId, koko_protocol::EventSeq)>, PalError> {
        let found: Option<(String, i64)> = self
            .conn
            .query_row(
                "SELECT lane_thread_id, last_seen_seq FROM pal_thread_consultations WHERE parent_thread_id = ?1 AND pal_id = ?2",
                params![parent_thread_id.to_string(), pal_id.to_string()],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        Ok(found.and_then(|(lane, seq)| uuid(&lane).map(|lane| (lane, seq.max(0)))))
    }

    pub(crate) fn set_thread_consultation_lane(
        &self,
        parent_thread_id: ThreadId,
        pal_id: PalId,
        lane_thread_id: ThreadId,
        last_seen_seq: koko_protocol::EventSeq,
    ) -> Result<(), PalError> {
        let now = Utc::now().to_rfc3339();
        self.conn.execute(
            "INSERT INTO pal_thread_consultations (parent_thread_id, pal_id, lane_thread_id, last_seen_seq, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?5)
             ON CONFLICT(parent_thread_id, pal_id) DO UPDATE SET
                 lane_thread_id = excluded.lane_thread_id,
                 last_seen_seq = excluded.last_seen_seq,
                 updated_at = excluded.updated_at",
            params![parent_thread_id.to_string(), pal_id.to_string(), lane_thread_id.to_string(), last_seen_seq, now],
        )?;
        Ok(())
    }

    pub(crate) fn update_thread_consultation_seen(
        &self,
        parent_thread_id: ThreadId,
        pal_id: PalId,
        last_seen_seq: koko_protocol::EventSeq,
    ) -> Result<(), PalError> {
        let now = Utc::now().to_rfc3339();
        self.conn.execute(
            "UPDATE pal_thread_consultations SET last_seen_seq = ?3, updated_at = ?4 WHERE parent_thread_id = ?1 AND pal_id = ?2",
            params![parent_thread_id.to_string(), pal_id.to_string(), last_seen_seq, now],
        )?;
        Ok(())
    }

    pub(crate) fn delete_thread_consultations_for_parent(&mut self, parent_thread_id: ThreadId) -> Result<Vec<ThreadId>, PalError> {
        let tx = self.conn.transaction()?;
        let lane_ids: Vec<ThreadId> = {
            let mut statement = tx.prepare("SELECT lane_thread_id FROM pal_thread_consultations WHERE parent_thread_id = ?1")?;
            let rows = statement.query_map([parent_thread_id.to_string()], |row| row.get::<_, String>(0))?;
            let mut ids = Vec::new();
            for row in rows {
                if let Some(id) = uuid(&row?) {
                    ids.push(id);
                }
            }
            ids
        };
        tx.execute("DELETE FROM pal_thread_consultations WHERE parent_thread_id = ?1", [parent_thread_id.to_string()])?;
        tx.commit()?;
        Ok(lane_ids)
    }
}
