// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.

//! Chat-app tables in the Pals database, ported from the upstream bot connection store and
//! its companion lanes. Lanes are keyed by the SHA-256 of their route (the upstream
//! `laneKeyHash`): no raw chat or user id is a key here. Delivered messages keep only a
//! hash of the platform message id. Tokens are never in this database.

use chrono::{DateTime, Duration, Utc};
use koko_protocol::{
    PalChannel, PalChannelAudience, PalChannelGroupReplies, PalChannelGuestAccess, PalChannelId, PalChannelProvider, PalChannelSecrets,
    PalChannelStatus, PalId, ThreadId,
};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};

use super::super::PalError;
use super::super::store::PalDb;

pub(crate) const CHANNEL_SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS pal_channels (
    id TEXT PRIMARY KEY,
    pal_id TEXT NOT NULL REFERENCES pals(id) ON DELETE CASCADE,
    provider TEXT NOT NULL,
    label TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 0,
    config TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pal_channel_lanes (
    lane_key_hash TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL REFERENCES pal_channels(id) ON DELETE CASCADE,
    pal_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    shared INTEGER NOT NULL,
    kind TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS pal_channel_lanes_thread ON pal_channel_lanes(thread_id);
CREATE TABLE IF NOT EXISTS pal_channel_deliveries (
    channel_id TEXT NOT NULL REFERENCES pal_channels(id) ON DELETE CASCADE,
    message_hash TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (channel_id, message_hash)
);
";

/// How long a delivered message id is remembered. Platforms redeliver within minutes.
const DELIVERY_KEEP_DAYS: i64 = 7;

/// A connection as the daemon keeps it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ChannelRow {
    pub id: PalChannelId,
    pub pal_id: PalId,
    pub provider: PalChannelProvider,
    pub label: String,
    pub enabled: bool,
    pub owner_user_ids: Vec<String>,
    pub audience: PalChannelAudience,
    pub allowed_user_ids: Vec<String>,
    pub allowed_chat_ids: Vec<String>,
    pub group_replies: PalChannelGroupReplies,
    pub guest_access: PalChannelGuestAccess,
    pub guest_memory: bool,
    pub guest_reply_limit: u32,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// The `config` column: everything about who may talk and how the Pal answers.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct Config {
    #[serde(default)]
    owner_user_ids: Vec<String>,
    #[serde(default)]
    audience: PalChannelAudience,
    #[serde(default)]
    allowed_user_ids: Vec<String>,
    #[serde(default)]
    allowed_chat_ids: Vec<String>,
    #[serde(default)]
    group_replies: PalChannelGroupReplies,
    #[serde(default)]
    guest_access: PalChannelGuestAccess,
    #[serde(default)]
    guest_memory: bool,
    #[serde(default = "default_limit")]
    guest_reply_limit: u32,
}

fn default_limit() -> u32 {
    koko_protocol::PAL_CHANNEL_GUEST_LIMIT_DEFAULT
}

impl ChannelRow {
    fn config(&self) -> Config {
        Config {
            owner_user_ids: self.owner_user_ids.clone(),
            audience: self.audience,
            allowed_user_ids: self.allowed_user_ids.clone(),
            allowed_chat_ids: self.allowed_chat_ids.clone(),
            group_replies: self.group_replies,
            guest_access: self.guest_access,
            guest_memory: self.guest_memory,
            guest_reply_limit: self.guest_reply_limit,
        }
    }

    pub(crate) fn wire(
        &self,
        status: PalChannelStatus,
        status_reason: Option<String>,
        bot_name: Option<String>,
        secrets: PalChannelSecrets,
    ) -> PalChannel {
        PalChannel {
            id: self.id,
            pal_id: self.pal_id,
            provider: self.provider,
            label: self.label.clone(),
            enabled: self.enabled,
            status,
            status_reason,
            bot_name,
            owner_user_ids: self.owner_user_ids.clone(),
            audience: self.audience,
            allowed_user_ids: self.allowed_user_ids.clone(),
            allowed_chat_ids: self.allowed_chat_ids.clone(),
            group_replies: self.group_replies,
            guest_access: self.guest_access,
            guest_memory: self.guest_memory,
            guest_reply_limit: self.guest_reply_limit,
            secrets,
            created_at: self.created_at,
            updated_at: self.updated_at,
        }
    }
}

/// One chat's conversation with the Pal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LaneRow {
    pub lane_key_hash: String,
    pub channel_id: PalChannelId,
    pub pal_id: PalId,
    pub thread_id: ThreadId,
    /// Other people can talk here: the prompt withholds "About you".
    pub shared: bool,
    /// `owner_dm`, `guest_dm` or `group`.
    pub kind: String,
    pub created_at: DateTime<Utc>,
}

