// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.

//! Group chat tables in the Pals database, ported from the upstream `bot_groups`,
//! `bot_group_members` and `bot_group_messages`. Created with `IF NOT EXISTS`, so a
//! database from before groups gains them on its next open; columns added later are
//! added by [`ensure_group_columns`].

use chrono::{DateTime, Utc};
use koko_protocol::{
    PalGroupAttachment, PalGroupAuthor, PalGroupBotSettings, PalGroupId, PalGroupMember, PalGroupMemberStatus, PalGroupMessage,
    PalGroupMessageKind, PalGroupNotice, PalGroupReplyMode, PalGroupSpeakingMode, PalId, ThreadId,
};
use rusqlite::{Connection, OptionalExtension, params};

use super::PalError;
use super::store::PalDb;

pub(crate) const GROUP_SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS pal_groups (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    reply_mode TEXT NOT NULL,
    speaking_mode TEXT NOT NULL,
    group_prompt TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pal_group_members (
    group_id TEXT NOT NULL REFERENCES pal_groups(id) ON DELETE CASCADE,
    pal_id TEXT NOT NULL REFERENCES pals(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    status TEXT NOT NULL,
    settings TEXT NOT NULL DEFAULT '{}',
    last_seen_seq INTEGER NOT NULL DEFAULT 0,
    lane_thread_id TEXT,
    PRIMARY KEY (group_id, pal_id)
);
CREATE INDEX IF NOT EXISTS pal_group_members_lane ON pal_group_members(lane_thread_id);
CREATE TABLE IF NOT EXISTS pal_group_messages (
    id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL REFERENCES pal_groups(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    author_kind TEXT NOT NULL,
    author_pal_id TEXT,
    text TEXT NOT NULL DEFAULT '',
    mentions TEXT NOT NULL DEFAULT '[]',
    mention_all INTEGER NOT NULL DEFAULT 0,
    kind TEXT NOT NULL,
    notice TEXT,
    client_id TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (group_id, seq)
);
CREATE UNIQUE INDEX IF NOT EXISTS pal_group_messages_client ON pal_group_messages(group_id, client_id) WHERE client_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS pal_group_plans (
    id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL REFERENCES pal_groups(id) ON DELETE CASCADE,
    organizer_pal_id TEXT NOT NULL,
    request_seq INTEGER NOT NULL,
    request_text TEXT NOT NULL DEFAULT '',
    request_attachments TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL,
    current_step INTEGER,
    steps TEXT NOT NULL DEFAULT '[]',
    work_dir TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS pal_group_plans_group ON pal_group_plans(group_id, created_at);
CREATE TABLE IF NOT EXISTS pal_group_plan_lanes (
    thread_id TEXT PRIMARY KEY,
    plan_id TEXT NOT NULL,
    group_id TEXT NOT NULL REFERENCES pal_groups(id) ON DELETE CASCADE,
    pal_id TEXT NOT NULL
);
";

/// Columns added after the group tables first shipped: (table, column, definition).
const ADDED_COLUMNS: [(&str, &str, &str); 6] = [
    ("pal_groups", "organizer_pal_id", "TEXT"),
    ("pal_groups", "keep_talking", "INTEGER NOT NULL DEFAULT 0"),
    ("pal_groups", "auto_continue_plan", "INTEGER NOT NULL DEFAULT 0"),
    ("pal_group_messages", "attachments", "TEXT NOT NULL DEFAULT '[]'"),
    ("pal_group_messages", "plan_id", "TEXT"),
    ("pal_group_messages", "files", "TEXT NOT NULL DEFAULT '[]'"),
];

/// Add the columns a database from before them lacks.
pub(crate) fn ensure_group_columns(conn: &Connection) -> rusqlite::Result<()> {
    for (table, column, definition) in ADDED_COLUMNS {
        let mut statement = conn.prepare(&format!("PRAGMA table_info({table})"))?;
        let names = statement.query_map([], |row| row.get::<_, String>(1))?.collect::<Result<Vec<_>, _>>()?;
        if !names.iter().any(|name| name == column) {
            conn.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {column} {definition}"))?;
        }
    }
    Ok(())
}

/// One member of a group, with what only the daemon keeps.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct MemberRow {
    pub pal_id: PalId,
    pub status: PalGroupMemberStatus,
    pub settings: PalGroupBotSettings,
    /// The newest timeline message this Pal's conversation has been given.
    pub last_seen_seq: u64,
    /// The Pal's conversation for this group, once it has spoken.
    pub lane_thread_id: Option<ThreadId>,
}

impl MemberRow {
    pub(crate) fn wire(&self) -> PalGroupMember {
        PalGroupMember { pal_id: self.pal_id, status: self.status, settings: self.settings.clone() }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct GroupRow {
    pub id: PalGroupId,
    pub name: String,
    pub reply_mode: PalGroupReplyMode,
    pub speaking_mode: PalGroupSpeakingMode,
    pub group_prompt: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    /// In answering order.
    pub members: Vec<MemberRow>,
    pub organizer_pal_id: Option<PalId>,
    pub keep_talking: bool,
    pub auto_continue_plan: bool,
}

/// A message to append; `seq`, `id` and the time are assigned on insert.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct NewMessage {
    pub author: PalGroupAuthor,
    pub text: String,
    pub mentions: Vec<PalId>,
    pub mention_all: bool,
    pub kind: PalGroupMessageKind,
    pub notice: Option<PalGroupNotice>,
    pub client_id: Option<uuid::Uuid>,
    pub attachments: Vec<PalGroupAttachment>,
    pub plan_id: Option<uuid::Uuid>,
    pub files: Vec<String>,
}

impl NewMessage {
    /// A message of `kind` by `author`, with nothing else set.
    pub(crate) fn new(author: PalGroupAuthor, kind: PalGroupMessageKind, text: String) -> Self {
        Self {
            author,
            text,
            mentions: Vec::new(),
            mention_all: false,
            kind,
            notice: None,
            client_id: None,
            attachments: Vec::new(),
            plan_id: None,
            files: Vec::new(),
        }
    }

    pub(crate) fn notice(pal_id: PalId, notice: PalGroupNotice, text: String) -> Self {
        Self { notice: Some(notice), ..Self::new(PalGroupAuthor::Pal { pal_id }, PalGroupMessageKind::Notice, text) }
    }
}

fn reply_mode_str(mode: PalGroupReplyMode) -> &'static str {
    match mode {
        PalGroupReplyMode::All => "all",
        PalGroupReplyMode::Mentioned => "mentioned",
    }
}

fn speaking_mode_str(mode: PalGroupSpeakingMode) -> &'static str {
    match mode {
        PalGroupSpeakingMode::Auto => "auto",
        PalGroupSpeakingMode::Sequential => "sequential",
    }
}

fn member_status_str(status: PalGroupMemberStatus) -> &'static str {
    match status {
        PalGroupMemberStatus::Active => "active",
        PalGroupMemberStatus::Inactive => "inactive",
    }
}

fn kind_str(kind: PalGroupMessageKind) -> &'static str {
    match kind {
        PalGroupMessageKind::Message => "message",
        PalGroupMessageKind::Notice => "notice",
        PalGroupMessageKind::RoundEnd => "round_end",
        PalGroupMessageKind::Plan => "plan",
        PalGroupMessageKind::PlanEnd => "plan_end",
    }
}

