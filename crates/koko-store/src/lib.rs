//! SQLite persistence. One database per daemon, WAL mode, event-sourced threads.
//!
//! The store is synchronous; the daemon wraps calls in `spawn_blocking` when
//! they may take more than a few milliseconds (replays, projections).

mod broker;
mod command_history;
mod command_ledger;
mod find;
mod goal;
mod groups;
mod mcp_app_context;
mod mcp_gateway;
mod media;
mod network;
mod notes;
mod open_work;
mod outbox;
mod pins;
mod pricing;
mod projection;
mod quarantine;
mod reply_preview;
mod roots;
mod schedules;
mod schema;
mod search_fold;
mod secrets;
mod space_replica;
mod spaces;
mod storage;
mod subagent_messages;
mod tasks;
pub mod text;
mod thread_history;
mod transcript_page;
mod visuals;
pub use broker::{LoanRole, LoanRow};
pub use command_history::{COMMAND_HISTORY_CAP, COMMAND_HISTORY_MAX_LIMIT, CommandHistoryRow, NewCommandHistory};
pub use command_ledger::{COMMAND_LEDGER_OUTCOME_CAP, COMMAND_LEDGER_RETENTION_DAYS, COMMAND_LEDGER_ROW_CAP, CommandClaim};
pub use find::{FIND_DEFAULT_LIMIT, FIND_MAX_LIMIT, FIND_MAX_QUERY_CHARS, FindOutcome, FindQuery, output_text};
pub use groups::{GROUP_FOLDER_MEMBER, folder_name, member_display_names};
pub use mcp_app_context::McpAppNote;
pub use mcp_gateway::McpGatewayClaim;
pub use media::{MediaDir, hex_sha256, inline_message, inline_value, is_hash as is_media_hash, payload_refs};
pub use network::{NetworkOpRecord, TokenOrigin, TokenRevoked};
pub use notes::{
    NOTE_BODY_MAX_BYTES, NOTE_RETENTION_DAYS, NOTE_TITLE_MAX_CHARS, NoteError, NoteTarget, checklist as note_checklist,
    preview as note_preview,
};
pub use open_work::{OpenToolCall, OpenWork};
pub use pins::MESSAGE_PINS_MAX;
pub use pricing::{CostEstimate, cache_saved as model_cache_saved, decode_cursor_selection, estimate_cost as estimate_model_cost};
pub use roots::RootsApplyRefused;
pub use schedules::{ScheduleClaim, ScheduleRunBlockEffect, ScheduleRunFinish};
pub use secrets::{SecretMeta, SecretRow};
pub use spaces::SpaceError;
pub use storage::{
    ASSET_SWEEP_GRACE, MEDIA_SWEEP_GRACE, MediaRewriteProgress, NOTHING_TO_RECLAIM_BYTES, ReclaimError, ReclaimPhase, StorageStats,
    SweepReport,
};
pub use tasks::{
    GLOBAL_TASK_PREFIX, NewTask, TASK_BODY_MAX_BYTES, TASK_RETENTION_DAYS, TASK_TITLE_MAX_CHARS, TaskError, TaskPatch, TaskRunPatch,
    TaskRunUpdate, TaskStatusChange, derive_task_prefix, task_link_lines, task_link_source_line, task_set_line_checked,
};
pub use thread_history::{ThreadHistoryMessage, ThreadHistoryReadPage, ThreadHistorySearchPage, ThreadSearchFilters};
pub use transcript_page::{
    WHOLE_TURN_EXTRA_ENTRIES, transcript_entry_bytes, transcript_page, transcript_page_budget_ref, transcript_page_ref,
    transcript_page_ref_with, with_opening_prompt,
};

pub use projection::{
    LARGE_TOOL_OUTPUT_BYTES, TranscriptFold, json_payload_bytes, project_pending_questions, project_provider_usage, project_runtime_tasks,
    project_thread_activity, project_transcript, should_omit_tool_output,
};
pub use quarantine::{QUARANTINE_CAUSE_MAX_BYTES, QUARANTINE_RECORDS_PER_THREAD, QuarantinedEventRecord};

use std::path::Path;
use std::sync::{Arc, Mutex};

use anyhow::{Context, Result};
use chrono::{DateTime, Utc};
use koko_protocol::*;
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use uuid::Uuid;

/// Exact result for one tool invocation at a caller's snapshot boundary.
pub struct SavedToolResult {
    pub output: serde_json::Value,
    pub is_error: bool,
    pub stream: Option<String>,
    pub stream_omitted: bool,
}

/// A turn's tool calls with the sequence each started at, and the pull requests already linked to it.
pub type TurnToolCallsAndLinks = (Vec<(EventSeq, ToolCall)>, Vec<PullRequestLink>);

/// One bounded batch of provider-notice `(seq, data)` pairs, newest first,
/// with the cursor for the next older batch (`None` when exhausted).
pub type ProviderNoticeBatch = (Vec<(EventSeq, Option<serde_json::Value>)>, Option<EventSeq>);

/// A token's stored scopes. A name this build doesn't know (written by a newer daemon, or one an older
/// build used) is skipped, never an error: one unknown scope must not stop the daemon from starting or
/// a client from connecting. Run an older daemon on a newer data folder and it simply lacks that scope.
pub(crate) fn parse_scopes(text: &str) -> Result<Vec<koko_protocol::Scope>> {
    let names: Vec<serde_json::Value> = serde_json::from_str(text)?;
    Ok(names
        .into_iter()
        .filter_map(|name| match serde_json::from_value(name.clone()) {
            Ok(scope) => Some(scope),
            Err(_) => {
                tracing::debug!(%name, "skipping a token scope this daemon doesn't know");
                None
            }
        })
        .collect())
}

pub(crate) fn parse_role(text: Option<&str>) -> Option<koko_protocol::ClientRole> {
    text.and_then(|value| value.parse().ok())
}

pub(crate) fn parse_string_list(text: Option<&str>) -> Result<Option<Vec<String>>> {
    text.map(serde_json::from_str::<Vec<String>>).transpose().map_err(Into::into)
}

fn snake(value: impl serde::Serialize) -> Result<String> {
    Ok(serde_json::to_value(value)?.as_str().ok_or_else(|| anyhow::anyhow!("enum did not serialize as a string"))?.to_owned())
}

/// The persistence boundary for approvals, whoever emits them: an approval
/// event never stores or broadcasts a credential value, neither in the
/// detail a card shows (`ApprovalRequest::redacted_detail`) nor in a secret
/// answer (`ApprovalRequest::redacted_decision`).
fn redact_approval_event(c: &Connection, payload: &mut EventPayload) -> Result<()> {
    match payload {
        EventPayload::ApprovalRequested { approval }
        | EventPayload::UserInputRequested { approval }
        | EventPayload::ApprovalAutoAllowed { approval } => {
            *approval = approval.redacted_detail();
        }
        EventPayload::ApprovalResolved { approval_id, decision, .. } => {
            if matches!(decision, ApprovalDecision::Submit { .. })
                && let Some(approval) = approval_row(c, *approval_id)?
            {
                *decision = approval.0.redacted_decision(decision);
            }
        }
        _ => {}
    }
    Ok(())
}

/// The read side of the same boundary: an approval event stored before
/// detail redaction existed still never reaches a surface with a credential
/// value in it.
fn redact_approval_payload(payload: &mut EventPayload) {
    if let EventPayload::ApprovalRequested { approval }
    | EventPayload::UserInputRequested { approval }
    | EventPayload::ApprovalAutoAllowed { approval } = payload
    {
        *approval = approval.redacted_detail();
    }
}

fn approval_row(c: &Connection, id: ApprovalId) -> Result<Option<(ApprovalRequest, bool)>> {
    Ok(c.query_row("SELECT payload, resolved FROM approvals WHERE id = ?1", [id.to_string()], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?))
    })
    .optional()?
    .map(|(p, resolved)| serde_json::from_str::<ApprovalRequest>(&p).map(|a| (a, resolved)))
    .transpose()?)
}

/// Write the thread's last-turn attention policy (#990). Only the turn
/// lifecycle (and a deadline snooze wake) calls this; a thread upsert never
/// touches the column, so a stale copy cannot undo it.
fn set_last_turn_attention(c: &Connection, thread_id: ThreadId, policy: Option<TurnAttentionPolicy>) -> Result<()> {
    c.execute(
        "UPDATE threads SET last_turn_attention = ?2 WHERE id = ?1",
        params![thread_id.to_string(), policy.map(TurnAttentionPolicy::as_str)],
    )?;
    Ok(())
}

/// Whether this turn is one Koko started to compact an idle thread: its end
/// is not news, however the client that watched it start has since gone.
fn idle_compaction_turn(c: &Connection, thread_id: ThreadId, turn_id: Option<TurnId>) -> Result<bool> {
    let Some(turn_id) = turn_id else { return Ok(false) };
    Ok(c.query_row(
        "SELECT EXISTS (SELECT 1 FROM events WHERE thread_id = ?1 AND turn_id = ?2 AND kind = 'idle_compaction_started')",
        params![thread_id.to_string(), turn_id.to_string()],
        |r| r.get::<_, bool>(0),
    )?)
}

/// Append within the caller's transaction so related state and its observable
/// events share one commit boundary.
fn append_event_in_transaction(
    tx: &Transaction<'_>,
    thread_id: ThreadId,
    turn_id: Option<TurnId>,
    mut payload: EventPayload,
) -> Result<ThreadEvent> {
    let c = tx;
    redact_approval_event(c, &mut payload)?;
    // A list-only field: a row copied from a list or another machine must not write reply text into the log.
    if let EventPayload::ThreadCreated { thread } | EventPayload::ThreadUpdated { thread } = &mut payload {
        thread.latest_reply_preview = None;
        thread.next_turn_target = None;
    }
    let at = Utc::now();
    let kind = payload.kind();
    let serialized = serde_json::to_string(&payload)?;
    c.execute(
        "INSERT INTO events(thread_id, turn_id, at, kind, payload) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![thread_id.to_string(), turn_id.map(|t| t.to_string()), at.to_rfc3339(), kind, serialized],
    )?;
    let seq = c.last_insert_rowid();
    if stamp_runtime_task_sequence(&mut payload, seq) {
        c.execute("UPDATE events SET payload = ?2 WHERE seq = ?1", params![seq, serde_json::to_string(&payload)?])?;
    }
    storage::record_event_media(c, seq, &payload, &at)?;
    // Stamping `change_seq` here (the list cursor) keeps the change trigger from rewriting the row on every event.
    c.execute(
        "UPDATE threads SET last_seq = ?2, change_seq = ?2, updated_at = ?3 WHERE id = ?1",
        params![thread_id.to_string(), seq, at.to_rfc3339()],
    )?;
    match &payload {
        EventPayload::ThreadNotesUpdated { notes } => {
            c.execute(
                "INSERT INTO thread_notes(thread_id, text, revision) VALUES (?1, ?2, ?3)
                 ON CONFLICT(thread_id) DO UPDATE SET text = excluded.text, revision = excluded.revision",
                params![thread_id.to_string(), notes.text, notes.revision],
            )?;
        }
        EventPayload::MessageSteered { message_id, message } => {
            c.execute(
                "INSERT INTO steered_messages(id, thread_id, turn_id, payload) VALUES (?1, ?2, ?3, ?4)",
                params![message_id.to_string(), thread_id.to_string(), turn_id.map(|id| id.to_string()), serde_json::to_string(message)?],
            )?;
            // A queued follow-up that joined the turn leaves the queue in the same append, so a
            // restart can never send it a second time.
            c.execute(
                "UPDATE queued_messages SET pending = 0 WHERE id = ?1 AND thread_id = ?2",
                params![message_id.to_string(), thread_id.to_string()],
            )?;
        }
        EventPayload::MessageQueueUpdated { message } => {
            c.execute(
                "UPDATE queued_messages SET payload = ?3 WHERE id = ?1 AND thread_id = ?2 AND pending = 1",
                params![message.id.to_string(), thread_id.to_string(), serde_json::to_string(message)?],
            )?;
        }
        EventPayload::MessageQueueMoved { message_id, anchor_id } => {
            // The two rows trade queue positions; payloads (text, attachments,
            // edits) ride along untouched. The daemon validated both rows as
            // pending neighbors before appending, so a missing row here means
            // the log and the projection disagree: leave the order as is
            // rather than inventing one.
            let positions = c.query_row(
                "SELECT (SELECT seq FROM queued_messages WHERE id = ?1 AND thread_id = ?3 AND pending = 1),
                            (SELECT seq FROM queued_messages WHERE id = ?2 AND thread_id = ?3 AND pending = 1)",
                params![message_id.to_string(), anchor_id.to_string(), thread_id.to_string()],
                |r| Ok((r.get::<_, Option<i64>>(0)?, r.get::<_, Option<i64>>(1)?)),
            )?;
            if let (Some(moved_seq), Some(anchor_seq)) = positions {
                c.execute("UPDATE queued_messages SET seq = ?2 WHERE id = ?1", params![message_id.to_string(), anchor_seq])?;
                c.execute("UPDATE queued_messages SET seq = ?2 WHERE id = ?1", params![anchor_id.to_string(), moved_seq])?;
            }
        }
        EventPayload::MessageQueueMerged { message, merged_id } => {
            // The merged follow-up keeps the first row's queue position; the
            // absorbed row leaves the queue in the same append, so a crash
            // cannot leave both the merged text and its second half queued.
            c.execute(
                "UPDATE queued_messages SET payload = ?3 WHERE id = ?1 AND thread_id = ?2 AND pending = 1",
                params![message.id.to_string(), thread_id.to_string(), serde_json::to_string(message)?],
            )?;
            c.execute(
                "UPDATE queued_messages SET pending = 0 WHERE id = ?1 AND thread_id = ?2",
                params![merged_id.to_string(), thread_id.to_string()],
            )?;
        }
        EventPayload::MessageQueued { message } => {
            c.execute(
                "INSERT INTO queued_messages(id, thread_id, payload, seq) VALUES (?1, ?2, ?3, ?4)",
                params![message.id.to_string(), thread_id.to_string(), serde_json::to_string(message)?, seq],
            )?;
        }
        EventPayload::MessageRemoved { message_id } | EventPayload::TurnStarted { message_id, .. } => {
            c.execute(
                "UPDATE queued_messages SET pending = 0 WHERE id = ?1 AND thread_id = ?2",
                params![message_id.to_string(), thread_id.to_string()],
            )?;
            // A new turn clears the last turn's attention policy (#990): while
            // it runs there is no finished turn to group by, and its own end
            // sets the policy again.
            if matches!(payload, EventPayload::TurnStarted { .. }) {
                set_last_turn_attention(c, thread_id, None)?;
            }
        }
        EventPayload::TurnCompleted { stop_reason, quiet, .. } => {
            // Persist how this turn asks for the reader (#990), in the same
            // commit as the completion itself, so no disconnect or restart
            // can lose the silent marker and resurface the thread.
            let policy = if *quiet || idle_compaction_turn(c, thread_id, turn_id)? {
                Some(TurnAttentionPolicy::Silent)
            } else if matches!(stop_reason, StopReason::Completed | StopReason::MaxTurns) {
                Some(TurnAttentionPolicy::Notify)
            } else {
                None
            };
            set_last_turn_attention(c, thread_id, policy)?;
        }
        EventPayload::TurnFailed { .. } => {
            // A failure the reader must see clears any silent policy; an
            // idle compaction's failure stays silent, like its completion.
            let policy = idle_compaction_turn(c, thread_id, turn_id)?.then_some(TurnAttentionPolicy::Silent);
            set_last_turn_attention(c, thread_id, policy)?;
        }
        EventPayload::ThreadArchived => {
            c.execute("UPDATE queued_messages SET pending = 0 WHERE thread_id = ?1", [thread_id.to_string()])?;
        }
        EventPayload::MessagePinUpdated { message_id, pinned, pin } => {
            pins::apply_pin_event(c, thread_id, *message_id, *pinned, pin.as_ref())?;
        }
        EventPayload::ThreadGoalUpdated { goal } => {
            goal::apply_goal_event(c, thread_id, goal.as_ref())?;
        }
        EventPayload::SessionCleared { .. } => {
            // The newest clear, for refusing a stop sent from a view older than it (#869). Written in
            // this transaction, so it commits before the event is published and a failed write fails
            // the clear instead of leaving a clear no stale stop can see.
            c.execute(
                "INSERT INTO meta(key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![format!("last_clear_seq:{thread_id}"), seq.to_string()],
            )?;
        }
        _ => {}
    }
    Ok(ThreadEvent { seq, thread_id, turn_id, at, payload })
}

/// One thread as the Older planner sees it (`Store::older_candidates`).
#[derive(Debug, Clone, PartialEq)]
pub struct OlderRow {
    pub thread_id: ThreadId,
    pub project_id: ProjectId,
    pub pinned: bool,
    pub status: ThreadStatus,
    pub keep_out_of_older: bool,
    pub older_at: Option<DateTime<Utc>>,
    /// When its inactivity clock last started: the latest turn, "Move out of Older" or unarchive, else its creation.
    pub active_at: DateTime<Utc>,
    /// Something waits on it: a queued message, a held or queued thread message, or an unanswered request.
    pub waiting: bool,
    /// The person settled it by hand: it stays settled whatever the auto-settle setting says.
    pub settled_manually: bool,
    /// A scheduled check with no reply settled it quietly (`quiet_settled:` meta): it belongs in
    /// Older/Settled at once, not after the inactivity period, until a safeguard lifts it out.
    pub quiet_settled: bool,
    /// Snoozed right now, until a time still ahead or indefinitely: the person asked to be
    /// reminded later, so it never archives on its own while settled.
    pub snoozed: bool,
    /// An enabled schedule keeps this thread for its runs: archiving it would make those runs
    /// fail, so it never archives on its own while settled.
    pub schedule_kept: bool,
}

/// A thread that could owe settle cleanup (`Store::settle_candidates`).
#[derive(Debug, Clone)]
pub struct SettleRow {
    pub thread_id: ThreadId,
    pub project_id: ProjectId,
    pub status: ThreadStatus,
    /// When its latest turn started or ended, else its creation.
    pub active_at: DateTime<Utc>,
    /// Something waits on it: a queued message or an unanswered request.
    pub waiting: bool,
    pub pinned: bool,
    pub keep_out_of_older: bool,
    /// When it settled into the Settled group, by hand or by the auto-settle setting.
    pub older_at: Option<DateTime<Utc>>,
    /// A quiet scheduled check settled it; that alone owes no cleanup.
    pub quiet_settled: bool,
}

/// What removing a project moved to Recently deleted.
#[derive(Debug, Clone, Default)]
pub struct ProjectRemoval {
    pub notes: Vec<methods::NoteSummary>,
    pub tasks: Vec<methods::TaskItemId>,
}

const ACTIVITY_SEQ_SQL: &str = "SELECT seq FROM events WHERE thread_id = ?1
    AND kind IN ('runtime_task_started', 'runtime_task_updated', 'runtime_task_completed', 'provider_session_bound')
    ORDER BY seq DESC LIMIT 1";

type ActivityCache = std::collections::HashMap<ThreadId, (EventSeq, ThreadActivitySummary)>;

#[derive(Clone)]
pub struct Store {
    conn: Arc<Mutex<Connection>>,
    /// `assets/` beside the database; `None` for an in-memory store, which keeps media inline.
    media: Option<MediaDir>,
    /// The database file, for storage stats and compaction.
    path: Option<std::path::PathBuf>,
    activity: Arc<Mutex<ActivityCache>>,
    storage: Arc<storage::StorageState>,
}

/// A row in the auth token table. The raw token is never stored, only its SHA-256.
#[derive(Debug, Clone)]
pub struct TokenRecord {
    pub id: Uuid,
    pub label: String,
    pub scopes: Vec<Scope>,
    pub created_at: DateTime<Utc>,
    pub revoked: bool,
    pub role: Option<ClientRole>,
    pub expires_at: Option<DateTime<Utc>>,
    pub allowed_machines: Option<Vec<String>>,
    pub allowed_projects: Option<Vec<String>>,
}

#[derive(Debug, Clone)]
pub struct TurnUsageRow {
    pub turn_id: TurnId,
    pub thread_id: ThreadId,
    pub provider: ProviderKind,
    pub model: Option<String>,
    pub usage: Usage,
    pub cost_usd: Option<f64>,
    pub duration_ms: u64,
    pub at: DateTime<Utc>,
    /// The turn ended early or was refused: these figures are partial.
    pub partial: bool,
}

/// The first page's side-state reads (`provider_usage_through`, `pending_questions_through`,
/// `provider_commands_through`). Each kind list matches a partial index in `schema.rs`
/// word for word: SQLite uses a partial index only when the query repeats its condition,
/// and without one each read walks the thread's whole event log.
const PROVIDER_USAGE_THROUGH_SQL: &str = "SELECT seq, thread_id, turn_id, at, payload FROM events
     WHERE thread_id = ?1 AND seq <= ?2 AND kind IN ('provider_usage_updated', 'session_transitioned', 'context_rotated')
     ORDER BY seq";
const PENDING_QUESTIONS_THROUGH_SQL: &str = "SELECT seq, thread_id, turn_id, at, payload FROM events
     WHERE thread_id = ?1 AND seq <= ?2 AND kind IN ('async_questions_requested', 'async_questions_answered', 'turn_started', 'workspace_reverted')
     ORDER BY seq";
const PROVIDER_COMMANDS_THROUGH_SQL: &str = "SELECT payload FROM events
     WHERE thread_id = ?1 AND seq <= ?2 AND kind = 'provider_commands_updated'
     ORDER BY seq DESC LIMIT 1";

// Seed limits across all threads in event order. Collect only rowids from the partial
// index above, so SQLite neither scans the whole log nor sorts full payloads by seq.
const PROVIDER_LIMITS_SQL: &str = "SELECT t.provider_kind, e.payload, e.at FROM events e
     JOIN threads t ON t.id = e.thread_id
     WHERE e.seq IN (
         SELECT seq FROM events INDEXED BY events_provider_usage
         WHERE kind IN ('provider_usage_updated', 'session_transitioned', 'context_rotated')
     ) AND e.kind = 'provider_usage_updated' ORDER BY e.seq";

/// Backoff between `event_append` attempts: three retries, bounded so a
/// locked database delays one event by well under a second before the
/// caller quarantines it (#149). The connection's own busy timeout
/// already absorbs most contention; this covers what outlives it.
const EVENT_APPEND_BACKOFF: [std::time::Duration; 3] =
    [std::time::Duration::from_millis(15), std::time::Duration::from_millis(60), std::time::Duration::from_millis(240)];

/// Whether a write failure is worth retrying: another connection holds
/// the database. Constraint, schema and corruption failures are
/// permanent for this payload and must surface immediately.
fn is_transient_write_error(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| {
        matches!(
            cause.downcast_ref::<rusqlite::Error>(),
            Some(rusqlite::Error::SqliteFailure(failure, _))
                if matches!(failure.code, rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked)
        )
    })
}

/// Run `write` until it succeeds, fails permanently, or the bounded
/// backoff schedule is exhausted. The last error is returned as-is.
fn retry_transient_write<T>(
    backoff: &[std::time::Duration],
    is_transient: impl Fn(&anyhow::Error) -> bool,
    mut write: impl FnMut() -> Result<T>,
) -> Result<T> {
    let mut delays = backoff.iter();
    loop {
        match write() {
            Ok(value) => return Ok(value),
            Err(error) => match delays.next() {
                Some(delay) if is_transient(&error) => std::thread::sleep(*delay),
                _ => return Err(error),
            },
        }
    }
}

fn prepare_connection(conn: &Connection) -> Result<()> {
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "synchronous", "NORMAL")?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    // One connection shared by all Store clones. Let repeated maintenance and live
    // thread reads retain up to 16 MiB of pages on demand (negative units are KiB).
    if conn.path().is_some_and(|path| !path.is_empty()) {
        conn.pragma_update(None, "cache_size", -16_384)?;
    }
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    search_fold::register_search_functions(conn)?;
    Ok(())
}

/// SQL for a stored turn this build can read: a known agent kind, a real
/// RFC 3339 timestamp, and canonical turn and thread ids. Anything else
/// (a newer version's agent, a damaged row) is left out of every figure
/// and counted apart, never credited to another agent. `prefix` is the
/// table alias with its dot, or empty.
fn readable_usage_sql(prefix: &str) -> String {
    let kinds = ProviderKind::EVERY.iter().map(|kind| format!("'{}'", kind.as_str())).collect::<Vec<_>>().join(", ");
    let id = |column: &str| {
        format!(
            "(length({prefix}{column}) = 36 AND substr({prefix}{column}, 9, 1) = '-' \
              AND substr({prefix}{column}, 14, 1) = '-' AND substr({prefix}{column}, 19, 1) = '-' \
              AND substr({prefix}{column}, 24, 1) = '-' AND {prefix}{column} NOT GLOB '*[^0-9a-fA-F-]*')"
        )
    };
    format!(
        "({prefix}provider_kind IN ({kinds}) AND {timestamp} AND {turn} AND {thread})",
        timestamp = readable_timestamp_sql(prefix),
        turn = id("turn_id"),
        thread = id("thread_id"),
    )
}

/// The timestamp half of [`readable_usage_sql`]: SQLite normalizes a day
/// like February 30 instead of rejecting it, so the stored day must
/// round-trip, and the stored shape is RFC 3339 with its `T`.
fn readable_timestamp_sql(prefix: &str) -> String {
    format!(
        "(datetime({prefix}at) IS NOT NULL AND substr({prefix}at, 11, 1) = 'T' \
          AND date(substr({prefix}at, 1, 10)) = substr({prefix}at, 1, 10))"
    )
}

/// Why a stored turn cannot be read, for the daemon log.
fn unreadable_reason(turn_id: &str, thread_id: &str, provider_kind: &str, at: &str) -> String {
    if provider_kind.parse::<ProviderKind>().is_err() {
        format!("unknown agent kind '{provider_kind}'")
    } else if chrono::DateTime::parse_from_rfc3339(at).is_err() {
        format!("unparseable timestamp '{at}'")
    } else if turn_id.parse::<uuid::Uuid>().is_err() || turn_id.len() != 36 {
        format!("malformed turn id '{turn_id}'")
    } else {
        format!("malformed thread id '{thread_id}'")
    }
}

impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        storage::clear_reclaim_leftovers(path)?;
        let conn = Connection::open(path).with_context(|| format!("open {}", path.display()))?;
        let mut store = Self::init(conn)?;
        store.media = path.parent().map(|dir| MediaDir::new(dir.join("assets")));
        store.path = Some(path.to_path_buf());
        Ok(store)
    }

    pub fn open_in_memory() -> Result<Self> {
        Self::init(Connection::open_in_memory()?)
    }

    /// Store large media in `dir` instead of inline (an in-memory store has none by default).
    pub fn with_media_dir(mut self, dir: impl Into<std::path::PathBuf>) -> Self {
        self.media = Some(MediaDir::new(dir));
        self
    }

    pub fn media_dir(&self) -> Option<&MediaDir> {
        self.media.as_ref()
    }

    fn init(conn: Connection) -> Result<Self> {
        prepare_connection(&conn)?;
        schema::migrate(&conn)?;
        tasks::ensure_project_prefixes(&conn)?;
        Ok(Self { conn: Arc::new(Mutex::new(conn)), media: None, path: None, activity: Default::default(), storage: Default::default() })
    }

    fn with<T>(&self, f: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        let conn = self.conn.lock().map_err(|_| anyhow::anyhow!("store mutex poisoned"))?;
        f(&conn)
    }

    // ---- tool operation receipts ----

    /// The saved result of an agent tool call that carried an `operation_id`, so a
    /// retry returns it instead of writing twice.
    pub fn operation_receipt<T: serde::de::DeserializeOwned>(
        &self,
        operation_id: OperationId,
        actor: &str,
        operation_kind: &str,
        request: &impl serde::Serialize,
    ) -> Result<Option<T>> {
        let request = serde_json::to_string(request)?;
        self.with(|c| {
            let row = c
                .query_row(
                    "SELECT actor, operation_kind, request, state, response FROM tool_operations WHERE operation_id = ?1",
                    [operation_id.to_string()],
                    |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, String>(3)?,
                            r.get::<_, Option<String>>(4)?,
                        ))
                    },
                )
                .optional()?;
            let Some((stored_actor, stored_kind, stored_request, state, response)) = row else { return Ok(None) };
            if stored_actor != actor || stored_kind != operation_kind || stored_request != request {
                anyhow::bail!("operation id already belongs to a different actor or request");
            }
            if state != "completed" {
                anyhow::bail!(
                    "operation outcome is uncertain after an interrupted daemon write; inspect the current notes and tasks before using a new operation id"
                );
            }
            Ok(Some(serde_json::from_str(&response.ok_or_else(|| anyhow::anyhow!("completed operation has no response"))?)?))
        })
    }

    pub fn operation_begin(
        &self,
        operation_id: OperationId,
        actor: &str,
        operation_kind: &str,
        request: &impl serde::Serialize,
    ) -> Result<()> {
        let now = Utc::now().to_rfc3339();
        self.with(|c| {
            c.execute(
                "INSERT INTO tool_operations(operation_id, actor, operation_kind, request, state, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, 'pending', ?5, ?5)",
                params![operation_id.to_string(), actor, operation_kind, serde_json::to_string(request)?, now],
            )?;
            Ok(())
        })
    }

    pub fn operation_complete<T: serde::Serialize>(&self, operation_id: OperationId, response: &T) -> Result<()> {
        self.with(|c| {
            c.execute(
                "UPDATE tool_operations SET state = 'completed', response = ?2, updated_at = ?3 WHERE operation_id = ?1 AND state = 'pending'",
                params![operation_id.to_string(), serde_json::to_string(response)?, Utc::now().to_rfc3339()],
            )?;
            Ok(())
        })
    }

    /// Forget a pending operation whose write failed before changing anything, so a
    /// retry with the same id runs again instead of reporting an uncertain outcome.
    pub fn operation_abandon(&self, operation_id: OperationId) -> Result<()> {
        self.with(|c| {
            c.execute("DELETE FROM tool_operations WHERE operation_id = ?1 AND state = 'pending'", [operation_id.to_string()])?;
            Ok(())
        })
    }

    // ---- meta ----

    /// Delete cached metadata under a literal prefix.
    pub fn meta_delete_prefix(&self, prefix: &str) -> Result<()> {
        self.with(|c| {
            c.execute("DELETE FROM meta WHERE substr(key, 1, length(?1)) = ?1", [prefix])?;
            Ok(())
        })
    }

    /// Every non-empty meta entry under a literal prefix, by key.
    pub fn meta_list_prefix(&self, prefix: &str) -> Result<Vec<(String, String)>> {
        self.with(|c| {
            let mut statement =
                c.prepare("SELECT key, value FROM meta WHERE substr(key, 1, length(?1)) = ?1 AND value != '' ORDER BY key")?;
            let rows = statement.query_map([prefix], |r| Ok((r.get(0)?, r.get(1)?)))?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    pub fn meta_get(&self, key: &str) -> Result<Option<String>> {
        self.with(|c| Ok(c.query_row("SELECT value FROM meta WHERE key = ?1", [key], |r| r.get(0)).optional()?))
    }

    pub fn meta_set(&self, key: &str, value: &str) -> Result<()> {
        self.with(|c| {
            c.execute(
                "INSERT INTO meta(key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![key, value],
            )?;
            Ok(())
        })
    }

    /// Blank every meta value under `prefix` that equals `value`; returns the count.
    pub fn meta_clear_matching(&self, prefix: &str, value: &str) -> Result<usize> {
        self.with(|c| {
            Ok(c.execute("UPDATE meta SET value = '' WHERE substr(key, 1, length(?1)) = ?1 AND value = ?2", params![prefix, value])?)
        })
    }

    /// Persist related session identities in one SQLite transaction.
    pub fn meta_set_many(&self, values: &[(&str, &str)]) -> Result<()> {
        self.with(|connection| {
            let transaction = connection.unchecked_transaction()?;
            for (key, value) in values {
                transaction.execute(
                    "INSERT INTO meta(key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    params![key, value],
                )?;
            }
            transaction.commit()?;
            Ok(())
        })
    }

    // ---- tokens ----

    pub fn token_insert(&self, id: Uuid, hash: &str, label: &str, scopes: &[Scope]) -> Result<()> {
        self.token_insert_with(id, hash, label, scopes, None, None, None, None)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn token_insert_with(
        &self,
        id: Uuid,
        hash: &str,
        label: &str,
        scopes: &[Scope],
        role: Option<ClientRole>,
        expires_at: Option<DateTime<Utc>>,
        allowed_machines: Option<&[String]>,
        allowed_projects: Option<&[String]>,
    ) -> Result<()> {
        let role = role.map(|r| r.as_str().to_string());
        let expires_at = expires_at.map(|dt| dt.to_rfc3339());
        let allowed_machines = allowed_machines.map(serde_json::to_string).transpose()?;
        let allowed_projects = allowed_projects.map(serde_json::to_string).transpose()?;
        self.with(|c| {
            c.execute(
                "INSERT INTO tokens(id, hash, label, scopes, created_at, revoked, role, expires_at, allowed_machines, allowed_projects) VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6, ?7, ?8, ?9)",
                params![
                    id.to_string(),
                    hash,
                    label,
                    serde_json::to_string(scopes)?,
                    Utc::now().to_rfc3339(),
                    role,
                    expires_at,
                    allowed_machines,
                    allowed_projects,
                ],
            )?;
            Ok(())
        })
    }

    pub fn token_lookup(&self, hash: &str) -> Result<Option<TokenRecord>> {
        self.with(|c| {
            let row = c
                .query_row(
                    "SELECT id, label, scopes, created_at, revoked, role, expires_at, allowed_machines, allowed_projects FROM tokens WHERE hash = ?1",
                    [hash],
                    |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, String>(3)?,
                            r.get::<_, bool>(4)?,
                            r.get::<_, Option<String>>(5)?,
                            r.get::<_, Option<String>>(6)?,
                            r.get::<_, Option<String>>(7)?,
                            r.get::<_, Option<String>>(8)?,
                        ))
                    },
                )
                .optional()?;
            match row {
                None => Ok(None),
                Some((id, label, scopes, created_at, revoked, role, expires_at, allowed_machines, allowed_projects)) => Ok(Some(TokenRecord {
                    id: id.parse()?,
                    label,
                    scopes: parse_scopes(&scopes)?,
                    created_at: created_at.parse()?,
                    revoked,
                    role: parse_role(role.as_deref()),
                    expires_at: expires_at.map(|s| s.parse()).transpose()?,
                    allowed_machines: parse_string_list(allowed_machines.as_deref())?,
                    allowed_projects: parse_string_list(allowed_projects.as_deref())?,
                })),
            }
        })
    }

    pub fn token_is_active(&self, id: Uuid) -> Result<bool> {
        self.with(|c| {
            let row: Option<(bool, Option<String>)> = c
                .query_row("SELECT revoked, expires_at FROM tokens WHERE id = ?1", [id.to_string()], |r| Ok((r.get(0)?, r.get(1)?)))
                .optional()?;
            let Some((revoked, expires_at)) = row else {
                return Ok(false);
            };
            if revoked {
                return Ok(false);
            }
            if let Some(exp) = expires_at {
                let Ok(exp) = exp.parse::<DateTime<Utc>>() else {
                    return Ok(false);
                };
                if exp <= Utc::now() {
                    return Ok(false);
                }
            }
            Ok(true)
        })
    }

    pub fn token_touch(&self, id: Uuid) -> Result<()> {
        self.with(|c| {
            c.execute("UPDATE tokens SET last_used_at = ?1 WHERE id = ?2", params![Utc::now().to_rfc3339(), id.to_string()])?;
            Ok(())
        })
    }

    pub fn tokens_list(&self) -> Result<Vec<methods::TokenInfo>> {
        self.with(|c| {
            let mut st = c.prepare(
                "SELECT id, label, scopes, created_at, last_used_at, revoked, role, expires_at, allowed_machines, allowed_projects FROM tokens ORDER BY created_at",
            )?;
            let rows = st.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, Option<String>>(4)?,
                    r.get::<_, bool>(5)?,
                    r.get::<_, Option<String>>(6)?,
                    r.get::<_, Option<String>>(7)?,
                    r.get::<_, Option<String>>(8)?,
                    r.get::<_, Option<String>>(9)?,
                ))
            })?;
            let mut out = Vec::new();
            for r in rows {
                let (id, label, scopes, created, last, revoked, role, expires_at, allowed_machines, allowed_projects) = r?;
                out.push(methods::TokenInfo {
                    id: id.parse()?,
                    label,
                    scopes: parse_scopes(&scopes)?,
                    created_at: created.parse()?,
                    last_used_at: last.map(|l| l.parse()).transpose()?,
                    revoked,
                    role: parse_role(role.as_deref()),
                    expires_at: expires_at.map(|s| s.parse()).transpose()?,
                    allowed_machines: parse_string_list(allowed_machines.as_deref())?,
                    allowed_projects: parse_string_list(allowed_projects.as_deref())?,
                });
            }
            Ok(out)
        })
    }

    pub fn token_revoke(&self, id: Uuid) -> Result<()> {
        self.with(|c| {
            c.execute("UPDATE tokens SET revoked = 1 WHERE id = ?1", [id.to_string()])?;
            Ok(())
        })
    }

    /// Undo a revocation. Only a revoked token can be restored; returns whether one was.
    pub fn token_restore(&self, id: Uuid) -> Result<bool> {
        self.with(|c| Ok(c.execute("UPDATE tokens SET revoked = 0 WHERE id = ?1 AND revoked = 1", [id.to_string()])? > 0))
    }

    /// Remove a revoked token for good. An active token must be revoked first, so deleting
    /// can never bypass the revocation that reaches the other machines.
    pub fn token_delete(&self, id: Uuid) -> Result<bool> {
        self.with(|c| Ok(c.execute("DELETE FROM tokens WHERE id = ?1 AND revoked = 1", [id.to_string()])? > 0))
    }

    pub fn asset_insert(&self, a: &methods::AssetInfo) -> Result<()> {
        self.with(|c| {
            c.execute(
                "INSERT INTO assets(id, name, media_type, size, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![a.id.to_string(), a.name, a.media_type, a.size as i64, a.created_at.to_rfc3339()],
            )?;
            Ok(())
        })
    }

    pub fn asset_get(&self, id: AssetId) -> Result<Option<methods::AssetInfo>> {
        self.with(|c| {
            c.query_row("SELECT id, name, media_type, size, created_at FROM assets WHERE id = ?1", [id.to_string()], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, i64>(3)?, r.get::<_, String>(4)?))
            })
            .optional()?
            .map(|(id, name, media_type, size, created)| -> Result<methods::AssetInfo> {
                Ok(methods::AssetInfo { id: id.parse()?, name, media_type, size: size as u64, created_at: created.parse()? })
            })
            .transpose()
        })
    }

    pub fn token_count(&self) -> Result<u64> {
        self.with(|c| Ok(c.query_row("SELECT COUNT(*) FROM tokens WHERE revoked = 0", [], |r| r.get::<_, i64>(0))? as u64))
    }

    // ---- projects ----

    pub fn project_insert(&self, p: &Project) -> Result<()> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            tx.execute(
                "INSERT INTO projects(id, name, path, is_git, worktrees_default, created_at, updated_at, brief_in_all_threads, coordinator, space_id,
                    kind, instructions_offer_dismissed, worktree_copy, worktree_seed)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9,
                         CASE WHEN ?1 = ?11 THEN NULL
                              ELSE COALESCE(?10, (SELECT id FROM spaces ORDER BY is_default DESC, position, created_at LIMIT 1)) END,
                         ?12, ?13, ?14, ?15)",
                params![
                    p.id.to_string(),
                    p.name,
                    p.path,
                    p.is_git,
                    p.worktrees_default,
                    p.created_at.to_rfc3339(),
                    p.updated_at.to_rfc3339(),
                    p.brief_in_all_threads,
                    coordinator_json(p)?,
                    p.space_id.map(|id| id.to_string()),
                    FREE_CHAT_PROJECT_ID.to_string(),
                    p.kind.as_str(),
                    p.instructions_offer_dismissed,
                    worktree_copy_json(p)?,
                    p.worktree_seed
                ],
            )?;
            if p.kind == ProjectKind::Group {
                let paths: Vec<String> = p.members.iter().map(|m| m.path.clone()).collect();
                groups::write_members(&tx, p.id, &paths)?;
            }
            // Every project gets a task prefix; an explicit one is kept when it is valid and free.
            tasks::assign_project_prefix(&tx, p.id, &p.name, p.task_prefix.as_deref())?;
            tx.commit()?;
            Ok(())
        })
    }

    pub fn project_update(&self, p: &Project) -> Result<()> {
        self.with(|c| {
            c.execute(
                "UPDATE projects SET name = ?2, path = ?3, is_git = ?4, worktrees_default = ?5, updated_at = ?6, brief_in_all_threads = ?7,
                 coordinator = ?8, instructions_offer_dismissed = ?9, worktree_copy = ?10, worktree_seed = ?11
                 WHERE id = ?1",
                params![
                    p.id.to_string(),
                    p.name,
                    p.path,
                    p.is_git,
                    p.worktrees_default,
                    p.updated_at.to_rfc3339(),
                    p.brief_in_all_threads,
                    coordinator_json(p)?,
                    p.instructions_offer_dismissed,
                    worktree_copy_json(p)?,
                    p.worktree_seed
                ],
            )?;
            Ok(())
        })
    }

    /// Persist a live Git probe without overwriting concurrent project edits.
    /// Returns whether an existing record changed; identical probes stay quiet.
    pub fn project_set_git_status(&self, id: ProjectId, is_git: bool) -> Result<bool> {
        self.with(|c| {
            Ok(c.execute(
                "UPDATE projects SET is_git = ?2, updated_at = ?3 WHERE id = ?1 AND is_git != ?2",
                params![id.to_string(), is_git, Utc::now().to_rfc3339()],
            )? > 0)
        })
    }

    pub fn project_delete(&self, id: ProjectId) -> Result<()> {
        if is_free_chat_project(id) {
            return Err(anyhow::anyhow!("the free-chat workspace cannot be removed"));
        }
        self.with(|c| {
            c.execute("DELETE FROM projects WHERE id = ?1", [id.to_string()])?;
            Ok(())
        })
    }

    pub fn project_get(&self, id: ProjectId) -> Result<Option<Project>> {
        self.with(|c| {
            let project = c.query_row(&format!("{PROJECT_SELECT} WHERE id = ?1"), [id.to_string()], row_to_project).optional()?;
            with_members(c, project)
        })
    }

    pub fn project_by_path(&self, path: &str) -> Result<Option<Project>> {
        self.with(|c| {
            let project = c.query_row(&format!("{PROJECT_SELECT} WHERE path = ?1"), [path], row_to_project).optional()?;
            with_members(c, project)
        })
    }

    pub fn projects_list(&self) -> Result<Vec<Project>> {
        self.with(|c| {
            let mut st = c.prepare(&format!("{PROJECT_SELECT} WHERE id != ?1 ORDER BY name"))?;
            let rows = st.query_map([FREE_CHAT_PROJECT_ID.to_string()], row_to_project)?;
            let mut projects = rows.collect::<Result<Vec<_>, _>>()?;
            groups::attach_members(c, &mut projects)?;
            roots::attach_roots(c, &mut projects)?;
            Ok(projects)
        })
    }

    // ---- threads ----

    pub fn thread_upsert(&self, t: &Thread) -> Result<()> {
        self.with(|c| write_thread(c, t))
    }

    /// Mark a thread with a durable problem state. Status becomes Failed,
    /// except an archived thread stays archived with the marker beside it.
    /// No event is appended, so a damaged log stays byte-identical.
    pub fn thread_mark_problem(&self, id: ThreadId, problem: ThreadProblem) -> Result<()> {
        self.with(|c| {
            c.execute(
                "UPDATE threads SET problem = ?2,
                    status = CASE WHEN status = 'archived' THEN status ELSE 'failed' END
                 WHERE id = ?1",
                params![id.to_string(), problem.as_str()],
            )?;
            Ok(())
        })
    }

    /// Clear a thread's problem marker after its log decoded cleanly again,
    /// as a later build that can read the row would find it. An archived
    /// thread stays archived; any other marked thread returns to Idle. The
    /// status it held before marking is not recorded, so a thread that was
    /// Failed for another reason also returns to Idle. No event is appended.
    pub fn thread_clear_problem(&self, id: ThreadId) -> Result<()> {
        self.with(|c| {
            c.execute(
                "UPDATE threads SET problem = NULL,
                    status = CASE WHEN status = 'archived' THEN status ELSE 'idle' END
                 WHERE id = ?1 AND problem IS NOT NULL",
                params![id.to_string()],
            )?;
            Ok(())
        })
    }

    /// The project's Coordinator thread. Archiving it clears the marker, so a
    /// project's slot is free again once its Coordinator is archived.
    pub fn project_coordinator_thread(&self, project_id: ProjectId) -> Result<Option<Thread>> {
        self.with(|c| {
            Ok(c.query_row(&format!("{THREAD_SELECT} WHERE coordinator_project_id = ?1"), [project_id.to_string()], row_to_thread)
                .optional()?)
        })
    }

    pub fn thread_set_relationships(
        &self,
        thread_id: ThreadId,
        parent_thread_id: Option<ThreadId>,
        coordinator_project_id: Option<ProjectId>,
    ) -> Result<()> {
        self.with(|c| {
            c.execute(
                "UPDATE threads SET parent_thread_id=COALESCE(parent_thread_id,?2), coordinator_project_id=?3 WHERE id=?1",
                params![thread_id.to_string(), parent_thread_id.map(|id| id.to_string()), coordinator_project_id.map(|id| id.to_string()),],
            )?;
            Ok(())
        })
    }

    /// Adopt a native conversation and its history in one transaction. Concurrent
    /// imports return the existing thread, including archived threads.
    pub fn thread_import(&self, thread: Thread, history: Vec<ThreadEvent>) -> Result<(Thread, Vec<ThreadEvent>)> {
        self.thread_import_publishing(thread, history, |_| {})
    }

    /// Import, then publish the stored batch before releasing the connection
    /// that numbered it, so no later event can reach clients first. The
    /// callback must stay cheap and must not read this store back.
    pub fn thread_import_publishing(
        &self,
        mut thread: Thread,
        mut history: Vec<ThreadEvent>,
        publish: impl FnOnce(&[ThreadEvent]),
    ) -> Result<(Thread, Vec<ThreadEvent>)> {
        for event in &mut history {
            self.externalize(&mut event.payload)?;
        }
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            if let Some(existing) = tx
                .query_row(
                    &format!("{THREAD_SELECT} WHERE provider_kind = ?1 AND provider_session_id = ?2 AND provider_instance = ?3 LIMIT 1"),
                    params![thread.provider.kind.as_str(), thread.provider_session_id, thread.provider.instance],
                    row_to_thread,
                )
                .optional()?
            {
                return Ok((existing, Vec::new()));
            }
            write_thread(&tx, &thread)?;
            let mut events = Vec::with_capacity(history.len() + 2);
            events.push(ThreadEvent {
                seq: 0,
                thread_id: thread.id,
                turn_id: None,
                at: thread.created_at,
                payload: EventPayload::ThreadCreated { thread: thread.clone() },
            });
            events.extend(history);
            events.push(ThreadEvent {
                seq: 0,
                thread_id: thread.id,
                turn_id: events.last().and_then(|event| event.turn_id),
                at: thread.updated_at,
                payload: EventPayload::SessionImported {
                    provider: thread.provider.kind,
                    session_id: thread.provider_session_id.clone().unwrap_or_default(),
                },
            });
            for event in &mut events {
                event.thread_id = thread.id;
                let payload = serde_json::to_value(&event.payload)?;
                let kind = payload["kind"].as_str().unwrap_or("unknown");
                tx.execute(
                    "INSERT INTO events(thread_id, turn_id, at, kind, payload) VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![
                        thread.id.to_string(),
                        event.turn_id.map(|id| id.to_string()),
                        event.at.to_rfc3339(),
                        kind,
                        serde_json::to_string(&payload)?
                    ],
                )?;
                event.seq = tx.last_insert_rowid();
                storage::record_event_media(&tx, event.seq, &event.payload, &event.at)?;
            }
            thread.last_seq = events.last().map_or(0, |event| event.seq);
            write_thread(&tx, &thread)?;
            tx.commit()?;
            publish(&events);
            Ok((thread, events))
        })
    }

    pub fn thread_get(&self, id: ThreadId) -> Result<Option<Thread>> {
        self.with(|c| Ok(c.query_row(&format!("{THREAD_SELECT} WHERE id = ?1"), [id.to_string()], row_to_thread).optional()?))
    }

    /// Delete one thread and its history for good (#301: deleting a schedule's sessions). Rows that point
    /// at it without cascading are settled first: children are detached (they stay, as archived by the
    /// caller), inter-thread messages go, and its thread note moves to Recently deleted
    /// as a removed project's notes do. Usage accounting stays: it is the machine's record of spend, not
    /// the conversation. Returns whether the thread was there.
    pub fn thread_delete(&self, id: ThreadId) -> Result<bool> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            let key = id.to_string();
            let title: Option<String> = tx.query_row("SELECT title FROM threads WHERE id = ?1", [&key], |r| r.get(0)).optional()?;
            let Some(title) = title else { return Ok(false) };
            tx.execute(
                "UPDATE notes SET deleted_at = COALESCE(deleted_at, ?2), origin = COALESCE(origin, ?3) WHERE thread_id = ?1",
                params![key, Utc::now().to_rfc3339(), title],
            )?;
            tx.execute("UPDATE threads SET parent_thread_id = NULL WHERE parent_thread_id = ?1", [&key])?;
            tx.execute("DELETE FROM thread_messages WHERE from_thread_id = ?1 OR to_thread_id = ?1", [&key])?;
            tx.execute("DELETE FROM subagent_messages WHERE thread_id = ?1", [&key])?;
            // Per-thread meta (account override, handoff, live identity, …) is keyed `prefix:<id>`.
            tx.execute("DELETE FROM meta WHERE key LIKE '%:' || ?1", [&key])?;
            let changed = tx.execute("DELETE FROM threads WHERE id = ?1", [&key])?;
            tx.commit()?;
            Ok(changed == 1)
        })
    }

    pub fn threads_list(&self, project_id: Option<ProjectId>, include_archived: bool) -> Result<Vec<Thread>> {
        self.with(|c| {
            let mut sql = String::from(THREAD_SELECT);
            let mut clauses = Vec::new();
            if project_id.is_some() {
                clauses.push("project_id = ?1");
            }
            if !include_archived {
                clauses.push("status != 'archived'");
            }
            if !clauses.is_empty() {
                sql.push_str(" WHERE ");
                sql.push_str(&clauses.join(" AND "));
            }
            sql.push_str(" ORDER BY pinned DESC, updated_at DESC");
            let mut st = c.prepare(&sql)?;
            let rows = match project_id {
                Some(p) => known_threads(st.query_map([p.to_string()], row_to_thread)?)?,
                None => known_threads(st.query_map([], row_to_thread)?)?,
            };
            Ok(rows)
        })
    }

    pub fn session_thread_owners(
        &self,
        kind: ProviderKind,
        instance: &str,
        ids: &[&str],
    ) -> Result<std::collections::HashMap<String, ThreadId>> {
        if ids.is_empty() {
            return Ok(Default::default());
        }
        let ids = serde_json::to_string(ids)?;
        let switches = matches!(kind, ProviderKind::Pi | ProviderKind::Omp);
        self.with(|c| {
            let mut st = c.prepare_cached(
                "WITH wanted(id) AS MATERIALIZED (SELECT value FROM json_each(?3)),
                  owners(thread_id, session_id) AS (
                    SELECT id, provider_session_id FROM threads
                    WHERE provider_kind = ?1 AND provider_instance = ?2 AND provider_session_id IN wanted
                    UNION ALL
                    SELECT t.id, old.value
                    FROM meta m JOIN threads t ON t.id = substr(m.key, length('pi_sessions:') + 1)
                    JOIN json_each(CASE WHEN json_valid(m.value) THEN m.value ELSE '{}' END, '$.earlier') old
                    WHERE ?4 AND m.key >= 'pi_sessions:' AND m.key < 'pi_sessions;'
                      AND t.provider_kind = ?1 AND t.provider_instance = ?2 AND old.type = 'text' AND old.value IN wanted
                    UNION ALL
                    SELECT substr(m.key, length('cleared_sessions:') + 1), item.value ->> 1
                    FROM meta m
                    JOIN json_each(CASE WHEN json_valid(m.value) THEN m.value ELSE '[]' END) item
                    WHERE m.key >= 'cleared_sessions:' AND m.key < 'cleared_sessions;' AND item.type = 'array'
                      AND (CASE WHEN item.type = 'array' THEN item.value END) ->> '$[0].kind' = ?1
                      AND (CASE WHEN item.type = 'array' THEN item.value END) ->> '$[0].instance' = ?2
                      AND (CASE WHEN item.type = 'array' THEN item.value END) ->> 1 IN wanted
                  )
                  SELECT o.session_id, t.id FROM owners o JOIN threads t ON t.id = o.thread_id
                  ORDER BY t.pinned DESC, t.updated_at DESC, t.rowid",
            )?;
            let mut rows = st.query(params![kind.as_str(), instance, ids, switches])?;
            let mut owners = std::collections::HashMap::new();
            while let Some(row) = rows.next()? {
                let id: String = row.get(1)?;
                owners.entry(row.get(0)?).or_insert(id.parse()?);
            }
            Ok(owners)
        })
    }

    /// The harnesses this machine has threads for, archived ones included.
    pub fn thread_provider_kinds(&self) -> Result<Vec<ProviderKind>> {
        self.with(|c| {
            let mut st = c.prepare("SELECT DISTINCT provider_kind FROM threads ORDER BY provider_kind")?;
            let kinds = st.query_map([], |row| row.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
            Ok(kinds.iter().filter_map(|kind| kind.parse().ok()).collect())
        })
    }

    /// Threads whose row or activity changed after `since` (`threads.change_seq`, see the list-cursor migration),
    /// archived ones included, plus every delegating ancestor of a changed delegated child: its
    /// `active_children` and `pending_child_request` may have changed with it. Uses the `threads_change` index.
    pub fn threads_changed_since(&self, since: EventSeq, project_id: Option<ProjectId>) -> Result<Vec<Thread>> {
        self.with(|c| {
            let mut sql = format!(
                "WITH RECURSIVE changed(id) AS (
                    SELECT id FROM threads WHERE change_seq > ?1
                    UNION
                    SELECT t.parent_thread_id FROM threads t JOIN changed ON t.id = changed.id
                    WHERE t.delegation IS NOT NULL AND t.parent_thread_id IS NOT NULL
                 )
                 {THREAD_SELECT} WHERE id IN (SELECT id FROM changed)"
            );
            if project_id.is_some() {
                sql.push_str(" AND project_id = ?2");
            }
            sql.push_str(" ORDER BY pinned DESC, updated_at DESC");
            let mut st = c.prepare(&sql)?;
            let rows = match project_id {
                Some(p) => known_threads(st.query_map(params![since, p.to_string()], row_to_thread)?)?,
                None => known_threads(st.query_map(params![since], row_to_thread)?)?,
            };
            Ok(rows)
        })
    }

    /// How many delegated children of each parent are running and not archived (`ThreadActivitySummary::active_children`).
    pub fn delegations_running_by_parent(&self) -> Result<std::collections::HashMap<ThreadId, u32>> {
        self.with(|c| {
            let mut st = c.prepare(
                "SELECT parent_thread_id, COUNT(*) FROM threads WHERE delegation IS NOT NULL AND parent_thread_id IS NOT NULL
                 AND status != 'archived' AND json_extract(delegation, '$.status') = 'running' GROUP BY parent_thread_id",
            )?;
            let rows = st.query_map([], |r| Ok((parse_uuid(r.get::<_, String>(0)?)?, r.get::<_, u32>(1)?)))?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        })
    }

    /// The child thread mirroring `task_id` of the session owned by `root_thread_id`.
    pub fn subagent_thread_find(&self, root_thread_id: ThreadId, task_id: &str) -> Result<Option<Thread>> {
        self.with(|c| {
            Ok(c.query_row(
                &format!(
                    "{THREAD_SELECT} WHERE subagent IS NOT NULL AND json_extract(subagent, '$.root_thread_id') = ?1
                     AND json_extract(subagent, '$.task_id') = ?2"
                ),
                params![root_thread_id.to_string(), task_id],
                row_to_thread,
            )
            .optional()?)
        })
    }

    /// Direct subagent children of a thread, oldest first.
    pub fn subagent_children(&self, parent_thread_id: ThreadId) -> Result<Vec<Thread>> {
        self.with(|c| {
            let mut st =
                c.prepare(&format!("{THREAD_SELECT} WHERE subagent IS NOT NULL AND parent_thread_id = ?1 ORDER BY created_at, id"))?;
            Ok(known_threads(st.query_map([parent_thread_id.to_string()], row_to_thread)?)?)
        })
    }

    /// The delegated child created for the delegate call `operation_id`.
    pub fn delegation_find_by_operation(&self, operation_id: Uuid) -> Result<Option<Thread>> {
        self.with(|c| {
            Ok(c.query_row(
                &format!("{THREAD_SELECT} WHERE delegation IS NOT NULL AND json_extract(delegation, '$.operation_id') = ?1"),
                [operation_id.to_string()],
                row_to_thread,
            )
            .optional()?)
        })
    }

    /// The delegated child that `koko_agent_*` tools know as `task_id`.
    pub fn delegation_find_by_task(&self, task_id: Uuid) -> Result<Option<Thread>> {
        self.with(|c| {
            Ok(c.query_row(
                &format!("{THREAD_SELECT} WHERE delegation IS NOT NULL AND json_extract(delegation, '$.task_id') = ?1"),
                [task_id.to_string()],
                row_to_thread,
            )
            .optional()?)
        })
    }

    /// The inbound threads machine `machine_id` keeps for its thread `thread_id` (one per project), oldest first.
    pub fn inbound_threads(&self, machine_id: &str, thread_id: ThreadId) -> Result<Vec<Thread>> {
        self.with(|c| {
            let mut st = c.prepare(&format!(
                "{THREAD_SELECT} WHERE inbound IS NOT NULL AND json_extract(inbound, '$.machine_id') = ?1
                 AND json_extract(inbound, '$.thread_id') = ?2 ORDER BY created_at, id"
            ))?;
            let rows = st.query_map(params![machine_id, thread_id.to_string()], row_to_thread)?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    /// Set or clear a thread's move record (`threads.moved`). Returns the thread as it is afterwards, or
    /// `None` when there is no such thread. Nothing else writes the column.
    pub fn thread_set_moved(&self, id: ThreadId, moved: Option<&MoveInfo>) -> Result<Option<Thread>> {
        self.with(|c| {
            let json = moved.map(serde_json::to_string).transpose()?;
            c.execute("UPDATE threads SET moved = ?2 WHERE id = ?1", params![id.to_string(), json])?;
            Ok(c.query_row(&format!("{THREAD_SELECT} WHERE id = ?1"), [id.to_string()], row_to_thread).optional()?)
        })
    }

    /// What the Older planner reads about every top-level thread that is not archived: no delegated, subagent,
    /// inbound or helper child, and no Coordinator. One row each, with the latest turn start read from the events.
    pub fn older_candidates(&self) -> Result<Vec<OlderRow>> {
        self.with(|c| {
            // The message-id index contains only turn starts. Take the largest rowid
            // there before fetching its timestamp, skipping long tails of deltas.
            let mut st = c.prepare(
                "SELECT t.id, t.project_id, t.pinned, t.status, t.keep_out_of_older, t.older_at, t.older_reset_at, t.created_at, t.settled_manually,
                        (SELECT at FROM events WHERE seq = (
                            SELECT MAX(seq) FROM events INDEXED BY events_turn_started_message_id
                            WHERE thread_id = t.id AND kind = 'turn_started'
                        )),
                        EXISTS (SELECT 1 FROM queued_messages q WHERE q.thread_id = t.id AND q.pending = 1)
                          OR EXISTS (SELECT 1 FROM thread_messages m WHERE m.to_thread_id = t.id AND m.state IN ('held', 'queued', 'steered'))
                          OR EXISTS (SELECT 1 FROM approvals a WHERE a.thread_id = t.id AND a.resolved = 0),
                        EXISTS (SELECT 1 FROM meta m WHERE m.key = 'quiet_settled:' || t.id),
                        t.snoozed_indefinitely OR (t.snoozed_until IS NOT NULL AND t.snoozed_until > ?1),
                        EXISTS (SELECT 1 FROM schedules s WHERE s.thread_id = t.id AND s.enabled = 1)
                 FROM threads t
                 WHERE t.status != 'archived' AND t.parent_thread_id IS NULL AND t.subagent IS NULL AND t.delegation IS NULL
                   AND t.inbound IS NULL AND t.coordinator_project_id IS NULL",
            )?;
            let rows = st.query_map([Utc::now().to_rfc3339()], |r| {
                let status: String = r.get(3)?;
                let created_at = parse_time(r.get(7)?)?;
                let last_turn = r.get::<_, Option<String>>(9)?.map(parse_time).transpose()?;
                let reset = r.get::<_, Option<String>>(6)?.map(parse_time).transpose()?;
                Ok(OlderRow {
                    thread_id: parse_uuid(r.get::<_, String>(0)?)?,
                    project_id: parse_uuid(r.get::<_, String>(1)?)?,
                    pinned: r.get(2)?,
                    status: serde_json::from_value(serde_json::Value::String(status)).map_err(other)?,
                    keep_out_of_older: r.get(4)?,
                    older_at: r.get::<_, Option<String>>(5)?.map(parse_time).transpose()?,
                    active_at: [Some(created_at), last_turn, reset].into_iter().flatten().max().unwrap_or(created_at),
                    waiting: r.get(10)?,
                    settled_manually: r.get(8)?,
                    quiet_settled: r.get(11)?,
                    snoozed: r.get(12)?,
                    schedule_kept: r.get(13)?,
                })
            })?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    /// Threads of these projects that could owe settle cleanup: not archived, not a subagent or another machine's
    /// stand-in. `active_at` is when its latest turn started or ended (else its creation), all of it read from the
    /// store, so the idle clock survives a restart.
    pub fn settle_candidates(&self, projects: &[ProjectId]) -> Result<Vec<SettleRow>> {
        if projects.is_empty() {
            return Ok(Vec::new());
        }
        let list = projects.iter().map(|id| format!("'{id}'")).collect::<Vec<_>>().join(",");
        self.with(|c| {
            let mut st = c.prepare(&format!(
                "SELECT t.id, t.project_id, t.status, t.created_at,
                        (SELECT e.at FROM events e WHERE e.thread_id = t.id AND e.kind IN ('turn_started','turn_completed','turn_failed')
                          ORDER BY e.seq DESC LIMIT 1),
                        EXISTS (SELECT 1 FROM queued_messages q WHERE q.thread_id = t.id AND q.pending = 1)
                          OR EXISTS (SELECT 1 FROM thread_messages m WHERE m.to_thread_id = t.id AND m.state IN ('held', 'queued', 'steered'))
                          OR EXISTS (SELECT 1 FROM approvals a WHERE a.thread_id = t.id AND a.resolved = 0),
                        t.pinned, t.keep_out_of_older, t.older_at,
                        EXISTS (SELECT 1 FROM meta m WHERE m.key = 'quiet_settled:' || t.id)
                 FROM threads t
                 WHERE t.status != 'archived' AND t.subagent IS NULL AND t.inbound IS NULL AND t.project_id IN ({list})"
            ))?;
            let rows = st.query_map([], |r| {
                let status: String = r.get(2)?;
                let created_at = parse_time(r.get(3)?)?;
                let last_turn = r.get::<_, Option<String>>(4)?.map(parse_time).transpose()?;
                Ok(SettleRow {
                    thread_id: parse_uuid(r.get::<_, String>(0)?)?,
                    project_id: parse_uuid(r.get::<_, String>(1)?)?,
                    status: serde_json::from_value(serde_json::Value::String(status)).map_err(other)?,
                    active_at: last_turn.map_or(created_at, |at| at.max(created_at)),
                    waiting: r.get(5)?,
                    pinned: r.get(6)?,
                    keep_out_of_older: r.get(7)?,
                    older_at: r.get::<_, Option<String>>(8)?.map(parse_time).transpose()?,
                    quiet_settled: r.get(9)?,
                })
            })?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    /// Archived threads per project (of one project when given): top-level threads a person can bring
    /// back, plus finished children archived with a parent (#457), which fold into the parent's row.
    pub fn archived_thread_counts(&self, project_id: Option<ProjectId>) -> Result<Vec<(ProjectId, u32)>> {
        self.with(|c| {
            let mut st = c.prepare(
                "SELECT project_id, COUNT(*) FROM threads
                 WHERE status = 'archived' AND inbound IS NULL AND (?1 IS NULL OR project_id = ?1)
                   AND ((parent_thread_id IS NULL AND subagent IS NULL AND delegation IS NULL) OR archived_with IS NOT NULL)
                 GROUP BY project_id ORDER BY project_id",
            )?;
            let rows = st.query_map([project_id.map(|id| id.to_string())], |r| Ok((parse_uuid(r.get::<_, String>(0)?)?, r.get(1)?)))?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    /// Auto-settle a thread (`Some`) or reopen it (`None`) without restarting its inactivity clock.
    /// Either way it is no longer settled by hand. Returns the thread as it is afterwards.
    pub fn thread_set_older(&self, id: ThreadId, older_at: Option<DateTime<Utc>>) -> Result<Option<Thread>> {
        self.with(|c| {
            c.execute(
                "UPDATE threads SET older_at = ?2, settled_manually = 0 WHERE id = ?1",
                params![id.to_string(), older_at.map(|at| at.to_rfc3339())],
            )?;
            Ok(c.query_row(&format!("{THREAD_SELECT} WHERE id = ?1"), [id.to_string()], row_to_thread).optional()?)
        })
    }

    /// Set or clear a thread's latest-turn recap (#178) and return the row. The only writer of the
    /// column: a thread upsert leaves it alone.
    pub fn thread_set_recap(&self, id: ThreadId, recap: Option<&koko_protocol::TurnRecap>) -> Result<Option<Thread>> {
        let json = recap.map(serde_json::to_string).transpose()?;
        self.with(|c| {
            c.execute("UPDATE threads SET recap = ?2 WHERE id = ?1", params![id.to_string(), json])?;
            Ok(c.query_row(&format!("{THREAD_SELECT} WHERE id = ?1"), [id.to_string()], row_to_thread).optional()?)
        })
    }

    /// Settle a thread by hand at `now`: settled until a new turn or reopening, whatever the
    /// auto-settle setting says, with any "Never auto-settle" exemption cleared.
    pub fn thread_settle_manually(&self, id: ThreadId, now: DateTime<Utc>) -> Result<()> {
        self.with(|c| {
            c.execute(
                "UPDATE threads SET older_at = ?2, settled_manually = 1, keep_out_of_older = 0 WHERE id = ?1",
                params![id.to_string(), now.to_rfc3339()],
            )?;
            Ok(())
        })
    }

    /// Reopen a settled thread and restart its inactivity clock at `now`, as a turn would.
    pub fn thread_restart_older_clock(&self, id: ThreadId, now: DateTime<Utc>) -> Result<()> {
        self.with(|c| {
            c.execute(
                "UPDATE threads SET older_at = NULL, settled_manually = 0, older_reset_at = ?2 WHERE id = ?1",
                params![id.to_string(), now.to_rfc3339()],
            )?;
            Ok(())
        })
    }

    /// "Never auto-settle" for one thread. Turning it on reopens a settled thread.
    pub fn thread_set_keep_out_of_older(&self, id: ThreadId, keep: bool) -> Result<()> {
        self.with(|c| {
            c.execute(
                "UPDATE threads SET keep_out_of_older = ?2, older_at = CASE WHEN ?2 THEN NULL ELSE older_at END, settled_manually = CASE WHEN ?2 THEN 0 ELSE settled_manually END WHERE id = ?1",
                params![id.to_string(), keep],
            )?;
            Ok(())
        })
    }

    /// Remember this thread's own diff layout, or reset it to the client's default (`None`).
    pub fn thread_set_diff_layout(&self, id: ThreadId, layout: Option<DiffLayout>) -> Result<()> {
        self.with(|c| {
            c.execute("UPDATE threads SET diff_layout = ?2 WHERE id = ?1", params![id.to_string(), layout.map(|layout| layout.as_str())])?;
            Ok(())
        })
    }

    /// Remember this thread's interaction mode (#111); `default` clears it
    /// back to no stored mode. Only `threads.update` writes it.
    pub fn thread_set_interaction_mode(&self, id: ThreadId, mode: InteractionMode) -> Result<()> {
        self.with(|c| {
            let stored = (!mode.is_default()).then(|| mode.as_str());
            c.execute("UPDATE threads SET interaction_mode = ?2 WHERE id = ?1", params![id.to_string(), stored])?;
            Ok(())
        })
    }

    /// Record the branch a local thread's checkout is on as it starts a turn
    /// (#199), so a later resume on another branch can be named first. A
    /// thread upsert never clears it; only this and creation write it.
    pub fn thread_set_branch(&self, id: ThreadId, branch: Option<&str>) -> Result<()> {
        self.with(|c| {
            c.execute("UPDATE threads SET branch = ?2 WHERE id = ?1", params![id.to_string(), branch])?;
            Ok(())
        })
    }

    /// Replace this thread's tags (already normalized by the caller); an
    /// empty list clears them back to no tags.
    pub fn thread_set_tags(&self, id: ThreadId, tags: &[String]) -> Result<()> {
        let stored = if tags.is_empty() { None } else { Some(serde_json::to_string(tags)?) };
        self.with(|c| {
            c.execute("UPDATE threads SET tags = ?2 WHERE id = ?1", params![id.to_string(), stored])?;
            Ok(())
        })
    }

    /// Snooze a thread until `until`, or indefinitely when `indefinite` is set
    /// (the two never combine; the caller validates). Either form clears the
    /// last wake marker. Both absent wakes the thread without a marker.
    pub fn thread_set_snooze(&self, id: ThreadId, until: Option<DateTime<Utc>>, indefinite: bool) -> Result<()> {
        self.with(|c| {
            c.execute(
                "UPDATE threads SET snoozed_until = ?2, snoozed_indefinitely = ?3, snooze_woke_at = NULL WHERE id = ?1",
                params![id.to_string(), until.map(|at| at.to_rfc3339()), indefinite],
            )?;
            Ok(())
        })
    }

    /// Wake a snoozed thread, stamping `woke_at` for a deadline wake (`None` for
    /// an early or manual wake, which needs no reminder marker). Returns whether
    /// the thread was snoozed, so a wake fires at most once per snooze.
    pub fn thread_wake_snooze(&self, id: ThreadId, woke_at: Option<DateTime<Utc>>) -> Result<bool> {
        self.with(|c| {
            Ok(c.execute(
                // A deadline wake resurfaces the thread as unread, so it
                // also lifts a silent last-turn policy (#990); an early or
                // manual wake (no marker) leaves the policy as it stands.
                "UPDATE threads SET snoozed_until = NULL, snoozed_indefinitely = 0, snooze_woke_at = ?2,
                 last_turn_attention = CASE WHEN ?2 IS NOT NULL THEN 'notify' ELSE last_turn_attention END
                 WHERE id = ?1 AND (snoozed_until IS NOT NULL OR snoozed_indefinitely)",
                params![id.to_string(), woke_at.map(|at| at.to_rfc3339())],
            )? > 0)
        })
    }

    /// Timed snoozes whose deadline has passed, oldest deadline first.
    pub fn threads_snooze_due(&self, now: DateTime<Utc>) -> Result<Vec<ThreadId>> {
        self.with(|c| {
            let mut st = c.prepare(
                "SELECT id FROM threads WHERE snoozed_until IS NOT NULL AND snoozed_until <= ?1 AND status != 'archived'
                 ORDER BY snoozed_until, id",
            )?;
            let rows = st.query_map([now.to_rfc3339()], |r| parse_uuid(r.get::<_, String>(0)?))?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    /// Whether the person set this thread's title by hand. An agent renaming
    /// its own thread checks this before replacing the title.
    pub fn thread_title_set_by_hand(&self, id: ThreadId) -> Result<bool> {
        self.with(|c| {
            Ok(c.query_row("SELECT title_set_by_hand FROM threads WHERE id = ?1", [id.to_string()], |r| r.get::<_, bool>(0))
                .optional()?
                .unwrap_or(false))
        })
    }

    /// Record who set this thread's title: the person by hand, or anyone
    /// else (a generated title, an agent rename the person asked for).
    pub fn thread_set_title_by_hand(&self, id: ThreadId, by_hand: bool) -> Result<()> {
        self.with(|c| {
            c.execute("UPDATE threads SET title_set_by_hand = ?2 WHERE id = ?1", params![id.to_string(), by_hand])?;
            Ok(())
        })
    }

    /// Bring an archived thread back as idle, reopened with its inactivity clock restarted at `now`. Returns
    /// whether it was archived.
    pub fn thread_unarchive(&self, id: ThreadId, now: DateTime<Utc>) -> Result<bool> {
        self.with(|c| {
            Ok(c.execute(
                "UPDATE threads SET status = 'idle', older_at = NULL, settled_manually = 0, older_reset_at = ?2, archived_with = NULL WHERE id = ?1 AND status = 'archived'",
                params![id.to_string(), now.to_rfc3339()],
            )? > 0)
        })
    }

    /// Mark (or clear) the thread this one was archived with (#457). Only the
    /// archive cascade and a single-thread archive write it.
    pub fn thread_set_archived_with(&self, id: ThreadId, archived_with: Option<ThreadId>) -> Result<()> {
        self.with(|c| {
            c.execute(
                "UPDATE threads SET archived_with = ?2 WHERE id = ?1",
                params![id.to_string(), archived_with.map(|id| id.to_string())],
            )?;
            Ok(())
        })
    }

    /// The archived children that went with `parent` in one archive batch
    /// (#457), oldest first: exactly the set restoring it brings back.
    pub fn threads_archived_with(&self, parent: ThreadId) -> Result<Vec<Thread>> {
        self.with(|c| {
            let mut st = c.prepare(&format!("{THREAD_SELECT} WHERE archived_with = ?1 AND status = 'archived' ORDER BY created_at, id"))?;
            Ok(known_threads(st.query_map([parent.to_string()], row_to_thread)?)?)
        })
    }

    /// Undo of an archive: like `thread_unarchive`, but the row keeps its
    /// pre-archive `updated_at`, so lists sort it back into its exact prior
    /// place until it genuinely changes again.
    pub fn thread_unarchive_restoring_place(&self, id: ThreadId, now: DateTime<Utc>, updated_at: DateTime<Utc>) -> Result<bool> {
        self.with(|c| {
            Ok(c.execute(
                "UPDATE threads SET status = 'idle', older_at = NULL, settled_manually = 0, older_reset_at = ?2, updated_at = ?3,
                    snoozed_until = NULL, snoozed_indefinitely = 0, archived_with = NULL
                 WHERE id = ?1 AND status = 'archived'",
                params![id.to_string(), now.to_rfc3339(), updated_at.to_rfc3339()],
            )? > 0)
        })
    }

    /// The threads that have a move record, `departing` ones first.
    pub fn threads_with_move(&self) -> Result<Vec<Thread>> {
        self.with(|c| {
            let mut st = c.prepare(&format!(
                "{THREAD_SELECT} WHERE moved IS NOT NULL ORDER BY json_extract(moved, '$.state') = 'departing' DESC, created_at, id"
            ))?;
            Ok(known_threads(st.query_map([], row_to_thread)?)?)
        })
    }

    /// Delegated children of a thread, oldest first.
    pub fn delegation_children(&self, parent_thread_id: ThreadId) -> Result<Vec<Thread>> {
        self.with(|c| {
            let mut st =
                c.prepare(&format!("{THREAD_SELECT} WHERE delegation IS NOT NULL AND parent_thread_id = ?1 ORDER BY created_at, id"))?;
            Ok(known_threads(st.query_map([parent_thread_id.to_string()], row_to_thread)?)?)
        })
    }

    /// Side chats forked from a thread, oldest first. A promoted side chat
    /// has the marker cleared and is a normal thread again, so it is not
    /// listed; neither is an ordinary fork.
    pub fn side_chat_children(&self, parent_thread_id: ThreadId) -> Result<Vec<Thread>> {
        self.with(|c| {
            let mut st = c.prepare(&format!(
                "{THREAD_SELECT} WHERE json_extract(forked_from, '$.thread_id') = ?1
                 AND json_extract(forked_from, '$.side_chat') = 1 ORDER BY created_at, id"
            ))?;
            Ok(known_threads(st.query_map([parent_thread_id.to_string()], row_to_thread)?)?)
        })
    }

    /// How many delegated children of a thread are still `running`.
    pub fn delegation_active_count(&self, parent_thread_id: ThreadId) -> Result<u32> {
        self.with(|c| {
            Ok(c.query_row(
                "SELECT COUNT(*) FROM threads WHERE delegation IS NOT NULL AND parent_thread_id = ?1
                 AND json_extract(delegation, '$.status') = 'running'",
                [parent_thread_id.to_string()],
                |r| r.get(0),
            )?)
        })
    }

    // ---- thread messages ----

    /// Insert a message. Fails when `operation_id` or `id` already exists; use
    /// [`Store::thread_message_find_by_operation`] first to make a send idempotent.
    pub fn thread_message_insert(&self, m: &ThreadMessageRecord) -> Result<()> {
        self.with(|c| {
            c.execute(
                "INSERT INTO thread_messages(id, operation_id, from_thread_id, to_thread_id, purpose, reply_to, body, delivery,
                                             state, held_reason, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
                params![
                    m.id.to_string(),
                    m.operation_id.to_string(),
                    m.from_thread_id.map(|id| id.to_string()),
                    m.to_thread_id.to_string(),
                    snake(m.purpose)?,
                    m.reply_to.map(|id| id.to_string()),
                    m.body,
                    snake(m.delivery)?,
                    snake(m.state)?,
                    m.held_reason,
                    m.created_at.to_rfc3339(),
                    m.updated_at.to_rfc3339(),
                ],
            )?;
            Ok(())
        })
    }

    pub fn thread_message_get(&self, id: MessageId) -> Result<Option<ThreadMessageRecord>> {
        self.with(|c| {
            Ok(c.query_row(&format!("{THREAD_MESSAGE_SELECT} WHERE id = ?1"), [id.to_string()], row_to_thread_message).optional()?)
        })
    }

    pub fn thread_message_find_by_operation(&self, operation_id: Uuid) -> Result<Option<ThreadMessageRecord>> {
        self.with(|c| {
            Ok(c.query_row(&format!("{THREAD_MESSAGE_SELECT} WHERE operation_id = ?1"), [operation_id.to_string()], row_to_thread_message)
                .optional()?)
        })
    }

    /// Move a message to `state` and bump `updated_at`. Returns the updated row,
    /// or `None` when no message has that id.
    pub fn thread_message_update_state(&self, id: MessageId, state: ThreadMessageState) -> Result<Option<ThreadMessageRecord>> {
        self.with(|c| {
            let changed = c.execute(
                "UPDATE thread_messages SET state = ?2, updated_at = ?3 WHERE id = ?1",
                params![id.to_string(), snake(state)?, Utc::now().to_rfc3339()],
            )?;
            if changed == 0 {
                return Ok(None);
            }
            Ok(c.query_row(&format!("{THREAD_MESSAGE_SELECT} WHERE id = ?1"), [id.to_string()], row_to_thread_message).optional()?)
        })
    }

    /// Every thread message in one of `states`, oldest first (startup recovery).
    pub fn thread_messages_in_states(&self, states: &[ThreadMessageState], limit: usize) -> Result<Vec<ThreadMessageRecord>> {
        if states.is_empty() {
            return Ok(Vec::new());
        }
        let states = states.iter().map(|state| snake(*state)).collect::<Result<Vec<_>>>()?;
        let limit = limit.clamp(1, 10_000) as i64;
        self.with(|c| {
            let marks = (0..states.len()).map(|i| format!("?{}", i + 2)).collect::<Vec<_>>().join(",");
            let mut values: Vec<Box<dyn rusqlite::ToSql>> = vec![Box::new(limit)];
            values.extend(states.into_iter().map(|state| Box::new(state) as Box<dyn rusqlite::ToSql>));
            let mut st = c.prepare(&format!("{THREAD_MESSAGE_SELECT} WHERE state IN ({marks}) ORDER BY created_at, rowid LIMIT ?1"))?;
            Ok(st
                .query_map(rusqlite::params_from_iter(values.iter().map(|v| v.as_ref())), row_to_thread_message)?
                .collect::<std::result::Result<Vec<_>, _>>()?)
        })
    }

    /// Move a message to `to` only while it is still in one of the `from` states
    /// (one atomic UPDATE, so a newer state is never overwritten). Returns the
    /// updated row when it changed, `None` when it did not or does not exist.
    pub fn thread_message_transition(
        &self,
        id: MessageId,
        from: &[ThreadMessageState],
        to: ThreadMessageState,
    ) -> Result<Option<ThreadMessageRecord>> {
        if from.is_empty() {
            return Ok(None);
        }
        let from = from.iter().map(|state| snake(*state)).collect::<Result<Vec<_>>>()?;
        self.with(|c| {
            let placeholders = (0..from.len()).map(|index| format!("?{}", index + 4)).collect::<Vec<_>>().join(",");
            let mut values: Vec<Box<dyn rusqlite::ToSql>> =
                vec![Box::new(id.to_string()), Box::new(snake(to)?), Box::new(Utc::now().to_rfc3339())];
            values.extend(from.into_iter().map(|state| Box::new(state) as Box<dyn rusqlite::ToSql>));
            let refs: Vec<&dyn rusqlite::ToSql> = values.iter().map(|value| value.as_ref()).collect();
            let changed = c.execute(
                &format!("UPDATE thread_messages SET state = ?2, updated_at = ?3 WHERE id = ?1 AND state IN ({placeholders})"),
                refs.as_slice(),
            )?;
            if changed == 0 {
                return Ok(None);
            }
            Ok(c.query_row(&format!("{THREAD_MESSAGE_SELECT} WHERE id = ?1"), [id.to_string()], row_to_thread_message).optional()?)
        })
    }

    /// Messages sent to or from `thread_id`, oldest first. Only the newest
    /// `limit` rows (at most 200) are returned. `states` filters by state.
    pub fn thread_message_list_for_thread(
        &self,
        thread_id: ThreadId,
        states: Option<&[ThreadMessageState]>,
        limit: usize,
    ) -> Result<Vec<ThreadMessageRecord>> {
        let limit = limit.clamp(1, 200) as i64;
        let states = states.map(|states| states.iter().map(|s| snake(*s)).collect::<Result<Vec<_>>>()).transpose()?;
        self.with(|c| {
            let mut rows = match &states {
                Some(states) if states.is_empty() => return Ok(Vec::new()),
                Some(states) => {
                    let marks = (0..states.len()).map(|i| format!("?{}", i + 3)).collect::<Vec<_>>().join(",");
                    let sql = format!(
                        "{THREAD_MESSAGE_SELECT} WHERE (to_thread_id = ?1 OR from_thread_id = ?1) AND state IN ({marks})
                         ORDER BY created_at DESC, rowid DESC LIMIT ?2"
                    );
                    let mut values: Vec<Box<dyn rusqlite::ToSql>> = vec![Box::new(thread_id.to_string()), Box::new(limit)];
                    values.extend(states.iter().map(|s| Box::new(s.clone()) as Box<dyn rusqlite::ToSql>));
                    let mut st = c.prepare(&sql)?;
                    st.query_map(rusqlite::params_from_iter(values.iter().map(|v| v.as_ref())), row_to_thread_message)?
                        .collect::<Result<Vec<_>, _>>()?
                }
                None => {
                    let mut st = c.prepare(&format!(
                        "{THREAD_MESSAGE_SELECT} WHERE to_thread_id = ?1 OR from_thread_id = ?1
                         ORDER BY created_at DESC, rowid DESC LIMIT ?2"
                    ))?;
                    st.query_map(params![thread_id.to_string(), limit], row_to_thread_message)?.collect::<Result<Vec<_>, _>>()?
                }
            };
            rows.reverse();
            Ok(rows)
        })
    }

    /// The first reply recorded for the question `reply_to`.
    pub fn thread_message_find_reply(&self, reply_to: MessageId) -> Result<Option<ThreadMessageRecord>> {
        self.with(|c| {
            Ok(c.query_row(
                &format!("{THREAD_MESSAGE_SELECT} WHERE reply_to = ?1 AND purpose = 'reply' ORDER BY created_at, rowid LIMIT 1"),
                [reply_to.to_string()],
                row_to_thread_message,
            )
            .optional()?)
        })
    }

    pub fn threads_running(&self) -> Result<Vec<Thread>> {
        self.with(|c| {
            let mut st = c.prepare(&format!("{THREAD_SELECT} WHERE status IN ('running','awaiting-approval')"))?;
            Ok(known_threads(st.query_map([], row_to_thread)?)?)
        })
    }

    // ---- events ----

    /// Append an event, assigning its `seq`. Also bumps the thread's `last_seq`.
    ///
    /// A transient write failure (the database busy or locked by another
    /// connection) is retried with bounded backoff over the identical
    /// payload (#149). Each attempt is its own transaction, so a failed
    /// attempt wrote nothing and a retry can neither duplicate nor
    /// mutate the event. Permanent failures return at once.
    pub fn event_append(&self, thread_id: ThreadId, turn_id: Option<TurnId>, payload: EventPayload) -> Result<ThreadEvent> {
        self.event_append_publishing(thread_id, turn_id, payload, |_| {})
    }

    /// Append, then publish before releasing the connection that numbered
    /// the event, so the next event cannot be numbered and sent first.
    /// The callback must stay cheap and must not read this store back.
    pub fn event_append_publishing(
        &self,
        thread_id: ThreadId,
        turn_id: Option<TurnId>,
        mut payload: EventPayload,
        publish: impl FnOnce(&ThreadEvent),
    ) -> Result<ThreadEvent> {
        // Large media goes to `assets/` before the connection is taken: hashing
        // and flushing a 14 MB PDF must not hold up every other read and write.
        self.externalize(&mut payload)?;
        let mut publish = Some(publish);
        retry_transient_write(&EVENT_APPEND_BACKOFF, is_transient_write_error, || {
            let payload = payload.clone();
            self.with(|c| {
                let tx = c.unchecked_transaction()?;
                let event = append_event_in_transaction(&tx, thread_id, turn_id, payload)?;
                tx.commit()?;
                if let Some(publish) = publish.take() {
                    publish(&event);
                }
                Ok(event)
            })
        })
    }

    /// Read the turn count and, only for a single-turn thread, its first prompt
    /// for title eligibility. Keep this independent of the full event log:
    /// completed tool results can be megabytes each, and custom old threads do
    /// not need their first prompt (which may contain an image) at all.
    pub fn first_turn_message_and_count(&self, thread_id: ThreadId) -> Result<(Option<UserMessage>, i64)> {
        self.with(|c| {
            let thread_id = thread_id.to_string();
            let count: i64 =
                c.query_row("SELECT COUNT(*) FROM events WHERE thread_id = ?1 AND kind = 'turn_started'", [&thread_id], |row| row.get(0))?;
            if count != 1 {
                return Ok((None, count));
            }
            let payload: String = c.query_row(
                "SELECT payload FROM events
                 WHERE thread_id = ?1 AND kind = 'turn_started'
                 ORDER BY seq LIMIT 1",
                [&thread_id],
                |row| row.get(0),
            )?;
            let first = match serde_json::from_str::<EventPayload>(&payload)? {
                EventPayload::TurnStarted { message, .. } => Some(message),
                _ => None,
            };
            Ok((first, count))
        })
    }

    /// Find the durable acceptance record for a client-supplied message id
    /// on one thread. Receipts are per thread: a fork's copied log carries
    /// the source's message ids, and a retry must resolve on its own thread.
    pub fn turn_started_receipt(&self, thread_id: ThreadId, message_id: MessageId) -> Result<Option<(ThreadId, TurnId, UserMessage)>> {
        self.with(|c| {
            let event = c
                .query_row(
                    "SELECT seq, thread_id, turn_id, at, payload FROM events
                     WHERE kind='turn_started' AND thread_id=?1 AND json_extract(payload, '$.message_id')=?2 LIMIT 1",
                    params![thread_id.to_string(), message_id.to_string()],
                    row_to_event,
                )
                .optional()?;
            event
                .map(|event| match event.payload {
                    EventPayload::TurnStarted { message_id: stored_id, message, .. } if stored_id == message_id => {
                        Ok((event.thread_id, event.turn_id.ok_or_else(|| anyhow::anyhow!("turn_started event has no turn id"))?, message))
                    }
                    _ => Err(anyhow::anyhow!("turn_started receipt payload is inconsistent")),
                })
                .transpose()
        })
    }

    /// The earliest thread that accepted a message id, for callers that
    /// track a delivery without knowing its thread (schedule runs). A fork
    /// copy carries the same id later, so the earliest record is the
    /// original delivery.
    pub fn turn_started_receipt_any(&self, message_id: MessageId) -> Result<Option<(ThreadId, TurnId, UserMessage)>> {
        self.with(|c| {
            let event = c
                .query_row(
                    "SELECT seq, thread_id, turn_id, at, payload FROM events
                     WHERE kind='turn_started' AND json_extract(payload, '$.message_id')=?1 ORDER BY seq LIMIT 1",
                    [message_id.to_string()],
                    row_to_event,
                )
                .optional()?;
            event
                .map(|event| match event.payload {
                    EventPayload::TurnStarted { message_id: stored_id, message, .. } if stored_id == message_id => {
                        Ok((event.thread_id, event.turn_id.ok_or_else(|| anyhow::anyhow!("turn_started event has no turn id"))?, message))
                    }
                    _ => Err(anyhow::anyhow!("turn_started receipt payload is inconsistent")),
                })
                .transpose()
        })
    }

    pub fn queue_list(&self, thread_id: Option<ThreadId>) -> Result<Vec<methods::QueuedMessage>> {
        self.with(|c| {
            let mut st =
                c.prepare("SELECT payload FROM queued_messages WHERE pending = 1 AND (?1 IS NULL OR thread_id = ?1) ORDER BY seq")?;
            let rows = st.query_map([thread_id.map(|id| id.to_string())], |r| r.get::<_, String>(0))?;
            rows.map(|row| Ok(serde_json::from_str(&row?)?)).collect()
        })
    }

    pub fn steering_receipt(&self, id: MessageId) -> Result<Option<(ThreadId, TurnId, UserMessage)>> {
        self.with(|c| {
            let row = c
                .query_row("SELECT thread_id, turn_id, payload FROM steered_messages WHERE id = ?1", [id.to_string()], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))
                })
                .optional()?;
            row.map(|(thread, turn, message)| Ok((thread.parse()?, turn.parse()?, serde_json::from_str(&message)?))).transpose()
        })
    }

    pub fn queue_receipt(&self, id: MessageId) -> Result<Option<methods::QueuedMessage>> {
        self.with(|c| {
            let payload: Option<String> =
                c.query_row("SELECT payload FROM queued_messages WHERE id = ?1", [id.to_string()], |r| r.get(0)).optional()?;
            payload.map(|payload| Ok(serde_json::from_str(&payload)?)).transpose()
        })
    }

    pub fn queue_is_pending(&self, id: MessageId) -> Result<bool> {
        self.with(|c| {
            Ok(c.query_row("SELECT pending FROM queued_messages WHERE id=?1", [id.to_string()], |r| r.get::<_, bool>(0))
                .optional()?
                .unwrap_or(false))
        })
    }

    /// Read only native Artifact calls and their receipts, never the full transcript.
    pub fn artifact_calls(&self, thread_id: ThreadId, before: Option<EventSeq>, limit: u32) -> Result<Vec<methods::ArtifactTool>> {
        self.with(|c| {
            let mut statement = c.prepare(
                "SELECT s.seq, s.at, s.payload, (
                   SELECT c.payload FROM events c
                   WHERE c.thread_id = s.thread_id AND c.turn_id IS s.turn_id AND c.seq > s.seq
                     AND c.kind = 'tool_call_completed'
                     AND json_extract(c.payload, '$.tool_call_id') = json_extract(s.payload, '$.call.id')
                   ORDER BY c.seq DESC LIMIT 1
                 ) FROM (
                   SELECT seq, at, payload, thread_id, turn_id FROM events
                   WHERE thread_id = ?1 AND kind = 'tool_call_started'
                     AND json_extract(payload, '$.call.name') = 'Artifact'
                     AND COALESCE(json_extract(payload, '$.call.input.action'), 'publish') = 'publish'
                     AND seq < ?2 ORDER BY seq DESC LIMIT ?3
                 ) s ORDER BY s.seq DESC",
            )?;
            let rows = statement
                .query_map(params![thread_id.to_string(), before.unwrap_or(i64::MAX), limit.min(101)], |row| {
                    Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, Option<String>>(3)?))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            let mut result = Vec::new();
            for (seq, at, start, completion) in rows {
                let EventPayload::ToolCallStarted { call, .. } = serde_json::from_str(&start)? else { continue };
                let (output, is_error) = match completion.map(|text| serde_json::from_str::<EventPayload>(&text)).transpose()? {
                    Some(EventPayload::ToolCallCompleted { output, is_error, .. }) => (Some(output), is_error),
                    _ => (None, false),
                };
                result.push(methods::ArtifactTool { seq, at: at.parse()?, call, output, is_error });
            }
            Ok(result)
        })
    }

    pub fn events_head_seq(&self) -> Result<EventSeq> {
        self.with(|c| Ok(c.query_row("SELECT COALESCE(MAX(seq), 0) FROM events", [], |r| r.get(0))?))
    }

    /// The newest event sequence of one thread (0 when it has none), read from the `events_thread` index. Unlike
    /// `Thread::last_seq` it cannot lag behind a write made from a stale thread copy.
    pub fn thread_head_seq(&self, thread_id: ThreadId) -> Result<EventSeq> {
        self.with(|c| {
            Ok(c.query_row("SELECT COALESCE(MAX(seq), 0) FROM events WHERE thread_id = ?1", [thread_id.to_string()], |r| r.get(0))?)
        })
    }

    /// Whether message or turn activity landed on the thread after `after`:
    /// a turn started, resumed, completed (not a quiet scheduled check) or
    /// failed, a message was queued, steered or held for delivery, or the
    /// thread started waiting on the person. This is the stale-archive guard
    /// (#1085): metadata events (`thread_updated` for a pin, rename or tag,
    /// notes, message pins) and the streaming progress of a turn that had
    /// already started at `after` (deltas, tool calls) never count, so
    /// archiving a thread the row showed working still works.
    pub fn thread_has_new_activity_after(&self, thread_id: ThreadId, after: EventSeq) -> Result<bool> {
        self.with(|c| {
            Ok(c.query_row(
                "SELECT EXISTS(SELECT 1 FROM events WHERE thread_id = ?1 AND seq > ?2 AND kind IN (
                     'turn_started', 'turn_resumed', 'turn_completed', 'turn_failed', 'message_queued',
                     'message_steered', 'thread_message_held', 'approval_requested', 'user_input_requested',
                     'async_questions_requested', 'browser_open_requested', 'history_imported'
                 ) AND NOT (kind = 'turn_completed' AND COALESCE(json_extract(payload, '$.quiet'), 0) = 1))",
                params![thread_id.to_string(), after],
                |r| r.get(0),
            )?)
        })
    }

    /// Whether the thread has more than `max_events` events, or more than `max_bytes` of event payload, in
    /// `(after, through]`. Reads at most `max_events + 1` rows, so a huge gap costs no more than a small one.
    pub fn thread_event_gap_exceeds(
        &self,
        thread_id: ThreadId,
        after: EventSeq,
        through: EventSeq,
        max_events: u32,
        max_bytes: usize,
    ) -> Result<bool> {
        self.with(|c| {
            let mut st =
                c.prepare_cached("SELECT payload FROM events WHERE thread_id = ?1 AND seq > ?2 AND seq <= ?3 ORDER BY seq LIMIT ?4")?;
            let mut rows = st.query(params![thread_id.to_string(), after, through, i64::from(max_events) + 1])?;
            let (mut count, mut bytes) = (0u32, 0usize);
            while let Some(row) = rows.next()? {
                count += 1;
                bytes = bytes.saturating_add(row.get_ref(0)?.as_str()?.len());
                if count > max_events || bytes > max_bytes {
                    return Ok(true);
                }
            }
            Ok(false)
        })
    }

    /// When the most recent event was appended, if any. Every turn writes
    /// events, so this is the last time an agent did work for a client.
    pub fn events_latest_at(&self) -> Result<Option<DateTime<Utc>>> {
        self.with(|c| {
            let at: Option<String> = c.query_row("SELECT at FROM events ORDER BY seq DESC LIMIT 1", [], |r| r.get(0)).optional()?;
            Ok(at.map(parse_time).transpose()?)
        })
    }

    /// Events with `seq > after`, optionally filtered by thread, ascending, at most `limit`.
    pub fn events_after(&self, thread_id: Option<ThreadId>, after: EventSeq, limit: u32) -> Result<Vec<ThreadEvent>> {
        self.events_after_bounded(thread_id, after, limit, usize::MAX)
    }

    /// Replay batches have a byte budget as well as a count. Always return the
    /// first event even if oversized, so the cursor can make progress. Events
    /// of a kind this build does not know (written by a newer daemon) are
    /// skipped and do not count toward the limit, so a batch is only empty
    /// when no readable event is left and the caller's cursor can rest at the
    /// last returned sequence without a gap or a repeat.
    pub fn events_after_bounded(
        &self,
        thread_id: Option<ThreadId>,
        after: EventSeq,
        limit: u32,
        max_bytes: usize,
    ) -> Result<Vec<ThreadEvent>> {
        self.with(|c| {
            let sql = match thread_id {
                Some(_) => "SELECT seq, thread_id, turn_id, at, payload FROM events WHERE seq > ?1 AND thread_id = ?2 ORDER BY seq",
                None => "SELECT seq, thread_id, turn_id, at, payload FROM events WHERE seq > ?1 ORDER BY seq",
            };
            let mut st = c.prepare(sql)?;
            let mut rows = match thread_id {
                Some(id) => st.query(params![after, id.to_string()])?,
                None => st.query(params![after])?,
            };
            let mut events = Vec::new();
            let mut bytes = 0usize;
            let mut skipped = SkippedUnknownKinds::default();
            while events.len() < limit as usize {
                let Some(row) = rows.next()? else { break };
                let size = row.get_ref(4)?.as_str()?.len();
                if !events.is_empty() && bytes.saturating_add(size) > max_bytes {
                    break;
                }
                bytes = bytes.saturating_add(size);
                if let Some(event) = row_to_event_skipping_unknown(row, &mut skipped)? {
                    events.push(event);
                }
            }
            skipped.log("replaying events");
            Ok(events)
        })
    }

    /// Replay batches for compact event subscriptions. Large settled tool
    /// results remain borrowed as raw JSON while the row is decoded, so a
    /// replay does not allocate a `serde_json::Value` for output that will be
    /// replaced by the transport omission marker anyway.
    pub fn events_after_bounded_compact(
        &self,
        thread_id: Option<ThreadId>,
        after: EventSeq,
        limit: u32,
        max_bytes: usize,
    ) -> Result<Vec<ThreadEvent>> {
        self.with(|c| {
            let filter = if thread_id.is_some() { "AND e.thread_id = ?2" } else { "" };
            let sql = format!(
                "SELECT {} FROM {} WHERE e.seq > ?1 {filter} ORDER BY e.seq",
                storage::STUBBED_EVENT_COLUMNS,
                storage::STUBBED_EVENTS_FROM
            );
            let mut st = c.prepare(&sql)?;
            let mut rows = match thread_id {
                Some(id) => st.query(params![after, id.to_string()])?,
                None => st.query(params![after])?,
            };
            let mut events = Vec::new();
            let mut bytes = 0usize;
            let mut skipped = SkippedUnknownKinds::default();
            while events.len() < limit as usize {
                let Some(row) = rows.next()? else { break };
                let size = storage::stubbed_payload_len(row)?;
                if !events.is_empty() && bytes.saturating_add(size) > max_bytes {
                    break;
                }
                bytes = bytes.saturating_add(size);
                let event = match storage::stubbed_event(row)? {
                    Some(event) => Some(event),
                    None => row_to_compact_event(row, &mut skipped)?,
                };
                if let Some(event) = event {
                    events.push(event);
                }
            }
            skipped.log("replaying events");
            Ok(events)
        })
    }

    pub fn events_for_thread(&self, thread_id: ThreadId) -> Result<Vec<ThreadEvent>> {
        self.events_for_thread_through(thread_id, i64::MAX)
    }

    /// Decode every stored event of one thread and discard it, row by row,
    /// so startup recovery can tell a damaged idle log from a healthy one
    /// without holding the transcript in memory. Unknown kinds from a
    /// newer build skip as they do on every whole-log read.
    pub fn thread_events_readable(&self, thread_id: ThreadId) -> Result<()> {
        self.with(|c| {
            let mut st = c.prepare("SELECT payload FROM events WHERE thread_id = ?1 ORDER BY seq")?;
            let mut rows = st.query([thread_id.to_string()])?;
            let mut skipped = SkippedUnknownKinds::default();
            while let Some(row) = rows.next()? {
                let payload: String = row.get(0)?;
                decode_stored_payload(&payload, &mut skipped).map_err(other)?;
            }
            skipped.log("checking a thread log at startup");
            Ok(())
        })
    }

    /// Every turn this thread's rewinds removed, oldest rewind first. Only
    /// turn starts and rewind payloads are read, never message text, so
    /// seeding the daemon's recent-removed set at session spawn stays cheap
    /// on a long thread. A rewind recorded before removed ids were kept
    /// derives them from the turn order at its point in the log.
    pub fn removed_turn_ids_for_thread(&self, thread_id: ThreadId) -> Result<Vec<TurnId>> {
        self.with(|c| {
            let mut statement = c.prepare(
                "SELECT turn_id, kind, CASE WHEN kind='workspace_reverted' THEN payload END FROM events
                 WHERE thread_id=?1 AND kind IN ('turn_started', 'workspace_reverted') ORDER BY seq",
            )?;
            let rows = statement
                .query_map(params![thread_id.to_string()], |row| {
                    Ok((row.get::<_, Option<String>>(0)?, row.get::<_, String>(1)?, row.get::<_, Option<String>>(2)?))
                })?
                .collect::<std::result::Result<Vec<_>, _>>()?;
            let mut order: Vec<TurnId> = Vec::new();
            let mut removed: Vec<TurnId> = Vec::new();
            for (turn_id, kind, payload) in rows {
                if kind == "turn_started" {
                    if let Some(turn_id) = turn_id.map(parse_uuid).transpose()?
                        && !order.contains(&turn_id)
                    {
                        order.push(turn_id);
                    }
                    continue;
                }
                let Some(payload) = payload else { continue };
                if let EventPayload::WorkspaceReverted { to_turn_id, removed_turn_ids, .. } = serde_json::from_str(&payload)? {
                    if removed_turn_ids.is_empty() {
                        match order.iter().position(|turn| *turn == to_turn_id) {
                            Some(position) => removed.extend(order[position..].iter().copied()),
                            None => removed.push(to_turn_id),
                        }
                    } else {
                        removed.extend(removed_turn_ids);
                    }
                }
            }
            Ok(removed)
        })
    }

    /// Only evidence consumed by quota recovery, starting at the latest turn.
    /// Keep the range and kinds in SQL so target hydration never decodes message
    /// text or tool results from the rest of the conversation.
    pub fn latest_turn_quota_events(&self, thread_id: ThreadId) -> Result<Vec<ThreadEvent>> {
        self.with(|c| {
            let mut statement = c.prepare(
                "SELECT seq,thread_id,turn_id,at,payload FROM events
                 WHERE thread_id=?1 AND seq >= (
                     SELECT seq FROM events WHERE thread_id=?1 AND kind='turn_started' ORDER BY seq DESC LIMIT 1
                 ) AND kind IN ('turn_started','provider_usage_updated','turn_failed','turn_completed','turn_resumed','session_transitioned')
                 ORDER BY seq",
            )?;
            Ok(statement.query_map([thread_id.to_string()], row_to_event)?.collect::<Result<Vec<_>, _>>()?)
        })
    }

    /// The newest events that show whether a limit wait's continuation was
    /// refused again, in order. Bounded in SQL so counting a retry chain
    /// never decodes the rest of the conversation.
    pub fn limit_recovery_events(&self, thread_id: ThreadId) -> Result<Vec<ThreadEvent>> {
        self.with(|c| {
            let mut statement = c.prepare(
                "SELECT seq,thread_id,turn_id,at,payload FROM (
                     SELECT seq,thread_id,turn_id,at,payload FROM events
                     WHERE thread_id=?1
                       AND kind IN ('account_wait','account_wait_ended','turn_started','turn_failed','turn_completed')
                     ORDER BY seq DESC LIMIT 64
                 ) ORDER BY seq",
            )?;
            Ok(statement.query_map([thread_id.to_string()], row_to_event)?.collect::<Result<Vec<_>, _>>()?)
        })
    }

    pub fn events_for_thread_recent(&self, thread_id: ThreadId, limit: u32) -> Result<Vec<ThreadEvent>> {
        self.with(|c| {
            let mut st = c.prepare("SELECT seq,thread_id,turn_id,at,payload FROM events WHERE thread_id=?1 ORDER BY seq DESC")?;
            let mut rows = st.query(params![thread_id.to_string()])?;
            let mut events = Vec::new();
            let mut skipped = SkippedUnknownKinds::default();
            while events.len() < limit.clamp(1, 1000) as usize {
                let Some(row) = rows.next()? else { break };
                if let Some(event) = row_to_event_skipping_unknown(row, &mut skipped)? {
                    events.push(event);
                }
            }
            skipped.log("reading recent events");
            events.reverse();
            Ok(events)
        })
    }

    /// One turn's tool records, plus its outside-edits marker when one was
    /// already written: everything settling a turn needs to say whether its
    /// edits landed outside the thread's folder, without reading the rest
    /// of the conversation.
    pub fn turn_tool_events(&self, thread_id: ThreadId, turn_id: TurnId) -> Result<Vec<ThreadEvent>> {
        self.with(|c| {
            let mut st = c.prepare(
                "SELECT seq,thread_id,turn_id,at,payload FROM events
                 WHERE thread_id=?1 AND turn_id=?2 AND kind IN
                 ('tool_call_started','tool_call_completed','outside_edits_detected')
                 ORDER BY seq LIMIT 20001",
            )?;
            Ok(st.query_map(params![thread_id.to_string(), turn_id.to_string()], row_to_event)?.collect::<Result<Vec<_>, _>>()?)
        })
    }

    /// Bounded recovery evidence for one turn. Never read large tool results or
    /// streaming deltas just to restore explicit native message boundaries.
    pub fn omp_recovery_events(&self, thread_id: ThreadId, turn_id: TurnId) -> Result<Vec<ThreadEvent>> {
        self.with(|c| {
            let mut statement = c.prepare(
                "SELECT seq,thread_id,turn_id,at,payload FROM events
                 WHERE thread_id=?1 AND turn_id=?2 AND kind IN
                 ('turn_started','assistant_message_completed','tool_call_started','turn_completed',
                  'provider_session_bound','assistant_message_blocks_recovered') ORDER BY seq LIMIT 10001",
            )?;
            let mut rows = statement.query(params![thread_id.to_string(), turn_id.to_string()])?;
            let mut events = Vec::new();
            let mut bytes = 0usize;
            while let Some(row) = rows.next()? {
                bytes = bytes.saturating_add(row.get_ref(4)?.as_str()?.len());
                anyhow::ensure!(
                    bytes <= 8 * 1024 * 1024 && events.len() < 10_000,
                    "OMP recovery exceeds the 8 MB/10,000-event limit. Recover a shorter retained turn."
                );
                events.push(row_to_event(row)?);
            }
            Ok(events)
        })
    }

    /// The events of one turn that can count as a reply to the reader (assistant text, a shown
    /// report or image, a user-facing tool call, a request), for the quiet scheduled-check rule.
    /// Tool inputs and outputs ride along only so a call's name and outcome can be read exactly;
    /// nothing here scans file contents or result text for tool names.
    pub fn turn_reply_events(&self, thread_id: ThreadId, turn_id: TurnId) -> Result<Vec<ThreadEvent>> {
        self.with(|c| {
            let mut statement = c.prepare(
                "SELECT seq,thread_id,turn_id,at,payload FROM events
                 WHERE thread_id=?1 AND turn_id=?2 AND kind IN
                 ('assistant_message_completed','html_published','image_received','tool_call_started',
                  'tool_call_completed','approval_requested','user_input_requested',
                  'async_questions_requested','browser_open_requested')
                 ORDER BY seq LIMIT 20000",
            )?;
            Ok(statement
                .query_map(params![thread_id.to_string(), turn_id.to_string()], row_to_event)?
                .collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    /// One turn as project memory reads it: what the person sent, the replies, and the tool
    /// records. The scan starts at the turn's own start, found from the newest event back, so a
    /// long conversation behind it is never read.
    pub fn turn_learning_events(&self, thread_id: ThreadId, turn_id: TurnId) -> Result<Vec<ThreadEvent>> {
        self.with(|c| {
            let mut statement = c.prepare(
                "SELECT seq,thread_id,turn_id,at,payload FROM events
                 WHERE thread_id=?1 AND turn_id=?2 AND seq >= (
                     SELECT seq FROM events WHERE thread_id=?1 AND turn_id=?2 AND kind='turn_started' ORDER BY seq DESC LIMIT 1
                 ) AND kind IN ('turn_started','message_steered','assistant_message_completed','tool_call_started','tool_call_completed')
                 ORDER BY seq LIMIT 20000",
            )?;
            Ok(statement
                .query_map(params![thread_id.to_string(), turn_id.to_string()], row_to_event)?
                .collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    /// The tool calls one turn started, in order, and the pull requests already
    /// linked to it: what turn-end pull request detection reads. Tool results are
    /// fetched one by one for the few calls that ran `gh` or `git push`.
    pub fn turn_tool_calls_and_links(&self, thread_id: ThreadId, turn_id: TurnId) -> Result<TurnToolCallsAndLinks> {
        self.with(|c| {
            let mut statement = c.prepare(
                "SELECT seq,thread_id,turn_id,at,payload FROM events
                 WHERE thread_id=?1 AND turn_id=?2 AND kind IN ('tool_call_started','pull_request_linked') ORDER BY seq LIMIT 20000",
            )?;
            let (mut calls, mut links) = (Vec::new(), Vec::new());
            for event in statement.query_map(params![thread_id.to_string(), turn_id.to_string()], row_to_event)? {
                let event = event?;
                match event.payload {
                    EventPayload::ToolCallStarted { call, .. } => calls.push((event.seq, call)),
                    EventPayload::PullRequestLinked { link } => links.push(link),
                    _ => {}
                }
            }
            Ok((calls, links))
        })
    }

    /// The thread's latest turn, for an event written between turns.
    pub fn latest_turn_id(&self, thread_id: ThreadId) -> Result<Option<TurnId>> {
        self.with(|c| {
            let turn: Option<Option<String>> = c
                .query_row(
                    "SELECT turn_id FROM events WHERE thread_id=?1 AND kind='turn_started' ORDER BY seq DESC LIMIT 1",
                    [thread_id.to_string()],
                    |row| row.get(0),
                )
                .optional()?;
            Ok(turn.flatten().map(parse_uuid).transpose()?)
        })
    }

    /// The thread's last settled turn: its id, the sequence of its settlement
    /// (`turn_completed` or `turn_failed`), and how many turns started at or
    /// before that sequence. `None` when no turn has settled yet. A thread
    /// recap covers history through this point, never a turn still running.
    pub fn latest_settled_turn(&self, thread_id: ThreadId) -> Result<Option<(TurnId, EventSeq, u32)>> {
        self.with(|c| {
            let settled: Option<(Option<String>, EventSeq)> = c
                .query_row(
                    "SELECT turn_id, seq FROM events WHERE thread_id=?1 AND kind IN ('turn_completed','turn_failed') AND turn_id IS NOT NULL ORDER BY seq DESC LIMIT 1",
                    [thread_id.to_string()],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()?;
            let Some((Some(turn), seq)) = settled else { return Ok(None) };
            let turns: i64 = c.query_row(
                "SELECT COUNT(*) FROM events WHERE thread_id=?1 AND kind='turn_started' AND seq<=?2",
                params![thread_id.to_string(), seq],
                |row| row.get(0),
            )?;
            Ok(Some((parse_uuid(turn)?, seq, turns.max(0) as u32)))
        })
    }

    /// Whether any event of `kinds` landed on the thread after `after`. Recap
    /// staleness reads this with the history-changing kinds, so usage updates
    /// and other bookkeeping never mark a recap stale.
    pub fn thread_has_event_kind_after(&self, thread_id: ThreadId, after: EventSeq, kinds: &[&str]) -> Result<bool> {
        if kinds.is_empty() {
            return Ok(false);
        }
        let placeholders = kinds.iter().map(|_| "?").collect::<Vec<_>>().join(",");
        let sql = format!("SELECT EXISTS(SELECT 1 FROM events WHERE thread_id=? AND seq>? AND kind IN ({placeholders}))");
        self.with(|c| {
            let mut statement = c.prepare(&sql)?;
            let mut values: Vec<rusqlite::types::Value> = vec![thread_id.to_string().into(), after.into()];
            values.extend(kinds.iter().map(|kind| rusqlite::types::Value::Text(kind.to_string())));
            let found: bool = statement.query_row(rusqlite::params_from_iter(values), |row| row.get(0))?;
            Ok(found)
        })
    }

    pub fn provider_session_before(&self, thread_id: ThreadId, through: EventSeq) -> Result<Option<ThreadEvent>> {
        self.with(|c| {
            c.query_row(
                "SELECT seq,thread_id,turn_id,at,payload FROM events
                WHERE thread_id=?1 AND seq<=?2 AND kind='provider_session_bound' ORDER BY seq DESC LIMIT 1",
                params![thread_id.to_string(), through],
                row_to_event,
            )
            .optional()
            .map_err(Into::into)
        })
    }

    /// Read only settled user/assistant messages, newest page first in SQL and
    /// returned in conversation order. This never hydrates a provider session.
    pub fn thread_message_events(
        &self,
        thread_id: ThreadId,
        through_seq: EventSeq,
        before_seq: Option<EventSeq>,
        limit: u32,
    ) -> Result<Vec<ThreadEvent>> {
        self.with(|c| {
            let before = before_seq.unwrap_or(i64::MAX).min(through_seq.saturating_add(1));
            let assistant_text = thread_history::corrected_assistant_text_sql("e", "?2");
            let mut st = c.prepare(&format!(
                "SELECT seq,thread_id,turn_id,at,
                   CASE WHEN kind='assistant_message_completed' THEN json_set(payload,'$.text',{assistant_text}) ELSE payload END
                 FROM (SELECT seq,thread_id,turn_id,at,kind,payload FROM events
                   WHERE thread_id=?1 AND seq<=?2 AND seq<?3
                     AND kind IN ('turn_started','assistant_message_completed')
                   ORDER BY seq DESC LIMIT ?4) e ORDER BY seq"
            ))?;
            Ok(st
                .query_map(params![thread_id.to_string(), through_seq, before, limit.clamp(1, 200) + 1], row_to_event)?
                .collect::<Result<Vec<_>, _>>()?)
        })
    }

    /// Latest user-authored turn. A new human turn resets bounded automatic peer
    /// wakeups for that chat task.
    pub fn thread_latest_human_turn_at(&self, thread_id: ThreadId) -> Result<Option<DateTime<Utc>>> {
        self.with(|c| {
            c.query_row(
                "SELECT e.at FROM events e
                 WHERE e.thread_id=?1 AND e.kind='turn_started'
                 ORDER BY e.seq DESC LIMIT 1",
                [thread_id.to_string()],
                |row| parse_time(row.get(0)?),
            )
            .optional()
            .map_err(Into::into)
        })
    }

    /// Latest turn a person started in `thread_id`: not a thread message,
    /// scheduled run, delegation brief or batch of agent results. Thread
    /// messaging resets its per-pair wake cap on it.
    pub fn thread_latest_person_turn_at(&self, thread_id: ThreadId) -> Result<Option<DateTime<Utc>>> {
        self.with(|c| {
            c.query_row(
                "SELECT e.at FROM events e
                 LEFT JOIN thread_messages tm ON tm.id=json_extract(e.payload,'$.message_id')
                 WHERE e.thread_id=?1 AND e.kind='turn_started' AND tm.id IS NULL
                   AND COALESCE(json_extract(e.payload,'$.message.parts[0].type'),'') NOT IN ('thread_message','agent_results','system_row')
                 ORDER BY e.seq DESC LIMIT 1",
                [thread_id.to_string()],
                |row| parse_time(row.get(0)?),
            )
            .optional()
            .map_err(Into::into)
        })
    }

    /// The text of the thread's own messages (prompts, steered messages and completed replies, never reasoning or tool
    /// output) whose stored payload contains `needle` (as JSON-encoded there), newest first among `after < seq <
    /// before`. `instr` is only a prefilter: callers judge the returned text. One batch per call, bounded by rows and by
    /// the payload bytes scanned, so the connection is released between batches; the second value is the next `before`,
    /// or `None` when the range is exhausted.
    pub fn thread_message_texts_containing(
        &self,
        thread_id: ThreadId,
        needle: &str,
        after: EventSeq,
        before: EventSeq,
    ) -> Result<(Vec<String>, Option<EventSeq>)> {
        const BATCH: i64 = 128;
        const BATCH_BYTES: i64 = 1024 * 1024;
        if needle.is_empty() {
            return Ok((Vec::new(), None));
        }
        let encoded = serde_json::to_string(needle)?;
        let needle = &encoded[1..encoded.len() - 1];
        let (payloads, next) = self.with(|c| {
            let mut st = c.prepare_cached(
                "SELECT seq, octet_length(payload), CASE WHEN instr(payload, ?4) > 0 THEN payload END FROM events
                 WHERE thread_id = ?1 AND seq > ?2 AND seq < ?3 AND kind IN ('assistant_message_completed', 'turn_started', 'message_steered')
                 ORDER BY seq DESC LIMIT ?5",
            )?;
            let mut rows = st.query(params![thread_id.to_string(), after, before, needle, BATCH])?;
            let (mut payloads, mut count, mut bytes, mut last) = (Vec::new(), 0, 0i64, None);
            while let Some(row) = rows.next()? {
                last = Some(row.get::<_, EventSeq>(0)?);
                bytes = bytes.saturating_add(row.get::<_, Option<i64>>(1)?.unwrap_or(0));
                if let Some(payload) = row.get::<_, Option<String>>(2)? {
                    payloads.push(payload);
                }
                count += 1;
                if bytes >= BATCH_BYTES {
                    break;
                }
            }
            let more = count == BATCH || bytes >= BATCH_BYTES;
            Ok((payloads, last.filter(|_| more)))
        })?;
        let texts = payloads
            .iter()
            .filter_map(|payload| match serde_json::from_str::<EventPayload>(payload).ok()? {
                EventPayload::AssistantMessageCompleted { text, .. } => Some(text),
                EventPayload::TurnStarted { message, .. } | EventPayload::MessageSteered { message, .. } => Some(message.plain_text()),
                _ => None,
            })
            .collect();
        Ok((texts, next))
    }

    /// The newest message event of the thread (see `thread_message_texts_containing`), 0 when there is none.
    pub fn thread_last_message_seq(&self, thread_id: ThreadId) -> Result<EventSeq> {
        self.with(|c| {
            c.query_row(
                "SELECT COALESCE(MAX(seq), 0) FROM events
                 WHERE thread_id = ?1 AND kind IN ('assistant_message_completed', 'turn_started', 'message_steered')",
                [thread_id.to_string()],
                |row| row.get(0),
            )
            .map_err(Into::into)
        })
    }

    /// One bounded batch of a thread's provider notices, newest first among
    /// `after < seq < before`, as `(seq, data)` pairs: only the notice's
    /// object `data` is read, never its text or any other event's payload.
    /// The batch bounds the events scanned, not just the notices returned,
    /// so a thread with no notices at all still releases the connection
    /// between batches instead of scanning its whole history under the lock.
    /// The second value is the next `before`, or `None` when the range is
    /// exhausted.
    pub fn provider_notice_data_batch(&self, thread_id: ThreadId, after: EventSeq, before: EventSeq) -> Result<ProviderNoticeBatch> {
        const BATCH: i64 = 1024;
        let thread = thread_id.to_string();
        let (rows, next) = self.with(|c| {
            // The oldest sequence this batch may look at: the BATCH-th newest
            // event in the range, read from the index alone. No such event
            // means the whole range fits in one batch.
            let floor: Option<EventSeq> = c
                .query_row(
                    "SELECT seq FROM events WHERE thread_id = ?1 AND seq > ?2 AND seq < ?3 ORDER BY seq DESC LIMIT 1 OFFSET ?4",
                    params![thread, after, before, BATCH - 1],
                    |row| row.get(0),
                )
                .optional()?;
            let lowest = floor.unwrap_or_else(|| after.saturating_add(1));
            let mut st = c.prepare_cached(
                "SELECT seq, CASE WHEN json_type(payload, '$.data') = 'object' THEN json_extract(payload, '$.data') END
                 FROM events
                 WHERE thread_id = ?1 AND seq >= ?2 AND seq < ?3 AND kind = 'provider_notice'
                 ORDER BY seq DESC",
            )?;
            let rows = st
                .query_map(params![thread, lowest, before], |row| Ok((row.get::<_, EventSeq>(0)?, row.get::<_, Option<String>>(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok((rows, floor))
        })?;
        let notices = rows.into_iter().map(|(seq, data)| (seq, data.and_then(|data| serde_json::from_str(&data).ok()))).collect();
        Ok((notices, next))
    }

    /// Keep a hydrated transcript aligned with the thread's acknowledged head.
    ///
    /// Read in bounded batches, releasing the connection between them: a long thread (tens of thousands of events,
    /// hundreds of MB) took the lock for a second or more, and every other read and write waited, a user's send among
    /// them (0.8 s measured for a 230 MB thread; ~20 ms now). Events only append with increasing `seq`, so the batches
    /// join into the same ordered list.
    pub fn events_for_thread_through(&self, thread_id: ThreadId, through_seq: EventSeq) -> Result<Vec<ThreadEvent>> {
        const BATCH: i64 = 256;
        const BATCH_BYTES: usize = 256 * 1024;
        let thread = thread_id.to_string();
        let mut events = Vec::new();
        let mut skipped = SkippedUnknownKinds::default();
        let mut after = 0;
        let mut outcome = Ok(());
        loop {
            // The batch cursor is the last row scanned, skipped unknown kinds
            // included, so the next batch starts past them.
            let batch = self.with(|c| {
                let mut st = c.prepare_cached(
                    "SELECT seq, thread_id, turn_id, at, payload FROM events WHERE thread_id = ?1 AND seq > ?2 AND seq <= ?3 ORDER BY seq LIMIT ?4",
                )?;
                let mut rows = st.query(params![thread, after, through_seq, BATCH])?;
                let (mut count, mut bytes, mut last) = (0, 0usize, None);
                while let Some(row) = rows.next()? {
                    bytes = bytes.saturating_add(row.get_ref(4)?.as_bytes().map_or(0, <[u8]>::len));
                    last = Some(row.get::<_, EventSeq>(0)?);
                    if let Some(event) = row_to_event_skipping_unknown(row, &mut skipped)? {
                        events.push(event);
                    }
                    count += 1;
                    if bytes >= BATCH_BYTES {
                        return Ok((true, last));
                    }
                }
                Ok((count == BATCH, last))
            });
            match batch {
                Ok((true, Some(seq))) => after = seq,
                Ok(_) => break,
                Err(error) => {
                    outcome = Err(error);
                    break;
                }
            }
            // The std mutex is not fair: re-locking at once would win against a waiting thread nearly every time.
            std::thread::yield_now();
        }
        skipped.log("reading a thread log");
        outcome?;
        Ok(events)
    }

    /// Fold bounded batches outside the connection lock. A saved long thread
    /// must not block the sidebar's sparse activity reads for its entire replay.
    pub fn project_transcript_through(&self, thread_id: ThreadId, through_seq: EventSeq) -> Result<Vec<TranscriptEntry>> {
        Ok(self.project_transcript_fold_through(thread_id, through_seq)?.finish())
    }

    /// The same fold, kept whole to mark tool streams on a page.
    pub fn project_transcript_fold_through(&self, thread_id: ThreadId, through_seq: EventSeq) -> Result<TranscriptFold> {
        let mut fold = TranscriptFold::omitting_tool_outputs();
        self.extend_transcript_fold(thread_id, &mut fold, 0, through_seq)?;
        Ok(fold)
    }

    /// Continue a fold that already holds every event through `after` with the
    /// events in `(after, through_seq]`. Events only append with increasing
    /// `seq`, so the result equals a fold from the beginning; a live thread's
    /// moving snapshot then costs its new events, not its whole history.
    pub fn extend_transcript_fold(
        &self,
        thread_id: ThreadId,
        fold: &mut TranscriptFold,
        after: EventSeq,
        through_seq: EventSeq,
    ) -> Result<()> {
        const BATCH: usize = 128;
        const BATCH_BYTES: usize = 256 * 1024;
        let mut after = after;
        let mut skipped = SkippedUnknownKinds::default();
        loop {
            let batch = self.with(|c| {
                // Exclude only known no-op events. Unknown/new kinds are still
                // scanned, so the cursor passes them, then skipped. Keep this
                // aligned with its no-op arm. Output deltas stay in: the fold
                // records which invocations streamed.
                // A tool result the fold would leave out anyway is read as its stub,
                // so a page never loads a multi-megabyte payload (#298).
                let mut statement = c.prepare_cached(&format!(
                    "SELECT {} FROM {}
                     WHERE e.thread_id = ?1 AND e.seq > ?2 AND e.seq <= ?3 AND e.kind NOT IN (
                       'async_questions_requested', 'provider_commands_updated', 'provider_usage_updated',
                       'thread_created', 'thread_updated', 'message_queued', 'message_queue_updated',
                       'thread_notes_updated', 'message_removed', 'thread_archived', 'checkpoint_updated',
                       'thread_message_held', 'thread_message_resolved', 'thread_message_updated'
                     ) ORDER BY e.seq LIMIT ?4",
                    storage::STUBBED_EVENT_COLUMNS,
                    storage::STUBBED_EVENTS_FROM
                ))?;
                let mut rows = statement.query(params![thread_id.to_string(), after, through_seq, BATCH as u32])?;
                let mut events = Vec::new();
                let (mut scanned, mut bytes, mut last) = (0usize, 0usize, None);
                while let Some(row) = rows.next()? {
                    bytes += storage::stubbed_payload_len(row)?;
                    scanned += 1;
                    last = Some(row.get::<_, EventSeq>(0)?);
                    let event = match storage::stubbed_event(row)? {
                        Some(event) => Some(event),
                        None => row_to_projection_event(row, &mut skipped)?,
                    };
                    if let Some(event) = event {
                        events.push(event);
                    }
                    // A single event can exceed the budget, but a batch never
                    // retains several oversized messages before folding them.
                    if bytes >= BATCH_BYTES {
                        break;
                    }
                }
                Ok((events, scanned, bytes, last))
            });
            let (events, scanned, bytes, last) = match batch {
                Ok(batch) => batch,
                Err(error) => {
                    skipped.log("folding a transcript");
                    return Err(error);
                }
            };
            let done = scanned < BATCH && bytes < BATCH_BYTES;
            if let Some(seq) = last {
                after = seq;
            }
            for event in &events {
                fold.apply(event);
            }
            if done {
                skipped.log("folding a transcript");
                return Ok(());
            }
        }
    }

    /// Fetch the completion belonging to this exact start, at the requested
    /// snapshot. A reused provider call ID must never hydrate an older row with
    /// a newer invocation's result.
    pub fn tool_call_output_through(
        &self,
        thread_id: ThreadId,
        tool_call_id: &str,
        start_seq: Option<EventSeq>,
        through_seq: EventSeq,
    ) -> Result<Option<(serde_json::Value, bool)>> {
        Ok(self
            .tool_call_result_through(thread_id, tool_call_id, start_seq, through_seq, false)?
            .map(|result| (result.output, result.is_error)))
    }

    /// Fetch a settled tool result and, when requested, its exact persisted
    /// output-delta stream. The stream is bounded by the requested snapshot,
    /// and the same intervening-start guard protects reused provider IDs.
    pub fn tool_call_result_through(
        &self,
        thread_id: ThreadId,
        tool_call_id: &str,
        start_seq: Option<EventSeq>,
        through_seq: EventSeq,
        include_stream: bool,
    ) -> Result<Option<SavedToolResult>> {
        self.with(|c| {
            let start: Option<EventSeq> = c
                .query_row(
                    "SELECT seq FROM events WHERE thread_id = ?1 AND kind = 'tool_call_started'
                 AND seq <= ?3 AND (?4 IS NULL OR seq = ?4)
                 AND json_extract(payload, '$.call.id') = ?2 ORDER BY seq DESC LIMIT 1",
                    params![thread_id.to_string(), tool_call_id, through_seq, start_seq],
                    |row| row.get(0),
                )
                .optional()?;
            let Some(start) = start else { return Ok(None) };
            let mut statement = c.prepare_cached(TOOL_OUTPUT_AT_START_SQL)?;
            let Some((_completion_seq, output, is_error)) =
                read_tool_completion_at_start(&mut statement, thread_id, tool_call_id, start, through_seq)?
            else {
                return Ok(None);
            };
            // Deltas can arrive just after the completion row on providers
            // that flush their stream asynchronously. Keep the caller's
            // snapshot barrier so hydration matches the live projection.
            let stream = read_tool_stream_at_start(c, thread_id, tool_call_id, start, through_seq, include_stream)?;
            let stream_omitted = !include_stream && stream.is_some();
            let stream = include_stream.then_some(stream).flatten();
            Ok(Some(SavedToolResult { output, is_error, stream, stream_omitted }))
        })
    }

    /// Hydrate only the page, preserving its sequence barrier and row identities.
    /// Decode all requested values before publishing any, so corrupt data cannot
    /// leave a partially hydrated response. Move the last use of each value.
    pub fn hydrate_tool_outputs_through(&self, thread_id: ThreadId, entries: &mut [TranscriptEntry], through_seq: EventSeq) -> Result<()> {
        let mut remaining = std::collections::HashMap::new();
        for entry in entries.iter() {
            if let TranscriptEntry::ToolCall { seq, call, complete: true, output_omitted: true, .. } = entry {
                *remaining.entry((*seq, call.id.clone())).or_insert(0usize) += 1;
            }
        }
        if remaining.is_empty() {
            return Ok(());
        }
        let mut outputs = self.with(|c| {
            let mut statement = c.prepare_cached(TOOL_OUTPUT_AT_START_SQL)?;
            let mut outputs = std::collections::HashMap::new();
            for entry in entries.iter() {
                if let TranscriptEntry::ToolCall { seq, call, complete: true, output_omitted: true, .. } = entry
                    && let std::collections::hash_map::Entry::Vacant(slot) = outputs.entry((*seq, call.id.clone()))
                {
                    slot.insert(read_tool_output_at_start(&mut statement, thread_id, &call.id, *seq, through_seq)?);
                }
            }
            Ok(outputs)
        })?;
        for entry in entries {
            if let TranscriptEntry::ToolCall { seq, call, output, output_omitted, is_error, complete: true, .. } = entry {
                if !*output_omitted {
                    continue;
                }
                let key = (*seq, call.id.clone());
                let uses = remaining.get_mut(&key).expect("requested omitted row");
                *uses -= 1;
                let result = if *uses == 0 { outputs.remove(&key).flatten() } else { outputs.get(&key).cloned().flatten() };
                if let Some((value, error)) = result {
                    *output = Some(value);
                    *is_error = error;
                    *output_omitted = false;
                }
            }
        }
        Ok(())
    }

    /// Reuse counts while only unrelated events arrive. The partial index also
    /// includes session bindings, which can hide a previously reported root agent.
    /// Read the actual event sequence since a stale thread upsert can reset last_seq.
    pub fn thread_activity(&self, thread_id: ThreadId) -> Result<ThreadActivitySummary> {
        let seq: Option<EventSeq> = self.with(|c| {
            let mut st = c.prepare_cached(ACTIVITY_SEQ_SQL)?;
            Ok(st.query_row([thread_id.to_string()], |row| row.get(0)).optional()?)
        })?;
        let Some(seq) = seq else {
            return Ok(project_thread_activity(thread_id, &[]));
        };
        let cache = || self.activity.lock().map_err(|_| anyhow::anyhow!("activity mutex poisoned"));
        if let Some((cached, summary)) = cache()?.get(&thread_id)
            && *cached == seq
        {
            return Ok(summary.clone());
        }
        let tasks = self.runtime_tasks_for_thread_through(thread_id, seq)?;
        let summary = project_thread_activity(thread_id, &tasks);
        // Keep only counts, never task payloads. Cap retained entries even as
        // projects are deleted or archived. A miss only costs a fresh fold.
        let mut entries = cache()?;
        if entries.len() < 4096 || entries.contains_key(&thread_id) {
            entries.insert(thread_id, (seq, summary.clone()));
        }
        Ok(summary)
    }

    pub fn runtime_tasks_for_thread_through(&self, thread_id: ThreadId, through_seq: EventSeq) -> Result<Vec<RuntimeTask>> {
        self.with(|c| {
            let mut st = c.prepare_cached(
                "SELECT seq, thread_id, turn_id, at, payload FROM events
                 WHERE thread_id = ?1 AND seq <= ?2 AND kind IN ('runtime_task_started', 'runtime_task_updated', 'runtime_task_completed', 'provider_session_bound')
                 ORDER BY seq",
            )?;
            let events = st.query_map(params![thread_id.to_string(), through_seq], row_to_event)?.collect::<Result<Vec<_>, _>>()?;
            Ok(project_runtime_tasks(&events))
        })
    }

    /// The thread's latest event of one of `kinds` (`EventPayload::kind` tags), without reading the rest of its log.
    pub fn latest_event_of_kinds(&self, thread_id: ThreadId, kinds: &[&str]) -> Result<Option<ThreadEvent>> {
        self.with(|c| {
            let placeholders = (0..kinds.len()).map(|index| format!("?{}", index + 2)).collect::<Vec<_>>().join(",");
            let sql = format!(
                "SELECT seq, thread_id, turn_id, at, payload FROM events WHERE thread_id = ?1 AND kind IN ({placeholders}) ORDER BY seq DESC LIMIT 1"
            );
            let thread = thread_id.to_string();
            let mut values: Vec<&dyn rusqlite::ToSql> = vec![&thread];
            values.extend(kinds.iter().map(|kind| kind as &dyn rusqlite::ToSql));
            Ok(c.query_row(&sql, values.as_slice(), row_to_event).optional()?)
        })
    }

    pub fn provider_usage_through(&self, thread_id: ThreadId, through_seq: EventSeq) -> Result<ProviderUsage> {
        self.with(|c| {
            let mut st = c.prepare_cached(PROVIDER_USAGE_THROUGH_SQL)?;
            let events = st.query_map(params![thread_id.to_string(), through_seq], row_to_event)?.collect::<Result<Vec<_>, _>>()?;
            Ok(project_provider_usage(&events))
        })
    }

    /// Read just the indexed question events first. Only outstanding tagged
    /// questions need a consultation lookup, including after daemon restart.
    pub fn pending_pal_questions(&self) -> Result<Vec<(ThreadEvent, String)>> {
        self.with(|c| {
            let mut statement = c.prepare_cached(
                "WITH pending AS MATERIALIZED (
                    SELECT thread_id, coalesce(json_extract(payload,'$.request.id'),json_extract(payload,'$.request_id')) AS id
                    FROM events WHERE kind IN ('async_questions_requested','async_questions_answered')
                    GROUP BY thread_id,id HAVING id GLOB 'pal:*' AND max(kind='async_questions_answered')=0
                 )
                 SELECT e.seq,e.thread_id,e.turn_id,e.at,e.payload,q.id
                 FROM pending q CROSS JOIN events e
                 WHERE e.thread_id=q.thread_id AND e.kind='pal_consultation_started'
                   AND json_extract(e.payload,'$.consultation_id')=substr(q.id,5,36)
                   AND EXISTS (SELECT 1 FROM threads t WHERE t.id=json_extract(e.payload,'$.lane_thread_id'))
                   AND NOT EXISTS (
                      SELECT 1 FROM events f WHERE f.thread_id=e.thread_id AND f.seq>e.seq
                       AND f.kind='pal_consultation_completed' AND json_extract(f.payload,'$.status') IN ('stopped','failed')
                       AND json_extract(f.payload,'$.consultation_id')=substr(q.id,5,36)
                   )
                 ORDER BY e.seq,q.id",
            )?;
            Ok(statement.query_map([], |row| Ok((row_to_event(row)?, row.get(5)?)))?.collect::<Result<Vec<_>, _>>()?)
        })
    }

    pub fn pending_questions_through(&self, thread_id: ThreadId, through_seq: EventSeq) -> Result<Vec<AsyncQuestionRequest>> {
        self.with(|c| {
            let mut st = c.prepare_cached(PENDING_QUESTIONS_THROUGH_SQL)?;
            let events = st.query_map(params![thread_id.to_string(), through_seq], row_to_event)?.collect::<Result<Vec<_>, _>>()?;
            let mut pending = project_pending_questions(&events);
            if pending.iter().any(|r| r.id.starts_with("pal:")) {
                let mut stopped = c.prepare_cached(
                    "SELECT json_extract(payload, '$.consultation_id') FROM events
                     WHERE thread_id=?1 AND seq<=?2 AND kind='pal_consultation_completed'
                     AND json_extract(payload, '$.status') IN ('stopped','failed')",
                )?;
                for id in stopped.query_map(params![thread_id.to_string(), through_seq], |row| row.get::<_, String>(0))? {
                    let prefix = format!("pal:{}:", id?);
                    pending.retain(|q| !q.id.starts_with(&prefix));
                }
            }
            Ok(pending)
        })
    }

    pub fn provider_commands_through(&self, thread_id: ThreadId, through_seq: EventSeq) -> Result<Vec<ProviderCommand>> {
        self.with(|c| {
            let payload: Option<String> = c
                .prepare_cached(PROVIDER_COMMANDS_THROUGH_SQL)?
                .query_row(params![thread_id.to_string(), through_seq], |row| row.get(0))
                .optional()?;
            match payload {
                None => Ok(Vec::new()),
                Some(text) => match serde_json::from_str::<EventPayload>(&text)? {
                    EventPayload::ProviderCommandsUpdated { commands } => Ok(commands),
                    _ => Ok(Vec::new()),
                },
            }
        })
    }

    pub fn runtime_tasks_for_thread(&self, thread_id: ThreadId) -> Result<Vec<RuntimeTask>> {
        self.runtime_tasks_for_thread_through(thread_id, i64::MAX)
    }

    // ---- approvals ----

    /// Record a waiting request. Only its redacted detail is stored: the
    /// card is answered by id, and the waiting tool or provider already
    /// holds the original input.
    pub fn approval_insert(&self, a: &ApprovalRequest) -> Result<()> {
        let shown = a.redacted_detail();
        self.with(|c| {
            c.execute(
                "INSERT INTO approvals(id, thread_id, turn_id, payload, resolved, decision, created_at) VALUES (?1, ?2, ?3, ?4, 0, NULL, ?5)",
                params![
                    shown.id.to_string(),
                    shown.thread_id.to_string(),
                    shown.turn_id.to_string(),
                    serde_json::to_string(&shown)?,
                    shown.created_at.to_rfc3339()
                ],
            )?;
            Ok(())
        })
    }

    /// Record the answer, exactly once: true when this call settled the
    /// request, false when another surface or settler already had, in
    /// which case nothing changes. A secret answer is stored redacted (see
    /// [`ApprovalRequest::redacted_decision`]); the caller delivers the
    /// original, and only the caller this returns true for may announce
    /// the resolution.
    pub fn approval_resolve(&self, id: ApprovalId, decision: &ApprovalDecision) -> Result<bool> {
        self.with(|c| {
            let stored = match approval_row(c, id)? {
                Some((approval, _)) => approval.redacted_decision(decision),
                None => decision.clone(),
            };
            let settled = c.execute(
                "UPDATE approvals SET resolved = 1, decision = ?2 WHERE id = ?1 AND resolved = 0",
                params![id.to_string(), serde_json::to_string(&stored)?],
            )?;
            Ok(settled == 1)
        })
    }

    pub fn approval_get(&self, id: ApprovalId) -> Result<Option<(ApprovalRequest, bool)>> {
        Ok(self.with(|c| approval_row(c, id))?.map(|(approval, resolved)| (approval.redacted_detail(), resolved)))
    }

    /// The recorded decision of a resolved request (a secret answer redacted), `None` while it waits.
    pub fn approval_decision(&self, id: ApprovalId) -> Result<Option<ApprovalDecision>> {
        self.with(|c| {
            let text: Option<Option<String>> =
                c.query_row("SELECT decision FROM approvals WHERE id = ?1 AND resolved = 1", [id.to_string()], |r| r.get(0)).optional()?;
            Ok(text.flatten().and_then(|text| serde_json::from_str(&text).ok()))
        })
    }

    pub fn approvals_pending(&self, thread_id: Option<ThreadId>) -> Result<Vec<ApprovalRequest>> {
        self.with(|c| {
            let (sql, arg) = match thread_id {
                Some(t) => ("SELECT payload FROM approvals WHERE resolved = 0 AND thread_id = ?1 ORDER BY created_at", t.to_string()),
                None => ("SELECT payload FROM approvals WHERE resolved = 0 AND ?1 = ?1 ORDER BY created_at", String::new()),
            };
            let mut st = c.prepare(sql)?;
            let rows = st.query_map([arg], |r| r.get::<_, String>(0))?;
            let mut out = Vec::new();
            for r in rows {
                let approval: ApprovalRequest = serde_json::from_str(&r?)?;
                out.push(approval.redacted_detail());
            }
            Ok(out)
        })
    }

    // ---- checkpoints ----

    pub fn checkpoint_upsert(&self, c: &Checkpoint) -> Result<()> {
        self.with(|conn| {
            let tx = conn.unchecked_transaction()?;
            // Group checkpoints: a later write (the turn's end) fills `after` per member
            // and keeps the `before` each member was snapshotted with. A resent turn
            // reruns its `before` write with no `after`, so a stored `after` is kept
            // the same way, never erased by the later write that lacks one.
            let repos = if c.repos.is_empty() {
                None
            } else {
                let existing: Option<String> = tx
                    .query_row(
                        "SELECT repos FROM checkpoints WHERE thread_id = ?1 AND turn_id = ?2",
                        params![c.thread_id.to_string(), c.turn_id.to_string()],
                        |r| r.get(0),
                    )
                    .optional()?
                    .flatten();
                let mut merged: Vec<RepoCheckpoint> = existing.map(|json| serde_json::from_str(&json)).transpose()?.unwrap_or_default();
                for repo in &c.repos {
                    match merged.iter_mut().find(|known| known.repo == repo.repo) {
                        Some(known) => known.after = repo.after.clone().or(known.after.take()),
                        None => merged.push(repo.clone()),
                    }
                }
                Some(serde_json::to_string(&merged)?)
            };
            tx.execute(
                "INSERT INTO checkpoints(turn_id, thread_id, before_commit, after_commit, created_at, provider_turn_id, provider_turn_end, repos, incomplete)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                 ON CONFLICT(thread_id, turn_id) DO UPDATE SET after_commit = COALESCE(excluded.after_commit, checkpoints.after_commit),
                    provider_turn_id = COALESCE(excluded.provider_turn_id, checkpoints.provider_turn_id),
                    provider_turn_end = COALESCE(excluded.provider_turn_end, checkpoints.provider_turn_end),
                    repos = COALESCE(excluded.repos, checkpoints.repos),
                    incomplete = MAX(excluded.incomplete, checkpoints.incomplete)",
                params![
                    c.turn_id.to_string(),
                    c.thread_id.to_string(),
                    c.before,
                    c.after,
                    c.created_at.to_rfc3339(),
                    c.provider_turn_id,
                    c.provider_turn_end,
                    repos,
                    c.incomplete
                ],
            )?;
            tx.commit()?;
            Ok(())
        })
    }

    pub fn checkpoint_get(&self, thread_id: ThreadId, turn_id: TurnId) -> Result<Option<Checkpoint>> {
        self.with(|conn| {
            Ok(conn
                .query_row(
                    "SELECT turn_id, thread_id, before_commit, after_commit, created_at, provider_turn_id, provider_turn_end, repos, incomplete FROM checkpoints WHERE thread_id = ?1 AND turn_id = ?2",
                    params![thread_id.to_string(), turn_id.to_string()],
                    row_to_checkpoint,
                )
                .optional()?)
        })
    }

    /// The thread that owns a checkpoint for this turn, if any. Turn ids are
    /// unique per conversation, but a fork copies its source's turn ids, so
    /// ownership questions ("is this another thread's checkpoint?") need the
    /// unscoped lookup.
    pub fn checkpoint_owner(&self, turn_id: TurnId) -> Result<Option<ThreadId>> {
        self.with(|conn| {
            Ok(conn
                .query_row("SELECT thread_id FROM checkpoints WHERE turn_id = ?1 LIMIT 1", [turn_id.to_string()], |row| {
                    row.get::<_, String>(0)
                })
                .optional()?
                .map(|id| id.parse())
                .transpose()?)
        })
    }

    pub fn checkpoints_for_thread(&self, thread_id: ThreadId) -> Result<Vec<Checkpoint>> {
        self.with(|conn| {
            let mut st = conn.prepare(
                "SELECT turn_id, thread_id, before_commit, after_commit, created_at, provider_turn_id, provider_turn_end, repos, incomplete FROM checkpoints WHERE thread_id = ?1 ORDER BY created_at",
            )?;
            Ok(st.query_map([thread_id.to_string()], row_to_checkpoint)?.collect::<Result<Vec<_>, _>>()?)
        })
    }

    // ---- usage ----

    /// Add a later report onto a turn's existing row instead of replacing
    /// it: usage that arrives after a turn settled, and a resent turn's
    /// failed attempt, belong to that same row and must not be lost when
    /// the turn's own completion lands, nor charged to the next turn.
    pub fn usage_add(&self, u: &TurnUsageRow) -> Result<()> {
        let cost_usd = u.cost_usd.filter(|cost| *cost >= 0.0);
        self.with(|c| {
            c.execute(
                "INSERT INTO turn_usage(turn_id, thread_id, provider_kind, model, input_tokens, output_tokens,
                    cache_read_tokens, cache_write_tokens, cost_usd, duration_ms, at,
                    reasoning_tokens, other_input_tokens, other_output_tokens,
                    other_cache_read_tokens, other_cache_write_tokens, partial, cache_write_1h_tokens, fast)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)
                 ON CONFLICT(turn_id) DO UPDATE SET
                    input_tokens = input_tokens + excluded.input_tokens,
                    output_tokens = output_tokens + excluded.output_tokens,
                    cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
                    cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
                    reasoning_tokens = reasoning_tokens + excluded.reasoning_tokens,
                    other_input_tokens = other_input_tokens + excluded.other_input_tokens,
                    other_output_tokens = other_output_tokens + excluded.other_output_tokens,
                    other_cache_read_tokens = other_cache_read_tokens + excluded.other_cache_read_tokens,
                    other_cache_write_tokens = other_cache_write_tokens + excluded.other_cache_write_tokens,
                    cache_write_1h_tokens = cache_write_1h_tokens + excluded.cache_write_1h_tokens,
                    cost_usd = CASE WHEN excluded.cost_usd IS NULL THEN cost_usd
                                    WHEN cost_usd IS NULL OR cost_usd < 0 THEN excluded.cost_usd
                                    ELSE cost_usd + excluded.cost_usd END,
                    duration_ms = duration_ms + excluded.duration_ms,
                    partial = MAX(partial, excluded.partial),
                    fast = MAX(fast, excluded.fast)",
                params![
                    u.turn_id.to_string(),
                    u.thread_id.to_string(),
                    u.provider.as_str(),
                    u.model,
                    u.usage.input_tokens as i64,
                    u.usage.output_tokens as i64,
                    u.usage.cache_read_tokens as i64,
                    u.usage.cache_write_tokens as i64,
                    cost_usd,
                    u.duration_ms as i64,
                    u.at.to_rfc3339(),
                    u.usage.reasoning_tokens as i64,
                    u.usage.other_input_tokens as i64,
                    u.usage.other_output_tokens as i64,
                    u.usage.other_cache_read_tokens as i64,
                    u.usage.other_cache_write_tokens as i64,
                    u.partial as i64,
                    u.usage.cache_write_1h_tokens as i64,
                    u.usage.fast as i64,
                ],
            )?;
            Ok(())
        })
    }

    pub fn usage_insert(&self, u: &TurnUsageRow) -> Result<()> {
        // A negative reported cost is bad data, not a refund: record it as
        // no reported cost so the turn prices from its rate, or reads as
        // unpriced, instead of subtracting from usage totals. A reported
        // zero stays a measurement.
        let cost_usd = u.cost_usd.filter(|cost| *cost >= 0.0);
        self.with(|c| {
            c.execute(
                "INSERT OR REPLACE INTO turn_usage(turn_id, thread_id, provider_kind, model, input_tokens, output_tokens,
                    cache_read_tokens, cache_write_tokens, cost_usd, duration_ms, at,
                    reasoning_tokens, other_input_tokens, other_output_tokens,
                    other_cache_read_tokens, other_cache_write_tokens, partial, cache_write_1h_tokens, fast)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)",
                params![
                    u.turn_id.to_string(),
                    u.thread_id.to_string(),
                    u.provider.as_str(),
                    u.model,
                    u.usage.input_tokens as i64,
                    u.usage.output_tokens as i64,
                    u.usage.cache_read_tokens as i64,
                    u.usage.cache_write_tokens as i64,
                    cost_usd,
                    u.duration_ms as i64,
                    u.at.to_rfc3339(),
                    u.usage.reasoning_tokens as i64,
                    u.usage.other_input_tokens as i64,
                    u.usage.other_output_tokens as i64,
                    u.usage.other_cache_read_tokens as i64,
                    u.usage.other_cache_write_tokens as i64,
                    u.partial as i64,
                    u.usage.cache_write_1h_tokens as i64,
                    u.usage.fast as i64,
                ],
            )?;
            Ok(())
        })
    }

    /// Recorded turns aggregated by UTC day and hour, provider, model, and thread: fine
    /// enough for pricing, model mapping, and cross-machine pooling to
    /// regroup them without losing the model split. `has_reported_cost`
    /// separates "the agent reported no cost" from "the cost was zero".
    pub fn usage_detail(&self, since: Option<DateTime<Utc>>) -> Result<Vec<methods::UsageDetailRow>> {
        Ok(self.usage_detail_counted(since)?.0)
    }

    /// [`Store::usage_detail`] plus the turns left out as unreadable.
    /// Each one is logged with its reason, so a damaged store or a newer
    /// version's rows are diagnosable instead of silently missing.
    pub fn usage_detail_counted(&self, since: Option<DateTime<Utc>>) -> Result<(Vec<methods::UsageDetailRow>, u64)> {
        self.with(|c| {
            let since = since.map(|s| s.to_rfc3339()).unwrap_or_else(|| "1970-01-01T00:00:00Z".into());
            // A damaged timestamp cannot be placed in or out of the range,
            // so it always counts; the rest count only inside the range.
            let unreadable_sql = format!(
                "SELECT turn_id, thread_id, provider_kind, at FROM turn_usage u \
                 WHERE NOT {readable} AND (NOT {timestamp} OR u.at >= ?1)",
                readable = readable_usage_sql("u."),
                timestamp = readable_timestamp_sql("u."),
            );
            let mut unreadable_st = c.prepare(&unreadable_sql)?;
            let unreadable_rows = unreadable_st
                .query_map([&since], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            for (turn_id, thread_id, provider_kind, at) in &unreadable_rows {
                tracing::warn!(
                    target: "koko::store",
                    turn_id = %turn_id,
                    thread_id = %thread_id,
                    reason = %unreadable_reason(turn_id, thread_id, provider_kind, at),
                    "usage turn could not be read and is left out of totals"
                );
            }
            let unreadable_turns = unreadable_rows.len() as u64;
            // Codex, Cursor, and Grok Build count cache reads and writes inside
            // `input_tokens`; normalize those rows to fresh input here so every
            // pooled total uses the same token basis. The other agents either
            // report fresh input apart from cache or are split at parse time.
            // Keep missing costs, reported zeroes and charges apart: pooling can price an agent's
            // zero-cost tokens separately without replacing or double-counting its reported charges.
            // A turn that reported no tokens and no cost had no telemetry: counted apart so its usage reads as
            // unknown, never as a measured zero. The project is named here, by the machine that knows it.
            // Rows stored before the insert guard may hold a negative cost: they read as
            // unreported here too, grouped with missing costs so their tokens price from
            // the rate table instead of netting against real charges in the same bucket.
            let detail_sql = format!(
                "SELECT substr(u.at, 1, 10), CAST(substr(u.at, 12, 2) AS INTEGER), u.provider_kind, u.model, u.thread_id, COUNT(*),
                        SUM(CASE WHEN u.provider_kind IN ('codex', 'cursor', 'grok-build') THEN MAX(u.input_tokens - u.cache_read_tokens - u.cache_write_tokens, 0) ELSE u.input_tokens END),
                        SUM(u.output_tokens), SUM(u.cache_read_tokens), SUM(u.cache_write_tokens),
                        COALESCE(SUM(CASE WHEN u.cost_usd >= 0 THEN u.cost_usd END), 0),
                        MAX(u.cost_usd IS NOT NULL AND u.cost_usd >= 0),
                        SUM((u.cost_usd IS NULL OR u.cost_usd < 0) AND u.input_tokens + u.output_tokens + u.cache_read_tokens + u.cache_write_tokens = 0),
                        (SELECT p.name FROM threads t JOIN projects p ON p.id = t.project_id WHERE t.id = u.thread_id),
                        SUM(u.reasoning_tokens), SUM(u.other_input_tokens), SUM(u.other_output_tokens),
                        SUM(u.other_cache_read_tokens), SUM(u.other_cache_write_tokens), SUM(u.partial),
                        SUM(u.cache_write_1h_tokens), u.fast
                 FROM turn_usage u WHERE u.at >= ?1 AND {readable}
                 GROUP BY substr(u.at, 1, 10), substr(u.at, 12, 2), u.provider_kind, u.model, u.thread_id,
                        (u.cost_usd IS NULL OR u.cost_usd < 0), COALESCE(u.cost_usd = 0, 0), u.fast
                 ORDER BY substr(u.at, 1, 10), substr(u.at, 12, 2), u.provider_kind, u.model, u.thread_id,
                        (u.cost_usd IS NULL OR u.cost_usd < 0), COALESCE(u.cost_usd = 0, 0), u.fast",
                readable = readable_usage_sql("u."),
            );
            let mut st = c.prepare(&detail_sql)?;
            let rows = st.query_map([since], |r| {
                Ok(methods::UsageDetailRow {
                    day: r.get::<_, String>(0)?,
                    hour: r.get::<_, Option<i64>>(1)?.and_then(|hour| u8::try_from(hour).ok()).filter(|hour| *hour < 24),
                    provider: r
                        .get::<_, String>(2)?
                        .parse()
                        .map_err(|error| {
                            rusqlite::Error::FromSqlConversionFailure(
                                2,
                                rusqlite::types::Type::Text,
                                Box::new(std::io::Error::new(std::io::ErrorKind::InvalidData, error)),
                            )
                        })?,
                    model: r.get::<_, Option<String>>(3)?,
                    thread_id: r.get::<_, String>(4)?,
                    project: r.get::<_, Option<String>>(13)?,
                    turns: r.get::<_, i64>(5)? as u64,
                    unmeasured_turns: r.get::<_, i64>(12)? as u64,
                    partial_turns: r.get::<_, i64>(19)? as u64,
                    usage: Usage {
                        input_tokens: r.get::<_, i64>(6)? as u64,
                        output_tokens: r.get::<_, i64>(7)? as u64,
                        cache_read_tokens: r.get::<_, i64>(8)? as u64,
                        cache_write_tokens: r.get::<_, i64>(9)? as u64,
                        reasoning_tokens: r.get::<_, i64>(14)? as u64,
                        other_input_tokens: r.get::<_, i64>(15)? as u64,
                        other_output_tokens: r.get::<_, i64>(16)? as u64,
                        other_cache_read_tokens: r.get::<_, i64>(17)? as u64,
                        other_cache_write_tokens: r.get::<_, i64>(18)? as u64,
                        cache_write_1h_tokens: r.get::<_, i64>(20)? as u64,
                        fast: r.get::<_, i64>(21)? != 0,
                    },
                    reported_cost_usd: r.get::<_, f64>(10)?,
                    has_reported_cost: r.get::<_, i64>(11)? != 0,
                })
            })?;
            Ok((rows.collect::<Result<Vec<_>, _>>()?, unreadable_turns))
        })
    }

    pub fn usage_summary(&self, since: Option<DateTime<Utc>>, group: methods::UsageGroup) -> Result<Vec<methods::UsageRow>> {
        self.with(|c| {
            let key_expr = match group {
                methods::UsageGroup::Provider => "provider_kind",
                methods::UsageGroup::Model => "COALESCE(model, '(default)')",
                methods::UsageGroup::Day => "substr(at, 1, 10)",
                methods::UsageGroup::Thread => "thread_id",
                methods::UsageGroup::Project => {
                    "COALESCE((SELECT p.name FROM threads t JOIN projects p ON p.id = t.project_id WHERE t.id = turn_usage.thread_id), 'unknown')"
                }
                // The store answers in UTC; the daemon's pooled summary shifts hours to the asker's time.
                methods::UsageGroup::Hour => "substr(at, 12, 2)",
                methods::UsageGroup::DayHour => "substr(at, 1, 13)",
            };
            // Grouped by agent and model too, so turns that reported no cost can be priced from their model's list rate.
            // Codex, Cursor, and Grok Build count cache reads and writes inside
            // `input_tokens`; the other agents count fresh input apart or are split
            // at parse time. Reduce the three to fresh input here, for stored rows
            // old and new alike, so pricing never pays for a cached token twice.
            // A stored negative cost reads as unreported, as in `usage_detail`: excluded from
            // the reported sum, and its tokens join the rate-table estimate below.
            const INPUT: &str = "CASE WHEN provider_kind IN ('codex', 'cursor', 'grok-build') THEN MAX(input_tokens - cache_read_tokens - cache_write_tokens, 0) ELSE input_tokens END";
            let sql = format!(
                "SELECT {key_expr} AS k, provider_kind, model, COUNT(*), SUM({INPUT}), SUM(output_tokens), SUM(cache_read_tokens), SUM(cache_write_tokens),
                    COALESCE(SUM(CASE WHEN cost_usd >= 0 THEN cost_usd END), 0),
                    SUM(CASE WHEN cost_usd IS NULL OR cost_usd < 0 THEN {INPUT} ELSE 0 END),
                    SUM(CASE WHEN cost_usd IS NULL OR cost_usd < 0 THEN output_tokens ELSE 0 END),
                    SUM(CASE WHEN cost_usd IS NULL OR cost_usd < 0 THEN cache_read_tokens ELSE 0 END),
                    SUM(CASE WHEN cost_usd IS NULL OR cost_usd < 0 THEN cache_write_tokens ELSE 0 END),
                    SUM((cost_usd IS NULL OR cost_usd < 0) AND input_tokens + output_tokens + cache_read_tokens + cache_write_tokens = 0),
                    SUM(reasoning_tokens), SUM(other_input_tokens), SUM(other_output_tokens),
                    SUM(other_cache_read_tokens), SUM(other_cache_write_tokens), SUM(partial),
                    SUM(CASE WHEN cost_usd IS NULL OR cost_usd < 0 THEN cache_write_1h_tokens ELSE 0 END),
                    SUM(cache_write_1h_tokens), fast
                 FROM turn_usage WHERE at >= ?1 AND {readable} GROUP BY k, provider_kind, model, fast ORDER BY k",
                readable = readable_usage_sql(""),
            );
            let since = since.map(|s| s.to_rfc3339()).unwrap_or_else(|| "1970-01-01T00:00:00Z".into());
            let mut st = c.prepare(&sql)?;
            let parts = st.query_map([since], |r| {
                let n = |i: usize| r.get::<_, i64>(i).map(|v| v as u64);
                let unpriced = Usage {
                    input_tokens: n(9)?,
                    output_tokens: n(10)?,
                    cache_read_tokens: n(11)?,
                    cache_write_tokens: n(12)?,
                    cache_write_1h_tokens: n(20)?,
                    fast: n(22)? != 0,
                    ..Usage::default()
                };
                let estimate = pricing::estimate_cost(r.get_ref(2)?.as_str_or_null()?, &unpriced);
                // An encoded Cursor selection groups under the model it
                // names, marked fast when it chose fast mode, so it merges
                // with plain rows for the same model. Stored rows stay as
                // recorded; only this read decodes.
                // A turn the agent reported at its fast speed tier is marked the same way.
                let reported_fast = n(22)? != 0;
                let key = match (group, r.get_ref(2)?.as_str_or_null()?.and_then(pricing::decode_cursor_selection)) {
                    (methods::UsageGroup::Model, Some((id, true))) => format!("{id} (fast)"),
                    (methods::UsageGroup::Model, Some((id, false))) if reported_fast => format!("{id} (fast)"),
                    (methods::UsageGroup::Model, Some((id, false))) => id,
                    (methods::UsageGroup::Model, None) if reported_fast => format!("{} (fast)", r.get::<_, String>(0)?),
                    _ => r.get::<_, String>(0)?,
                };
                let cache_saved_usd = pricing::cache_saved(
                    r.get_ref(2)?.as_str_or_null()?,
                    &Usage { cache_read_tokens: n(6)?, ..Usage::default() },
                );
                Ok(methods::UsageRow {
                    key,
                    provider: None,
                    turns: n(3)?,
                    unmeasured_turns: n(13)?,
                    partial_turns: n(19)?,
                    usage: Usage {
                        input_tokens: n(4)?,
                        output_tokens: n(5)?,
                        cache_read_tokens: n(6)?,
                        cache_write_tokens: n(7)?,
                        reasoning_tokens: n(14)?,
                        other_input_tokens: n(15)?,
                        other_output_tokens: n(16)?,
                        other_cache_read_tokens: n(17)?,
                        other_cache_write_tokens: n(18)?,
                        cache_write_1h_tokens: n(21)?,
                        fast: reported_fast,
                    },
                    cost_usd: r.get::<_, f64>(8)? + estimate.cost_usd.unwrap_or_default(),
                    cost_estimated: estimate.cost_usd.is_some(),
                    unpriced: estimate.unpriced,
                    cache_saved_usd,
                })
            })?;
            let mut rows: Vec<methods::UsageRow> = Vec::new();
            for part in parts {
                let part = part?;
                // Decoded labels need not sort next to the plain rows they
                // merge with, so match any earlier row, not only the last.
                match rows.iter_mut().find(|row| row.key == part.key) {
                    Some(row) => {
                        row.turns += part.turns;
                        row.unmeasured_turns += part.unmeasured_turns;
                        row.partial_turns += part.partial_turns;
                        row.usage.add(&part.usage);
                        row.cost_usd += part.cost_usd;
                        row.cost_estimated |= part.cost_estimated;
                        row.unpriced |= part.unpriced;
                        if let Some(saved) = part.cache_saved_usd {
                            *row.cache_saved_usd.get_or_insert(0.0) += saved;
                        }
                    }
                    _ => rows.push(part),
                }
            }
            Ok(rows)
        })
    }

    /// Latest reported plan limits per provider, folded from stored
    /// `provider_usage_updated` events. Last report wins: the most recent event
    /// (highest seq) for each window is authoritative, even if its percentage is
    /// lower than an earlier report (a window can reset, or usage can be re-read).
    pub fn latest_provider_limits(&self) -> Result<Vec<methods::ProviderLimits>> {
        use std::collections::BTreeMap;
        self.with(|c| {
            let mut st = c.prepare(PROVIDER_LIMITS_SQL)?;
            let rows = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)))?;
            let mut by_provider: BTreeMap<String, BTreeMap<String, UsageLimit>> = BTreeMap::new();
            let mut reported_at: BTreeMap<String, String> = BTreeMap::new();
            for row in rows {
                let (provider, payload, at) = row?;
                let Ok(value) = serde_json::from_str::<serde_json::Value>(&payload) else { continue };
                let Some(limits) = value.get("usage").and_then(|u| u.get("limits")).and_then(|l| l.as_array()) else {
                    continue;
                };
                reported_at.insert(provider.clone(), at);
                let windows = by_provider.entry(provider).or_default();
                // Rows arrive in seq order, so a later event overwrites an earlier one.
                for entry in limits {
                    let Ok(limit) = serde_json::from_value::<UsageLimit>(entry.clone()) else { continue };
                    let key = limit.window_minutes.map(|w| w.to_string()).unwrap_or_else(|| limit.name.clone());
                    windows.insert(key, limit);
                }
            }
            let providers = by_provider
                .into_iter()
                .filter_map(|(kind, windows)| {
                    let provider = kind.parse::<ProviderKind>().ok()?;
                    if windows.is_empty() {
                        return None;
                    }
                    let mut limits: Vec<UsageLimit> = windows.into_values().collect();
                    limits.sort_by_key(|l| l.window_minutes.unwrap_or(u64::MAX));
                    let updated_at =
                        reported_at.get(&kind).and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok()).map(|at| at.to_utc());
                    Some(methods::ProviderLimits {
                        provider,
                        limits,
                        updated_at,
                        source: Some(methods::LimitsSource::Stored),
                        plan: None,
                        stale: None,
                        retry_at: None,
                        instance: None,
                        account_key: None,
                        machine_id: None,
                        machine_name: None,
                        pooled_from: Vec::new(),
                        reset_credits: None,
                    })
                })
                .collect();
            Ok(providers)
        })
    }

    // ---- push tokens (mobile, later) ----

    pub fn push_token_upsert(&self, token: &str, platform: &str) -> Result<()> {
        self.with(|c| {
            c.execute(
                "INSERT INTO device_push_tokens(token, platform, created_at) VALUES (?1, ?2, ?3)
                 ON CONFLICT(token) DO UPDATE SET platform = excluded.platform",
                params![token, platform, Utc::now().to_rfc3339()],
            )?;
            Ok(())
        })
    }
}

/// Runtime tasks are created before SQLite assigns the enclosing event's
/// sequence. Stamp the durable launch/update anchors into the payload inside
/// the same store lock, then persist and broadcast that canonical snapshot.
fn stamp_runtime_task_sequence(payload: &mut EventPayload, seq: EventSeq) -> bool {
    let task = match payload {
        EventPayload::RuntimeTaskStarted { task }
        | EventPayload::RuntimeTaskUpdated { task }
        | EventPayload::RuntimeTaskCompleted { task } => task,
        _ => return false,
    };
    if task.started_seq == 0 {
        task.started_seq = seq;
    }
    task.updated_seq = seq;
    true
}

const THREAD_SELECT: &str = "SELECT id, project_id, title, provider_kind, provider_instance, model, effort, permission_mode, status,
    worktree_path, worktree_branch, cwd, provider_session_id, pinned, created_at, updated_at, last_seq,
    parent_thread_id, coordinator_project_id, subagent, delegation, members, origin, inbound, moved, older_at, keep_out_of_older, forked_from, diff_layout, quoted_from, tags, branch, snoozed_until, snoozed_indefinitely, snooze_woke_at, interaction_mode, comparison_group_id, archived_with, roots, last_turn_attention, problem, recap FROM threads";

const THREAD_MESSAGE_SELECT: &str = "SELECT id, operation_id, from_thread_id, to_thread_id, purpose, reply_to, body, delivery, state,
    held_reason, created_at, updated_at FROM thread_messages";

fn enum_from_column<T: serde::de::DeserializeOwned>(value: String) -> rusqlite::Result<T> {
    serde_json::from_value(serde_json::Value::String(value)).map_err(other)
}

fn row_to_thread_message(r: &rusqlite::Row<'_>) -> rusqlite::Result<ThreadMessageRecord> {
    Ok(ThreadMessageRecord {
        id: parse_uuid(r.get::<_, String>(0)?)?,
        operation_id: parse_uuid(r.get::<_, String>(1)?)?,
        from_thread_id: r.get::<_, Option<String>>(2)?.map(parse_uuid).transpose()?,
        to_thread_id: parse_uuid(r.get::<_, String>(3)?)?,
        purpose: enum_from_column(r.get::<_, String>(4)?)?,
        reply_to: r.get::<_, Option<String>>(5)?.map(parse_uuid).transpose()?,
        body: r.get(6)?,
        delivery: enum_from_column(r.get::<_, String>(7)?)?,
        state: enum_from_column(r.get::<_, String>(8)?)?,
        held_reason: r.get(9)?,
        created_at: parse_time(r.get::<_, String>(10)?)?,
        updated_at: parse_time(r.get::<_, String>(11)?)?,
    })
}

/// The stored form of a project's Coordinator overrides; none when it has no override.
fn coordinator_json(project: &Project) -> rusqlite::Result<Option<String>> {
    project
        .coordinator
        .as_ref()
        .filter(|overrides| !overrides.is_empty())
        .map(serde_json::to_string)
        .transpose()
        .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))
}

fn row_to_project(r: &rusqlite::Row<'_>) -> rusqlite::Result<Project> {
    let identity: ProjectRepoIdentity = r
        .get::<_, Option<String>>(14)?
        .map(|json| serde_json::from_str(&json))
        .transpose()
        .map_err(|error| rusqlite::Error::FromSqlConversionFailure(14, rusqlite::types::Type::Text, Box::new(error)))?
        .unwrap_or_default();
    Ok(Project {
        repo: identity.repo,
        repos: identity.repos,
        id: parse_uuid(r.get::<_, String>(0)?)?,
        name: r.get(1)?,
        path: r.get(2)?,
        is_git: r.get(3)?,
        worktrees_default: r.get(4)?,
        task_prefix: r.get(7)?,
        brief_in_all_threads: r.get(8)?,
        coordinator: r
            .get::<_, Option<String>>(9)?
            .map(|json| serde_json::from_str(&json))
            .transpose()
            .map_err(|error| rusqlite::Error::FromSqlConversionFailure(9, rusqlite::types::Type::Text, Box::new(error)))?,
        space_id: r.get::<_, Option<String>>(10)?.map(parse_uuid).transpose()?,
        created_at: parse_time(r.get::<_, String>(5)?)?,
        updated_at: parse_time(r.get::<_, String>(6)?)?,
        kind: groups::parse_kind(&r.get::<_, String>(11)?),
        members: Vec::new(),
        instructions_offer_dismissed: r.get(12)?,
        worktree_copy: r
            .get::<_, Option<String>>(13)?
            .map(|json| serde_json::from_str(&json))
            .transpose()
            .map_err(|error| rusqlite::Error::FromSqlConversionFailure(13, rusqlite::types::Type::Text, Box::new(error)))?
            .unwrap_or_default(),
        // NULL (rows from before the column) seeds, like a fresh project.
        worktree_seed: r.get::<_, Option<bool>>(15)?.unwrap_or(true),
        roots: Vec::new(),
        roots_revision: r.get::<_, i64>(16)?.max(0) as u64,
    })
}

const PROJECT_SELECT: &str = "SELECT id, name, path, is_git, worktrees_default, created_at, updated_at, task_prefix, brief_in_all_threads,
    coordinator, space_id, kind, instructions_offer_dismissed, worktree_copy, repo_identity, worktree_seed, roots_revision FROM projects";

fn with_members(c: &Connection, project: Option<Project>) -> Result<Option<Project>> {
    let Some(project) = project else { return Ok(None) };
    let mut one = [project];
    groups::attach_members(c, &mut one)?;
    roots::attach_roots(c, &mut one)?;
    let [project] = one;
    Ok(Some(project))
}

fn worktree_copy_json(project: &Project) -> rusqlite::Result<Option<String>> {
    if project.worktree_copy.is_empty() {
        return Ok(None);
    }
    serde_json::to_string(&project.worktree_copy).map(Some).map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))
}

/// Prefix of the error a thread row with a harness this daemon doesn't know gives (`ProviderKind::from_str`, through `other`).
const UNKNOWN_PROVIDER: &str = "unknown provider: ";

/// Threads from a list query, without the rows of a harness this daemon doesn't know (a newer daemon's
/// thread, after a downgrade): one such row must not hide every other thread. Any other error still fails.
fn known_threads(rows: impl Iterator<Item = rusqlite::Result<Thread>>) -> rusqlite::Result<Vec<Thread>> {
    let mut threads = Vec::new();
    for row in rows {
        match row {
            Ok(thread) => threads.push(thread),
            Err(rusqlite::Error::FromSqlConversionFailure(_, _, error)) if error.to_string().starts_with(UNKNOWN_PROVIDER) => {
                tracing::warn!(target: "koko::store", %error, "skipped a thread of a harness this Koko doesn't know");
            }
            Err(error) => return Err(error),
        }
    }
    Ok(threads)
}

fn row_to_thread(r: &rusqlite::Row<'_>) -> rusqlite::Result<Thread> {
    let subagent: Option<SubagentInfo> =
        r.get::<_, Option<String>>(19)?.map(|json| serde_json::from_str(&json).map_err(other)).transpose()?;
    let kind: String = r.get(3)?;
    let mode: String = r.get(7)?;
    let status: String = r.get(8)?;
    let wt_path: Option<String> = r.get(9)?;
    let wt_branch: Option<String> = r.get(10)?;
    Ok(Thread {
        id: parse_uuid(r.get::<_, String>(0)?)?,
        project_id: parse_uuid(r.get::<_, String>(1)?)?,
        title: r.get(2)?,
        provider: ProviderInstance { kind: kind.parse().map_err(|e: String| other(std::io::Error::other(e)))?, instance: r.get(4)? },
        model: r.get(5)?,
        effort: r.get(6)?,
        permission_mode: serde_json::from_value(serde_json::Value::String(mode)).map_err(other)?,
        status: serde_json::from_value(serde_json::Value::String(status)).map_err(other)?,
        worktree: match (wt_path, wt_branch) {
            (Some(path), Some(branch)) => Some(WorktreeInfo { path, branch }),
            _ => None,
        },
        cwd: r.get(11)?,
        provider_session_id: r.get(12)?,
        pinned: r.get(13)?,
        created_at: parse_time(r.get::<_, String>(14)?)?,
        updated_at: parse_time(r.get::<_, String>(15)?)?,
        last_seq: r.get(16)?,
        parent_thread_id: r.get::<_, Option<String>>(17)?.map(parse_uuid).transpose()?,
        coordinator_project_id: r.get::<_, Option<String>>(18)?.map(parse_uuid).transpose()?,
        read_only: subagent.is_some(),
        subagent,
        delegation: r.get::<_, Option<String>>(20)?.map(|json| serde_json::from_str(&json).map_err(other)).transpose()?,
        members: r.get::<_, Option<String>>(21)?.map(|json| serde_json::from_str(&json).map_err(other)).transpose()?.unwrap_or_default(),
        origin: r.get::<_, Option<String>>(22)?.map(|json| serde_json::from_str(&json).map_err(other)).transpose()?,
        inbound: r.get::<_, Option<String>>(23)?.map(|json| serde_json::from_str(&json).map_err(other)).transpose()?,
        moved: r.get::<_, Option<String>>(24)?.map(|json| serde_json::from_str(&json).map_err(other)).transpose()?,
        older_at: r.get::<_, Option<String>>(25)?.map(parse_time).transpose()?,
        keep_out_of_older: r.get(26)?,
        snoozed_until: r.get::<_, Option<String>>(32)?.map(parse_time).transpose()?,
        snoozed_indefinitely: r.get(33)?,
        snooze_woke_at: r.get::<_, Option<String>>(34)?.map(parse_time).transpose()?,
        last_turn_attention: TurnAttentionPolicy::from_stored(r.get::<_, Option<String>>(39)?.as_deref()),
        problem: ThreadProblem::from_stored(r.get::<_, Option<String>>(40)?.as_deref()),
        // A recap this build cannot read is none: it only ever describes a past turn.
        recap: r.get::<_, Option<String>>(41)?.and_then(|json| serde_json::from_str(&json).ok()),
        forked_from: r.get::<_, Option<String>>(27)?.map(|json| serde_json::from_str(&json).map_err(other)).transpose()?,
        latest_reply_preview: None,
        next_turn_target: None,
        diff_layout: DiffLayout::from_stored(r.get::<_, Option<String>>(28)?.as_deref()),
        interaction_mode: InteractionMode::from_stored(r.get::<_, Option<String>>(35)?.as_deref()),
        quoted_from: r.get::<_, Option<String>>(29)?.map(|json| serde_json::from_str(&json).map_err(other)).transpose()?,
        branch: r.get(31)?,
        comparison_group_id: r.get(36)?,
        archived_with: r.get::<_, Option<String>>(37)?.map(parse_uuid).transpose()?,
        // A stored list this build cannot read is no folders: never a wider grant.
        roots: r.get::<_, Option<String>>(38)?.and_then(|json| serde_json::from_str(&json).ok()).unwrap_or_default(),
        // A stored list this build cannot read is no tags, never a lost row.
        tags: r
            .get::<_, Option<String>>(30)?
            .and_then(|json| serde_json::from_str::<Vec<String>>(&json).ok())
            .map(|tags| normalize_thread_tags(&tags))
            .unwrap_or_default(),
    })
}

fn row_to_checkpoint(r: &rusqlite::Row<'_>) -> rusqlite::Result<Checkpoint> {
    Ok(Checkpoint {
        turn_id: parse_uuid(r.get::<_, String>(0)?)?,
        thread_id: parse_uuid(r.get::<_, String>(1)?)?,
        before: r.get(2)?,
        after: r.get(3)?,
        created_at: parse_time(r.get::<_, String>(4)?)?,
        provider_turn_id: r.get(5)?,
        provider_turn_end: r.get(6)?,
        repos: r.get::<_, Option<String>>(7)?.map(|json| serde_json::from_str(&json).map_err(other)).transpose()?.unwrap_or_default(),
        incomplete: r.get(8)?,
    })
}

pub(crate) const TOOL_OUTPUT_AT_START_SQL: &str = "
    SELECT c.seq, c.payload FROM events c
    WHERE c.thread_id = ?1 AND c.kind = 'tool_call_completed'
      AND json_extract(c.payload, '$.tool_call_id') = ?2
      AND c.seq > ?3 AND c.seq <= ?4
      AND EXISTS (SELECT 1 FROM events s WHERE s.seq = ?3 AND s.thread_id = ?1
                  AND s.kind = 'tool_call_started' AND json_extract(s.payload, '$.call.id') = ?2)
      AND NOT EXISTS (SELECT 1 FROM events n WHERE n.thread_id = ?1
                      AND n.seq > ?3 AND n.seq <= c.seq AND n.kind = 'tool_call_started'
                      AND json_extract(n.payload, '$.call.id') = ?2)
    ORDER BY c.seq DESC LIMIT 1";

fn read_tool_completion_at_start(
    statement: &mut rusqlite::Statement<'_>,
    thread_id: ThreadId,
    tool_call_id: &str,
    start_seq: EventSeq,
    through_seq: EventSeq,
) -> Result<Option<(EventSeq, serde_json::Value, bool)>> {
    let mut rows = statement.query(params![thread_id.to_string(), tool_call_id, start_seq, through_seq])?;
    let Some(row) = rows.next()? else { return Ok(None) };
    let seq = row.get(0)?;
    let payload: EventPayload = serde_json::from_str(row.get_ref(1)?.as_str()?)?;
    match payload {
        EventPayload::ToolCallCompleted { output, is_error, .. } => Ok(Some((seq, output, is_error))),
        _ => anyhow::bail!("invalid stored tool completion"),
    }
}

pub(crate) fn read_tool_output_at_start(
    statement: &mut rusqlite::Statement<'_>,
    thread_id: ThreadId,
    tool_call_id: &str,
    start_seq: EventSeq,
    through_seq: EventSeq,
) -> Result<Option<(serde_json::Value, bool)>> {
    Ok(read_tool_completion_at_start(statement, thread_id, tool_call_id, start_seq, through_seq)?
        .map(|(_, output, is_error)| (output, is_error)))
}

fn read_tool_stream_at_start(
    c: &Connection,
    thread_id: ThreadId,
    tool_call_id: &str,
    start_seq: EventSeq,
    through_seq: EventSeq,
    include_stream: bool,
) -> Result<Option<String>> {
    let sql = if include_stream {
        "SELECT json_extract(d.payload, '$.delta') FROM events d
         WHERE d.thread_id = ?1 AND d.kind = 'tool_call_output_delta'
           AND d.seq > ?2 AND d.seq <= ?3
           AND json_extract(d.payload, '$.tool_call_id') = ?4
           AND NOT EXISTS (
             SELECT 1 FROM events s
             WHERE s.thread_id = ?1 AND s.kind = 'tool_call_started'
               AND s.seq > ?2 AND s.seq <= d.seq
               AND json_extract(s.payload, '$.call.id') = ?4
           )
         ORDER BY d.seq"
    } else {
        "SELECT 1 FROM events d
         WHERE d.thread_id = ?1 AND d.kind = 'tool_call_output_delta'
           AND d.seq > ?2 AND d.seq <= ?3
           AND json_extract(d.payload, '$.tool_call_id') = ?4
           AND NOT EXISTS (
             SELECT 1 FROM events s
             WHERE s.thread_id = ?1 AND s.kind = 'tool_call_started'
               AND s.seq > ?2 AND s.seq <= d.seq
               AND json_extract(s.payload, '$.call.id') = ?4
           )
         LIMIT 1"
    };
    if !include_stream {
        return Ok(c
            .query_row(sql, params![thread_id.to_string(), start_seq, through_seq, tool_call_id], |row| row.get::<_, i64>(0))
            .optional()?
            .map(|_| String::new()));
    }
    let mut statement = c.prepare_cached(sql)?;
    let mut rows = statement.query(params![thread_id.to_string(), start_seq, through_seq, tool_call_id])?;
    let mut stream = None;
    while let Some(row) = rows.next()? {
        let delta: String = row.get(0)?;
        stream.get_or_insert_with(String::new).push_str(&delta);
    }
    Ok(stream)
}

/// Stored events skipped by one read because their kind is unknown to this
/// build (a newer daemon wrote them, then this one read the same data
/// folder). Counted across the whole read and logged once, never per event,
/// and the rows stay stored untouched for a build that knows them.
#[derive(Default)]
struct SkippedUnknownKinds {
    count: usize,
    first_kind: Option<String>,
}

impl SkippedUnknownKinds {
    fn note(&mut self, kind: &str) {
        self.count += 1;
        if self.first_kind.is_none() {
            self.first_kind = Some(kind.to_string());
        }
    }

    fn log(&self, reading: &str) {
        if self.count > 0 {
            tracing::warn!(
                target: "koko::store",
                count = self.count,
                first_kind = self.first_kind.as_deref().unwrap_or_default(),
                "skipped stored events of a kind this Koko doesn't know while {reading}"
            );
        }
    }
}

/// Decode one stored payload. `None` only when its `kind` names no variant
/// this build knows: an additive event from a newer daemon, skipped so the
/// rest of the log still reads. A corrupt payload of a known kind, a missing
/// or non-string kind, and malformed JSON all keep their decode error.
fn decode_stored_payload(payload: &str, skipped: &mut SkippedUnknownKinds) -> std::result::Result<Option<EventPayload>, serde_json::Error> {
    match serde_json::from_str(payload) {
        Ok(payload) => Ok(Some(payload)),
        Err(error) => {
            #[derive(serde::Deserialize)]
            struct KindOnly {
                kind: String,
            }
            match serde_json::from_str::<KindOnly>(payload) {
                Ok(KindOnly { kind }) if !EventPayload::is_known_kind(&kind) => {
                    skipped.note(&kind);
                    Ok(None)
                }
                _ => Err(error),
            }
        }
    }
}

fn row_to_event(r: &rusqlite::Row<'_>) -> rusqlite::Result<ThreadEvent> {
    let payload: String = r.get(4)?;
    let turn: Option<String> = r.get(2)?;
    let mut payload: EventPayload = serde_json::from_str(&payload).map_err(other)?;
    redact_approval_payload(&mut payload);
    Ok(ThreadEvent {
        seq: r.get(0)?,
        thread_id: parse_uuid(r.get::<_, String>(1)?)?,
        turn_id: turn.map(parse_uuid).transpose()?,
        at: parse_time(r.get::<_, String>(3)?)?,
        payload,
    })
}

/// `row_to_event` for reads that scan the whole log: an unknown kind comes
/// back as `None` for the caller to skip past, everything else as before.
fn row_to_event_skipping_unknown(r: &rusqlite::Row<'_>, skipped: &mut SkippedUnknownKinds) -> rusqlite::Result<Option<ThreadEvent>> {
    let payload: String = r.get(4)?;
    let Some(mut payload) = decode_stored_payload(&payload, skipped).map_err(other)? else {
        return Ok(None);
    };
    let turn: Option<String> = r.get(2)?;
    redact_approval_payload(&mut payload);
    Ok(Some(ThreadEvent {
        seq: r.get(0)?,
        thread_id: parse_uuid(r.get::<_, String>(1)?)?,
        turn_id: turn.map(parse_uuid).transpose()?,
        at: parse_time(r.get::<_, String>(3)?)?,
        payload,
    }))
}

#[derive(serde::Deserialize)]
struct BorrowedToolCompletion<'a> {
    tool_call_id: String,
    #[serde(borrow)]
    output: &'a serde_json::value::RawValue,
    #[serde(default)]
    output_omitted: bool,
    is_error: bool,
    #[serde(default)]
    result_unknown: bool,
}

fn compact_or_decode_tool_completion(payload: &str, preserve_omission: bool) -> std::result::Result<EventPayload, serde_json::Error> {
    let raw: BorrowedToolCompletion<'_> = serde_json::from_str(payload)?;
    let output = if (preserve_omission && raw.output_omitted) || raw.output.get().len() <= LARGE_TOOL_OUTPUT_BYTES {
        serde_json::from_str(raw.output.get())?
    } else {
        serde_json::Value::Null
    };
    Ok(EventPayload::ToolCallCompleted {
        tool_call_id: raw.tool_call_id,
        output,
        output_omitted: (preserve_omission && raw.output_omitted) || raw.output.get().len() > LARGE_TOOL_OUTPUT_BYTES,
        stream_recoverable: false,
        is_error: raw.is_error,
        result_unknown: raw.result_unknown,
    })
}

fn row_to_projection_event(r: &rusqlite::Row<'_>, skipped: &mut SkippedUnknownKinds) -> rusqlite::Result<Option<ThreadEvent>> {
    // The legacy stored projection decides omission from the persisted value,
    // rather than trusting a transport-only omission marker in imported logs.
    row_to_compact_event_inner(r, false, skipped)
}

fn row_to_compact_event(r: &rusqlite::Row<'_>, skipped: &mut SkippedUnknownKinds) -> rusqlite::Result<Option<ThreadEvent>> {
    row_to_compact_event_inner(r, true, skipped)
}

fn row_to_compact_event_inner(
    r: &rusqlite::Row<'_>,
    preserve_omission: bool,
    skipped: &mut SkippedUnknownKinds,
) -> rusqlite::Result<Option<ThreadEvent>> {
    let kind: String = r.get(4)?;
    let payload = r.get_ref(5)?.as_str()?;
    let turn: Option<String> = r.get(2)?;
    let mut payload = if kind == "tool_call_completed" {
        compact_or_decode_tool_completion(payload, preserve_omission).map_err(other)?
    } else if kind == "tool_call_output_delta" && !preserve_omission {
        // The projection keeps which invocation streamed, not what it printed.
        #[derive(serde::Deserialize)]
        struct Identity {
            tool_call_id: String,
        }
        let Identity { tool_call_id } = serde_json::from_str(payload).map_err(other)?;
        EventPayload::ToolCallOutputDelta { tool_call_id, delta: String::new() }
    } else {
        match decode_stored_payload(payload, skipped).map_err(other)? {
            Some(payload) => payload,
            None => return Ok(None),
        }
    };
    redact_approval_payload(&mut payload);
    Ok(Some(ThreadEvent {
        seq: r.get(0)?,
        thread_id: parse_uuid(r.get::<_, String>(1)?)?,
        turn_id: turn.map(parse_uuid).transpose()?,
        at: parse_time(r.get::<_, String>(3)?)?,
        payload,
    }))
}

fn parse_uuid(s: String) -> rusqlite::Result<Uuid> {
    s.parse().map_err(other)
}

fn parse_time(s: String) -> rusqlite::Result<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(&s).map(|t| t.with_timezone(&Utc)).map_err(other)
}

fn other<E: std::error::Error + Send + Sync + 'static>(e: E) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(e))
}

fn write_thread(c: &Connection, t: &Thread) -> Result<()> {
    c.execute(
        "INSERT INTO threads(id, project_id, title, provider_kind, provider_instance, model, effort, permission_mode,
                    status, worktree_path, worktree_branch, cwd, provider_session_id, pinned, created_at, updated_at, last_seq,
                    parent_thread_id, coordinator_project_id, subagent, delegation, members, origin, inbound, forked_from, quoted_from, branch, interaction_mode, comparison_group_id, archived_with, roots)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29, ?30, ?31)
                 ON CONFLICT(id) DO UPDATE SET
                    provider_kind = excluded.provider_kind, provider_instance = excluded.provider_instance,
                    title = excluded.title, model = excluded.model, effort = excluded.effort, permission_mode = excluded.permission_mode,
                    status = excluded.status, worktree_path = excluded.worktree_path, worktree_branch = excluded.worktree_branch,
                    cwd = excluded.cwd, provider_session_id = excluded.provider_session_id, pinned = excluded.pinned,
                    updated_at = excluded.updated_at, last_seq = excluded.last_seq,
                    parent_thread_id = COALESCE(threads.parent_thread_id, excluded.parent_thread_id),
                    coordinator_project_id = excluded.coordinator_project_id,
                    subagent = COALESCE(excluded.subagent, threads.subagent),
                    delegation = COALESCE(excluded.delegation, threads.delegation),
                    members = COALESCE(excluded.members, threads.members),
                    origin = COALESCE(threads.origin, excluded.origin),
                    inbound = COALESCE(threads.inbound, excluded.inbound),
                    forked_from = COALESCE(excluded.forked_from, threads.forked_from),
                    quoted_from = COALESCE(threads.quoted_from, excluded.quoted_from),
                    branch = COALESCE(excluded.branch, threads.branch),
                    comparison_group_id = COALESCE(threads.comparison_group_id, excluded.comparison_group_id),
                    roots = COALESCE(threads.roots, excluded.roots)",
        params![
            t.id.to_string(),
            t.project_id.to_string(),
            t.title,
            t.provider.kind.as_str(),
            t.provider.instance,
            t.model,
            t.effort,
            serde_json::to_value(t.permission_mode)?.as_str().unwrap().to_string(),
            serde_json::to_value(t.status)?.as_str().unwrap().to_string(),
            t.worktree.as_ref().map(|w| w.path.clone()),
            t.worktree.as_ref().map(|w| w.branch.clone()),
            t.cwd,
            t.provider_session_id,
            t.pinned,
            t.created_at.to_rfc3339(),
            t.updated_at.to_rfc3339(),
            t.last_seq,
            t.parent_thread_id.map(|id| id.to_string()),
            t.coordinator_project_id.map(|id| id.to_string()),
            t.subagent.as_ref().map(serde_json::to_string).transpose()?,
            t.delegation.as_ref().map(serde_json::to_string).transpose()?,
            (!t.members.is_empty()).then(|| serde_json::to_string(&t.members)).transpose()?,
            t.origin.as_ref().map(serde_json::to_string).transpose()?,
            t.inbound.as_ref().map(serde_json::to_string).transpose()?,
            t.forked_from.as_ref().map(serde_json::to_string).transpose()?,
            t.quoted_from.as_ref().map(serde_json::to_string).transpose()?,
            t.branch,
            (!t.interaction_mode.is_default()).then(|| t.interaction_mode.as_str()),
            t.comparison_group_id,
            t.archived_with.map(|id| id.to_string()),
            (!t.roots.is_empty()).then(|| serde_json::to_string(&t.roots)).transpose()?,
        ],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sqlite_error(code: i32) -> anyhow::Error {
        rusqlite::Error::SqliteFailure(rusqlite::ffi::Error::new(code), None).into()
    }

    #[test]
    fn only_busy_and_locked_write_failures_are_transient() {
        // SQLITE_BUSY and SQLITE_LOCKED retry; a constraint violation
        // would fail identically forever and must surface at once.
        assert!(is_transient_write_error(&sqlite_error(5)));
        assert!(is_transient_write_error(&sqlite_error(6)));
        assert!(!is_transient_write_error(&sqlite_error(19)));
        assert!(!is_transient_write_error(&anyhow::anyhow!("thread vanished")));
        let wrapped = sqlite_error(5).context("append event");
        assert!(is_transient_write_error(&wrapped));
    }

    #[test]
    fn a_transiently_failing_write_retries_the_identical_payload_without_duplication() {
        let (store, thread) = thread_fixture();
        let notice = |text: &str| EventPayload::ProviderNotice { level: NoticeLevel::Info, text: text.into(), data: None, problem: None };
        store.event_append(thread.id, None, notice("before")).unwrap();
        // Fault injection: the middle write fails transiently twice,
        // then lands through the real append. Order is preserved and
        // the retried event appears exactly once.
        let mut attempts = 0;
        let appended = retry_transient_write(&[std::time::Duration::ZERO; 3], is_transient_write_error, || {
            attempts += 1;
            if attempts <= 2 {
                return Err(sqlite_error(5));
            }
            store.event_append(thread.id, None, notice("middle"))
        })
        .unwrap();
        assert_eq!(attempts, 3);
        store.event_append(thread.id, None, notice("after")).unwrap();
        let texts: Vec<String> = store
            .events_for_thread(thread.id)
            .unwrap()
            .into_iter()
            .filter_map(|event| match event.payload {
                EventPayload::ProviderNotice { text, .. } => Some(text),
                _ => None,
            })
            .collect();
        assert_eq!(texts, ["before", "middle", "after"]);
        assert!(appended.seq > 0);
    }

    #[test]
    fn publishing_happens_while_the_numbering_connection_is_held() {
        let (store, thread) = thread_fixture();
        let notice = EventPayload::ProviderNotice { level: NoticeLevel::Info, text: "ordered".into(), data: None, problem: None };
        let mut held = false;
        let event = store
            .event_append_publishing(thread.id, None, notice, |_| {
                held = store.conn.try_lock().is_err();
            })
            .unwrap();
        assert!(held, "the next event could be numbered before this one was published");
        assert!(event.seq > 0);
    }

    #[test]
    fn permanent_and_exhausted_write_failures_return_without_extra_attempts() {
        let mut attempts = 0;
        let permanent: Result<()> = retry_transient_write(&[std::time::Duration::ZERO; 3], is_transient_write_error, || {
            attempts += 1;
            Err(sqlite_error(19))
        });
        assert!(permanent.is_err());
        assert_eq!(attempts, 1);

        let mut attempts = 0;
        let exhausted: Result<()> = retry_transient_write(&[std::time::Duration::ZERO; 2], is_transient_write_error, || {
            attempts += 1;
            Err(sqlite_error(6))
        });
        assert!(exhausted.is_err());
        assert_eq!(attempts, 3, "first attempt plus the bounded retries");
    }

    #[test]
    fn events_for_thread_reads_every_event_in_order_across_bounded_batches() {
        let (store, thread) = thread_fixture();
        // More events than one batch holds, and payloads that end batches by size first.
        let big = "x".repeat(40 * 1024);
        for i in 0..700 {
            let text = if i % 50 == 0 { big.clone() } else { format!("event {i}") };
            store
                .event_append(thread.id, None, EventPayload::ProviderNotice { level: NoticeLevel::Info, text, data: None, problem: None })
                .unwrap();
        }
        let events = store.events_for_thread(thread.id).unwrap();
        assert_eq!(events.len(), 700);
        assert!(events.windows(2).all(|pair| pair[0].seq < pair[1].seq));
        let through = events[400].seq;
        assert_eq!(store.events_for_thread_through(thread.id, through).unwrap().len(), 401);
    }

    #[test]
    fn an_unknown_event_kind_in_the_log_is_skipped_by_fold_replay_and_snapshot_reads() {
        let (store, thread) = thread_fixture();
        let turn = Uuid::now_v7();
        let assistant = |text: &str| EventPayload::AssistantMessageCompleted {
            message_id: Uuid::now_v7(),
            origin: Default::default(),
            text: text.into(),
            thinking: None,
        };
        // A row as a newer daemon would write it: a kind this build has no
        // variant for, seeded straight into the log between known events and
        // again at the tail.
        let seed_raw = |kind: &str, payload: &str| {
            store
                .with(|c| {
                    c.execute(
                        "INSERT INTO events(thread_id, turn_id, at, kind, payload) VALUES (?1, ?2, '2026-10-01T00:00:00Z', ?3, ?4)",
                        params![thread.id.to_string(), turn.to_string(), kind, payload],
                    )?;
                    Ok(c.last_insert_rowid())
                })
                .unwrap()
        };
        let before = store.event_append(thread.id, Some(turn), assistant("before")).unwrap();
        let unknown = seed_raw("future_kind", r#"{"kind":"future_kind","detail":{"x":1}}"#);
        let after = store.event_append(thread.id, Some(turn), assistant("after")).unwrap();
        let trailing = seed_raw("future_kind", r#"{"kind":"future_kind"}"#);
        assert!(before.seq < unknown && unknown < after.seq && after.seq < trailing);

        // The transcript fold renders the known events around the unknown one.
        let entries = store.project_transcript_through(thread.id, i64::MAX).unwrap();
        let texts: Vec<&str> = entries
            .iter()
            .filter_map(|entry| match entry {
                TranscriptEntry::Assistant { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(texts, ["before", "after"]);

        // The full log read (the snapshot path) skips both unknown rows.
        let events = store.events_for_thread(thread.id).unwrap();
        assert_eq!(events.iter().map(|event| event.seq).collect::<Vec<_>>(), [before.seq, after.seq]);

        // Replay one event at a time: the cursor rests on each returned
        // sequence, the next batch starts past the unknown row with no gap
        // or repeat, and a trailing unknown row ends the replay empty.
        let first = store.events_after(Some(thread.id), 0, 1).unwrap();
        assert_eq!(first.iter().map(|event| event.seq).collect::<Vec<_>>(), [before.seq]);
        let second = store.events_after(Some(thread.id), before.seq, 1).unwrap();
        assert_eq!(second.iter().map(|event| event.seq).collect::<Vec<_>>(), [after.seq]);
        assert!(store.events_after(Some(thread.id), after.seq, 1).unwrap().is_empty());
        let compact = store.events_after_bounded_compact(Some(thread.id), 0, 10, usize::MAX).unwrap();
        assert_eq!(compact.iter().map(|event| event.seq).collect::<Vec<_>>(), [before.seq, after.seq]);
        // The unfiltered replay every subscription starts from skips them too.
        let global = store.events_after(None, 0, 10).unwrap();
        assert_eq!(global.iter().map(|event| event.seq).collect::<Vec<_>>(), [before.seq, after.seq]);
        let global_compact = store.events_after_bounded_compact(None, 0, 10, usize::MAX).unwrap();
        assert_eq!(global_compact.iter().map(|event| event.seq).collect::<Vec<_>>(), [before.seq, after.seq]);
        let recent = store.events_for_thread_recent(thread.id, 1).unwrap();
        assert_eq!(recent.iter().map(|event| event.seq).collect::<Vec<_>>(), [after.seq]);

        // Skipping is read side only: the unknown rows stay stored untouched.
        let stored: i64 = store
            .with(|c| {
                Ok(c.query_row(
                    "SELECT COUNT(*) FROM events WHERE thread_id = ?1 AND kind = 'future_kind'",
                    [thread.id.to_string()],
                    |r| r.get(0),
                )?)
            })
            .unwrap();
        assert_eq!(stored, 2);

        // A corrupt payload of a known kind still fails every read loudly.
        seed_raw("provider_notice", r#"{"kind":"provider_notice"}"#);
        assert!(store.events_for_thread(thread.id).is_err());
        assert!(store.project_transcript_through(thread.id, i64::MAX).is_err());
        assert!(store.events_after(Some(thread.id), 0, 10).is_err());
        assert!(store.events_after_bounded_compact(Some(thread.id), 0, 10, usize::MAX).is_err());
    }

    #[test]
    fn provider_notice_data_batches_bound_the_events_scanned_not_just_the_notices() {
        let (store, thread) = thread_fixture();
        let notice = |data: Option<serde_json::Value>| EventPayload::ProviderNotice {
            level: NoticeLevel::Info,
            text: "notice".into(),
            data,
            problem: None,
        };
        let oldest = store.event_append(thread.id, None, notice(Some(serde_json::json!({"mark": "oldest"})))).unwrap();
        // More non-notice events than two batches scan: the first batch
        // from the top must come back with a cursor, and the next batch
        // empty-handed, rather than either scanning the whole history
        // looking for a notice.
        for _ in 0..2200 {
            store.event_append(thread.id, None, EventPayload::WorktreeRestored { branch: "main".into() }).unwrap();
        }
        let plain = store.event_append(thread.id, None, notice(None)).unwrap();
        let newest = store.event_append(thread.id, None, notice(Some(serde_json::json!({"mark": "newest"})))).unwrap();

        let (batch, next) = store.provider_notice_data_batch(thread.id, 0, i64::MAX).unwrap();
        assert_eq!(batch, [(newest.seq, Some(serde_json::json!({"mark": "newest"}))), (plain.seq, None)], "newest first, object data only");
        let next = next.expect("the filler events leave an older batch");
        let (batch, next) = store.provider_notice_data_batch(thread.id, 0, next).unwrap();
        assert!(batch.is_empty(), "a batch of filler events returns no notices: {batch:?}");
        let next = next.expect("the oldest notice is still below");
        let (batch, next) = store.provider_notice_data_batch(thread.id, 0, next).unwrap();
        assert_eq!(batch, [(oldest.seq, Some(serde_json::json!({"mark": "oldest"})))]);
        assert_eq!(next, None, "the range is exhausted");

        // The lower bound excludes everything at or below it, so a caller
        // that already checked through the newest notice reads nothing.
        let (batch, next) = store.provider_notice_data_batch(thread.id, newest.seq, i64::MAX).unwrap();
        assert!(batch.is_empty() && next.is_none());
    }

    #[test]
    fn message_texts_containing_returns_only_the_threads_own_message_text() {
        let (store, thread) = thread_fixture();
        let shot = "/Users/someone/Desktop/booking \"form\" 7 h spät.png";
        store
            .event_append(
                thread.id,
                None,
                EventPayload::AssistantMessageCompleted {
                    message_id: Uuid::now_v7(),
                    origin: EventOrigin::Root,
                    text: format!("![Booking form]({shot})"),
                    thinking: None,
                },
            )
            .unwrap();
        // Many later messages: the search walks back across bounded batches.
        for i in 0..300 {
            store
                .event_append(
                    thread.id,
                    None,
                    EventPayload::AssistantMessageCompleted {
                        message_id: Uuid::now_v7(),
                        origin: EventOrigin::Root,
                        text: format!("reply {i}"),
                        thinking: None,
                    },
                )
                .unwrap();
        }
        store
            .event_append(
                thread.id,
                None,
                EventPayload::ProviderNotice { level: NoticeLevel::Info, text: "/tmp/notice.png".into(), data: None, problem: None },
            )
            .unwrap();
        store
            .event_append(
                thread.id,
                None,
                EventPayload::AssistantMessageCompleted {
                    message_id: Uuid::now_v7(),
                    origin: EventOrigin::Root,
                    text: "done".into(),
                    thinking: Some("/tmp/thought.png".into()),
                },
            )
            .unwrap();
        // Walk back batch by batch, as the image route does.
        let texts = |needle: &str, id: ThreadId| {
            let (mut all, mut before, mut batches) = (Vec::new(), i64::MAX, 0);
            loop {
                let (texts, next) = store.thread_message_texts_containing(id, needle, 0, before).unwrap();
                all.extend(texts);
                batches += 1;
                match next {
                    Some(seq) => before = seq,
                    None => return (all, batches),
                }
            }
        };
        let (found, batches) = texts(shot, thread.id);
        assert_eq!(found, [format!("![Booking form]({shot})")]);
        assert!(batches > 2, "the search walks back across bounded batches");
        assert!(texts("/Users/someone/Desktop/other.png", thread.id).0.is_empty());
        assert!(texts("/tmp/notice.png", thread.id).0.is_empty(), "only messages count, not notices");
        assert_eq!(texts("/tmp/thought.png", thread.id).0, ["done"], "the payload matched, but only the reply text is returned");
        assert!(texts(shot, Uuid::now_v7()).0.is_empty());
        let last = store.thread_last_message_seq(thread.id).unwrap();
        assert!(last > 0);
        assert_eq!(store.thread_message_texts_containing(thread.id, "reply", last, i64::MAX).unwrap(), (Vec::new(), None));
    }

    #[test]
    fn the_move_record_is_written_by_its_own_call_and_survives_thread_upserts() {
        let (store, mut thread) = thread_fixture();
        assert!(store.threads_with_move().unwrap().is_empty());
        let info = MoveInfo {
            state: MoveState::Departing,
            peer: "m-2".into(),
            peer_name: "satyamas".into(),
            peer_thread_id: None,
            lease_until: Some(Utc::now()),
            operation_id: Uuid::now_v7(),
            branch: Some("koko/move-1".into()),
            commit: Some("abc".into()),
            uncertain: false,
        };
        let stored = store.thread_set_moved(thread.id, Some(&info)).unwrap().unwrap();
        assert_eq!(stored.moved.as_ref(), Some(&info));
        assert_eq!(store.thread_get(thread.id).unwrap().unwrap().moved, Some(info.clone()));
        assert_eq!(store.threads_with_move().unwrap().len(), 1);

        // A thread saved from a copy read earlier neither clears nor changes it.
        thread.title = "Renamed".into();
        store.thread_upsert(&thread).unwrap();
        let after = store.thread_get(thread.id).unwrap().unwrap();
        assert_eq!((after.title.as_str(), after.moved), ("Renamed", Some(info)));

        assert!(store.thread_set_moved(thread.id, None).unwrap().unwrap().moved.is_none());
        assert!(store.threads_with_move().unwrap().is_empty());
        assert!(store.thread_set_moved(Uuid::now_v7(), None).unwrap().is_none(), "no such thread");
    }

    fn changed_ids(store: &Store, since: EventSeq) -> Vec<ThreadId> {
        let mut ids: Vec<ThreadId> = store.threads_changed_since(since, None).unwrap().into_iter().map(|thread| thread.id).collect();
        ids.sort();
        ids
    }

    fn note(store: &Store, thread_id: ThreadId, text: &str) -> EventSeq {
        store
            .event_append(
                thread_id,
                None,
                EventPayload::ProviderNotice { data: None, level: NoticeLevel::Info, text: text.into(), problem: None },
            )
            .unwrap()
            .seq
    }

    #[test]
    fn every_thread_write_moves_its_change_cursor_past_the_head_a_list_read() {
        let (store, thread) = thread_fixture();
        let head = store.events_head_seq().unwrap();
        assert_eq!(changed_ids(&store, head), vec![thread.id], "a new row is newer than the head before it");
        let event = note(&store, thread.id, "hi");
        // An event stamps its own sequence: the head after it no longer returns the row.
        assert_eq!(changed_ids(&store, event - 1), vec![thread.id]);
        assert!(changed_ids(&store, event).is_empty());
        // A row edit without an event is stamped past the head, so a list that read the head first sees it next time.
        let current = store.thread_get(thread.id).unwrap().unwrap();
        store.thread_upsert(&Thread { pinned: true, ..current }).unwrap();
        assert_eq!(changed_ids(&store, event), vec![thread.id]);
        let next = note(&store, thread.id, "again");
        assert!(changed_ids(&store, next).is_empty());
        store.thread_set_moved(thread.id, None).unwrap();
        assert_eq!(changed_ids(&store, next), vec![thread.id], "the move column has its own writer");
    }

    #[test]
    fn a_delegated_childs_change_returns_its_ancestors_and_the_gap_check_counts_events_and_bytes() {
        let (store, root) = thread_fixture();
        let delegation = |parent: ThreadId| {
            Some(
                serde_json::from_value::<DelegationInfo>(serde_json::json!({
                    "task_id": Uuid::now_v7(), "operation_id": Uuid::now_v7(), "parent_thread_id": parent, "depth": 1,
                    "status": "running", "started_at": Utc::now(), "parent_notified": true
                }))
                .unwrap(),
            )
        };
        let parent = Thread { id: Uuid::now_v7(), parent_thread_id: Some(root.id), delegation: delegation(root.id), ..root.clone() };
        store.thread_upsert(&parent).unwrap();
        let child = Thread { id: Uuid::now_v7(), parent_thread_id: Some(parent.id), delegation: delegation(parent.id), ..root.clone() };
        store.thread_upsert(&child).unwrap();
        assert_eq!(store.delegations_running_by_parent().unwrap().get(&root.id), Some(&1));
        let head = note(&store, root.id, "x");
        note(&store, child.id, "y");
        let mut expected = vec![root.id, parent.id, child.id];
        expected.sort();
        assert_eq!(changed_ids(&store, head), expected, "a grandchild's change reaches both delegating ancestors");

        for _ in 0..3 {
            note(&store, root.id, &"z".repeat(100));
        }
        let now = store.events_head_seq().unwrap();
        assert!(!store.thread_event_gap_exceeds(root.id, head, now, 3, 1 << 20).unwrap());
        assert!(store.thread_event_gap_exceeds(root.id, head, now, 2, 1 << 20).unwrap(), "count");
        assert!(store.thread_event_gap_exceeds(root.id, head, now, 3, 200).unwrap(), "bytes");
        assert!(!store.thread_event_gap_exceeds(root.id, now, now, 0, 0).unwrap(), "no gap");
    }

    #[test]
    fn a_thread_of_a_harness_this_koko_does_not_know_is_skipped_not_fatal() {
        let (store, thread) = thread_fixture();
        let mut newer = thread.clone();
        newer.id = Uuid::now_v7();
        newer.provider = ProviderInstance { kind: ProviderKind::Acp, instance: "goose".into() };
        store.thread_upsert(&newer).unwrap();
        assert_eq!(store.threads_list(None, true).unwrap().len(), 2, "ACP threads read like any other");
        // A newer Koko's harness, after a downgrade: that row is left out, the rest still lists.
        store
            .with(|c| Ok(c.execute("UPDATE threads SET provider_kind = 'a-future-agent' WHERE id = ?1", [newer.id.to_string()])?))
            .unwrap();
        let listed: Vec<_> = store.threads_list(None, true).unwrap().into_iter().map(|t| t.id).collect();
        assert_eq!(listed, [thread.id]);
    }

    #[test]
    fn elicitation_secret_values_never_reach_stored_copies() {
        let (store, thread) = thread_fixture();
        let approval = ApprovalRequest {
            id: Uuid::now_v7(),
            thread_id: thread.id,
            turn_id: Uuid::now_v7(),
            tool_call_id: None,
            tool_name: "mcp_elicitation".into(),
            input: serde_json::json!({ "message": "Connect", "requestedSchema": { "type": "object", "properties": {
                "name": { "type": "string" },
                "api_key": { "type": "string" }
            } } }),
            summary: "Connect".into(),
            suggestions: vec![],
            created_at: Utc::now(),
            questions: Vec::new(),
        };
        store.approval_insert(&approval).unwrap();
        let live = ApprovalDecision::Submit {
            response: serde_json::json!({ "action": "accept", "content": { "name": "Ada", "api_key": "sk-live-123" } }),
        };
        store.approval_resolve(approval.id, &live).unwrap();
        let stored = store.approval_decision(approval.id).unwrap().unwrap();
        assert_eq!(
            stored,
            ApprovalDecision::Submit {
                response: serde_json::json!({ "action": "accept", "content": { "name": "Ada", "api_key": koko_protocol::REDACTED_SECRET } })
            }
        );
        // The broadcast event copy is redacted at the same boundary.
        let event = store
            .event_append(
                thread.id,
                Some(approval.turn_id),
                EventPayload::ApprovalResolved { approval_id: approval.id, decision: live, answered_by: None },
            )
            .unwrap();
        let EventPayload::ApprovalResolved { decision, .. } = event.payload else { unreachable!() };
        assert_eq!(
            decision,
            ApprovalDecision::Submit {
                response: serde_json::json!({ "action": "accept", "content": { "name": "Ada", "api_key": koko_protocol::REDACTED_SECRET } })
            }
        );
    }

    #[test]
    fn approval_detail_never_reaches_stored_or_broadcast_copies_and_resolves_once() {
        let (store, thread) = thread_fixture();
        let approval = ApprovalRequest {
            id: Uuid::now_v7(),
            thread_id: thread.id,
            turn_id: Uuid::now_v7(),
            tool_call_id: None,
            tool_name: "Bash".into(),
            input: serde_json::json!({ "command": "API_KEY=detail-value-1 make deploy", "region": "eu" }),
            summary: "run: API_KEY=detail-value-1 make deploy".into(),
            suggestions: vec![],
            created_at: Utc::now(),
            questions: Vec::new(),
        };
        store.approval_insert(&approval).unwrap();
        let (stored, resolved) = store.approval_get(approval.id).unwrap().unwrap();
        assert!(!resolved);
        assert_eq!(stored.input["command"], "API_KEY=[redacted] make deploy");
        assert_eq!(stored.summary, "run: API_KEY=[redacted] make deploy");
        assert_eq!(store.approvals_pending(Some(thread.id)).unwrap()[0].input, stored.input);
        // The broadcast event copy is redacted at the same boundary, and a
        // copy read back from the log is too.
        let event =
            store.event_append(thread.id, Some(approval.turn_id), EventPayload::ApprovalRequested { approval: approval.clone() }).unwrap();
        let EventPayload::ApprovalRequested { approval: shown } = &event.payload else { unreachable!() };
        assert_eq!(shown.input["command"], "API_KEY=[redacted] make deploy");
        let read = store.events_for_thread(thread.id).unwrap();
        let EventPayload::ApprovalRequested { approval: shown } = &read.last().unwrap().payload else { unreachable!() };
        assert_eq!(shown.input["command"], "API_KEY=[redacted] make deploy");
        // Exactly one settler wins; the second changes nothing.
        assert!(store.approval_resolve(approval.id, &ApprovalDecision::AllowOnce).unwrap());
        assert!(!store.approval_resolve(approval.id, &ApprovalDecision::Deny { reason: None }).unwrap());
        assert_eq!(store.approval_decision(approval.id).unwrap(), Some(ApprovalDecision::AllowOnce));
    }

    fn thread_fixture() -> (Store, Thread) {
        let store = Store::open_in_memory().unwrap();
        let now = Utc::now();
        let project = Project {
            repo: None,
            repos: Vec::new(),
            id: Uuid::now_v7(),
            name: "demo".into(),
            path: "/tmp/demo".into(),
            is_git: false,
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
        let thread = Thread {
            roots: Vec::new(),
            id: Uuid::now_v7(),
            project_id: project.id,
            title: "hello".into(),
            provider: ProviderInstance::default_for(ProviderKind::ClaudeCode),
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
            diff_layout: None,
            interaction_mode: Default::default(),
            branch: None,
            tags: Vec::new(),
            latest_reply_preview: None,
            next_turn_target: None,
            quoted_from: None,
            comparison_group_id: None,
            read_only: false,
            subagent: None,
            delegation: None,
            members: Vec::new(),
            forked_from: None,
        };
        store.thread_upsert(&thread).unwrap();
        (store, thread)
    }

    #[test]
    fn thread_updates_persist_the_admitted_harness_and_account() {
        let (store, mut thread) = thread_fixture();
        let original = thread.provider.clone();
        thread.provider = ProviderInstance { kind: ProviderKind::ClaudeCode, instance: "work".into() };
        thread.provider_session_id = Some("work-native".into());
        store.thread_upsert(&thread).unwrap();
        let saved = store.thread_get(thread.id).unwrap().unwrap();
        assert_eq!(saved.provider, thread.provider);
        assert_eq!(saved.provider_session_id, thread.provider_session_id);
        thread.provider = original;
        thread.provider_session_id = Some("original-native".into());
        store.thread_upsert(&thread).unwrap();
        assert_eq!(store.thread_get(thread.id).unwrap().unwrap().provider, thread.provider);
    }

    #[test]
    fn native_import_is_atomic_and_deduplicates_archived_threads() {
        let store = Store::open_in_memory().unwrap();
        let now = Utc::now();
        let project = Project {
            repo: None,
            repos: Vec::new(),
            id: Uuid::now_v7(),
            name: "Import".into(),
            path: "/tmp/import".into(),
            is_git: false,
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
        let thread = Thread {
            roots: Vec::new(),
            id: Uuid::now_v7(),
            project_id: project.id,
            title: "Native history".into(),
            provider: ProviderInstance::default_for(ProviderKind::Codex),
            model: None,
            effort: None,
            permission_mode: PermissionMode::Supervised,
            status: ThreadStatus::Idle,
            worktree: None,
            cwd: project.path.clone(),
            provider_session_id: Some("native-session".into()),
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
            diff_layout: None,
            interaction_mode: Default::default(),
            branch: None,
            tags: Vec::new(),
            latest_reply_preview: None,
            next_turn_target: None,
            quoted_from: None,
            comparison_group_id: None,
            read_only: false,
            subagent: None,
            delegation: None,
            members: Vec::new(),
            forked_from: None,
        };
        let history = vec![ThreadEvent {
            seq: 999,
            thread_id: Uuid::now_v7(),
            turn_id: Some(Uuid::now_v7()),
            at: now,
            payload: EventPayload::TurnStarted {
                message_id: Uuid::now_v7(),
                message: UserMessage::text("Original prompt"),
                interaction_mode: Default::default(),
            },
        }];
        store.with(|c| { c.execute_batch("CREATE TRIGGER reject_import BEFORE INSERT ON events WHEN NEW.kind = 'session_imported' BEGIN SELECT RAISE(ABORT, 'test failure'); END;")?; Ok(()) }).unwrap();
        assert!(store.thread_import(thread.clone(), history.clone()).is_err());
        assert!(store.thread_get(thread.id).unwrap().is_none());
        assert!(store.events_for_thread(thread.id).unwrap().is_empty());
        store
            .with(|c| {
                c.execute_batch("DROP TRIGGER reject_import")?;
                Ok(())
            })
            .unwrap();
        let (mut imported, events) = store.thread_import(thread.clone(), history.clone()).unwrap();
        assert_eq!(events.len(), 3);
        assert!(events.iter().all(|event| event.thread_id == thread.id));
        assert_eq!(imported.last_seq, events.last().unwrap().seq);
        assert_eq!(store.events_for_thread(thread.id).unwrap().len(), 3);
        imported.status = ThreadStatus::Archived;
        store.thread_upsert(&imported).unwrap();
        let mut retry = thread;
        retry.id = Uuid::now_v7();
        let (duplicate, events) = store.thread_import(retry.clone(), history).unwrap();
        assert_eq!(duplicate.id, imported.id);
        assert_eq!(duplicate.status, ThreadStatus::Archived);
        assert!(events.is_empty());
        assert!(store.thread_get(retry.id).unwrap().is_none());
        assert_eq!(store.events_for_thread(imported.id).unwrap().len(), 3);
    }

    #[test]
    fn live_project_git_updates_preserve_edits_and_skip_unchanged_or_removed_records() {
        let store = Store::open_in_memory().unwrap();
        let now = Utc::now();
        let project = Project {
            repo: None,
            repos: Vec::new(),
            id: Uuid::now_v7(),
            name: "demo".into(),
            path: "/tmp/demo".into(),
            is_git: false,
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
        let mut edited = store.project_get(project.id).unwrap().unwrap();
        edited.name = "Renamed".into();
        edited.worktrees_default = Some(true);
        store.project_update(&edited).unwrap();

        assert!(store.project_set_git_status(project.id, true).unwrap());
        let updated = store.project_get(project.id).unwrap().unwrap();
        assert!(updated.is_git);
        assert_eq!(updated.name, edited.name);
        assert_eq!(updated.worktrees_default, edited.worktrees_default);
        assert_eq!(updated.task_prefix, edited.task_prefix);
        assert!(!store.project_set_git_status(project.id, true).unwrap());
        assert_eq!(store.project_get(project.id).unwrap().unwrap().updated_at, updated.updated_at);
        assert!(store.project_set_git_status(project.id, false).unwrap());
        store.project_delete(project.id).unwrap();
        assert!(!store.project_set_git_status(project.id, true).unwrap());
        assert!(store.project_get(project.id).unwrap().is_none());
    }

    #[test]
    fn roundtrip_project_thread_events() {
        let s = Store::open_in_memory().unwrap();
        let now = Utc::now();
        let p = Project {
            repo: None,
            repos: Vec::new(),
            id: Uuid::now_v7(),
            name: "demo".into(),
            path: "/tmp/demo".into(),
            is_git: false,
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
        s.project_insert(&p).unwrap();
        let t = Thread {
            roots: Vec::new(),
            id: Uuid::now_v7(),
            project_id: p.id,
            title: "hello".into(),
            provider: ProviderInstance::default_for(ProviderKind::ClaudeCode),
            model: None,
            effort: Some("high".into()),
            permission_mode: PermissionMode::Supervised,
            status: ThreadStatus::Idle,
            worktree: None,
            cwd: p.path.clone(),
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
            diff_layout: None,
            interaction_mode: Default::default(),
            branch: None,
            tags: Vec::new(),
            latest_reply_preview: None,
            next_turn_target: None,
            quoted_from: None,
            comparison_group_id: None,
            read_only: false,
            subagent: None,
            delegation: None,
            members: Vec::new(),
            forked_from: None,
        };
        s.thread_upsert(&t).unwrap();
        let e = s.event_append(t.id, None, EventPayload::ThreadCreated { thread: t.clone() }).unwrap();
        assert_eq!(e.seq, 1);
        let turn = Uuid::now_v7();
        s.event_append(
            t.id,
            Some(turn),
            EventPayload::TurnStarted {
                message_id: Uuid::now_v7(),
                message: UserMessage::text("hi"),
                interaction_mode: Default::default(),
            },
        )
        .unwrap();
        let evs = s.events_after(Some(t.id), 0, 10).unwrap();
        assert_eq!(evs.len(), 2);
        let stored = s.thread_get(t.id).unwrap().unwrap();
        assert_eq!(stored.last_seq, 2);
        assert_eq!(stored.effort.as_deref(), Some("high"));
        assert_eq!(s.threads_list(None, false).unwrap().len(), 1);
        let task = RuntimeTask {
            id: "phantom".into(),
            thread_id: t.id,
            origin_turn_id: turn,
            started_seq: 0,
            updated_seq: 0,
            kind: RuntimeTaskKind::Agent,
            status: RuntimeTaskStatus::Waiting,
            title: "Subagent".into(),
            detail: None,
            provider_type: None,
            parent_id: None,
            tool_call_id: None,
            provider_thread_id: Some("root-session".into()),
            model: None,
            effort: None,
            backgrounded: false,
            last_tool_name: None,
            usage: None,
            stats: RuntimeTaskStats::default(),
            capabilities: RuntimeTaskCapabilities::default(),
            started_at: now,
            updated_at: now,
            completed_at: None,
        };
        s.event_append(t.id, Some(turn), EventPayload::RuntimeTaskStarted { task }).unwrap();
        assert_eq!(s.runtime_tasks_for_thread(t.id).unwrap().len(), 1);
        s.event_append(t.id, Some(turn), EventPayload::ProviderSessionBound { session_id: "root-session".into(), model: None }).unwrap();
        assert!(s.runtime_tasks_for_thread(t.id).unwrap().is_empty(), "the targeted SQL query must include root bindings");
        assert_eq!(s.events_for_thread(t.id).unwrap().len(), 4, "projection repair must not delete history");
        s.with(|connection| {
            let plan: String = connection.query_row(
                "EXPLAIN QUERY PLAN SELECT seq, thread_id, turn_id, at, payload FROM events
                 WHERE thread_id = ?1 AND seq <= ?2
                   AND kind IN ('runtime_task_started', 'runtime_task_updated', 'runtime_task_completed', 'provider_session_bound')
                 ORDER BY seq",
                params![t.id.to_string(), i64::MAX],
                |row| row.get(3),
            )?;
            assert!(plan.contains("events_runtime_tasks"), "activity must not scan a thread's message/tool history: {plan}");
            let plan: String =
                connection.query_row(&format!("EXPLAIN QUERY PLAN {ACTIVITY_SEQ_SQL}"), [t.id.to_string()], |row| row.get(3))?;
            assert!(plan.contains("events_runtime_tasks"), "activity cache lookup must use the task index: {plan}");
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn side_state_reads_use_their_partial_indexes() {
        let store = Store::open_in_memory().unwrap();
        store
            .with(|connection| {
                for (sql, index) in [
                    (PROVIDER_USAGE_THROUGH_SQL, "events_provider_usage"),
                    (PENDING_QUESTIONS_THROUGH_SQL, "events_async_questions"),
                    (PROVIDER_COMMANDS_THROUGH_SQL, "events_provider_commands"),
                ] {
                    let plan: String =
                        connection.query_row(&format!("EXPLAIN QUERY PLAN {sql}"), params![Uuid::nil().to_string(), i64::MAX], |row| {
                            row.get(3)
                        })?;
                    assert!(plan.contains(index), "a first page must not walk the thread's whole log: {plan}");
                }
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn large_tool_outputs_stay_in_sqlite_until_a_page_asks_for_them() {
        let store = Store::open_in_memory().unwrap();
        let now = Utc::now();
        let project = Project {
            repo: None,
            repos: Vec::new(),
            id: Uuid::now_v7(),
            name: "tools".into(),
            path: format!("/tmp/{}", Uuid::now_v7()),
            is_git: false,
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
        let thread = Thread {
            roots: Vec::new(),
            id: Uuid::now_v7(),
            project_id: project.id,
            title: "tools".into(),
            provider: ProviderInstance::default_for(ProviderKind::ClaudeCode),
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
            diff_layout: None,
            interaction_mode: Default::default(),
            branch: None,
            tags: Vec::new(),
            latest_reply_preview: None,
            next_turn_target: None,
            quoted_from: None,
            comparison_group_id: None,
            read_only: false,
            subagent: None,
            delegation: None,
            members: Vec::new(),
            forked_from: None,
        };
        store.thread_upsert(&thread).unwrap();
        let turn = Uuid::now_v7();
        store
            .event_append(
                thread.id,
                Some(turn),
                EventPayload::TurnStarted {
                    message_id: Uuid::now_v7(),
                    message: UserMessage::text("run"),
                    interaction_mode: Default::default(),
                },
            )
            .unwrap();
        store
            .event_append(
                thread.id,
                Some(turn),
                EventPayload::ToolCallStarted {
                    call: ToolCall { id: "big".into(), name: "bash".into(), input: serde_json::Value::Null, parent_id: None },
                    origin: EventOrigin::Root,
                },
            )
            .unwrap();
        store
            .event_append(
                thread.id,
                Some(turn),
                EventPayload::ToolCallOutputDelta { tool_call_id: "big".into(), delta: "streamed output\n".repeat(4) },
            )
            .unwrap();
        let output = serde_json::json!("x".repeat(LARGE_TOOL_OUTPUT_BYTES + 8));
        store
            .event_append(
                thread.id,
                Some(turn),
                EventPayload::ToolCallCompleted {
                    tool_call_id: "big".into(),
                    output: output.clone(),
                    output_omitted: false,
                    stream_recoverable: false,
                    is_error: false,
                    result_unknown: false,
                },
            )
            .unwrap();
        for index in 0..49 {
            let id = format!("big-{index}");
            store
                .event_append(
                    thread.id,
                    Some(turn),
                    EventPayload::ToolCallStarted {
                        call: ToolCall { id: id.clone(), name: "bash".into(), input: serde_json::Value::Null, parent_id: None },
                        origin: EventOrigin::Root,
                    },
                )
                .unwrap();
            store
                .event_append(
                    thread.id,
                    Some(turn),
                    EventPayload::ToolCallCompleted {
                        tool_call_id: id,
                        output: output.clone(),
                        output_omitted: false,
                        stream_recoverable: false,
                        is_error: false,
                        result_unknown: false,
                    },
                )
                .unwrap();
        }
        let events = store.events_for_thread_through(thread.id, i64::MAX).unwrap();
        let event_bytes = serde_json::to_vec(&events).unwrap().len();
        let transcript = store.project_transcript_through(thread.id, i64::MAX).unwrap();
        let transcript_bytes = serde_json::to_vec(&transcript).unwrap().len();
        assert!(transcript_bytes * 10 < event_bytes, "cached projection {transcript_bytes} should drop the {event_bytes}-byte event log");
        eprintln!("tool-output-omit event_bytes={event_bytes} transcript_bytes={transcript_bytes}");
        let compact_events = store.events_after_bounded_compact(Some(thread.id), 0, 500, 2 * 1024 * 1024).unwrap();
        assert!(compact_events.iter().any(|event| matches!(
            event.payload,
            EventPayload::ToolCallCompleted { output: serde_json::Value::Null, output_omitted: true, .. }
        )));
        let full_events = store.events_after_bounded(Some(thread.id), 0, 500, 2 * 1024 * 1024).unwrap();
        assert!(full_events.iter().any(|event| matches!(
            &event.payload,
            EventPayload::ToolCallCompleted { output: candidate, output_omitted: false, .. } if candidate == &output
        )));
        assert!(matches!(
            transcript.iter().find(|entry| matches!(entry, TranscriptEntry::ToolCall { .. })),
            Some(TranscriptEntry::ToolCall { output: None, output_omitted: true, .. })
        ));
        let mut stream_marked = transcript.clone();
        store.project_transcript_fold_through(thread.id, i64::MAX).unwrap().mark_tool_streams_omitted(&mut stream_marked);
        assert!(matches!(
            stream_marked.iter().find(|entry| matches!(entry, TranscriptEntry::ToolCall { .. })),
            Some(TranscriptEntry::ToolCall { stream_omitted: true, .. })
        ));
        let mut page = transcript.clone();
        store.hydrate_tool_outputs_through(thread.id, &mut page, i64::MAX).unwrap();
        assert_eq!(store.tool_call_output_through(thread.id, "big", None, i64::MAX).unwrap(), Some((output.clone(), false)));
        assert!(matches!(
            page.iter().find(|entry| matches!(entry, TranscriptEntry::ToolCall { .. })),
            Some(TranscriptEntry::ToolCall { output: Some(value), output_omitted: false, .. }) if *value == output
        ));
    }
}

#[cfg(test)]
mod older_page_stream_tests {
    use super::*;

    fn store_with(events: &[(i64, EventPayload)]) -> (Store, ThreadId) {
        let store = Store::open_in_memory().unwrap();
        let thread = ThreadId::new_v4();
        store
            .with(|c| {
                c.execute_batch("PRAGMA foreign_keys = OFF")?;
                for (seq, payload) in events {
                    c.execute(
                        "INSERT INTO events(seq,thread_id,turn_id,at,kind,payload) VALUES (?1,?2,?3,'2026-10-22T00:00:00Z',?4,?5)",
                        params![seq, thread.to_string(), TurnId::nil().to_string(), payload.kind(), serde_json::to_string(payload)?],
                    )?;
                }
                Ok(())
            })
            .unwrap();
        (store, thread)
    }
    fn start(id: &str) -> EventPayload {
        EventPayload::ToolCallStarted {
            call: ToolCall { id: id.into(), name: "bash".into(), input: serde_json::Value::Null, parent_id: None },
            origin: EventOrigin::Root,
        }
    }
    fn delta(id: &str) -> EventPayload {
        EventPayload::ToolCallOutputDelta { tool_call_id: id.into(), delta: "out\n".into() }
    }
    fn done(id: &str) -> EventPayload {
        EventPayload::ToolCallCompleted {
            tool_call_id: id.into(),
            output: serde_json::json!("ok"),
            output_omitted: false,
            stream_recoverable: false,
            is_error: false,
            result_unknown: false,
        }
    }
    fn marks(store: &Store, thread: ThreadId, through: EventSeq) -> Vec<(EventSeq, String, bool)> {
        let fold = store.project_transcript_fold_through(thread, through).unwrap();
        let mut rows = fold.rows().to_vec();
        fold.mark_tool_streams_omitted(&mut rows);
        rows.into_iter()
            .filter_map(|row| match row {
                TranscriptEntry::ToolCall { seq, call, stream_omitted, .. } => Some((seq, call.id, stream_omitted)),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn page_stream_marks_follow_the_exact_invocation_and_snapshot() {
        let (store, thread) = store_with(&[
            (
                1,
                EventPayload::TurnStarted {
                    message_id: MessageId::nil(),
                    message: UserMessage::text("run"),
                    interaction_mode: Default::default(),
                },
            ),
            (2, start("a")),
            (3, delta("a")),
            (4, done("a")),
            // A provider reuses the call ID; this invocation streamed nothing.
            (5, start("a")),
            (6, done("a")),
            // A stream flushed just after its completion still belongs to it.
            (7, start("b")),
            (8, done("b")),
            (9, delta("b")),
            (10, start("c")),
            (11, delta("c")),
            (12, done("c")),
        ]);
        assert_eq!(
            marks(&store, thread, 12),
            [(2, "a".into(), true), (5, "a".into(), false), (7, "b".into(), true), (10, "c".into(), true)]
        );
        // The snapshot barrier hides the late flush and the newer invocation.
        assert_eq!(marks(&store, thread, 8), [(2, "a".into(), true), (5, "a".into(), false), (7, "b".into(), false)]);
    }

    #[test]
    fn page_stream_marks_do_not_depend_on_the_page_window() {
        // Tools whose output spans pages, turns and a running snapshot: the
        // marks come from the fold, so where a page starts or ends changes nothing.
        let (store, thread) = store_with(&[
            (
                1,
                EventPayload::TurnStarted {
                    message_id: MessageId::nil(),
                    message: UserMessage::text("one"),
                    interaction_mode: Default::default(),
                },
            ),
            (2, start("bg")),
            (3, start("quiet")),
            (4, done("quiet")),
            (
                5,
                EventPayload::TurnCompleted {
                    stop_reason: StopReason::Completed,
                    usage: Usage::default(),
                    cost_usd: None,
                    duration_ms: 1,
                    terminal_message_id: None,
                    quiet: false,
                },
            ),
            (
                6,
                EventPayload::TurnStarted {
                    message_id: MessageId::new_v4(),
                    message: UserMessage::text("two"),
                    interaction_mode: Default::default(),
                },
            ),
            // A background tool started in turn one streams and completes in turn two.
            (7, delta("bg")),
            (8, start("run")),
            (9, delta("run")),
            (10, done("bg")),
            // `run` streams but is still running at this head.
        ]);
        let all = [(2, "bg".to_string(), true), (3, "quiet".into(), false), (8, "run".into(), false)];
        assert_eq!(marks(&store, thread, 10), all);
        // Before its completion, `bg` is not yet recoverable; after, it is, wherever the page starts.
        assert_eq!(marks(&store, thread, 9)[0], (2, "bg".into(), false));
        let fold = store.project_transcript_fold_through(thread, 10).unwrap();
        for lo in 0..fold.rows().len() {
            for hi in lo..fold.rows().len() {
                let mut page = fold.rows()[lo..=hi].to_vec();
                fold.mark_tool_streams_omitted(&mut page);
                for row in page {
                    if let TranscriptEntry::ToolCall { seq, stream_omitted, .. } = row {
                        let expected = all.iter().find(|(s, ..)| *s == seq).unwrap().2;
                        assert_eq!(stream_omitted, expected, "row {seq} on page {lo}..={hi}");
                    }
                }
            }
        }
    }

    #[test]
    fn page_stream_marks_extend_with_the_fold() {
        // A cached fold extended with newer events equals a fold from scratch.
        let (store, thread) = store_with(&[
            (
                1,
                EventPayload::TurnStarted {
                    message_id: MessageId::nil(),
                    message: UserMessage::text("run"),
                    interaction_mode: Default::default(),
                },
            ),
            (2, start("a")),
            (3, delta("a")),
            (4, start("b")),
            (5, done("a")),
            (6, delta("b")),
            (7, done("b")),
        ]);
        for split in 1..7 {
            let mut fold = TranscriptFold::omitting_tool_outputs();
            store.extend_transcript_fold(thread, &mut fold, 0, split).unwrap();
            store.extend_transcript_fold(thread, &mut fold, split, 7).unwrap();
            let mut rows = fold.rows().to_vec();
            fold.mark_tool_streams_omitted(&mut rows);
            let marked: Vec<_> = rows
                .iter()
                .filter_map(|row| match row {
                    TranscriptEntry::ToolCall { call, stream_omitted, .. } => Some((call.id.as_str(), *stream_omitted)),
                    _ => None,
                })
                .collect();
            assert_eq!(marked, [("a", true), ("b", true)], "split at {split}");
        }
    }
}

#[cfg(test)]
mod tool_output_allocation_tests {
    use super::*;

    // The real hydration SQL with a small isolated event table. No daemon,
    // migration, provider process, or production data is involved in this fixture.
    fn fixture() -> Store {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE event_output_stubs (seq INTEGER PRIMARY KEY, tool_call_id TEXT NOT NULL, is_error INTEGER NOT NULL, output_bytes INTEGER NOT NULL); CREATE TABLE events (seq INTEGER PRIMARY KEY, thread_id TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL);
             CREATE INDEX tool_completion_lookup ON events(thread_id, json_extract(payload, '$.tool_call_id'))
               WHERE kind = 'tool_call_completed';",
        )
        .unwrap();
        Store { conn: Arc::new(Mutex::new(conn)), media: None, path: None, activity: Default::default(), storage: Default::default() }
    }

    fn complete(store: &Store, thread: ThreadId, id: &str, output: serde_json::Value, is_error: bool) {
        let payload = EventPayload::ToolCallCompleted {
            tool_call_id: id.into(),
            output,
            output_omitted: false,
            stream_recoverable: false,
            is_error,
            result_unknown: false,
        };
        store.with(|c| {
            let exists: bool = c.query_row("SELECT EXISTS(SELECT 1 FROM events WHERE thread_id=?1 AND kind='tool_call_started' AND json_extract(payload, '$.call.id')=?2)", params![thread.to_string(), id], |row| row.get(0))?;
            if !exists {
                let start = serde_json::json!({"kind":"tool_call_started","call":{"id":id,"name":"bash","input":{}}});
                c.execute("INSERT INTO events(thread_id,kind,payload) VALUES (?1,'tool_call_started',?2)", params![thread.to_string(), start.to_string()])?;
            }
            c.execute("INSERT INTO events(thread_id,kind,payload) VALUES (?1,?2,?3)", params![thread.to_string(), payload.kind(), serde_json::to_string(&payload)?])?;
            Ok(())
        }).unwrap();
    }

    fn entry(id: &str, complete: bool, omitted: bool) -> TranscriptEntry {
        serde_json::from_value(serde_json::json!({
            "role": "tool_call", "turn_id": TurnId::nil(), "seq": if id == "unique" { 6 } else { 1 },
            "origin": { "kind": "root" }, "call": { "id": id, "name": "bash", "input": {} },
            "complete": complete, "output_omitted": omitted, "is_error": false,
            "at": "2026-09-17T00:00:00Z"
        }))
        .unwrap()
    }

    #[test]
    fn interrupted_tool_stream_is_not_marked_recoverable_without_completion() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE event_output_stubs (seq INTEGER PRIMARY KEY, tool_call_id TEXT NOT NULL, is_error INTEGER NOT NULL, output_bytes INTEGER NOT NULL); CREATE TABLE events (
                seq INTEGER PRIMARY KEY,
                thread_id TEXT NOT NULL,
                turn_id TEXT,
                at TEXT NOT NULL,
                kind TEXT NOT NULL,
                payload TEXT NOT NULL
            );",
        )
        .unwrap();
        let store =
            Store { conn: Arc::new(Mutex::new(conn)), media: None, path: None, activity: Default::default(), storage: Default::default() };
        let thread = ThreadId::nil();
        let turn = TurnId::nil();
        let at = "2026-09-17T00:00:00Z";
        let append = |seq, payload: EventPayload| {
            store
                .with(|c| {
                    c.execute(
                        "INSERT INTO events(seq,thread_id,turn_id,at,kind,payload) VALUES (?1,?2,?3,?4,?5,?6)",
                        params![seq, thread.to_string(), turn.to_string(), at, payload.kind(), serde_json::to_string(&payload)?],
                    )?;
                    Ok(())
                })
                .unwrap();
        };
        append(
            1,
            EventPayload::TurnStarted {
                message_id: MessageId::nil(),
                message: UserMessage::text("run"),
                interaction_mode: Default::default(),
            },
        );
        append(
            2,
            EventPayload::ToolCallStarted {
                call: ToolCall { id: "interrupted".into(), name: "bash".into(), input: serde_json::Value::Null, parent_id: None },
                origin: EventOrigin::Root,
            },
        );
        append(3, EventPayload::ToolCallOutputDelta { tool_call_id: "interrupted".into(), delta: "partial output".into() });
        append(4, EventPayload::TurnFailed { error: "interrupted".into(), problem: None, usage: None, cost_usd: None });

        let events = store.events_for_thread_through(thread, 4).unwrap();
        let stream: String = events
            .iter()
            .filter_map(|event| match &event.payload {
                EventPayload::ToolCallOutputDelta { tool_call_id, delta } if tool_call_id == "interrupted" => Some(delta.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(stream, "partial output");

        // Projection marks an unfinished row complete with a synthetic null
        // output when its turn fails. Without a durable completion event there
        // is no threads.tool_output result that can hydrate the stream, so the
        // snapshot must leave the persisted stream unmarked.
        let fold = store.project_transcript_fold_through(thread, 4).unwrap();
        let mut snapshot = fold.rows().to_vec();
        fold.mark_tool_streams_omitted(&mut snapshot);
        assert!(matches!(
            snapshot.iter().find(|entry| matches!(entry, TranscriptEntry::ToolCall { .. })),
            Some(TranscriptEntry::ToolCall { complete: true, output: Some(serde_json::Value::Null), stream_omitted: false, .. })
        ));
    }

    #[test]
    fn first_turn_message_and_count_reads_only_title_metadata() {
        let store = fixture();
        let thread = ThreadId::nil();
        let custom_thread = ThreadId::new_v4();
        let first = EventPayload::TurnStarted {
            message_id: MessageId::nil(),
            message: UserMessage::text("first prompt"),
            interaction_mode: Default::default(),
        };
        store
            .with(|c| {
                c.execute(
                    "INSERT INTO events(seq,thread_id,kind,payload) VALUES (?1,?2,?3,?4)",
                    params![1, thread.to_string(), first.kind(), serde_json::to_string(&first)?],
                )?;
                Ok(())
            })
            .unwrap();
        let (message, count) = store.first_turn_message_and_count(thread).unwrap();
        assert_eq!(count, 1);
        assert_eq!(message.unwrap().plain_text(), "first prompt");

        let second = EventPayload::TurnStarted {
            message_id: MessageId::new_v4(),
            message: UserMessage::text("second prompt"),
            interaction_mode: Default::default(),
        };
        store
            .with(|c| {
                for (seq, payload) in [
                    (
                        2,
                        EventPayload::TurnStarted {
                            message_id: MessageId::new_v4(),
                            message: UserMessage::text("custom first"),
                            interaction_mode: Default::default(),
                        },
                    ),
                    (3, second),
                ] {
                    c.execute(
                        "INSERT INTO events(seq,thread_id,kind,payload) VALUES (?1,?2,?3,?4)",
                        params![seq, custom_thread.to_string(), payload.kind(), serde_json::to_string(&payload)?],
                    )?;
                }
                Ok(())
            })
            .unwrap();
        let (message, count) = store.first_turn_message_and_count(custom_thread).unwrap();
        assert_eq!(count, 2);
        assert!(message.is_none(), "custom multi-turn threads must not fetch their first prompt");
    }

    #[test]
    fn hydrated_unique_and_duplicate_ids_keep_outputs_errors_and_flags() {
        let store = fixture();
        let thread = ThreadId::nil();
        let other_thread = ThreadId::new_v4();
        complete(&store, thread, "same:id", serde_json::json!("old"), false);
        let large = serde_json::json!({ "bytes": "é😀\n".repeat(10000), "nested": [1, null, true] });
        complete(&store, thread, "same:id", large.clone(), true);
        complete(&store, other_thread, "same:id", serde_json::json!("wrong thread"), false);
        complete(&store, thread, "unique", serde_json::Value::Null, false);
        let mut rows = vec![
            entry("same:id", true, true),
            entry("unique", true, true),
            entry("same:id", true, true),
            entry("missing", true, true),
            entry("same:id", false, true),
            entry("same:id", true, false),
        ];
        let before = rows.clone();
        store.hydrate_tool_outputs_through(thread, &mut rows, i64::MAX).unwrap();
        for index in [0, 2] {
            let TranscriptEntry::ToolCall { output, output_omitted, is_error, .. } = &rows[index] else { panic!("expected tool") };
            assert_eq!(output.as_ref(), Some(&large));
            assert!(!output_omitted);
            assert!(*is_error);
        }
        let TranscriptEntry::ToolCall { output, output_omitted, .. } = &rows[1] else { panic!("expected tool") };
        assert_eq!(output, &Some(serde_json::Value::Null));
        assert!(!output_omitted);
        for index in [3, 4, 5] {
            assert_eq!(serde_json::to_value(&rows[index]).unwrap(), serde_json::to_value(&before[index]).unwrap());
        }
        let first = serde_json::to_value(&rows).unwrap();
        store.hydrate_tool_outputs_through(thread, &mut rows, i64::MAX).unwrap();
        assert_eq!(first, serde_json::to_value(&rows).unwrap());
    }

    #[test]
    fn invalid_json_still_fails_without_publishing_partial_hydration() {
        let store = fixture();
        // A JSON value of the wrong EventPayload shape still matches this query.
        // json_extract sees the valid id; deserialization must report the corruption.
        store
            .with(|c| {
                c.execute(
                    "INSERT INTO events(thread_id,kind,payload) VALUES (?1,'tool_call_started',?2)",
                    params![ThreadId::nil().to_string(), r#"{"kind":"tool_call_started","call":{"id":"broken","name":"bash","input":{}}}"#],
                )?;
                c.execute(
                    "INSERT INTO events(thread_id,kind,payload) VALUES (?1,'tool_call_completed',?2)",
                    params![
                        ThreadId::nil().to_string(),
                        r#"{"kind":"tool_call_completed","tool_call_id":"broken","output":null,"is_error":"not a boolean"}"#
                    ],
                )?;
                Ok(())
            })
            .unwrap();
        let mut rows = vec![entry("broken", true, true)];
        let before = serde_json::to_value(&rows).unwrap();
        assert!(store.hydrate_tool_outputs_through(ThreadId::nil(), &mut rows, i64::MAX).is_err());
        assert_eq!(before, serde_json::to_value(&rows).unwrap());
    }

    #[test]
    fn empty_hydration_does_not_query_events() {
        let store = Store {
            conn: Arc::new(Mutex::new(Connection::open_in_memory().unwrap())),
            media: None,
            path: None,
            activity: Default::default(),
            storage: Default::default(),
        };
        assert!(store.hydrate_tool_outputs_through(ThreadId::nil(), &mut [], i64::MAX).is_ok());
    }
}

#[cfg(test)]
mod transcript_scan_allocation_tests {
    use super::*;

    #[test]
    fn quota_evidence_reads_only_relevant_events_since_the_latest_start() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE event_output_stubs (seq INTEGER PRIMARY KEY, tool_call_id TEXT NOT NULL, is_error INTEGER NOT NULL, output_bytes INTEGER NOT NULL); CREATE TABLE events (seq INTEGER PRIMARY KEY, thread_id TEXT NOT NULL, turn_id TEXT, at TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL);
          CREATE INDEX events_thread ON events(thread_id, seq);").unwrap();
        let thread = ThreadId::new_v4();
        let turn = TurnId::new_v4();
        let at = Utc::now().to_rfc3339();
        let start = serde_json::to_string(&EventPayload::TurnStarted {
            message_id: MessageId::new_v4(),
            message: UserMessage::text("latest"),
            interaction_mode: Default::default(),
        })
        .unwrap();
        let failed =
            serde_json::to_string(&EventPayload::TurnFailed { error: "weekly quota".into(), problem: None, usage: None, cost_usd: None })
                .unwrap();
        let switched = serde_json::to_string(&EventPayload::SessionTransitioned {
            from: ProviderInstance::default_for(ProviderKind::Codex),
            to: ProviderInstance::default_for(ProviderKind::ClaudeCode),
            native_resume: false,
            text: "switched".into(),
            handoff_summary: None,
            handoff_source: None,
            carried_facts: None,
        })
        .unwrap();
        for (seq, kind, payload, owner) in [
            (1, "turn_started", "malformed old payload", thread),
            (2, "turn_failed", "malformed old payload", thread),
            (3, "turn_started", start.as_str(), thread),
            (4, "tool_call_completed", "malformed irrelevant payload", thread),
            (5, "turn_failed", failed.as_str(), thread),
            (6, "session_transitioned", switched.as_str(), thread),
            (7, "turn_started", "malformed foreign payload", ThreadId::new_v4()),
        ] {
            conn.execute(
                "INSERT INTO events VALUES (?1,?2,?3,?4,?5,?6)",
                params![seq, owner.to_string(), turn.to_string(), at, kind, payload],
            )
            .unwrap();
        }
        let store =
            Store { conn: Arc::new(Mutex::new(conn)), media: None, path: None, activity: Default::default(), storage: Default::default() };
        assert_eq!(store.latest_turn_quota_events(thread).unwrap().iter().map(|event| event.seq).collect::<Vec<_>>(), vec![3, 5, 6]);
        assert!(store.latest_turn_quota_events(ThreadId::new_v4()).unwrap().is_empty());
    }

    #[test]
    fn compact_batches_preserve_cross_batch_updates_snapshot_and_page_boundaries() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE event_output_stubs (seq INTEGER PRIMARY KEY, tool_call_id TEXT NOT NULL, is_error INTEGER NOT NULL, output_bytes INTEGER NOT NULL); CREATE TABLE events (seq INTEGER PRIMARY KEY, thread_id TEXT NOT NULL, turn_id TEXT, at TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL);
          CREATE INDEX events_thread ON events(thread_id, seq);").unwrap();
        let store =
            Store { conn: Arc::new(Mutex::new(conn)), media: None, path: None, activity: Default::default(), storage: Default::default() };
        let thread = ThreadId::new_v4();
        let at = Utc::now();
        let mut events = Vec::new();
        let mut push = |turn, payload| {
            events.push(ThreadEvent { seq: (events.len() * 2 + 1) as i64, thread_id: thread, turn_id: Some(turn), at, payload });
        };
        let early = TurnId::new_v4();
        push(
            early,
            EventPayload::ToolCallStarted {
                call: ToolCall { id: "late".into(), name: "Read".into(), input: serde_json::Value::Null, parent_id: None },
                origin: EventOrigin::Root,
            },
        );
        push(
            early,
            EventPayload::ProviderNotice {
                level: NoticeLevel::Info,
                text: "A single retained event may exceed the batch byte budget. ".repeat(6000),
                data: None,
                problem: None,
            },
        );
        for i in 0..260 {
            let turn = TurnId::new_v4();
            push(
                turn,
                EventPayload::TurnStarted {
                    message_id: MessageId::new_v4(),
                    message: UserMessage::text(format!("turn {i}")),
                    interaction_mode: Default::default(),
                },
            );
            push(
                turn,
                EventPayload::ToolCallStarted {
                    call: ToolCall { id: "reused".into(), name: "Read".into(), input: serde_json::Value::Null, parent_id: None },
                    origin: EventOrigin::Root,
                },
            );
            push(
                turn,
                EventPayload::ToolCallCompleted {
                    tool_call_id: "reused".into(),
                    output: serde_json::json!({"text": if i % 7 == 0 { "🌿\n".repeat(2048) } else { format!("result {i}") }}),
                    output_omitted: i % 5 == 0,
                    stream_recoverable: false,
                    is_error: i % 3 == 0,
                    result_unknown: false,
                },
            );
            let message = MessageId::new_v4();
            push(turn, EventPayload::AssistantTextDelta { message_id: message, origin: EventOrigin::Root, delta: "prefix ".into() });
            push(
                turn,
                EventPayload::AssistantMessageCompleted {
                    message_id: message,
                    origin: EventOrigin::Root,
                    text: format!("prefix result {i}"),
                    thinking: None,
                },
            );
            push(
                turn,
                EventPayload::TurnCompleted {
                    stop_reason: StopReason::Completed,
                    usage: Usage::default(),
                    cost_usd: None,
                    duration_ms: 1000,
                    terminal_message_id: Some(message),
                    quiet: false,
                },
            );
            push(turn, EventPayload::ToolCallOutputDelta { tool_call_id: "reused".into(), delta: "not a transcript row".into() });
        }
        push(
            early,
            EventPayload::ToolCallCompleted {
                tool_call_id: "late".into(),
                output: serde_json::json!("last"),
                output_omitted: false,
                stream_recoverable: false,
                is_error: false,
                result_unknown: false,
            },
        );
        store
            .with(|c| {
                for event in &events {
                    c.execute(
                        "INSERT INTO events VALUES (?1,?2,?3,?4,?5,?6)",
                        params![
                            event.seq,
                            thread.to_string(),
                            event.turn_id.unwrap().to_string(),
                            at.to_rfc3339(),
                            event.payload.kind(),
                            serde_json::to_string(&event.payload)?
                        ],
                    )?;
                }
                Ok(())
            })
            .unwrap();
        for count in [0, 127, 128, 129, 255, 256, events.len() - 1, events.len()] {
            let through = events.get(count.wrapping_sub(1)).map_or(0, |event| event.seq);
            let mut fold = TranscriptFold::omitting_tool_outputs();
            for event in &events[..count] {
                let mut canonical = event.clone();
                if let EventPayload::ToolCallCompleted { output_omitted, .. } = &mut canonical.payload {
                    *output_omitted = false;
                }
                fold.apply(&canonical);
            }
            let expected = fold.finish();
            let actual = store.project_transcript_through(thread, through).unwrap();
            assert_eq!(serde_json::to_value(&actual).unwrap(), serde_json::to_value(&expected).unwrap(), "snapshot {through}");
            for before in [None, Some(through / 2)] {
                let page = transcript_page_ref(&actual, Some(120), before);
                let expected_page = transcript_page_ref(&expected, Some(120), before);
                assert_eq!(serde_json::to_value(page).unwrap(), serde_json::to_value(expected_page).unwrap());
            }
        }
    }

    #[test]
    fn filtered_sql_projection_matches_event_fold_at_every_snapshot() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE event_output_stubs (seq INTEGER PRIMARY KEY, tool_call_id TEXT NOT NULL, is_error INTEGER NOT NULL, output_bytes INTEGER NOT NULL); CREATE TABLE events (seq INTEGER PRIMARY KEY, thread_id TEXT NOT NULL, turn_id TEXT, at TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL);").unwrap();
        let store =
            Store { conn: Arc::new(Mutex::new(conn)), media: None, path: None, activity: Default::default(), storage: Default::default() };
        let thread = ThreadId::nil();
        let turn = TurnId::nil();
        let payloads = vec![
            EventPayload::ProviderNotice { level: NoticeLevel::Info, text: "start".into(), data: None, problem: None },
            EventPayload::ToolCallOutputDelta { tool_call_id: "large".into(), delta: "x".repeat(256 * 1024) },
            EventPayload::ProviderUsageUpdated { usage: Default::default() },
            EventPayload::MessageRemoved { message_id: MessageId::nil() },
            EventPayload::ProviderCommandsUpdated { commands: Vec::new() },
            EventPayload::ThreadArchived,
            EventPayload::ProviderNotice { level: NoticeLevel::Info, text: "end".into(), data: None, problem: None },
        ];
        let events: Vec<ThreadEvent> = payloads
            .into_iter()
            .enumerate()
            .map(|(index, payload)| ThreadEvent {
                seq: index as i64 + 1,
                thread_id: thread,
                turn_id: Some(turn),
                at: "2026-09-17T00:00:00Z".parse().unwrap(),
                payload,
            })
            .collect();
        store
            .with(|c| {
                for event in &events {
                    c.execute(
                        "INSERT INTO events(seq,thread_id,turn_id,at,kind,payload) VALUES (?1,?2,?3,?4,?5,?6)",
                        params![
                            event.seq,
                            thread.to_string(),
                            turn.to_string(),
                            event.at.to_rfc3339(),
                            event.payload.kind(),
                            serde_json::to_string(&event.payload)?
                        ],
                    )?;
                }
                Ok(())
            })
            .unwrap();
        for end in 0..=events.len() {
            let expected = project_transcript(&events[..end]);
            let actual = store.project_transcript_through(thread, end as i64).unwrap();
            assert_eq!(serde_json::to_value(actual).unwrap(), serde_json::to_value(&expected).unwrap(), "snapshot={end}");
            // A cached fold extended to a newer head equals a fold from the start.
            for split in 0..=end {
                let mut fold = TranscriptFold::omitting_tool_outputs();
                store.extend_transcript_fold(thread, &mut fold, 0, split as i64).unwrap();
                store.extend_transcript_fold(thread, &mut fold, split as i64, end as i64).unwrap();
                assert_eq!(serde_json::to_value(fold.rows()).unwrap(), serde_json::to_value(&expected).unwrap(), "split={split} end={end}");
            }
        }
        assert!(store.project_transcript_through(ThreadId::new_v4(), i64::MAX).unwrap().is_empty());
        assert_eq!(store.events_for_thread_through(thread, i64::MAX).unwrap().len(), events.len(), "full replay remains untouched");
    }
}

#[cfg(test)]
mod orchestration_tests {
    use super::*;

    fn project(store: &Store) -> Project {
        let now = Utc::now();
        let project = Project {
            repo: None,
            repos: Vec::new(),
            id: Uuid::now_v7(),
            name: "orchestration".into(),
            path: format!("/tmp/{}", Uuid::now_v7()),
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
        project
    }

    #[test]
    fn thread_activity_tracks_task_events_and_late_root_binding() {
        let store = Store::open_in_memory().unwrap();
        let thread = thread(&project(&store), None, None);
        store.thread_upsert(&thread).unwrap();
        let id = thread.id;
        let turn = Uuid::now_v7();
        let check = |agents| {
            let expected = project_thread_activity(id, &store.runtime_tasks_for_thread(id).unwrap());
            assert_eq!(expected.active_agents, agents);
            assert_eq!(store.thread_activity(id).unwrap(), expected);
            assert_eq!(store.clone().thread_activity(id).unwrap(), expected);
        };
        check(0);
        let mut task: RuntimeTask = serde_json::from_value(serde_json::json!({
            "id": "child", "thread_id": id, "origin_turn_id": turn, "provider_thread_id": "session",
            "kind": "agent", "status": "running", "title": "agent", "started_at": Utc::now(), "updated_at": Utc::now()
        }))
        .unwrap();
        store.event_append(id, Some(turn), EventPayload::RuntimeTaskStarted { task: task.clone() }).unwrap();
        check(1);
        store
            .event_append(
                id,
                Some(turn),
                EventPayload::AssistantTextDelta { message_id: Uuid::now_v7(), delta: "hello".into(), origin: Default::default() },
            )
            .unwrap();
        check(1);
        task.status = RuntimeTaskStatus::Completed;
        store.event_append(id, Some(turn), EventPayload::RuntimeTaskCompleted { task: task.clone() }).unwrap();
        store.thread_upsert(&thread).unwrap(); // stale last_seq
        check(0);
        task.status = RuntimeTaskStatus::Running;
        store.event_append(id, Some(turn), EventPayload::RuntimeTaskStarted { task }).unwrap();
        check(1);
        store.event_append(id, None, EventPayload::ProviderSessionBound { session_id: "session".into(), model: None }).unwrap();
        check(0);
    }

    fn thread(project: &Project, parent: Option<ThreadId>, delegation: Option<DelegationInfo>) -> Thread {
        let now = Utc::now();
        Thread {
            roots: Vec::new(),
            id: Uuid::now_v7(),
            project_id: project.id,
            title: "t".into(),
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
            parent_thread_id: parent,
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
            diff_layout: None,
            interaction_mode: Default::default(),
            branch: None,
            tags: Vec::new(),
            latest_reply_preview: None,
            next_turn_target: None,
            quoted_from: None,
            comparison_group_id: None,
            read_only: false,
            subagent: None,
            delegation,
            members: Vec::new(),
            forked_from: None,
        }
    }

    #[test]
    fn limits_follow_event_order_across_threads_and_ignore_session_events() {
        let store = Store::open_in_memory().unwrap();
        let project = project(&store);
        let mut threads = [thread(&project, None, None), thread(&project, None, None)];
        threads.sort_by_key(|t| t.id);
        for t in &threads {
            store.thread_upsert(t).unwrap();
        }
        // Thread index order is the reverse of report order. A newer lower limit wins.
        store
            .with(|c| {
                for (t, kind, percent) in [
                    (&threads[1], "provider_usage_updated", 90),
                    (&threads[0], "provider_usage_updated", 10),
                    (&threads[0], "context_rotated", 50),
                ] {
                    let payload = serde_json::json!({"usage":{"limits":[{"name":"weekly","used_percent":percent}]}});
                    c.execute(
                        "INSERT INTO events(thread_id, at, kind, payload) VALUES (?1, ?2, ?3, ?4)",
                        params![t.id.to_string(), t.created_at.to_rfc3339(), kind, payload.to_string()],
                    )?;
                }
                Ok(())
            })
            .unwrap();
        let reports = store.latest_provider_limits().unwrap();
        assert_eq!(reports.len(), 1);
        assert_eq!(reports[0].limits[0].used_percent, 10.0);
    }

    #[test]
    fn older_clock_uses_the_last_turn_by_sequence_even_for_imported_messages_without_ids() {
        let store = Store::open_in_memory().unwrap();
        let t = thread(&project(&store), None, None);
        store.thread_upsert(&t).unwrap();
        let latest = t.created_at + chrono::Duration::minutes(1);
        store
            .with(|c| {
                c.execute(
                    "INSERT INTO events(thread_id, at, kind, payload) VALUES
                     (?1, ?2, 'turn_started', '{}'), (?1, ?3, 'turn_started', '{}'), (?1, ?2, 'turn_completed', '{}')",
                    params![t.id.to_string(), (latest + chrono::Duration::minutes(1)).to_rfc3339(), latest.to_rfc3339()],
                )?;
                Ok(())
            })
            .unwrap();
        assert_eq!(store.older_candidates().unwrap()[0].active_at, latest);
    }

    #[test]
    fn the_harnesses_with_threads_are_listed_once_each() {
        let store = Store::open_in_memory().unwrap();
        assert!(store.thread_provider_kinds().unwrap().is_empty());
        let project = project(&store);
        let claude = ProviderInstance::default_for(ProviderKind::ClaudeCode);
        for thread in [
            thread(&project, None, None),
            thread(&project, None, None),
            Thread { provider: claude, status: ThreadStatus::Archived, ..thread(&project, None, None) },
        ] {
            store.thread_upsert(&thread).unwrap();
        }
        assert_eq!(store.thread_provider_kinds().unwrap(), vec![ProviderKind::ClaudeCode, ProviderKind::Codex]);
    }

    #[test]
    fn deleting_a_thread_detaches_its_children_and_leaves_others() {
        let store = Store::open_in_memory().unwrap();
        let project = project(&store);
        let parent = thread(&project, None, None);
        let child = thread(&project, Some(parent.id), None);
        let other = thread(&project, None, None);
        for row in [&parent, &child, &other] {
            store.thread_upsert(row).unwrap();
        }
        store.meta_set(&format!("handoff:{}", parent.id), "x").unwrap();
        assert!(store.thread_delete(parent.id).unwrap());
        assert!(store.thread_get(parent.id).unwrap().is_none());
        assert_eq!(store.thread_get(child.id).unwrap().unwrap().parent_thread_id, None, "children stay, detached");
        assert!(store.thread_get(other.id).unwrap().is_some());
        assert!(store.meta_get(&format!("handoff:{}", parent.id)).unwrap().is_none());
        assert!(!store.thread_delete(parent.id).unwrap(), "deleting twice is harmless");
    }

    fn delegation(parent: ThreadId, status: DelegationStatus) -> DelegationInfo {
        DelegationInfo {
            task_id: Uuid::now_v7(),
            operation_id: Uuid::now_v7(),
            parent_thread_id: parent,
            depth: 1,
            role: DelegationRole::Research,
            workspace: DelegationWorkspace::Worktree,
            default_override: None,
            owns: vec!["src/**".into()],
            status,
            result: None,
            error: None,
            terminal_reason: None,
            files_touched: vec!["src/a.rs".into()],
            conflicts: vec![DelegationConflict { path: "src/b.rs".into(), owner_thread_id: Uuid::now_v7(), at: Utc::now() }],
            base_commit: Some("abc".into()),
            branch: Some("koko/x".into()),
            head_commit: None,
            diffstat: Some(DiffStat { files: 1, additions: 2, deletions: 3 }),
            worktree_state: Some(WorktreeState::Active),
            started_at: Utc::now(),
            completed_at: None,
            parent_notified: true,
        }
    }

    fn message(to: ThreadId, from: Option<ThreadId>, purpose: ThreadMessagePurpose, state: ThreadMessageState) -> ThreadMessageRecord {
        let now = Utc::now();
        ThreadMessageRecord {
            id: Uuid::now_v7(),
            operation_id: Uuid::now_v7(),
            from_thread_id: from,
            to_thread_id: to,
            purpose,
            reply_to: None,
            body: "hello".into(),
            delivery: ThreadMessageDelivery::Queue,
            state,
            held_reason: None,
            created_at: now,
            updated_at: now,
        }
    }

    #[test]
    fn a_store_migrated_by_a_newer_build_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.sqlite");
        drop(Store::open(&path).unwrap());
        let newer = schema::migration_count() as i64 + 1;
        Connection::open(&path).unwrap().pragma_update(None, "user_version", newer).unwrap();
        let error = Store::open(&path).err().expect("a newer schema must not open").to_string();
        assert!(error.contains("newer Koko") && error.contains("Update Koko"), "{error}");
        // Refusing leaves the data as the newer build wrote it.
        assert_eq!(Connection::open(&path).unwrap().query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0)).unwrap(), newer);
        // The current schema, and an older one that migrates forward, still open.
        let conn = Connection::open_in_memory().unwrap();
        schema::migrate(&conn).unwrap();
        schema::migrate(&conn).unwrap();
    }

    #[test]
    fn a_rewound_reply_does_not_return_after_close_and_reopen() {
        // The stored sequence a late delta produces: output for the removed
        // turn written after the rewind, then a replacement reply reusing
        // the same message id, then the removed turn's late completion.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.sqlite");
        let thread_id = Uuid::now_v7();
        let (t1, t2, t3) = (Uuid::now_v7(), Uuid::now_v7(), Uuid::now_v7());
        let (m1, m2) = (Uuid::now_v7(), Uuid::now_v7());
        let started = |text: &str| EventPayload::TurnStarted {
            message_id: Uuid::now_v7(),
            message: UserMessage::text(text),
            interaction_mode: Default::default(),
        };
        let delta = |message_id, text: &str| EventPayload::AssistantTextDelta { message_id, origin: EventOrigin::Root, delta: text.into() };
        let completed = |message_id, text: &str| EventPayload::AssistantMessageCompleted {
            message_id,
            origin: EventOrigin::Root,
            text: text.into(),
            thinking: None,
        };
        let (late_approval, replacement_approval) = (Uuid::now_v7(), Uuid::now_v7());
        let approval = |id, turn_id| EventPayload::ApprovalRequested {
            approval: ApprovalRequest {
                id,
                thread_id,
                turn_id,
                tool_call_id: None,
                tool_name: "Bash".into(),
                input: serde_json::json!({}),
                summary: "Run".into(),
                suggestions: vec![],
                created_at: Utc::now(),
                questions: Vec::new(),
            },
        };
        let (late_page, replacement_page) = (Uuid::now_v7(), Uuid::now_v7());
        let page = |id, url: &str| EventPayload::BrowserOpenRequested {
            request: BrowserOpenRequest {
                id,
                url: url.into(),
                host: "example.com".into(),
                machine_id: None,
                machine_name: None,
                opener: None,
                callback: None,
            },
        };
        let (late_visual, replacement_visual) = (Uuid::now_v7(), Uuid::now_v7());
        let visual = |id, title: &str| EventPayload::HtmlPublished {
            visual: HtmlVisual { id, title: title.into(), height: 300, heights: Vec::new(), ask: None },
        };
        let last_seq = {
            let store = Store::open(&path).unwrap();
            let now = Utc::now();
            let project: Project = serde_json::from_value(serde_json::json!({
                "id": Uuid::now_v7(), "name": "demo", "path": "/tmp/demo", "is_git": false,
                "created_at": now, "updated_at": now
            }))
            .unwrap();
            store.project_insert(&project).unwrap();
            let thread: Thread = serde_json::from_value(serde_json::json!({
                "id": thread_id, "project_id": project.id, "title": "rewind",
                "provider": {"kind": "claude-code", "instance": "default"},
                "permission_mode": "supervised", "status": "idle", "cwd": "/tmp/demo",
                "pinned": false, "created_at": now, "updated_at": now, "last_seq": 0
            }))
            .unwrap();
            store.thread_upsert(&thread).unwrap();
            let mut seq = 0;
            for (turn_id, payload) in [
                (Some(t1), started("one")),
                (Some(t1), completed(m1, "kept")),
                (Some(t2), started("two")),
                (Some(t2), delta(m2, "rolled back")),
                (
                    Some(t2),
                    EventPayload::WorkspaceReverted {
                        to_turn_id: t2,
                        commit: String::new(),
                        files_restored: false,
                        conversation: RewindConversation::Forked,
                        removed_turn_ids: vec![t2],
                    },
                ),
                (Some(t2), delta(m2, " resurrect")),
                (Some(t2), approval(late_approval, t2)),
                (None, delta(m2, " unscoped")),
                (Some(t3), started("two, edited")),
                (Some(t3), delta(m2, "replacement")),
                (Some(t3), approval(replacement_approval, t3)),
                (Some(t2), page(late_page, "https://example.com/late")),
                (Some(t3), page(replacement_page, "https://example.com/replacement")),
                (Some(t2), visual(late_visual, "late")),
                (Some(t3), visual(replacement_visual, "replacement")),
                (
                    Some(t2),
                    EventPayload::AsyncQuestionsRequested {
                        request: AsyncQuestionRequest {
                            id: "late-question".into(),
                            questions: vec![AsyncQuestion { title: "Continue?".into(), options: vec!["Yes".into()] }],
                        },
                    },
                ),
                (
                    Some(t2),
                    EventPayload::ImageReceived {
                        id: "late-image".into(),
                        origin: EventOrigin::Root,
                        source: "data:image/png;base64,AA==".into(),
                        media: None,
                    },
                ),
                (
                    Some(t3),
                    EventPayload::AsyncQuestionsRequested {
                        request: AsyncQuestionRequest {
                            id: "replacement-question".into(),
                            questions: vec![AsyncQuestion { title: "Continue?".into(), options: vec!["Yes".into()] }],
                        },
                    },
                ),
                (
                    Some(t3),
                    EventPayload::ImageReceived {
                        id: "replacement-image".into(),
                        origin: EventOrigin::Root,
                        source: "data:image/png;base64,AA==".into(),
                        media: None,
                    },
                ),
                (Some(t2), completed(m2, "")),
                (Some(t3), completed(m2, "replacement")),
            ] {
                seq = store.event_append(thread_id, turn_id, payload).unwrap().seq;
            }
            seq
        };
        // Reopen (a daemon restart) and fold the whole log again.
        let store = Store::open(&path).unwrap();
        let entries = store.project_transcript_through(thread_id, last_seq).unwrap();
        let approvals: Vec<(TurnId, Uuid)> = entries
            .iter()
            .filter_map(|entry| match entry {
                TranscriptEntry::Approval { turn_id, approval, .. } => Some((*turn_id, approval.id)),
                _ => None,
            })
            .collect();
        assert_eq!(approvals, [(t3, replacement_approval)], "a late approval request for the removed turn does not return");
        let pages: Vec<(TurnId, Uuid)> = entries
            .iter()
            .filter_map(|entry| match entry {
                TranscriptEntry::BrowserOpen { turn_id, request, .. } => Some((*turn_id, request.id)),
                _ => None,
            })
            .collect();
        assert_eq!(pages, [(t3, replacement_page)], "a late page request for the removed turn does not return");
        let visuals: Vec<(TurnId, Uuid)> = entries
            .iter()
            .filter_map(|entry| match entry {
                TranscriptEntry::Visual { turn_id, visual, .. } => Some((*turn_id, visual.id)),
                _ => None,
            })
            .collect();
        assert_eq!(visuals, [(t3, replacement_visual)], "a late visual for the removed turn does not return");
        let images: Vec<(TurnId, String)> = entries
            .iter()
            .filter_map(|entry| match entry {
                TranscriptEntry::Image { turn_id, id, .. } => Some((*turn_id, id.clone())),
                _ => None,
            })
            .collect();
        assert_eq!(images, [(t3, "replacement-image".into())], "a late image for the removed turn does not return");
        let texts: Vec<(TurnId, String)> = entries
            .into_iter()
            .filter_map(|entry| match entry {
                TranscriptEntry::Assistant { turn_id, text, .. } => Some((turn_id, text)),
                _ => None,
            })
            .collect();
        assert_eq!(texts, [(t1, "kept".into()), (t2, "rolled back".into()), (t3, "replacement".into())]);
        let questions: Vec<String> =
            store.pending_questions_through(thread_id, last_seq).unwrap().into_iter().map(|request| request.id).collect();
        assert_eq!(questions, ["replacement-question"], "a late async question for the removed turn does not return");
        assert_eq!(store.removed_turn_ids_for_thread(thread_id).unwrap(), [t2]);
    }

    #[test]
    fn migration_18_upgrades_an_existing_database_in_place() {
        let conn = Connection::open_in_memory().unwrap();
        schema::migrate_to(&conn, 17).unwrap();
        conn.execute("INSERT INTO projects(id, name, path, is_git, created_at, updated_at) VALUES ('p', 'n', '/x', 1, 'a', 'a')", [])
            .unwrap();
        let before: i64 = conn.query_row("SELECT COUNT(*) FROM projects", [], |r| r.get(0)).unwrap();
        schema::migrate(&conn).unwrap();
        assert_eq!(conn.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0)).unwrap(), schema::migration_count() as i64);
        assert!(schema::migration_count() >= 18);
        assert_eq!(conn.query_row("SELECT COUNT(*) FROM projects", [], |r| r.get::<_, i64>(0)).unwrap(), before);
        conn.query_row("SELECT COUNT(delegation) FROM threads", [], |r| r.get::<_, i64>(0)).unwrap();
        conn.query_row("SELECT COUNT(*) FROM thread_messages", [], |r| r.get::<_, i64>(0)).unwrap();
    }

    #[test]
    fn the_older_migration_keeps_existing_threads_out_of_older_and_upserts_never_touch_its_columns() {
        let conn = Connection::open_in_memory().unwrap();
        schema::migrate_to(&conn, schema::migration_count() - 1).unwrap();
        let (project, id) = (Uuid::now_v7(), Uuid::now_v7());
        conn.execute(
            "INSERT INTO projects(id, name, path, is_git, created_at, updated_at) VALUES (?1, 'n', '/x', 1, ?2, ?2)",
            params![project.to_string(), "2026-01-01T00:00:00+00:00"],
        )
        .unwrap();
        let created = "2026-01-01T00:00:00+00:00";
        conn.execute(
            "INSERT INTO threads(id, project_id, title, provider_kind, provider_instance, permission_mode, status, cwd, created_at, updated_at)
             VALUES (?1, ?3, 't', 'claude-code', 'default', 'supervised', 'idle', '/x', ?2, ?2)",
            params![id.to_string(), created, project.to_string()],
        )
        .unwrap();
        schema::migrate(&conn).unwrap();
        let store = Store::init(conn).unwrap();
        let mut thread = store.thread_get(id).unwrap().unwrap();
        assert!(thread.older_at.is_none() && !thread.keep_out_of_older, "nothing moves until the daemon's first sweep");
        let rows = store.older_candidates().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].active_at.to_rfc3339(), created, "no turn yet: the clock starts at creation");

        let moved_at = Utc::now();
        assert!(store.thread_set_older(id, Some(moved_at)).unwrap().unwrap().older_at.is_some());
        thread.title = "renamed".into();
        store.thread_upsert(&thread).unwrap();
        assert!(store.thread_get(id).unwrap().unwrap().older_at.is_some(), "an upsert of a stale copy keeps the move");
        let filters = ThreadSearchFilters { include_archived: true, ..Default::default() };
        let found = store.search_thread_history(None, None, Some("renamed"), &filters, None, 10).unwrap();
        assert!(found.threads[0].thread.older_at.is_some(), "search reads the same columns");

        store.thread_restart_older_clock(id, moved_at).unwrap();
        let after = store.thread_get(id).unwrap().unwrap();
        assert!(after.older_at.is_none());
        assert_eq!(store.older_candidates().unwrap()[0].active_at, moved_at);
        store.thread_set_keep_out_of_older(id, true).unwrap();
        assert!(store.thread_get(id).unwrap().unwrap().keep_out_of_older);

        // Settling by hand clears the exemption and is marked manual for the sweep; reopening clears both.
        store.thread_settle_manually(id, Utc::now()).unwrap();
        let settled = store.thread_get(id).unwrap().unwrap();
        assert!(settled.older_at.is_some() && !settled.keep_out_of_older);
        assert!(store.older_candidates().unwrap()[0].settled_manually);
        store.thread_restart_older_clock(id, Utc::now()).unwrap();
        assert!(!store.older_candidates().unwrap()[0].settled_manually);

        assert_eq!(store.thread_get(id).unwrap().unwrap().diff_layout, None, "no layout choice yet");
        store.thread_set_diff_layout(id, Some(DiffLayout::Split)).unwrap();
        assert_eq!(store.thread_get(id).unwrap().unwrap().diff_layout, Some(DiffLayout::Split));
        store.thread_upsert(&thread).unwrap();
        assert_eq!(
            store.thread_get(id).unwrap().unwrap().diff_layout,
            Some(DiffLayout::Split),
            "an upsert of a stale copy keeps the layout"
        );
        store.thread_set_diff_layout(id, None).unwrap();
        assert_eq!(store.thread_get(id).unwrap().unwrap().diff_layout, None, "reset to the default");

        assert_eq!(store.thread_get(id).unwrap().unwrap().branch, None, "no branch recorded yet");
        store.thread_set_branch(id, Some("feat/reading-position")).unwrap();
        assert_eq!(store.thread_get(id).unwrap().unwrap().branch.as_deref(), Some("feat/reading-position"));
        store.thread_upsert(&thread).unwrap();
        assert_eq!(
            store.thread_get(id).unwrap().unwrap().branch.as_deref(),
            Some("feat/reading-position"),
            "an upsert of a stale copy keeps the recorded branch"
        );
        assert!(store.thread_get(id).unwrap().unwrap().tags.is_empty(), "untagged yet");
        store.thread_set_tags(id, &["urgent".into(), "waiting".into()]).unwrap();
        assert_eq!(store.thread_get(id).unwrap().unwrap().tags, ["urgent", "waiting"]);
        store.thread_upsert(&thread).unwrap();
        assert_eq!(store.thread_get(id).unwrap().unwrap().tags, ["urgent", "waiting"], "an upsert of a stale copy keeps the tags");
        store.thread_set_tags(id, &[]).unwrap();
        assert!(store.thread_get(id).unwrap().unwrap().tags.is_empty(), "cleared");

        assert!(!store.thread_title_set_by_hand(id).unwrap(), "no hand-set title yet");
        store.thread_set_title_by_hand(id, true).unwrap();
        store.thread_upsert(&thread).unwrap();
        assert!(store.thread_title_set_by_hand(id).unwrap(), "an upsert of a stale copy keeps the hand-set mark");
        store.thread_set_title_by_hand(id, false).unwrap();
        assert!(!store.thread_title_set_by_hand(id).unwrap(), "a generated or agent title clears the mark");

        thread.status = ThreadStatus::Archived;
        store.thread_upsert(&thread).unwrap();
        assert!(store.older_candidates().unwrap().is_empty(), "archived threads are not candidates");
        assert_eq!(store.archived_thread_counts(None).unwrap(), vec![(project, 1)]);
        assert_eq!(store.archived_thread_counts(Some(Uuid::now_v7())).unwrap(), vec![]);
        assert!(store.thread_unarchive(id, Utc::now()).unwrap());
        assert!(!store.thread_unarchive(id, Utc::now()).unwrap(), "only an archived thread is unarchived");
        assert_eq!(store.thread_get(id).unwrap().unwrap().status, ThreadStatus::Idle);
        assert!(store.archived_thread_counts(None).unwrap().is_empty());
    }

    #[test]
    fn the_last_turn_attention_policy_persists_with_the_turn_lifecycle() {
        let store = Store::open_in_memory().unwrap();
        let project = project(&store);
        let thread = thread(&project, None, None);
        store.thread_upsert(&thread).unwrap();
        let policy = |store: &Store| store.thread_get(thread.id).unwrap().unwrap().last_turn_attention;
        assert_eq!(policy(&store), None, "no turn has finished yet");

        let started = |store: &Store, turn: TurnId| {
            store
                .event_append(
                    thread.id,
                    Some(turn),
                    EventPayload::TurnStarted {
                        message_id: MessageId::new_v4(),
                        message: UserMessage::text("go"),
                        interaction_mode: Default::default(),
                    },
                )
                .unwrap();
        };
        let completed = |store: &Store, turn: TurnId, quiet: bool| {
            store
                .event_append(
                    thread.id,
                    Some(turn),
                    EventPayload::TurnCompleted {
                        stop_reason: StopReason::Completed,
                        usage: Usage::default(),
                        cost_usd: None,
                        duration_ms: 1,
                        terminal_message_id: None,
                        quiet,
                    },
                )
                .unwrap();
        };

        // A quiet turn ends silent, and a stale upsert cannot resurrect it.
        let quiet_turn = TurnId::new_v4();
        started(&store, quiet_turn);
        completed(&store, quiet_turn, true);
        assert_eq!(policy(&store), Some(TurnAttentionPolicy::Silent));
        store.thread_upsert(&thread).unwrap();
        assert_eq!(policy(&store), Some(TurnAttentionPolicy::Silent), "an upsert of a stale copy keeps the policy");

        // A new turn clears it; an ordinary completion sets notify.
        let loud_turn = TurnId::new_v4();
        started(&store, loud_turn);
        assert_eq!(policy(&store), None, "a running turn has no finished-turn policy");
        completed(&store, loud_turn, false);
        assert_eq!(policy(&store), Some(TurnAttentionPolicy::Notify));

        // An idle compaction ends silent even though its completion is not quiet,
        // and its failure stays silent too.
        let compact_turn = TurnId::new_v4();
        started(&store, compact_turn);
        store
            .event_append(
                thread.id,
                Some(compact_turn),
                EventPayload::IdleCompactionStarted { context_tokens: 1, cache_expires_at: Utc::now(), cache_ttl_seconds: None },
            )
            .unwrap();
        completed(&store, compact_turn, false);
        assert_eq!(policy(&store), Some(TurnAttentionPolicy::Silent));

        // An ordinary failure clears the policy: it must ask for the reader.
        let failed_turn = TurnId::new_v4();
        started(&store, failed_turn);
        store
            .event_append(
                thread.id,
                Some(failed_turn),
                EventPayload::TurnFailed { error: "boom".into(), problem: None, usage: None, cost_usd: None },
            )
            .unwrap();
        assert_eq!(policy(&store), None);
    }

    #[test]
    fn a_threads_origin_is_written_once_and_never_changes() {
        let store = Store::open_in_memory().unwrap();
        let project = project(&store);
        let mut thread = thread(&project, None, None);
        store.thread_upsert(&thread).unwrap();
        assert_eq!(store.thread_get(thread.id).unwrap().unwrap().origin, None, "work the user started here has none");
        let origin = |machine: &str| Origin {
            machine_id: machine.into(),
            machine_name: machine.into(),
            thread_id: Some(Uuid::now_v7()),
            operation_id: Uuid::now_v7(),
            kind: OriginKind::ToolCall,
            permission_cap: PermissionMode::Supervised,
            hops: vec![machine.into()],
        };
        let first = origin("mac");
        thread.origin = Some(first.clone());
        store.thread_upsert(&thread).unwrap();
        assert_eq!(store.thread_get(thread.id).unwrap().unwrap().origin, Some(first.clone()));
        // A later write, from anywhere, cannot replace or clear it.
        thread.origin = Some(origin("elsewhere"));
        store.thread_upsert(&thread).unwrap();
        thread.origin = None;
        store.thread_upsert(&thread).unwrap();
        assert_eq!(store.thread_get(thread.id).unwrap().unwrap().origin, Some(first));
    }

    #[test]
    fn delegation_roundtrips_and_is_found_by_operation_task_and_parent() {
        let store = Store::open_in_memory().unwrap();
        let project = project(&store);
        let parent = thread(&project, None, None);
        store.thread_upsert(&parent).unwrap();
        let info = delegation(parent.id, DelegationStatus::Running);
        let child = thread(&project, Some(parent.id), Some(info.clone()));
        store.thread_upsert(&child).unwrap();
        let other = thread(&project, Some(parent.id), Some(delegation(parent.id, DelegationStatus::Completed)));
        store.thread_upsert(&other).unwrap();

        assert_eq!(store.thread_get(child.id).unwrap().unwrap().delegation, Some(info.clone()));
        assert_eq!(store.thread_get(parent.id).unwrap().unwrap().delegation, None);
        assert_eq!(store.delegation_find_by_operation(info.operation_id).unwrap().unwrap().id, child.id);
        assert_eq!(store.delegation_find_by_task(info.task_id).unwrap().unwrap().id, child.id);
        assert!(store.delegation_find_by_task(Uuid::now_v7()).unwrap().is_none());
        let children = store.delegation_children(parent.id).unwrap();
        assert_eq!(children.iter().map(|t| t.id).collect::<Vec<_>>(), [child.id, other.id]);
        assert_eq!(store.delegation_active_count(parent.id).unwrap(), 1);

        // A status change is persisted; a later write without delegation keeps it.
        let mut done = child.clone();
        done.delegation.as_mut().unwrap().status = DelegationStatus::Completed;
        store.thread_upsert(&done).unwrap();
        assert_eq!(store.delegation_active_count(parent.id).unwrap(), 0);
        let mut bare = child.clone();
        bare.delegation = None;
        store.thread_upsert(&bare).unwrap();
        assert_eq!(store.thread_get(child.id).unwrap().unwrap().delegation.unwrap().status, DelegationStatus::Completed);
    }

    #[test]
    fn delegation_operation_and_task_ids_are_unique() {
        let store = Store::open_in_memory().unwrap();
        let project = project(&store);
        let parent = thread(&project, None, None);
        store.thread_upsert(&parent).unwrap();
        let info = delegation(parent.id, DelegationStatus::Running);
        store.thread_upsert(&thread(&project, Some(parent.id), Some(info.clone()))).unwrap();
        let mut same_operation = delegation(parent.id, DelegationStatus::Running);
        same_operation.operation_id = info.operation_id;
        assert!(store.thread_upsert(&thread(&project, Some(parent.id), Some(same_operation))).is_err());
        let mut same_task = delegation(parent.id, DelegationStatus::Running);
        same_task.task_id = info.task_id;
        assert!(store.thread_upsert(&thread(&project, Some(parent.id), Some(same_task))).is_err());
    }

    #[test]
    fn thread_messages_insert_get_update_list_and_find_reply() {
        let store = Store::open_in_memory().unwrap();
        let (a, b) = (Uuid::now_v7(), Uuid::now_v7());
        let question = message(b, Some(a), ThreadMessagePurpose::Question, ThreadMessageState::Queued);
        store.thread_message_insert(&question).unwrap();
        assert_eq!(store.thread_message_get(question.id).unwrap().unwrap(), question);
        assert_eq!(store.thread_message_find_by_operation(question.operation_id).unwrap().unwrap().id, question.id);
        assert!(store.thread_message_get(Uuid::now_v7()).unwrap().is_none());

        let mut duplicate = message(b, Some(a), ThreadMessagePurpose::Message, ThreadMessageState::Queued);
        duplicate.operation_id = question.operation_id;
        assert!(store.thread_message_insert(&duplicate).is_err());

        let mut reply = message(a, Some(b), ThreadMessagePurpose::Reply, ThreadMessageState::Delivered);
        reply.reply_to = Some(question.id);
        store.thread_message_insert(&reply).unwrap();
        assert_eq!(store.thread_message_find_reply(question.id).unwrap().unwrap().id, reply.id);
        assert!(store.thread_message_find_reply(reply.id).unwrap().is_none());

        let mut held = message(b, None, ThreadMessagePurpose::Warning, ThreadMessageState::Held);
        held.held_reason = Some("permission".into());
        store.thread_message_insert(&held).unwrap();

        let all = store.thread_message_list_for_thread(b, None, 200).unwrap();
        assert_eq!(all.iter().map(|m| m.id).collect::<Vec<_>>(), [question.id, reply.id, held.id], "oldest first, to or from");
        let only_held = store.thread_message_list_for_thread(b, Some(&[ThreadMessageState::Held]), 200).unwrap();
        assert_eq!(only_held.len(), 1);
        assert_eq!(only_held[0].held_reason.as_deref(), Some("permission"));
        assert!(store.thread_message_list_for_thread(b, Some(&[]), 200).unwrap().is_empty());
        let newest = store.thread_message_list_for_thread(b, None, 1).unwrap();
        assert_eq!(newest.iter().map(|m| m.id).collect::<Vec<_>>(), [held.id], "the cap keeps the newest");
        assert!(store.thread_message_list_for_thread(Uuid::now_v7(), None, 200).unwrap().is_empty());

        let answered = store.thread_message_update_state(question.id, ThreadMessageState::Answered).unwrap().unwrap();
        assert_eq!(answered.state, ThreadMessageState::Answered);
        assert!(answered.updated_at >= question.updated_at);
        assert!(store.thread_message_update_state(Uuid::now_v7(), ThreadMessageState::Failed).unwrap().is_none());
    }

    #[test]
    fn thread_message_transition_never_overwrites_a_newer_state() {
        let store = Store::open_in_memory().unwrap();
        let project = project(&store);
        let to = thread(&project, None, None);
        store.thread_upsert(&to).unwrap();
        let record = message(to.id, None, ThreadMessagePurpose::Message, ThreadMessageState::Held);
        store.thread_message_insert(&record).unwrap();
        let held_or_queued = [ThreadMessageState::Held, ThreadMessageState::Queued];
        let queued = store.thread_message_transition(record.id, &held_or_queued, ThreadMessageState::Queued).unwrap().unwrap();
        assert_eq!(queued.state, ThreadMessageState::Queued);
        store.thread_message_update_state(record.id, ThreadMessageState::Delivered).unwrap();
        assert!(store.thread_message_transition(record.id, &held_or_queued, ThreadMessageState::Queued).unwrap().is_none());
        assert_eq!(store.thread_message_get(record.id).unwrap().unwrap().state, ThreadMessageState::Delivered);
        assert!(store.thread_message_transition(Uuid::now_v7(), &held_or_queued, ThreadMessageState::Failed).unwrap().is_none());
    }

    #[test]
    fn user_messages_with_orchestration_parts_project_as_user_blocks() {
        let store = Store::open_in_memory().unwrap();
        let project = project(&store);
        let thread = thread(&project, None, None);
        store.thread_upsert(&thread).unwrap();
        let turn = Uuid::now_v7();
        let message_id = Uuid::now_v7();
        let message = UserMessage {
            parts: vec![
                ContentPart::ThreadMessage {
                    message_id,
                    from_thread_id: Some(Uuid::now_v7()),
                    from_title: "Parent".into(),
                    purpose: ThreadMessagePurpose::Task,
                    reply_to: None,
                    body: "do it".into(),
                },
                ContentPart::AgentResults { items: Vec::new() },
            ],
        };
        store
            .event_append(
                thread.id,
                Some(turn),
                EventPayload::TurnStarted { message_id, message: message.clone(), interaction_mode: Default::default() },
            )
            .unwrap();
        let record = message_record_for(thread.id);
        store.event_append(thread.id, None, EventPayload::ThreadMessageHeld { message: record.clone() }).unwrap();
        store
            .event_append(
                thread.id,
                None,
                EventPayload::ThreadMessageResolved { message_id: record.id, resolution: HeldResolution::Delivered },
            )
            .unwrap();
        let rows = store.project_transcript_through(thread.id, i64::MAX).unwrap();
        assert_eq!(rows.len(), 1, "held and resolved events add no transcript row");
        assert!(matches!(&rows[0], TranscriptEntry::User { id, message: m, .. } if *id == message_id && *m == message));
    }

    #[test]
    fn only_a_person_started_turn_counts_as_the_latest_person_turn() {
        let store = Store::open_in_memory().unwrap();
        let project = project(&store);
        let thread = thread(&project, None, None);
        store.thread_upsert(&thread).unwrap();
        assert!(store.thread_latest_person_turn_at(thread.id).unwrap().is_none());
        let start = |message_id: MessageId, parts: Vec<ContentPart>| {
            store
                .event_append(
                    thread.id,
                    Some(Uuid::now_v7()),
                    EventPayload::TurnStarted { message_id, message: UserMessage { parts }, interaction_mode: Default::default() },
                )
                .unwrap()
        };
        let human = start(Uuid::now_v7(), vec![ContentPart::Text { text: "hi".into() }]);
        std::thread::sleep(std::time::Duration::from_millis(5));
        // A turn a thread message started (by row id, or by its part) is not a person's.
        let record = message(thread.id, Some(Uuid::now_v7()), ThreadMessagePurpose::Message, ThreadMessageState::Queued);
        store.thread_message_insert(&record).unwrap();
        start(record.id, vec![ContentPart::Text { text: "from the queue".into() }]);
        start(
            Uuid::now_v7(),
            vec![ContentPart::ThreadMessage {
                message_id: Uuid::now_v7(),
                from_thread_id: None,
                from_title: "Koko".into(),
                purpose: ThreadMessagePurpose::Warning,
                reply_to: None,
                body: "w".into(),
            }],
        );
        start(Uuid::now_v7(), vec![ContentPart::AgentResults { items: Vec::new() }]);
        start(
            Uuid::now_v7(),
            vec![
                ContentPart::SystemRow {
                    kind: koko_protocol::SystemRowKind::Schedule,
                    text: "From schedule".into(),
                    schedule_id: Some(Uuid::now_v7()),
                    context: None,
                },
                ContentPart::Text { text: "Morning routine".into() },
            ],
        );
        assert_eq!(store.thread_latest_person_turn_at(thread.id).unwrap(), Some(human.at));
        std::thread::sleep(std::time::Duration::from_millis(5));
        let later = start(Uuid::now_v7(), vec![ContentPart::Text { text: "again".into() }]);
        assert_eq!(store.thread_latest_person_turn_at(thread.id).unwrap(), Some(later.at));
    }

    fn message_record_for(to: ThreadId) -> ThreadMessageRecord {
        message(to, None, ThreadMessagePurpose::Message, ThreadMessageState::Held)
    }
}

#[cfg(test)]
mod coordinator_upgrade_tests {
    use super::*;
    use koko_protocol::methods::{NoteScope, ProjectNoteRole};

    const LAST_COLLABORATION_VERSION: usize = 23;

    fn insert_thread(conn: &Connection, id: Uuid, project: Uuid, title: &str, coordinator: bool, group: Option<Uuid>) {
        conn.execute(
            "INSERT INTO threads(id, project_id, title, provider_kind, provider_instance, permission_mode, status, cwd, pinned, created_at,
                                 updated_at, last_seq, coordinator_project_id, collaboration_group_id)
             VALUES (?1, ?2, ?3, 'claude-code', 'default', 'supervised', 'idle', '/tmp/demo', 0, '2026-10-01T00:00:00Z',
                     '2026-10-01T00:00:00Z', 0, ?4, ?5)",
            params![id.to_string(), project.to_string(), title, coordinator.then(|| project.to_string()), group.map(|g| g.to_string())],
        )
        .unwrap();
    }

    fn insert_event(conn: &Connection, thread: Uuid, kind: &str, payload: &str) {
        conn.execute(
            "INSERT INTO events(thread_id, turn_id, at, kind, payload) VALUES (?1, NULL, '2026-10-01T00:00:00Z', ?2, ?3)",
            params![thread.to_string(), kind, payload],
        )
        .unwrap();
    }

    fn table_exists(conn: &Connection, name: &str) -> bool {
        conn.query_row("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1", [name], |_| Ok(())).optional().unwrap().is_some()
    }

    #[test]
    fn upgrade_turns_the_latest_brief_into_a_note_archives_old_coordinators_and_drops_collaboration() {
        let conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        schema::migrate_to(&conn, LAST_COLLABORATION_VERSION).unwrap();
        assert!(schema::migration_count() > LAST_COLLABORATION_VERSION);

        let project = Uuid::now_v7();
        let other_project = Uuid::now_v7();
        let (coordinator, worker, ordinary, quiet_coordinator) = (Uuid::now_v7(), Uuid::now_v7(), Uuid::now_v7(), Uuid::now_v7());
        let (group, quiet_group) = (Uuid::now_v7(), Uuid::now_v7());
        for (id, path) in [(project, "/tmp/demo"), (other_project, "/tmp/quiet")] {
            conn.execute(
                "INSERT INTO projects(id, name, path, is_git, created_at, updated_at) VALUES (?1, 'demo', ?2, 1, '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z')",
                params![id.to_string(), path],
            )
            .unwrap();
        }
        insert_thread(&conn, coordinator, project, "Coordinator", true, Some(group));
        insert_thread(&conn, worker, project, "Worker", false, Some(group));
        insert_thread(&conn, ordinary, project, "Ordinary chat", false, None);
        insert_thread(&conn, quiet_coordinator, other_project, "Quiet coordinator", true, Some(quiet_group));
        for (id, project_id, thread) in [(group, project, coordinator), (quiet_group, other_project, quiet_coordinator)] {
            conn.execute(
                "INSERT INTO collaboration_groups(id, project_id, coordinator_thread_id, status, payload) VALUES (?1, ?2, ?3, 'active', '{}')",
                params![id.to_string(), project_id.to_string(), thread.to_string()],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO project_coordinators(project_id, thread_id, group_id) VALUES (?1, ?2, ?3)",
                params![project_id.to_string(), thread.to_string(), id.to_string()],
            )
            .unwrap();
        }
        conn.execute(
            "INSERT INTO collaboration_members(group_id, thread_id, active, payload) VALUES (?1, ?2, 1, '{}')",
            params![group.to_string(), worker.to_string()],
        )
        .unwrap();
        let revision = |group: Uuid, key: &str, revision: i64, body: &str| {
            conn.execute(
                "INSERT INTO collaboration_context_revisions(entry_id, group_id, key, revision, payload) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    Uuid::now_v7().to_string(),
                    group.to_string(),
                    key,
                    revision,
                    serde_json::json!({"body": body, "updated_at": format!("2026-10-0{revision}T00:00:00Z")}).to_string()
                ],
            )
            .unwrap();
        };
        revision(group, "project.brief", 1, "Old brief");
        revision(group, "project.brief", 2, "Ship the importer");
        revision(group, "project.setup", 1, "pnpm install");
        revision(group, "project-overview", 1, "Old overview");
        revision(group, "project-overview", 2, "A Rust daemon and a desktop app");
        revision(group, "coordinator-setup", 1, "Started the coordinator");
        revision(group, "research.notes", 1, "Not carried over");
        revision(quiet_group, "project.brief", 1, "   ");

        let turn = EventPayload::TurnStarted {
            message_id: Uuid::now_v7(),
            message: UserMessage::text("hello"),
            interaction_mode: Default::default(),
        };
        insert_event(&conn, coordinator, "collaboration_group_updated", r#"{"kind":"collaboration_group_updated","group":{}}"#);
        insert_event(&conn, coordinator, "turn_started", &serde_json::to_string(&turn).unwrap());
        insert_event(&conn, coordinator, "collaboration_message_updated", r#"{"kind":"collaboration_message_updated","message":{}}"#);
        insert_event(&conn, worker, "collaboration_assignment_updated", r#"{"kind":"collaboration_assignment_updated"}"#);
        insert_event(&conn, coordinator, "project_coordinator_deleted", r#"{"kind":"project_coordinator_deleted"}"#);

        let note_receipt = ("koko_note_create", r#"{"title":"Migration note"}"#, r#"{"id":"note-1"}"#);
        let task_receipt = ("koko_task_create", r#"{"title":"Migration task"}"#, r#"{"key":"DEMO-1"}"#);
        for (kind, request, response) in [note_receipt, task_receipt, ("groups.create", "{}", "{}"), ("kokoXnote_create", "{}", "{}")] {
            conn.execute(
                "INSERT INTO collaboration_operations(operation_id, actor, operation_kind, request, state, response, created_at, updated_at)
                 VALUES (?1, 'human', ?2, ?3, 'completed', ?4, 'a', 'a')",
                params![Uuid::now_v7().to_string(), kind, request, response],
            )
            .unwrap();
        }

        schema::migrate(&conn).unwrap();
        let store = Store::init(conn).unwrap();

        let brief = store.note_for_project_role(project, ProjectNoteRole::Brief).unwrap().expect("the brief becomes a note");
        assert_eq!(brief.body, "Ship the importer");
        assert_eq!(brief.summary.title, "Project brief");
        assert_eq!(brief.summary.scope, NoteScope::Project);
        assert!(brief.summary.pinned && brief.summary.created_by_thread.is_none() && brief.summary.deleted_at.is_none());
        let setup = store.note_for_project_role(project, ProjectNoteRole::Setup).unwrap().expect("the setup entry becomes the setup note");
        assert_eq!(setup.body, "pnpm install");
        assert!(setup.summary.pinned && setup.summary.created_by_thread == Some(coordinator));
        assert!(store.note_for_project_role(other_project, ProjectNoteRole::Brief).unwrap().is_none(), "a blank brief makes no note");
        let notes = store.notes_list().unwrap();
        assert_eq!(notes.len(), 4, "brief, setup, overview and setup log; other entries are dropped");
        let memory = |title: &str| notes.iter().find(|note| note.title == title).unwrap_or_else(|| panic!("{title} is carried over"));
        for (title, body_start) in [("Project overview", "A Rust daemon"), ("Coordinator setup log", "Started")] {
            let note = memory(title);
            assert!(note.project_role.is_none() && !note.pinned && note.created_by_thread == Some(coordinator), "{title}");
            assert!(store.note_get(note.id).unwrap().unwrap().body.starts_with(body_start), "{title} keeps its latest revision");
        }

        for id in [coordinator, worker, quiet_coordinator] {
            let thread = store.thread_get(id).unwrap().unwrap();
            assert_eq!(thread.status, ThreadStatus::Archived, "{}", thread.title);
            assert_eq!(thread.coordinator_project_id, None);
        }
        assert_eq!(store.thread_get(ordinary).unwrap().unwrap().status, ThreadStatus::Idle);
        assert!(store.project_coordinator_thread(project).unwrap().is_none(), "archiving freed the slot");
        assert!(!store.project_get(project).unwrap().unwrap().brief_in_all_threads);

        store
            .with(|c| {
                for table in [
                    "collaboration_groups",
                    "collaboration_members",
                    "collaboration_assignments",
                    "collaboration_messages",
                    "collaboration_context_revisions",
                    "project_coordinators",
                    "project_coordinator_reservations",
                ] {
                    assert!(!table_exists(c, table), "{table} is dropped");
                }
                let columns = c
                    .prepare("SELECT name FROM pragma_table_info('threads')")?
                    .query_map([], |r| r.get::<_, String>(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                assert!(!columns.iter().any(|name| name == "collaboration_group_id"));
                let receipts = c
                    .prepare("SELECT operation_kind, request, response FROM tool_operations ORDER BY operation_kind")?
                    .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)))?
                    .collect::<Result<Vec<_>, _>>()?;
                assert_eq!(
                    receipts,
                    [note_receipt, task_receipt].map(|(kind, request, response)| (
                        kind.to_owned(),
                        request.to_owned(),
                        response.to_owned()
                    )),
                    "only literal koko_ receipts survive, with their original payloads"
                );
                Ok(())
            })
            .unwrap();

        // The archived coordinator's transcript still loads, minus the collaboration rows.
        let events = store.events_for_thread(coordinator).unwrap();
        assert_eq!(events.len(), 1);
        assert!(matches!(events[0].payload, EventPayload::TurnStarted { .. }));
        assert!(store.events_for_thread(worker).unwrap().is_empty());
        store.project_transcript_through(coordinator, i64::MAX).unwrap();
    }

    #[test]
    fn project_roles_are_unique_pinned_and_protected() {
        let (store, thread) = thread_for_roles();
        let project = thread.project_id;
        let brief = store.note_create_project_role(project, ProjectNoteRole::Brief, "Project brief", "Be careful", None).unwrap();
        assert!(brief.summary.pinned);
        assert_eq!(brief.summary.project_role, Some(ProjectNoteRole::Brief));
        let again = store.note_create_project_role(project, ProjectNoteRole::Brief, "Project brief", "Again", None).unwrap_err();
        assert!(again.to_string().contains("already has that note"), "{again}");
        let setup = store.note_create_project_role(project, ProjectNoteRole::Setup, "Setup", "pnpm test", Some(thread.id)).unwrap();
        assert_eq!(setup.summary.created_by_thread, Some(thread.id));
        for refused in
            [store.note_delete(brief.summary.id).map(|_| ()), store.note_move(brief.summary.id, NoteScope::Global, None).map(|_| ())]
        {
            assert!(refused.unwrap_err().to_string().contains("project brief and setup note"));
        }
        assert_eq!(store.note_for_project_role(project, ProjectNoteRole::Setup).unwrap().unwrap().body, "pnpm test");
    }

    fn thread_for_roles() -> (Store, Thread) {
        let store = Store::open_in_memory().unwrap();
        let now = Utc::now();
        let project = Project {
            repo: None,
            repos: Vec::new(),
            id: Uuid::now_v7(),
            name: "demo".into(),
            path: "/tmp/roles".into(),
            is_git: false,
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
        let thread = Thread {
            roots: Vec::new(),
            id: Uuid::now_v7(),
            project_id: project.id,
            title: "Coordinator".into(),
            provider: ProviderInstance::default_for(ProviderKind::ClaudeCode),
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
            coordinator_project_id: Some(project.id),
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
            diff_layout: None,
            interaction_mode: Default::default(),
            branch: None,
            tags: Vec::new(),
            latest_reply_preview: None,
            next_turn_target: None,
            quoted_from: None,
            comparison_group_id: None,
            read_only: false,
            subagent: None,
            delegation: None,
            members: Vec::new(),
            forked_from: None,
        };
        store.thread_upsert(&thread).unwrap();
        (store, thread)
    }
}