fn uuid_col(value: String) -> rusqlite::Result<uuid::Uuid> {
    uuid::Uuid::parse_str(&value)
        .map_err(|error| rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(error)))
}

fn time_col(value: String) -> rusqlite::Result<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(&value)
        .map(|time| time.with_timezone(&Utc))
        .map_err(|error| rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(error)))
}

const CHANNEL_COLUMNS: &str = "id, pal_id, provider, label, enabled, config, created_at, updated_at";

fn channel_from(row: &rusqlite::Row<'_>) -> rusqlite::Result<(ChannelRow, String)> {
    let provider: String = row.get(2)?;
    let config: String = row.get(5)?;
    let provider = PalChannelProvider::parse(&provider).ok_or_else(|| {
        rusqlite::Error::FromSqlConversionFailure(2, rusqlite::types::Type::Text, format!("unknown chat app {provider}").into())
    })?;
    Ok((
        ChannelRow {
            id: uuid_col(row.get(0)?)?,
            pal_id: uuid_col(row.get(1)?)?,
            provider,
            label: row.get(3)?,
            enabled: row.get(4)?,
            owner_user_ids: Vec::new(),
            audience: PalChannelAudience::Owner,
            allowed_user_ids: Vec::new(),
            allowed_chat_ids: Vec::new(),
            group_replies: PalChannelGroupReplies::Mentioned,
            guest_access: PalChannelGuestAccess::AskOwner,
            guest_memory: false,
            guest_reply_limit: default_limit(),
            created_at: time_col(row.get(6)?)?,
            updated_at: time_col(row.get(7)?)?,
        },
        config,
    ))
}

fn with_config((mut row, config): (ChannelRow, String)) -> Result<ChannelRow, PalError> {
    let config: Config = serde_json::from_str(&config)?;
    row.owner_user_ids = config.owner_user_ids;
    row.audience = config.audience;
    row.allowed_user_ids = config.allowed_user_ids;
    row.allowed_chat_ids = config.allowed_chat_ids;
    row.group_replies = config.group_replies;
    row.guest_access = config.guest_access;
    row.guest_memory = config.guest_memory;
    row.guest_reply_limit = config.guest_reply_limit;
    Ok(row)
}

fn lane_from(row: &rusqlite::Row<'_>) -> rusqlite::Result<LaneRow> {
    Ok(LaneRow {
        lane_key_hash: row.get(0)?,
        channel_id: uuid_col(row.get(1)?)?,
        pal_id: uuid_col(row.get(2)?)?,
        thread_id: uuid_col(row.get(3)?)?,
        shared: row.get(4)?,
        kind: row.get(5)?,
        created_at: time_col(row.get(6)?)?,
    })
}

const LANE_COLUMNS: &str = "lane_key_hash, channel_id, pal_id, thread_id, shared, kind, created_at";

impl PalDb {
    pub(crate) fn channels(&self) -> Result<Vec<ChannelRow>, PalError> {
        let mut statement = self.conn.prepare(&format!("SELECT {CHANNEL_COLUMNS} FROM pal_channels ORDER BY created_at, id"))?;
        let rows = statement.query_map([], channel_from)?.collect::<rusqlite::Result<Vec<_>>>()?;
        rows.into_iter().map(with_config).collect()
    }