fn parse_kind(value: &str) -> PalGroupMessageKind {
    match value {
        "notice" => PalGroupMessageKind::Notice,
        "round_end" => PalGroupMessageKind::RoundEnd,
        "plan" => PalGroupMessageKind::Plan,
        "plan_end" => PalGroupMessageKind::PlanEnd,
        _ => PalGroupMessageKind::Message,
    }
}

fn notice_str(notice: PalGroupNotice) -> &'static str {
    super::rounds::notice_code(notice)
}

fn parse_notice(value: &str) -> Option<PalGroupNotice> {
    match value {
        "member_unavailable" => Some(PalGroupNotice::MemberUnavailable),
        "member_failed" => Some(PalGroupNotice::MemberFailed),
        "member_timeout" => Some(PalGroupNotice::MemberTimeout),
        "plan_failed" => Some(PalGroupNotice::PlanFailed),
        "plan_stopped" => Some(PalGroupNotice::PlanStopped),
        _ => None,
    }
}

fn time(value: &str) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(value).map(|time| time.with_timezone(&Utc)).unwrap_or_default()
}

fn uuid(value: &str) -> Option<uuid::Uuid> {
    uuid::Uuid::parse_str(value).ok()
}

fn gone() -> PalError {
    PalError::NotFound("This group no longer exists.".into())
}