    pub(crate) fn channel(&self, id: PalChannelId) -> Result<ChannelRow, PalError> {
        let row = self
            .conn
            .query_row(&format!("SELECT {CHANNEL_COLUMNS} FROM pal_channels WHERE id = ?1"), [id.to_string()], channel_from)
            .optional()?;
        match row {
            Some(row) => with_config(row),
            None => Err(PalError::NotFound("That chat app connection no longer exists.".into())),
        }
    }

    pub(crate) fn channel_insert(&self, row: &ChannelRow) -> Result<(), PalError> {
        self.conn.execute(
            "INSERT INTO pal_channels (id, pal_id, provider, label, enabled, config, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                row.id.to_string(),
                row.pal_id.to_string(),
                row.provider.as_str(),
                row.label,
                row.enabled,
                serde_json::to_string(&row.config())?,
                row.created_at.to_rfc3339(),
                row.updated_at.to_rfc3339()
            ],
        )?;
        Ok(())
    }

    pub(crate) fn channel_update(&self, row: &ChannelRow) -> Result<(), PalError> {
        let changed = self.conn.execute(
            "UPDATE pal_channels SET label = ?2, enabled = ?3, config = ?4, updated_at = ?5 WHERE id = ?1",
            params![row.id.to_string(), row.label, row.enabled, serde_json::to_string(&row.config())?, row.updated_at.to_rfc3339()],
        )?;
        if changed == 0 {
            return Err(PalError::NotFound("That chat app connection no longer exists.".into()));
        }
        Ok(())
    }

    pub(crate) fn channel_delete(&self, id: PalChannelId) -> Result<(), PalError> {
        self.conn.execute("DELETE FROM pal_channels WHERE id = ?1", [id.to_string()])?;
        Ok(())
    }

    pub(crate) fn lane(&self, lane_key_hash: &str) -> Result<Option<LaneRow>, PalError> {
        Ok(self
            .conn
            .query_row(&format!("SELECT {LANE_COLUMNS} FROM pal_channel_lanes WHERE lane_key_hash = ?1"), [lane_key_hash], lane_from)
            .optional()?)
    }

    pub(crate) fn lane_of_thread(&self, thread_id: ThreadId) -> Result<Option<LaneRow>, PalError> {
        Ok(self
            .conn
            .query_row(&format!("SELECT {LANE_COLUMNS} FROM pal_channel_lanes WHERE thread_id = ?1"), [thread_id.to_string()], lane_from)
            .optional()?)
    }

    pub(crate) fn lane_put(&self, lane: &LaneRow) -> Result<(), PalError> {
        self.conn.execute(
            "INSERT INTO pal_channel_lanes (lane_key_hash, channel_id, pal_id, thread_id, shared, kind, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(lane_key_hash) DO UPDATE SET thread_id = excluded.thread_id, shared = excluded.shared, kind = excluded.kind",
            params![
                lane.lane_key_hash,
                lane.channel_id.to_string(),
                lane.pal_id.to_string(),
                lane.thread_id.to_string(),
                lane.shared,
                lane.kind,
                lane.created_at.to_rfc3339()
            ],
        )?;
        Ok(())
    }

    /// Record a delivered message; `false` when it was already delivered. Prunes old ids.
    pub(crate) fn delivery_insert(&self, channel_id: PalChannelId, message_hash: &str) -> Result<bool, PalError> {
        let now = Utc::now();
        let inserted = self.conn.execute(
            "INSERT OR IGNORE INTO pal_channel_deliveries (channel_id, message_hash, created_at) VALUES (?1, ?2, ?3)",
            params![channel_id.to_string(), message_hash, now.to_rfc3339()],
        )?;
        if inserted > 0 {
            let cutoff = now - Duration::days(DELIVERY_KEEP_DAYS);
            self.conn.execute("DELETE FROM pal_channel_deliveries WHERE created_at < ?1", [cutoff.to_rfc3339()])?;
        }
        Ok(inserted > 0)
    }
}