const MESSAGE_COLUMNS: &str =
    "id, group_id, seq, author_kind, author_pal_id, text, mentions, mention_all, kind, notice, created_at, attachments, plan_id, files";

fn read_message(row: &rusqlite::Row<'_>) -> rusqlite::Result<PalGroupMessage> {
    let author_kind: String = row.get(3)?;
    let author_pal: Option<String> = row.get(4)?;
    let author = match (author_kind.as_str(), author_pal.as_deref().and_then(uuid)) {
        ("pal", Some(pal_id)) => PalGroupAuthor::Pal { pal_id },
        ("user", _) => PalGroupAuthor::User,
        _ => PalGroupAuthor::System,
    };
    let mentions: String = row.get(6)?;
    let notice: Option<String> = row.get(9)?;
    Ok(PalGroupMessage {
        id: uuid(&row.get::<_, String>(0)?).unwrap_or_default(),
        group_id: uuid(&row.get::<_, String>(1)?).unwrap_or_default(),
        seq: row.get::<_, i64>(2)?.max(0) as u64,
        author,
        text: row.get(5)?,
        mentions: serde_json::from_str(&mentions).unwrap_or_default(),
        mention_all: row.get(7)?,
        kind: parse_kind(&row.get::<_, String>(8)?),
        notice: notice.as_deref().and_then(parse_notice),
        created_at: time(&row.get::<_, String>(10)?),
        attachments: serde_json::from_str(&row.get::<_, String>(11)?).unwrap_or_default(),
        plan_id: row.get::<_, Option<String>>(12)?.as_deref().and_then(uuid),
        files: serde_json::from_str(&row.get::<_, String>(13)?).unwrap_or_default(),
    })
}

impl PalDb {
    fn group_members(&self, group_id: PalGroupId) -> Result<Vec<MemberRow>, PalError> {
        let mut statement = self.conn.prepare(
            "SELECT pal_id, status, settings, last_seen_seq, lane_thread_id FROM pal_group_members WHERE group_id = ?1 ORDER BY position",
        )?;
        let rows = statement.query_map([group_id.to_string()], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, Option<String>>(4)?,
            ))
        })?;
        let mut members = Vec::new();
        for row in rows {
            let (pal, status, settings, seen, lane) = row?;
            let Some(pal_id) = uuid(&pal) else { continue };
            members.push(MemberRow {
                pal_id,
                status: if status == "inactive" { PalGroupMemberStatus::Inactive } else { PalGroupMemberStatus::Active },
                settings: serde_json::from_str(&settings).unwrap_or_default(),
                last_seen_seq: seen.max(0) as u64,
                lane_thread_id: lane.as_deref().and_then(uuid),
            });
        }
        Ok(members)
    }

    fn read_group(&self, row: &rusqlite::Row<'_>) -> rusqlite::Result<GroupRow> {
        let reply: String = row.get(2)?;
        let speaking: String = row.get(3)?;
        Ok(GroupRow {
            id: uuid(&row.get::<_, String>(0)?).unwrap_or_default(),
            name: row.get(1)?,
            reply_mode: if reply == "mentioned" { PalGroupReplyMode::Mentioned } else { PalGroupReplyMode::All },
            speaking_mode: if speaking == "sequential" { PalGroupSpeakingMode::Sequential } else { PalGroupSpeakingMode::Auto },
            group_prompt: row.get(4)?,
            created_at: time(&row.get::<_, String>(5)?),
            updated_at: time(&row.get::<_, String>(6)?),
            members: Vec::new(),
            organizer_pal_id: row.get::<_, Option<String>>(7)?.as_deref().and_then(uuid),
            keep_talking: row.get(8)?,
            auto_continue_plan: row.get(9)?,
        })
    }

    const GROUP_SELECT: &str = "SELECT id, name, reply_mode, speaking_mode, group_prompt, created_at, updated_at, organizer_pal_id, keep_talking, auto_continue_plan FROM pal_groups";

    pub(crate) fn groups(&self) -> Result<Vec<GroupRow>, PalError> {
        let mut statement = self.conn.prepare(&format!("{} ORDER BY updated_at DESC", Self::GROUP_SELECT))?;
        let rows = statement.query_map([], |row| self.read_group(row))?;
        let mut groups = Vec::new();
        for row in rows {
            let mut group = row?;
            group.members = self.group_members(group.id)?;
            groups.push(group);
        }
        Ok(groups)
    }

    pub(crate) fn group(&self, id: PalGroupId) -> Result<GroupRow, PalError> {
        let mut group = self
            .conn
            .query_row(&format!("{} WHERE id = ?1", Self::GROUP_SELECT), [id.to_string()], |row| self.read_group(row))
            .optional()?
            .ok_or_else(gone)?;
        group.members = self.group_members(id)?;
        Ok(group)
    }

    pub(crate) fn group_insert(&mut self, group: &GroupRow) -> Result<(), PalError> {
        let tx = self.conn.transaction()?;
        tx.execute(
            "INSERT INTO pal_groups (id, name, reply_mode, speaking_mode, group_prompt, created_at, updated_at, organizer_pal_id, keep_talking, auto_continue_plan)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?7, ?8, ?9)",
            params![
                group.id.to_string(),
                group.name,
                reply_mode_str(group.reply_mode),
                speaking_mode_str(group.speaking_mode),
                group.group_prompt,
                group.created_at.to_rfc3339(),
                group.organizer_pal_id.map(|id| id.to_string()),
                group.keep_talking,
                group.auto_continue_plan
            ],
        )?;
        for (position, member) in group.members.iter().enumerate() {
            tx.execute(
                "INSERT INTO pal_group_members (group_id, pal_id, position, status, settings) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    group.id.to_string(),
                    member.pal_id.to_string(),
                    position as i64,
                    member_status_str(member.status),
                    serde_json::to_string(&member.settings)?
                ],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub(crate) fn group_update(&self, group: &GroupRow) -> Result<(), PalError> {
        let changed = self.conn.execute(
            "UPDATE pal_groups SET name = ?2, reply_mode = ?3, speaking_mode = ?4, group_prompt = ?5, updated_at = ?6,
             organizer_pal_id = ?7, keep_talking = ?8, auto_continue_plan = ?9 WHERE id = ?1",
            params![
                group.id.to_string(),
                group.name,
                reply_mode_str(group.reply_mode),
                speaking_mode_str(group.speaking_mode),
                group.group_prompt,
                Utc::now().to_rfc3339(),
                group.organizer_pal_id.map(|id| id.to_string()),
                group.keep_talking,
                group.auto_continue_plan
            ],
        )?;
        if changed == 0 {
            return Err(gone());
        }
        Ok(())
    }

    /// Replace the member list. Kept members keep what they have seen and their
    /// conversation; the conversations of removed members are returned.
    pub(crate) fn group_set_members(&mut self, id: PalGroupId, members: &[PalGroupMember]) -> Result<Vec<ThreadId>, PalError> {
        let current = self.group_members(id)?;
        let tx = self.conn.transaction()?;
        let mut removed = Vec::new();
        for old in &current {
            if !members.iter().any(|member| member.pal_id == old.pal_id) {
                removed.extend(old.lane_thread_id);
                tx.execute(
                    "DELETE FROM pal_group_members WHERE group_id = ?1 AND pal_id = ?2",
                    params![id.to_string(), old.pal_id.to_string()],
                )?;
            }
        }
        for (position, member) in members.iter().enumerate() {
            tx.execute(
                "INSERT INTO pal_group_members (group_id, pal_id, position, status, settings) VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(group_id, pal_id) DO UPDATE SET position = excluded.position, status = excluded.status, settings = excluded.settings",
                params![
                    id.to_string(),
                    member.pal_id.to_string(),
                    position as i64,
                    member_status_str(member.status),
                    serde_json::to_string(&member.settings)?
                ],
            )?;
        }
        tx.commit()?;
        Ok(removed)
    }

    /// Delete a group and its timeline, returning its Pals' conversations (plan
    /// step conversations included).
    pub(crate) fn group_delete(&self, id: PalGroupId) -> Result<Vec<ThreadId>, PalError> {
        let mut lanes: Vec<ThreadId> = self.group_members(id)?.into_iter().filter_map(|member| member.lane_thread_id).collect();
        lanes.extend(self.plan_lanes_of_group(id)?);
        let changed = self.conn.execute("DELETE FROM pal_groups WHERE id = ?1", [id.to_string()])?;
        if changed == 0 {
            return Err(gone());
        }
        Ok(lanes)
    }

    /// Append a message as the next `seq`. A `client_id` already posted returns that
    /// message and `false`.
    pub(crate) fn message_append(&mut self, group_id: PalGroupId, message: &NewMessage) -> Result<(PalGroupMessage, bool), PalError> {
        let tx = self.conn.transaction()?;
        if let Some(client_id) = message.client_id {
            let existing = tx
                .query_row(
                    &format!("SELECT {MESSAGE_COLUMNS} FROM pal_group_messages WHERE group_id = ?1 AND client_id = ?2"),
                    params![group_id.to_string(), client_id.to_string()],
                    read_message,
                )
                .optional()?;
            if let Some(existing) = existing {
                return Ok((existing, false));
            }
        }
        let exists: bool =
            tx.query_row("SELECT EXISTS(SELECT 1 FROM pal_groups WHERE id = ?1)", [group_id.to_string()], |row| row.get(0))?;
        if !exists {
            return Err(gone());
        }
        let seq: i64 =
            tx.query_row("SELECT COALESCE(MAX(seq), 0) + 1 FROM pal_group_messages WHERE group_id = ?1", [group_id.to_string()], |row| {
                row.get(0)
            })?;
        let now = Utc::now();
        let id = uuid::Uuid::now_v7();
        let (author_kind, author_pal) = match message.author {
            PalGroupAuthor::User => ("user", None),
            PalGroupAuthor::Pal { pal_id } => ("pal", Some(pal_id.to_string())),
            PalGroupAuthor::System => ("system", None),
        };
        tx.execute(
            "INSERT INTO pal_group_messages (id, group_id, seq, author_kind, author_pal_id, text, mentions, mention_all, kind, notice, client_id, created_at, attachments, plan_id, files)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
            params![
                id.to_string(),
                group_id.to_string(),
                seq,
                author_kind,
                author_pal,
                message.text,
                serde_json::to_string(&message.mentions)?,
                message.mention_all,
                kind_str(message.kind),
                message.notice.map(notice_str),
                message.client_id.map(|client| client.to_string()),
                now.to_rfc3339(),
                serde_json::to_string(&message.attachments)?,
                message.plan_id.map(|plan| plan.to_string()),
                serde_json::to_string(&message.files)?
            ],
        )?;
        tx.execute("UPDATE pal_groups SET updated_at = ?2 WHERE id = ?1", params![group_id.to_string(), now.to_rfc3339()])?;
        tx.commit()?;
        Ok((
            PalGroupMessage {
                id,
                group_id,
                seq: seq.max(0) as u64,
                author: message.author.clone(),
                text: message.text.clone(),
                mentions: message.mentions.clone(),
                mention_all: message.mention_all,
                kind: message.kind,
                notice: message.notice,
                created_at: now,
                attachments: message.attachments.clone(),
                plan_id: message.plan_id,
                files: message.files.clone(),
            },
            true,
        ))
    }

    /// A page of the timeline, oldest first, and whether more lie beyond it in the
    /// direction read: before `before`, after `after`, or the newest page.
    pub(crate) fn messages(
        &self,
        group_id: PalGroupId,
        before: Option<u64>,
        after: Option<u64>,
        limit: u32,
    ) -> Result<(Vec<PalGroupMessage>, bool), PalError> {
        let take = i64::from(limit) + 1;
        let group = group_id.to_string();
        let (sql, cursor, ascending) = match (after, before) {
            (Some(after), _) => (
                format!("SELECT {MESSAGE_COLUMNS} FROM pal_group_messages WHERE group_id = ?1 AND seq > ?2 ORDER BY seq ASC LIMIT ?3"),
                after as i64,
                true,
            ),
            (None, Some(before)) => (
                format!("SELECT {MESSAGE_COLUMNS} FROM pal_group_messages WHERE group_id = ?1 AND seq < ?2 ORDER BY seq DESC LIMIT ?3"),
                before as i64,
                false,
            ),
            (None, None) => (
                format!("SELECT {MESSAGE_COLUMNS} FROM pal_group_messages WHERE group_id = ?1 AND seq <= ?2 ORDER BY seq DESC LIMIT ?3"),
                i64::MAX,
                false,
            ),
        };
        let mut statement = self.conn.prepare(&sql)?;
        let mut messages = statement.query_map(params![group, cursor, take], read_message)?.collect::<Result<Vec<_>, _>>()?;
        let has_more = messages.len() as i64 > i64::from(limit);
        messages.truncate(limit as usize);
        if !ascending {
            messages.reverse();
        }
        Ok((messages, has_more))
    }

    /// Messages and notices after `seq`, oldest first: what a Pal has not seen yet.
    pub(crate) fn messages_since(&self, group_id: PalGroupId, seq: u64) -> Result<Vec<PalGroupMessage>, PalError> {
        let mut statement = self.conn.prepare(&format!(
            "SELECT {MESSAGE_COLUMNS} FROM pal_group_messages WHERE group_id = ?1 AND seq > ?2 AND kind IN ('message', 'notice') ORDER BY seq ASC"
        ))?;
        Ok(statement.query_map(params![group_id.to_string(), seq as i64], read_message)?.collect::<Result<Vec<_>, _>>()?)
    }

    pub(crate) fn last_message(&self, group_id: PalGroupId) -> Result<Option<PalGroupMessage>, PalError> {
        Ok(self
            .conn
            .query_row(
                &format!("SELECT {MESSAGE_COLUMNS} FROM pal_group_messages WHERE group_id = ?1 ORDER BY seq DESC LIMIT 1"),
                [group_id.to_string()],
                read_message,
            )
            .optional()?)
    }

    /// Move a member's seen mark forward, never back.
    pub(crate) fn member_seen(&self, group_id: PalGroupId, pal_id: PalId, seq: u64) -> Result<(), PalError> {
        self.conn.execute(
            "UPDATE pal_group_members SET last_seen_seq = ?3 WHERE group_id = ?1 AND pal_id = ?2 AND last_seen_seq < ?3",
            params![group_id.to_string(), pal_id.to_string(), seq as i64],
        )?;
        Ok(())
    }

    pub(crate) fn member_forget_seen(&self, group_id: PalGroupId, pal_id: PalId) -> Result<(), PalError> {
        self.conn.execute(
            "UPDATE pal_group_members SET last_seen_seq = 0 WHERE group_id = ?1 AND pal_id = ?2",
            params![group_id.to_string(), pal_id.to_string()],
        )?;
        Ok(())
    }

    pub(crate) fn member_set_lane(&self, group_id: PalGroupId, pal_id: PalId, thread_id: Option<ThreadId>) -> Result<(), PalError> {
        self.conn.execute(
            "UPDATE pal_group_members SET lane_thread_id = ?3 WHERE group_id = ?1 AND pal_id = ?2",
            params![group_id.to_string(), pal_id.to_string(), thread_id.map(|thread| thread.to_string())],
        )?;
        Ok(())
    }

    /// The group whose conversation (or plan step conversation) `thread_id` is, and
    /// the Pal speaking there.
    pub(crate) fn group_of_lane(&self, thread_id: ThreadId) -> Result<Option<(PalGroupId, PalId)>, PalError> {
        let mut found: Option<(String, String)> = self
            .conn
            .query_row("SELECT group_id, pal_id FROM pal_group_members WHERE lane_thread_id = ?1", [thread_id.to_string()], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .optional()?;
        if found.is_none() {
            found = self
                .conn
                .query_row("SELECT group_id, pal_id FROM pal_group_plan_lanes WHERE thread_id = ?1", [thread_id.to_string()], |row| {
                    Ok((row.get(0)?, row.get(1)?))
                })
                .optional()?;
        }
        Ok(found.and_then(|(group, pal)| Some((uuid(&group)?, uuid(&pal)?))))
    }
}
