//! Every RPC method: its name, required scope, params and result types.
//!
//! Adding a method means adding a struct pair here and an entry in `METHODS`.

use std::collections::BTreeMap;

use crate::integrations::*;
use crate::space_sync::*;
use schemars::JsonSchema;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use crate::auth::Scope;
use crate::event::ThreadEvent;
use crate::fork::*;
use crate::forward::*;
use crate::login_broker::*;
use crate::mcp_gateway::*;
use crate::model::*;
use crate::move_thread::*;
use crate::network::*;
use crate::outbox::*;
use crate::pal_channels::*;
use crate::pal_group_conversations::*;
use crate::pal_learning::*;
use crate::pal_packages::*;
use crate::pals::*;
use crate::plugin_sync::*;
use crate::provision::*;
use crate::schedule::*;
use crate::screen::*;
use crate::shared_state::*;
use crate::skill_sync::*;
use crate::thread_read::*;
use crate::utilities::*;

/// Static description of a method, used for auth checks and docs.
pub trait Method {
    const NAME: &'static str;
    const SCOPE: Option<Scope>;
    type Params: Serialize + DeserializeOwned + JsonSchema;
    type Result: Serialize + DeserializeOwned + JsonSchema;
}

macro_rules! method {
    ($ty:ident, $name:literal, $scope:expr, $params:ty, $result:ty) => {
        pub struct $ty;
        impl Method for $ty {
            const NAME: &'static str = $name;
            const SCOPE: Option<Scope> = $scope;
            type Params = $params;
            type Result = $result;
        }
    };
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct Empty {}

// ---- daemon ----

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct DaemonInfo {
    pub version: String,
    pub protocol_version: u32,
    /// Stable id of this daemon install, generated on first start.
    pub environment_id: String,
    pub hostname: String,
    pub os: String,
    pub arch: String,
    pub data_dir: String,
    pub scopes: Vec<Scope>,
    pub started_at: chrono::DateTime<chrono::Utc>,
    /// This machine's id on the network; equal to `environment_id`. Empty from a daemon older than the network.
    #[serde(default)]
    pub machine_id: String,
    /// Version of the daemon-to-daemon protocol; 0 from a daemon older than the network.
    #[serde(default)]
    pub network_protocol: u32,
    /// Feature names this daemon supports; see [`crate::features`].
    #[serde(default)]
    pub features: Vec<String>,
}
method!(DaemonInfoMethod, "daemon.info", None, Empty, DaemonInfo);
method!(DaemonShutdown, "daemon.shutdown", Some(Scope::AccessWrite), Empty, Empty);

/// What the daemon is holding open right now. Lets clients and the CLI verify
/// that finished work does not linger.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct DaemonActivity {
    /// Connected WebSocket clients.
    pub connections: u32,
    /// Threads with an agent process alive.
    pub live_sessions: u32,
    /// Live sessions with no turn, approval, or background work in progress.
    pub idle_sessions: u32,
    /// Threads running a turn or waiting for an approval.
    pub running_threads: u32,
    /// Shells and agent CLIs with a live pseudo-terminal.
    pub terminals: u32,
    /// Follow-ups waiting for their thread to become idle.
    pub queued_messages: u32,
    /// Account sign-ins in progress that aren't terminals (a browser page, a code to paste or enter, an
    /// authorize handoff), or signed in and waiting to be saved (0.27.2). A restart would lose them.
    #[serde(default)]
    pub sign_ins: u32,
    /// When the daemon last became fully idle, if it is idle now.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idle_since: Option<chrono::DateTime<chrono::Utc>>,
    /// When the daemon will exit if it stays idle, per `background.daemon_idle_exit_minutes`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idle_exit_at: Option<chrono::DateTime<chrono::Utc>>,
    /// Whether the host is running on battery. Absent when the daemon cannot tell.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_battery: Option<bool>,
    /// The keep-awake hold (`background.keep_awake_while_working`) right now, so
    /// Settings can show whether this machine is being kept awake.
    #[serde(default)]
    pub keep_awake: KeepAwakeStatus,
}

/// Whether the daemon is holding the host awake for running agent work.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum KeepAwakeStatus {
    /// No hold: the setting is off, or no turn is running.
    #[default]
    Released,
    /// The OS power assertion is held because a turn is running.
    Held,
    /// This host has no power assertion Koko can use, so the setting cannot
    /// keep it awake.
    Unsupported,
}
method!(DaemonActivityMethod, "daemon.activity", Some(Scope::OrchestrationRead), Empty, DaemonActivity);

// ---- daemon drain (issue #305) ----

/// One category of in-flight work that can hold a restart or update back.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum DaemonDrainCategory {
    /// Turns running or waiting on an approval.
    Turns,
    /// Follow-ups waiting in a thread queue.
    QueueWrites,
    /// Approvals and questions waiting for a person.
    Interactions,
    /// Schedule runs being started.
    Scheduler,
    /// Live terminals.
    Terminals,
    /// Sign-ins, session imports, and agent updates in progress.
    Background,
    /// Work owed to or running on other machines.
    Remote,
}

/// How much of one category is still in flight. `count` is absent when the
/// daemon could not read that category: unknown is never reported as zero.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct DaemonDrainBlocker {
    pub category: DaemonDrainCategory,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub count: Option<u32>,
    /// What the count is made of, for the person reading the report.
    pub detail: String,
    /// The machines this work involves, by name where known. Empty for
    /// work that stays on this machine.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub devices: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct DaemonDrainParams {
    /// How long to wait for in-flight work to settle before deferring.
    /// Absent takes the daemon default; 0 only reports. The daemon clamps it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
    /// Why the drain is happening ("update", "restart"), named in refusals.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// The outcome of a drain. Exactly one of `settled`, `deferred`, and
/// `cancelled` holds: settled means admission stays closed so the caller may
/// restart or update; deferred and cancelled mean admission has resumed and
/// nothing was lost or duplicated.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct DaemonDrainReport {
    /// The drain epoch. Sends admitted before it cannot create work after it.
    pub epoch: u64,
    pub settled: bool,
    pub deferred: bool,
    pub cancelled: bool,
    /// Every category, with its count at the end of the wait.
    pub blockers: Vec<DaemonDrainBlocker>,
}
method!(DaemonDrain, "daemon.drain", Some(Scope::AccessWrite), DaemonDrainParams, DaemonDrainReport);
method!(DaemonDrainCancel, "daemon.drain_cancel", Some(Scope::AccessWrite), Empty, DaemonDrainReport);

// ---- storage (issue #298) ----

fn is_zero_u64(value: &u64) -> bool {
    *value == 0
}

/// What this machine's Koko data takes on disk, for Settings → Storage.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct StorageStats {
    /// The database (`state.sqlite` and its write-ahead log).
    pub database_bytes: u64,
    /// Images and files in `assets/`: media moved out of the database and uploads.
    pub files_bytes: u64,
    /// Unused space inside the database that "Reclaim space" returns to the disk.
    pub reclaimable_bytes: u64,
    /// Uploaded attachments nothing references any more, past their pending
    /// grace: bytes "Reclaim space" (and the hourly sweep) frees.
    #[serde(default)]
    pub reclaimable_files_bytes: u64,
    /// About how large the database is after compacting.
    pub compacted_bytes: u64,
    /// Free space compacting needs: about twice the compacted size.
    pub needed_disk_bytes: u64,
    /// Free space on the database's disk. Absent when the daemon cannot tell.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub free_disk_bytes: Option<u64>,
    /// Terminal scrollback retained in daemon memory (bounded per terminal
    /// and across terminals; not on disk).
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub terminal_scrollback_bytes: u64,
    /// Moving images of existing threads out of the database, in the background.
    pub media_rewrite: StorageMediaRewrite,
    pub reclaim: StorageReclaimStatus,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct StorageMediaRewrite {
    /// Rows that may hold images, checked so far.
    pub processed: u64,
    /// Rows that may hold images. 0 while they are still being counted.
    pub total: u64,
    pub done: bool,
}

/// Where compacting the database stands. Also the params of `storage.reclaim.progress`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum StorageReclaimStatus {
    #[default]
    Idle,
    Running {
        /// Bytes of the compacted copy written so far, when the daemon can measure them.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        written_bytes: Option<u64>,
        /// About how large the copy will be.
        total_bytes: u64,
        /// The copy is written; Koko is checking it and swapping it in.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        finishing: bool,
    },
    Done {
        freed_bytes: u64,
    },
    Failed {
        /// What happened, in plain words. The data is unchanged.
        message: String,
    },
}

method!(StorageStatsGet, "storage.stats", Some(Scope::OrchestrationRead), Empty, StorageStats);

/// Pin uploads a composer draft borrowed from a sent prompt (#1877): the
/// daemon keeps each file while the pin lease lasts, even if the original
/// thread is deleted, so removing the attachment from the draft or clearing
/// the draft can never lose the original file. Clients renew on restore and
/// on draft load; an abandoned draft's pin expires on its own.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct AssetsPinParams {
    pub asset_ids: Vec<crate::AssetId>,
}
method!(AssetsPin, "assets.pin", Some(Scope::OrchestrationOperate), AssetsPinParams, Empty);
// Start compacting the database in the background. Progress arrives as
// `storage.reclaim.progress`; `storage.stats` reports it too.
method!(StorageReclaim, "storage.reclaim", Some(Scope::OrchestrationOperate), Empty, StorageReclaimStatus);
pub const STORAGE_RECLAIM_PROGRESS_NOTIFICATION: &str = "storage.reclaim.progress";

// ---- worktrees in Storage (#1071) ----

/// `storage.worktrees`: every Koko-managed thread worktree on this machine, or one project's.
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct StorageWorktreesParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
}

/// Whether bulk free-up may remove a worktree, and if not, why.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum WorktreeHealth {
    /// Free up removes it: unused, clean, its branch landed, and only build output is ignored.
    Safe,
    /// A running turn, queued message, session, terminal, process or another conversation uses it.
    InUse,
    /// Uncommitted changes.
    Dirty,
    /// Its branch has commits that haven't landed in the main branch.
    Unmerged,
    /// Ignored files other than build output (a local `.env`, say) would go with it.
    IgnoredFiles,
    /// Made in the last day by a conversation that isn't archived.
    New,
    /// The folder is already gone; nothing to free.
    Missing,
    /// Koko can't check it (another repository, outside the managed folder, changed outside Koko).
    Blocked,
}

/// A conversation that used a worktree.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct WorktreeThreadRef {
    pub thread_id: ThreadId,
    pub title: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub archived: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct StorageWorktree {
    pub path: String,
    pub project_id: ProjectId,
    pub project_name: String,
    pub branch: String,
    pub health: WorktreeHealth,
    /// What keeps it from being safe, in plain words. Empty when safe.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reasons: Vec<String>,
    pub threads: Vec<WorktreeThreadRef>,
    /// Estimated space on disk from the last measurement (`cleanup.worktree.usage`), when there is one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub estimated_bytes: Option<u64>,
    /// Of that, the build output free-up removes first.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub build_output_bytes: Option<u64>,
    pub created_at: chrono::DateTime<chrono::Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct StorageWorktreesResult {
    /// By project name, then path.
    pub worktrees: Vec<StorageWorktree>,
}
method!(StorageWorktrees, "storage.worktrees", Some(Scope::OrchestrationRead), StorageWorktreesParams, StorageWorktreesResult);

/// `storage.worktrees.free`: remove the listed worktrees that are still safe. Each is checked again just before
/// removal, its build output goes first, removal never forces, and the branch and conversation stay.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct StorageWorktreesFreeParams {
    /// Paths from `storage.worktrees`. Any other path is refused.
    pub paths: Vec<String>,
    /// The view free-up was started from: a path outside this project is refused.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct WorktreeFreed {
    pub path: String,
    /// The estimate it had before removal, when measured.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub estimated_bytes: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct WorktreeKept {
    pub path: String,
    pub health: WorktreeHealth,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct StorageWorktreesFreeResult {
    pub removed: Vec<WorktreeFreed>,
    /// Worktrees that turned unsafe since the list, or failed to remove.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub kept: Vec<WorktreeKept>,
}
method!(
    StorageWorktreesFree,
    "storage.worktrees.free",
    Some(Scope::OrchestrationOperate),
    StorageWorktreesFreeParams,
    StorageWorktreesFreeResult
);

// ---- unrecognized provider event diagnostics ----

/// One provider event type Koko does not map, captured as bounded, redacted
/// diagnostics on this machine only. Samples are structural previews with
/// credentials removed before storage; they leave the machine only when the
/// person adds them to a problem report in the review sheet.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct UnrecognizedEventEntry {
    /// The harness kind, as `ProviderKind::as_str` spells it.
    pub harness: String,
    /// The native frame, notification or event type name.
    pub native_type: String,
    /// How many events of this type arrived since capture began.
    pub count: u64,
    /// Unix seconds of the first capture.
    pub first_seen: i64,
    /// Unix seconds of the most recent capture.
    pub last_seen: i64,
    /// At most a few redacted, size-capped structural previews.
    #[serde(default)]
    pub samples: Vec<serde_json::Value>,
}

/// Health of one live provider session's event pump (#149): operational
/// evidence about Koko's event path on this machine, explicitly not a
/// provider-availability signal. A degraded pump means output could not be
/// saved, not that the provider is down. Counters are forensic and survive
/// recovery; strings are bounded and content-free.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ProviderPumpState {
    Starting,
    Healthy,
    Degraded,
    Recovering,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ProviderPumpHealth {
    pub thread_id: ThreadId,
    /// The thread's title at read time, when it can still be read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_title: Option<String>,
    pub state: ProviderPumpState,
    pub consecutive_failures: u32,
    /// Events handled successfully since this session's pump started.
    pub accepted: u64,
    /// Events that failed after write retries and were set aside.
    pub quarantined: u64,
    /// Quarantined events not yet cleared by a clean pass. Absent from
    /// older daemons, which never reported it.
    #[serde(default)]
    pub unrecovered_quarantined: u64,
    /// Bounded-ingress admission counters for sessions whose driver admits
    /// events synchronously into a count and byte budgeted queue (#149).
    /// Zero for drivers without such a queue and absent from older daemons.
    /// `ingress_accepted` counts admission, `accepted` counts events the
    /// pump handled; dropped, evicted and terminal-overflow events never
    /// reached the pump, so they are not in `quarantined`.
    #[serde(default)]
    pub ingress_queued: u64,
    #[serde(default)]
    pub ingress_queued_bytes: u64,
    #[serde(default)]
    pub ingress_accepted: u64,
    #[serde(default)]
    pub ingress_coalesced: u64,
    #[serde(default)]
    pub ingress_dropped: u64,
    #[serde(default)]
    pub ingress_evicted: u64,
    #[serde(default)]
    pub ingress_terminal_overflow: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_event_at: Option<chrono::DateTime<chrono::Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error_at: Option<chrono::DateTime<chrono::Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_quarantined_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_quarantined_at: Option<chrono::DateTime<chrono::Utc>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct UnrecognizedEvents {
    #[serde(default)]
    pub entries: Vec<UnrecognizedEventEntry>,
    /// Live provider event pumps, worst first. Absent from older daemons.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pumps: Vec<ProviderPumpHealth>,
}

method!(DiagnosticsUnrecognized, "diagnostics.unrecognized", Some(Scope::OrchestrationRead), Empty, UnrecognizedEvents);
method!(DiagnosticsClear, "diagnostics.clear", Some(Scope::OrchestrationOperate), Empty, Empty);

// ---- saved provider sessions ----

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct SavedSession {
    pub provider: ProviderKind,
    /// Native harness session identifier, not a Koko thread id.
    pub id: String,
    pub title: String,
    pub cwd: String,
    pub updated_at: chrono::DateTime<chrono::Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct SessionsListParams {
    pub provider: ProviderKind,
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub project_id: Option<ProjectId>,
    #[serde(default)]
    pub cursor: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct SessionsListResult {
    pub sessions: Vec<SavedSession>,
    pub next_cursor: Option<String>,
}
method!(SessionsList, "sessions.list", Some(Scope::OrchestrationRead), SessionsListParams, SessionsListResult);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct SessionsResumeParams {
    pub provider: ProviderKind,
    pub session_id: String,
    /// Use the same project/profile context as sessions.list.
    #[serde(default)]
    pub project_id: Option<ProjectId>,
}
method!(SessionsResume, "sessions.resume", Some(Scope::OrchestrationOperate), SessionsResumeParams, Thread);

// ---- first run: find and import past chats ----

/// Pushed to every client that can read orchestration state as a scan finds more
/// (`SessionsScanChanged`). Each notification carries the whole scan, so a client
/// that misses one catches up with the next, or reads `sessions.scan_get`.
pub const SESSIONS_SCAN_CHANGED_NOTIFICATION: &str = "sessions.scan.changed";
/// Pushed while an import job works: one per project step, batched (`SessionsImportProgress`).
pub const SESSIONS_IMPORT_PROGRESS_NOTIFICATION: &str = "sessions.import.progress";
/// Pushed once when an import job ends, with the whole summary (`SessionsImportFinished`).
pub const SESSIONS_IMPORT_FINISHED_NOTIFICATION: &str = "sessions.import.finished";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SessionsJobState {
    Running,
    Done,
    Canceled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ScanProviderState {
    Pending,
    Scanning,
    Done,
    /// Not installed, or no saved history to read.
    Unavailable,
    /// Reading failed or timed out; `error` says what to do next. The scan goes on without it.
    Failed,
}

/// One harness account's part of a scan.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ScanProviderStatus {
    pub provider: ProviderKind,
    /// `default` or the name of a Koko account.
    pub instance: String,
    pub state: ScanProviderState,
    /// Sessions found so far (all folders).
    pub sessions: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ScannedProviderCount {
    pub provider: ProviderKind,
    pub sessions: u32,
    /// Of those, already imported into Koko.
    pub imported: u32,
}

/// Saved sessions grouped by repository: sessions in subfolders and linked git
/// worktrees join the repository root.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ScannedProject {
    /// Git root of the sessions' folders, else the folder itself. Canonical when it exists.
    pub root: String,
    /// Last path component of `root`.
    pub name: String,
    pub is_git: bool,
    /// `origin` URL from the repository config, when there is one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_remote: Option<String>,
    /// The Koko project at `root`, if one exists.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
    pub providers: Vec<ScannedProviderCount>,
    pub session_count: u32,
    pub imported_count: u32,
    /// Sessions active in the last 30 days.
    pub recent_count: u32,
    pub last_activity: chrono::DateTime<chrono::Utc>,
    /// Neither `root` nor any parent of it exists on this machine.
    pub folder_missing: bool,
    /// A git repository with at least three sessions active in the last 30 days.
    pub suggested: bool,
}

/// A scan of every installed harness for saved sessions, newest repository first.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SessionsScan {
    pub scan_id: String,
    pub state: SessionsJobState,
    pub started_at: chrono::DateTime<chrono::Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<chrono::DateTime<chrono::Utc>>,
    pub providers: Vec<ScanProviderStatus>,
    pub projects: Vec<ScannedProject>,
    /// Sessions found in all folders.
    pub sessions_found: u32,
    /// Sessions that record no working folder; they cannot be imported.
    pub sessions_without_folder: u32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct SessionsScanProjectsParams {
    /// Only these harnesses; omitted scans every installed one.
    #[serde(default)]
    pub providers: Option<Vec<ProviderKind>>,
}
// Starts a scan and returns at once (`state: running`); results arrive as `sessions.scan.changed`.
method!(SessionsScanProjects, "sessions.scan_projects", Some(Scope::OrchestrationRead), SessionsScanProjectsParams, SessionsScan);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct SessionsScanRef {
    pub scan_id: String,
}
method!(SessionsScanGet, "sessions.scan_get", Some(Scope::OrchestrationRead), SessionsScanRef, SessionsScan);
// Stops the scan; the result is the scan as it stood.
method!(SessionsScanCancel, "sessions.scan_cancel", Some(Scope::OrchestrationRead), SessionsScanRef, SessionsScan);

/// Params of the `sessions.scan.changed` notification.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SessionsScanChanged {
    pub scan: SessionsScan,
}

fn default_import_limit() -> Option<u32> {
    Some(50)
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct SessionsImportRoot {
    /// A `ScannedProject.root`.
    pub root: String,
    /// Import into this project instead of creating or finding one for `root`.
    #[serde(default)]
    pub project_id: Option<ProjectId>,
    /// Only these harnesses; omitted imports all.
    #[serde(default)]
    pub providers: Option<Vec<ProviderKind>>,
    /// The most recent N sessions under the root (all harnesses together).
    /// Omitted means 50; `null` means all.
    #[serde(default = "default_import_limit")]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct SessionsImportAllParams {
    pub roots: Vec<SessionsImportRoot>,
    /// Reuse the session list of this scan instead of listing again.
    #[serde(default)]
    pub scan_id: Option<String>,
}
// Starts an import job and returns at once; it keeps running without the client.
// Imports create no turns and send no prompts.
method!(SessionsImportAll, "sessions.import_all", Some(Scope::OrchestrationOperate), SessionsImportAllParams, SessionsImportJob);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct SessionsImportRef {
    pub job_id: String,
}
method!(SessionsImportGet, "sessions.import_get", Some(Scope::OrchestrationRead), SessionsImportRef, SessionsImportJob);
// Stops after the session being read; the result is the job as it stood.
method!(SessionsImportCancel, "sessions.import_cancel", Some(Scope::OrchestrationOperate), SessionsImportRef, SessionsImportJob);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ImportProjectState {
    Queued,
    Running,
    Done,
    /// The project could not be created or found; no session of it was imported.
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SessionSkipReason {
    /// Still being written by its harness.
    InUse,
    /// Over the 64 MB history limit.
    TooLarge,
    /// The session's folder no longer exists.
    FolderMissing,
    ReadFailed,
    /// The harness could not be started to read the session.
    HarnessUnavailable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SessionSkip {
    pub provider: ProviderKind,
    /// Native harness session id.
    pub session_id: String,
    pub title: String,
    pub reason: SessionSkipReason,
    /// One sentence saying what happened and what to do.
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SessionsImportProject {
    pub root: String,
    pub state: ImportProjectState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
    /// Sessions selected under the root (after the provider filter and limit).
    pub total: u32,
    /// Imported, already imported or skipped.
    pub done: u32,
    pub imported: u32,
    pub already_imported: u32,
    pub skipped_count: u32,
    /// The newest 200 skips; `skipped_count` is exact.
    pub skipped: Vec<SessionSkip>,
    pub imported_thread_ids: Vec<ThreadId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SessionsImportJob {
    pub job_id: String,
    pub state: SessionsJobState,
    pub started_at: chrono::DateTime<chrono::Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<chrono::DateTime<chrono::Utc>>,
    pub projects: Vec<SessionsImportProject>,
    pub imported: u32,
    pub already_imported: u32,
    pub skipped_count: u32,
}

/// Params of the `sessions.import.progress` notification: counts so far for one
/// project plus what is new since the previous notification of that project.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SessionsImportProgress {
    pub job_id: String,
    pub root: String,
    pub state: ImportProjectState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
    pub total: u32,
    pub done: u32,
    pub imported: u32,
    pub already_imported: u32,
    pub skipped_count: u32,
    pub new_thread_ids: Vec<ThreadId>,
    pub new_skipped: Vec<SessionSkip>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Params of the `sessions.import.finished` notification.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SessionsImportFinished {
    pub job: SessionsImportJob,
}

// ---- providers ----

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct ProvidersListParams {
    /// Resolve project-scoped harness settings for this project.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
    /// Bypass the daemon's short-lived provider catalog cache.
    #[serde(default)]
    pub force_refresh: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ProvidersListResult {
    pub providers: Vec<ProviderStatus>,
    /// Configured server names only; credentials never leave the daemon.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub coordinator_mcp_servers: std::collections::BTreeMap<ProviderKind, Vec<String>>,
    /// When this catalog was last checked (#478). A seeded last-known catalog
    /// carries its original time, so staleness is visible, not silent.
    /// Absent on older daemons.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checked_at: Option<chrono::DateTime<chrono::Utc>>,
    /// This answer is the seeded last-known catalog and a background refresh
    /// is still running (#478): read again shortly for the fresh catalog
    /// instead of treating the seed as final. Absent when false.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub refreshing: bool,
}
method!(ProvidersList, "providers.list", Some(Scope::OrchestrationRead), ProvidersListParams, ProvidersListResult);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PickerRefusalsParams {
    /// The agent configuration whose refusal memory is read.
    pub provider: ProviderInstance,
    /// Resolve project-scoped harness settings for this project.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
    /// The thread's provider session, when the memory is transport-scoped.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

/// One effort an agent definitively refused. An absent `effort` means the
/// model takes no effort at all; an absent `model` means every model.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RefusedEffort {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

/// Picker values an agent definitively refused for one configuration.
/// Pickers re-read this when they open and stop offering the values;
/// uncertain failures are never recorded here.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PickerRefusals {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub models: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub efforts: Vec<RefusedEffort>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub modes: Vec<PermissionMode>,
}
method!(PickerRefusalsGet, "picker.refusals", Some(Scope::OrchestrationRead), PickerRefusalsParams, PickerRefusals);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct AccountsCreateParams {
    pub kind: ProviderKind,
    pub name: String,
    /// Existing native account directory; omitted creates an isolated directory.
    #[serde(default)]
    pub directory: Option<String>,
}
method!(AccountsCreate, "providers.accounts.create", Some(Scope::AccountsWrite), AccountsCreateParams, ProviderInstance);
method!(AccountsSignIn, "providers.accounts.sign_in", Some(Scope::AccountsWrite), ProviderInstance, TerminalInfo);
method!(AccountsUsage, "providers.accounts.usage", Some(Scope::OrchestrationRead), ProviderInstance, ProviderUsage);

// ---- account identity, sign-in and management ----

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AccountStatus {
    SignedIn,
    NeedsSignIn,
    SignedOut,
    Unknown,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct AccountIdentity {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    /// "Max", "Pro", "Plus", "Pro+", "API key".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan: Option<String>,
    /// The organization the harness reports (Claude `orgName`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub organization: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct AccountSummary {
    /// Instance `default` is the CLI account.
    pub provider: ProviderInstance,
    /// "CLI account" for the default instance.
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity: Option<AccountIdentity>,
    pub status: AccountStatus,
    pub is_default: bool,
    /// Registered project paths that override to this account.
    #[serde(default)]
    pub projects: Vec<String>,
    /// None for the CLI account.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub directory: Option<String>,
    /// Koko created the directory under `<data>/accounts` (removal deletes it).
    #[serde(default)]
    pub managed: bool,
    #[serde(default)]
    pub can_sign_out: bool,
    /// Set when this account signs in through the login broker (design §9.4). A lender that cannot
    /// be reached shows as `state: broker_offline` with the lender's `machine_name`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub broker: Option<AccountBroker>,
    /// The account across machines, `<kind>:<email>` lowercase (`Settings.accounts_shared`). `None`
    /// while the email is unknown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    /// The harness's own login on this machine (instance `default`: `~/.claude`, `~/.codex`, …), which
    /// the user's terminal uses too.
    #[serde(default)]
    pub terminal: bool,
    /// When this status was last checked (#478). A seeded last-known status
    /// carries its original time, so staleness is visible, not silent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checked_at: Option<chrono::DateTime<chrono::Utc>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct AccountsListParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<ProviderKind>,
    /// Bypass the identity cache.
    #[serde(default)]
    pub refresh: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct AccountsListResult {
    pub accounts: Vec<AccountSummary>,
    /// The harnesses whose shared default this machine doesn't run on (0.27.2): it has no login for that
    /// account (or its login now has another email), so its threads use another account until it does.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unfollowed_defaults: Vec<UnfollowedDefault>,
}

/// A shared default this machine can't follow (`AccountsListResult::unfollowed_defaults`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct UnfollowedDefault {
    pub kind: ProviderKind,
    /// The shared default's account key (`<kind>:<email>`).
    pub key: String,
    /// The account this machine runs new threads on instead (`default` is the terminal login).
    pub running_on: String,
    /// This machine has a login for that account, but runs another one by choice (an account it chose
    /// whose email isn't known yet). `false`: it has no login for that account.
    pub has_account: bool,
}
method!(AccountsList, "providers.accounts.list", Some(Scope::OrchestrationRead), AccountsListParams, AccountsListResult);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AccountLoginMode {
    Browser,
    Paste,
    DeviceCode,
    Terminal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AccountLoginPhase {
    Starting,
    Waiting,
    Verifying,
    SignedIn,
    Failed,
    Canceled,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct AccountLoginStartParams {
    pub kind: ProviderKind,
    /// Sign in again to this account. Omitted: a new account in a staging directory.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance: Option<String>,
    pub mode: AccountLoginMode,
    /// New account only: an existing native folder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub directory: Option<String>,
    /// omp only: upstream provider id passed to `omp login <provider>`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream: Option<String>,
    /// Antigravity only: a new named account with a profile of its own, in any mode. Without it, a new
    /// Antigravity sign-in in Terminal mode is this computer's own login, as older clients mean it.
    /// Daemons that list `antigravity.accounts.v1` in `daemon.info` take it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub named: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct AccountLogin {
    pub id: String,
    pub kind: ProviderKind,
    /// Set for re-sign-in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance: Option<String>,
    pub mode: AccountLoginMode,
    pub phase: AccountLoginPhase,
    /// https only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// Device code, e.g. `ABCD-12345`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal: Option<TerminalInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity: Option<AccountIdentity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suggested_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suggested_color: Option<String>,
    /// Instance id of an account with the same email; `default` is the CLI account.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duplicate_of: Option<String>,
    /// For a re-sign-in: the email the account had before.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_email: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// `error` as an actionable problem: its headline and sentence, and the harness's own words as
    /// `detail` for Show details. `error` stays the plain fallback for older clients.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<crate::rpc::Problem>,
    pub expires_at: chrono::DateTime<chrono::Utc>,
    /// Set while the harness (Claude Code or Codex, browser mode) waits for its loopback redirect, so the
    /// machine with the browser can catch it for this one (`providers.accounts.login.handoff`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handoff: Option<LoginHandoff>,
}

/// The loopback address a harness's sign-in redirects to on its own machine.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct LoginHandoff {
    pub port: u16,
    /// The redirect's path (`/callback`, `/auth/callback`).
    pub path: String,
}

/// `providers.accounts.login.handoff`, sent to the daemon on the computer with the browser: catch the
/// sign-in redirect of `login_id`, which runs on `machine_id`, and hand it to that machine.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct AccountLoginHandoffParams {
    pub machine_id: crate::MachineId,
    pub login_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct AccountLoginHandoffResult {
    /// The https sign-in page to open in this computer's browser.
    pub url: String,
    /// The redirect is caught until then.
    pub expires_at: chrono::DateTime<chrono::Utc>,
}

/// `providers.accounts.login.handoff.cancel`: stop catching a sign-in's redirect on this computer and let
/// its port go. Nothing happens when no handoff of that sign-in is listening.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct AccountLoginHandoffCancelParams {
    pub login_id: String,
}

/// `peer.accounts.login.peek`: what the machine with the browser needs to catch a sign-in's redirect.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PeerLoginPeekParams {
    pub login_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PeerLoginPeek {
    pub url: String,
    pub handoff: LoginHandoff,
    /// The OAuth `state` of the page, checked before a redirect is forwarded. Empty for a CLI sign-in
    /// whose page carries none (`peer.requests.login.peek`): then only the path is checked, and the
    /// first redirect ends the handoff.
    #[serde(default)]
    pub state: String,
    pub expires_at: chrono::DateTime<chrono::Utc>,
}

/// `peer.accounts.login.callback`: the redirect the browser made, path and query only.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PeerLoginCallbackParams {
    pub login_id: String,
    pub path_and_query: String,
}

/// What the harness answered the replayed redirect with.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PeerLoginCallbackResult {
    pub status: u16,
    /// An https page the harness sends the browser on to (its "signed in" page).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub location: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct AccountLoginIdParams {
    pub id: String,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct AccountLoginInputParams {
    pub id: String,
    pub code: String,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct AccountLoginFinishParams {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(default)]
    pub make_default: bool,
}
// Sign-in stores credentials on the daemon machine, so paired devices can't start it.
method!(AccountsLoginStart, "providers.accounts.login.start", Some(Scope::AccountsWrite), AccountLoginStartParams, AccountLogin);
method!(AccountsLoginGet, "providers.accounts.login.get", Some(Scope::OrchestrationRead), AccountLoginIdParams, AccountLogin);
method!(AccountsLoginInput, "providers.accounts.login.input", Some(Scope::AccountsWrite), AccountLoginInputParams, AccountLogin);
method!(AccountsLoginCancel, "providers.accounts.login.cancel", Some(Scope::AccountsWrite), AccountLoginIdParams, AccountLogin);
method!(AccountsLoginFinish, "providers.accounts.login.finish", Some(Scope::AccountsWrite), AccountLoginFinishParams, ProviderInstance);
method!(
    AccountsLoginHandoff,
    "providers.accounts.login.handoff",
    Some(Scope::AccessWrite),
    AccountLoginHandoffParams,
    AccountLoginHandoffResult
);
method!(
    AccountsLoginHandoffCancel,
    "providers.accounts.login.handoff.cancel",
    Some(Scope::AccessWrite),
    AccountLoginHandoffCancelParams,
    Empty
);
method!(PeerAccountsLoginPeek, "peer.accounts.login.peek", Some(Scope::MachineLogins), PeerLoginPeekParams, PeerLoginPeek);
method!(
    PeerAccountsLoginCallback,
    "peer.accounts.login.callback",
    Some(Scope::MachineLogins),
    PeerLoginCallbackParams,
    PeerLoginCallbackResult
);
/// `requests.login.handoff`, sent to the daemon on the computer with the browser: catch the loopback
/// redirect of the sign-in card `approval_id` (`koko_request_login`), which runs on `machine_id`, and
/// hand it to that machine. Like `providers.accounts.login.handoff`; the port is let go when the
/// redirect arrives, when the card stops waiting for the browser there, and after 10 minutes.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct RequestsLoginHandoffParams {
    pub machine_id: crate::MachineId,
    pub approval_id: ApprovalId,
}
/// `peer.requests.login.peek`: the page, redirect and `state` of a sign-in card waiting for the browser.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PeerRequestsLoginPeekParams {
    pub approval_id: ApprovalId,
}
/// `peer.requests.login.callback`: the redirect the browser made, path and query only.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PeerRequestsLoginCallbackParams {
    pub approval_id: ApprovalId,
    pub path_and_query: String,
}
method!(RequestsLoginHandoff, "requests.login.handoff", Some(Scope::AccessWrite), RequestsLoginHandoffParams, AccountLoginHandoffResult);
method!(PeerRequestsLoginPeek, "peer.requests.login.peek", Some(Scope::MachineLogins), PeerRequestsLoginPeekParams, PeerLoginPeek);
method!(
    PeerRequestsLoginCallback,
    "peer.requests.login.callback",
    Some(Scope::MachineLogins),
    PeerRequestsLoginCallbackParams,
    PeerLoginCallbackResult
);
/// `threads.browser.resolve`, sent to the thread's own daemon: Open or Dismiss on a page row
/// (`BrowserOpenRequested`). The client opens the page itself before it reports `opened`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsBrowserResolveParams {
    pub thread_id: ThreadId,
    pub request_id: uuid::Uuid,
    pub outcome: crate::BrowserOpenOutcome,
    /// The computer the page was opened on, as the client names it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opened_on: Option<String>,
}
/// `threads.browser.callback`: the address an opened page ended on, pasted by the user when the
/// browser could not come back to the agent's machine by itself (busy port, older daemon). Replayed to
/// the program waiting on the page's loopback port there.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsBrowserCallbackParams {
    pub thread_id: ThreadId,
    pub request_id: uuid::Uuid,
    pub address: String,
}
/// `browser.handoff`, sent to the daemon on the computer with the browser: catch the loopback redirect of
/// the page row `request_id` of `thread_id`, which runs on `machine_id`, and hand it to that machine. Like
/// `requests.login.handoff`: the port is let go after one redirect, when the row is dismissed, and after
/// 10 minutes. `providers.accounts.login.handoff.cancel` with `login_id` `<thread_id>/<request_id>` stops it.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct BrowserHandoffParams {
    pub machine_id: crate::MachineId,
    pub thread_id: ThreadId,
    pub request_id: uuid::Uuid,
}
/// `peer.browser.peek`: the page, loopback redirect and `state` of an opened page row.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PeerBrowserPeekParams {
    pub thread_id: ThreadId,
    pub request_id: uuid::Uuid,
}
/// `peer.browser.callback`: the redirect the browser made, path and query only.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PeerBrowserCallbackParams {
    pub thread_id: ThreadId,
    pub request_id: uuid::Uuid,
    pub path_and_query: String,
}
method!(ThreadsBrowserResolve, "threads.browser.resolve", Some(Scope::OrchestrationOperate), ThreadsBrowserResolveParams, Empty);
method!(
    ThreadsBrowserCallback,
    "threads.browser.callback",
    Some(Scope::OrchestrationOperate),
    ThreadsBrowserCallbackParams,
    PeerLoginCallbackResult
);
method!(BrowserHandoff, "browser.handoff", Some(Scope::AccessWrite), BrowserHandoffParams, AccountLoginHandoffResult);
method!(PeerBrowserPeek, "peer.browser.peek", Some(Scope::MachineLogins), PeerBrowserPeekParams, PeerLoginPeek);
method!(PeerBrowserCallback, "peer.browser.callback", Some(Scope::MachineLogins), PeerBrowserCallbackParams, PeerLoginCallbackResult);
/// Sent to every client that may read orchestration state whenever a sign-in changes phase. Params are an `AccountLogin`.
pub const ACCOUNTS_LOGIN_CHANGED_NOTIFICATION: &str = "providers.accounts.login.changed";

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct AccountsUpdateParams {
    pub kind: ProviderKind,
    pub instance: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
}
method!(AccountsUpdate, "providers.accounts.update", Some(Scope::OrchestrationOperate), AccountsUpdateParams, AccountSummary);
/// `providers.accounts.sign_out`. The terminal login (instance `default`) is signed out only with
/// `confirm_terminal`, after the user confirmed it on that machine.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct AccountsSignOutParams {
    pub kind: ProviderKind,
    pub instance: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub confirm_terminal: bool,
}
impl From<ProviderInstance> for AccountsSignOutParams {
    fn from(instance: ProviderInstance) -> Self {
        Self { kind: instance.kind, instance: instance.instance, confirm_terminal: false }
    }
}
method!(AccountsSignOut, "providers.accounts.sign_out", Some(Scope::AccountsWrite), AccountsSignOutParams, AccountSummary);

// ---- accounts across machines: offers ----

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AccountOfferKind {
    /// A reliably online machine has accounts others lack, for harnesses that can be lent: let the other
    /// machines use its sign-ins.
    AlwaysOn,
    /// A machine lacks accounts the others have: "Use your accounts on <machine>?"
    NewMachine,
    /// A terminal login is signed out: sign it in.
    TerminalLogin,
    /// The first run with shared accounts changed a machine's default ("fedora's default was Personal,
    /// now Work everywhere").
    MigrationClash,
}

/// A default that changed when a machine's accounts were merged into the shared ones.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct AccountClash {
    pub kind: ProviderKind,
    pub machine_id: crate::MachineId,
    /// The key that machine used before.
    pub was: String,
    /// The key every machine uses now.
    pub now: String,
}

/// One card the app may show. Dismissing it writes `accounts_shared.offers[id] = { state, fingerprint }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct AccountOffer {
    /// Stable for the situation: `always_on:<machine>`, `new_machine:<machine>`,
    /// `terminal_login:<machine>:<kind>`, `clash:<kind>:<machine>`.
    pub id: String,
    pub kind: AccountOfferKind,
    /// Changes when the situation changes (another account, another machine); a "later" dismissal with
    /// an older fingerprint no longer hides the offer.
    pub fingerprint: String,
    /// The machine the offer is about.
    pub machine_id: crate::MachineId,
    pub machine_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<ProviderKind>,
    /// Account keys involved: the accounts to lend (always on) or the ones missing (new machine).
    #[serde(default)]
    pub keys: Vec<String>,
    /// Always on: the machines that would borrow. New machine: the machines that have the missing accounts.
    #[serde(default)]
    pub machines: Vec<crate::MachineId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clash: Option<AccountClash>,
    /// Set when the user dismissed this offer in its current situation. Dismissed offers are still listed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dismissed: Option<crate::OfferDismissalState>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct AccountsOffersResult {
    pub offers: Vec<AccountOffer>,
    /// The machine that shares its sign-ins and whether a new machine's setup may borrow from it
    /// (0.27.2+). When `usable_for_new` is false, plan a sign-in on the new machine instead of a borrow
    /// and show `reason`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lender: Option<LenderStatus>,
    /// The effective lender per lendable harness (an agent's own lender, else the default). Absent from daemons
    /// before 0.27.3 (`login.broker.per_kind.v1`): use `lender` for every agent then.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub lenders_by_kind: std::collections::BTreeMap<ProviderKind, LenderStatus>,
}
method!(AccountsOffers, "accounts.offers", Some(Scope::OrchestrationRead), Empty, AccountsOffersResult);
method!(AccountsRemove, "providers.accounts.remove", Some(Scope::AccountsWrite), ProviderInstance, Empty);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct AccountsCatalogParams {
    pub provider: ProviderInstance,
    #[serde(default)]
    pub project_id: Option<ProjectId>,
    #[serde(default)]
    pub force_refresh: bool,
}
method!(AccountsCatalog, "providers.accounts.catalog", Some(Scope::OrchestrationRead), AccountsCatalogParams, ProviderStatus);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadTargetParams {
    pub thread_id: ThreadId,
    pub target: SessionTarget,
    /// Clear the explicit override and follow project/global selection.
    #[serde(default)]
    pub inherit_account: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadTargetState {
    pub target: SessionTarget,
    /// A manually chosen next-turn target is stored and differs from what the
    /// thread runs now (#496): the composer shows current and next distinctly,
    /// and the send that uses it consumes the record. Absent on older daemons
    /// and when the target is simply what the thread already runs (including
    /// an account that only follows project or global defaults).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub pending_next_turn: bool,
    /// Identity of this armed harness switch (#218), present only while the
    /// stored target is another harness than the thread runs. A client that
    /// closes the thread without sending lapses exactly this arm
    /// (`threads.target.lapse_armed`); a newer pick mints a new identity, so
    /// a late close signal can never cancel a pick made after it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub armed_switch_id: Option<String>,
    /// Only the native session owned by this resolved account/configuration.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_session_id: Option<String>,
    pub account_override: bool,
    pub effective_permission_mode: PermissionMode,
    #[serde(default)]
    pub pending_permission_mode: Option<PermissionMode>,
    /// The latest settled turn was interrupted by a confirmed account limit.
    #[serde(default)]
    pub quota_limited: bool,
    /// The resolved account is not usable on this machine: it is not set up here, signed out,
    /// or borrowed from a machine that does not answer. Sends fail until the person picks
    /// another account (`suggested_account`, one tap) or signs this one in.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub account_unavailable: bool,
    /// While `quota_limited` or `account_unavailable`: the account (an instance of the thread's
    /// harness on this machine) with the most limit left in the window that ran out. Skips
    /// accounts that are not usable here, marked "Only when I choose", or at 90% or more of their
    /// weekly limit. Only ever offered; Koko does not switch by itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suggested_account: Option<String>,
    /// The thread waits for its own account's limit to reset and continues on it at this time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waiting_until: Option<chrono::DateTime<chrono::Utc>>,
    /// The account the wait continues on: always the thread's own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waiting_account: Option<ProviderInstance>,
}
method!(ThreadsTargetGet, "threads.target.get", Some(Scope::OrchestrationRead), ThreadsInterruptParams, ThreadTargetState);
method!(ThreadsTargetSet, "threads.target.set", Some(Scope::OrchestrationOperate), ThreadTargetParams, ThreadTargetState);
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadTargetLapseParams {
    pub thread_id: ThreadId,
    /// The `armed_switch_id` the closing client saw. Anything else (a newer
    /// pick, a same-harness pending pick, an already-sent switch) is a no-op.
    pub armed_switch_id: String,
}
method!(
    ThreadsTargetLapseArmed,
    "threads.target.lapse_armed",
    Some(Scope::OrchestrationOperate),
    ThreadTargetLapseParams,
    ThreadTargetState
);
method!(ThreadsPermissionsApply, "threads.permissions.apply", Some(Scope::OrchestrationOperate), ThreadsInterruptParams, Thread);
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsSwitchContinueParams {
    pub thread_id: ThreadId,
    /// Omit to continue on `ThreadTargetState::suggested_account`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<ProviderInstance>,
    /// Idempotent continuation request. Retrying cannot send a second prompt.
    pub message_id: MessageId,
}
method!(
    ThreadsSwitchContinue,
    "threads.switch_continue",
    Some(Scope::OrchestrationOperate),
    ThreadsSwitchContinueParams,
    ThreadsSendResult
);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct HarnessUpdatesResult {
    pub updates: Vec<HarnessUpdate>,
}
method!(HarnessUpdatesList, "harness_updates.list", Some(Scope::OrchestrationRead), Empty, HarnessUpdatesResult);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct HarnessUpdateParams {
    pub kind: ProviderKind,
}
method!(HarnessUpdatesRun, "harness_updates.run", Some(Scope::NetworkAdmin), HarnessUpdateParams, HarnessUpdate);

/// `harness_updates.check`: ask every harness's release feed now, whatever the daily check last found. Installs nothing.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct HarnessUpdatesCheckResult {
    pub updates: Vec<HarnessUpdate>,
    /// Harnesses whose feed did not answer; their records keep what the last check found.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unreachable: Vec<ProviderKind>,
}
method!(HarnessUpdatesCheck, "harness_updates.check", Some(Scope::OrchestrationOperate), Empty, HarnessUpdatesCheckResult);
// Stops an update that is waiting or running. One that already ended is left as it is.
method!(HarnessUpdatesCancel, "harness_updates.cancel", Some(Scope::NetworkAdmin), HarnessUpdateParams, HarnessUpdate);

/// Sent with the whole list whenever a harness's update record changes: a version check found a newer
/// version, or an update started, waited or finished.
pub const HARNESS_UPDATES_CHANGED_NOTIFICATION: &str = "harness_updates.changed";

/// `harness_updates.run_all`: update harnesses on this machine and every online member.
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct HarnessUpdatesRunAllParams {
    /// The harnesses to update. Empty: on each machine, every harness its own version check found a newer
    /// version for.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub kinds: Vec<ProviderKind>,
}

/// The harnesses one machine queued.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct HarnessUpdatesStarted {
    pub machine_id: MachineId,
    pub kinds: Vec<ProviderKind>,
}

/// Every machine once: queued harness updates, or skipped with the reason.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct HarnessUpdatesRunAllResult {
    pub started: Vec<HarnessUpdatesStarted>,
    pub skipped: Vec<NetworkUpdateSkipped>,
}
// Fans out to members, so it needs what `network.update_all` needs.
method!(HarnessUpdatesRunAll, "harness_updates.run_all", Some(Scope::NetworkAdmin), HarnessUpdatesRunAllParams, HarnessUpdatesRunAllResult);

/// A feature a one-shot helper model generates text for (#297).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum HelperTextFeature {
    ThreadTitles,
    ThreadRecaps,
    CommitMessages,
    PullRequestText,
    ThreadAsides,
    /// Drafting a Pal from a description (#248).
    PalDrafts,
    PalGroupPlans,
}

impl HelperTextFeature {
    pub fn label(self) -> &'static str {
        match self {
            Self::ThreadTitles => "thread titles",
            Self::ThreadRecaps => "thread recaps",
            Self::ThreadAsides => "side questions",
            Self::CommitMessages => "commit messages",
            Self::PullRequestText => "pull request text",
            Self::PalDrafts => "Pal drafts",
            Self::PalGroupPlans => "Pal group plans",
        }
    }
}

/// Why a helper candidate failed, which decides how fast the failure surfaces.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum HelperFailureKind {
    /// Set up wrong (disabled, missing, unsupported): surfaces on the first real request.
    Configuration,
    /// The provider refused for a reason retrying cannot fix (sign-in, permission, balance): pauses at once.
    Deterministic,
    /// Anything else: surfaces only after three consecutive failures.
    Runtime,
}

/// One helper candidate whose failures have surfaced. Only surfaced candidates are
/// listed; a single transient failure never appears here.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct HelperCandidateHealth {
    pub kind: ProviderKind,
    pub failure: HelperFailureKind,
    /// The most recent reason, in the provider's own words where it gave any.
    pub reason: String,
    pub consecutive_failures: u32,
    /// Failures among the candidate's last ten real requests.
    pub failures_in_window: u32,
    /// The candidate is skipped until this long from now; the next real request after
    /// that is its retry. `None` when it is not paused.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paused_for_ms: Option<u64>,
    /// Features this candidate was generating for when it failed.
    pub features: Vec<HelperTextFeature>,
    /// The candidate that generated the text instead, when a fallback succeeded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub substitute: Option<ProviderKind>,
}

/// Helper-model health from real requests only, held in memory: a daemon restart
/// starts clean, and reading this never probes a provider.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct HelperHealthResult {
    pub candidates: Vec<HelperCandidateHealth>,
}
method!(HelperModelsHealth, "helper_models.health", Some(Scope::OrchestrationRead), Empty, HelperHealthResult);

/// Sent with the whole health list whenever a helper failure surfaces, clears, or pauses.
pub const HELPER_HEALTH_CHANGED_NOTIFICATION: &str = "helper_models.health_changed";

// `check` asks the release feed without installing; `run` installs the newest
// version once nothing is running, then restarts the daemon.
method!(DaemonUpdateStatusMethod, "daemon_update.status", Some(Scope::OrchestrationRead), Empty, DaemonUpdate);
method!(DaemonUpdateCheck, "daemon_update.check", Some(Scope::OrchestrationOperate), Empty, DaemonUpdate);
method!(DaemonUpdateRun, "daemon_update.run", Some(Scope::NetworkAdmin), Empty, DaemonUpdate);

// A daemon the desktop app manages updates through the app (ADE-125). Each window of the app on this machine
// attaches over its local connection; when this machine is asked to update ("Update all machines", "Keep all
// machines on the same version", `daemon_update.run`) and nothing is running, the daemon sends
// `app_update.requested` to one attached window, which installs the release from its own feed, verified with
// its own key, and restarts the app and the daemon. With no window attached the daemon updates the installed
// app itself. Only the local desktop client (the bootstrap token) may attach.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct AppUpdaterAttachParams {
    /// The app's version.
    pub version: String,
    /// Whether this copy of the app can install a release by itself.
    pub can_install: bool,
    /// Why it cannot, in words for the machines page, when `can_install` is false.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}
method!(AppUpdaterAttach, "app_updater.attach", Some(Scope::OrchestrationOperate), AppUpdaterAttachParams, Empty);

/// How far the app got with an update the daemon asked for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AppUpdatePhase {
    /// Downloading and verifying the release.
    Installing,
    /// Verified; waiting for running work to finish before the restart.
    Waiting,
    /// About to restart on the new version.
    Restarting,
    /// The feed has nothing newer for the app's update track.
    Current,
    /// The update failed; `message` says why.
    Failed,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct AppUpdaterReportParams {
    /// Download percentage from the attached app, when the server supplies a length.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub download_percent: Option<u8>,
    pub phase: AppUpdatePhase,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}
method!(AppUpdaterReport, "app_updater.report", Some(Scope::OrchestrationOperate), AppUpdaterReportParams, Empty);

/// Sent to the one attached window that should install an update. `version` is the version this machine was
/// asked to reach; the app still reads its own track's feed and installs only a release newer than itself.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct AppUpdateRequestedNotification {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// Nobody asked for this update: the machine follows another one ("Keep all machines on the same version").
    /// The daemon waited for terminals to close as well; the app does the same before it restarts.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub automatic: bool,
}
pub const APP_UPDATE_REQUESTED_NOTIFICATION: &str = "app_update.requested";

// ---- projects ----

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct ProjectsListParams {
    /// False returns the stored project index immediately, without probing Git.
    /// Omitted or true refreshes Git status before returning, as usual.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refresh_git: Option<bool>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ProjectsListResult {
    pub projects: Vec<Project>,
}
method!(ProjectsList, "projects.list", Some(Scope::OrchestrationRead), ProjectsListParams, ProjectsListResult);

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct ProjectsBrowseParams {
    /// Absolute directory on the daemon host. Omit to start in its home directory.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ProjectDirectory {
    pub name: String,
    pub path: String,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ProjectsBrowseResult {
    pub path: String,
    pub parent: Option<String>,
    pub directories: Vec<ProjectDirectory>,
    pub has_more: bool,
}
method!(ProjectsBrowse, "projects.browse", Some(Scope::OrchestrationRead), ProjectsBrowseParams, ProjectsBrowseResult);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ProjectsAddParams {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// The space for a new project; the default space when absent. An existing
    /// path is returned unchanged (it is not moved).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub space_id: Option<SpaceId>,
    /// `group` adds a group project; `members` is then required. Absent means single.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<ProjectKind>,
    /// Group member paths relative to `path` (or absolute inside it). At least 2,
    /// where "." (the folder itself, allowed only when it is a repository) counts
    /// as one. The daemon stores them primary first: "." when present, then by path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub members: Option<Vec<String>>,
}
method!(ProjectsAdd, "projects.add", Some(Scope::OrchestrationOperate), ProjectsAddParams, Project);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ProjectsUpdateParams {
    pub project_id: ProjectId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// `Some(None)` clears the override. Encoded as `null` on the wire.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktrees_default: Option<Option<bool>>,
    /// New prefix for task keys: 2 to 5 letters A-Z (lowercase is accepted and
    /// uppercased), unique across projects. Existing task keys do not change.
    /// Absent or `null` leaves the prefix as it is.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_prefix: Option<String>,
    /// When true, every new thread in the project also gets the project brief and
    /// an index of its notes at session start. Absent leaves the switch as it is.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brief_in_all_threads: Option<bool>,
    /// Replaces the project's Coordinator overrides. Absent leaves them as they
    /// are; `null` removes every override; an object sets exactly the fields it
    /// holds (a field left out falls back to the global setting). Send the whole
    /// object each time.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present_or_null")]
    pub coordinator: Option<Option<CoordinatorOverrides>>,
    /// Moves the project to this space.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub space_id: Option<SpaceId>,
    /// Group projects only (an error on a single project): replaces the member
    /// list, with the same rules as `projects.add`. Existing threads keep the
    /// members they started with.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub members: Option<Vec<String>>,
    /// Group projects only: replaces the top-level entries copied into new
    /// worktree containers (`Project.worktree_copy`). An empty list clears it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_copy: Option<Vec<String>>,
    /// Seeds new worktrees with installed dependencies whose lockfiles match
    /// (`Project.worktree_seed`); false opts this project out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_seed: Option<bool>,
    /// Hides (true) or brings back (false) the "Add shared instructions" offer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instructions_offer_dismissed: Option<bool>,
}
method!(ProjectsUpdate, "projects.update", Some(Scope::OrchestrationOperate), ProjectsUpdateParams, Project);
/// Add now the repositories another machine added to this group (`PendingMember`), without waiting for the
/// next try. Answers at once; the adding goes on in the background and `projects.changed` follows.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ProjectsMembersRetryParams {
    pub project_id: ProjectId,
    /// Also copy repositories over the automatic size from another machine (the "Copy it" button).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub copy_large: bool,
    /// Clone only the newest commit (`--depth 1`) on the next try, for a fast first look.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub shallow: bool,
}
method!(ProjectsMembersRetry, "projects.members.retry", Some(Scope::OrchestrationOperate), ProjectsMembersRetryParams, Empty);
/// Stop the background clone adding one pending repository to this group. The partial folder is
/// removed and the repository is not tried again until `projects.members.retry`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ProjectsMembersCancelParams {
    pub project_id: ProjectId,
    /// The pending member's path inside the group folder.
    pub path: String,
}
method!(ProjectsMembersCancel, "projects.members.cancel", Some(Scope::OrchestrationOperate), ProjectsMembersCancelParams, Empty);
/// Dismiss one pending repository's clone failure on this machine: the failure stops showing and is not
/// tried again by itself. The repository stays listed as pending, and `projects.members.retry` brings it back.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ProjectsMembersDismissParams {
    pub project_id: ProjectId,
    /// The pending member's path inside the group folder.
    pub path: String,
}
method!(ProjectsMembersDismiss, "projects.members.dismiss", Some(Scope::OrchestrationOperate), ProjectsMembersDismissParams, Empty);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ProjectsRemoveParams {
    pub project_id: ProjectId,
}
method!(ProjectsRemove, "projects.remove", Some(Scope::OrchestrationOperate), ProjectsRemoveParams, Empty);

// ---- additional folders (#997) ----
//
// Daemons listing [`crate::network::features::PROJECT_ROOTS_V1`] answer these. A client must not
// offer the Folders editor to a daemon without it: an older daemon answers `method not found`
// before anything is written.

/// Check folders before they join a project: normalize each, say whether it is a Git checkout,
/// and name any conflict. Writes nothing.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ProjectsRootsPreviewParams {
    pub project_id: ProjectId,
    /// Absolute directories on the daemon host, in the order the user picked them.
    pub paths: Vec<String>,
    /// The folders already in the draft (saved or not), so overlaps across batches are caught.
    /// Absent means the project's saved folders.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub draft: Option<Vec<String>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum RootProblemKind {
    /// Not an absolute path on the daemon host.
    NotAbsolute,
    /// Nothing at that path, or it cannot be read.
    NotFound,
    /// A file, not a folder.
    NotDirectory,
    /// The project's main folder itself.
    IsMain,
    /// Inside the main folder, which the project already covers.
    InsideMain,
    /// Contains the main folder; granting it would widen access past the project.
    ContainsMain,
    /// The same folder (after resolving links and case) is already selected.
    Duplicate,
    /// Inside, or containing, another selected folder.
    Overlaps,
    /// The project would have more than [`PROJECT_ROOTS_MAX`] additional folders.
    TooMany,
    /// Two folders would share an alias, ignoring case.
    AliasTaken,
    /// The alias is empty, too long or has a path separator.
    AliasInvalid,
    /// A root id that is not one of the project's folders.
    UnknownRoot,
    /// The folder is another project's main folder, and that project already reaches this one
    /// through its own folders, so adding it would grant access through a cycle.
    ProjectCycle,
}

/// Most additional folders a project may have; with the main folder that is 64 roots.
pub const PROJECT_ROOTS_MAX: usize = 63;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct RootProblem {
    pub kind: RootProblemKind,
    /// A sentence the user can act on.
    pub message: String,
    /// The selected folder this one conflicts with, when there is one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conflict_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct RootCandidate {
    /// The path as sent.
    pub path: String,
    /// The canonical folder, when it resolves.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub canonical: Option<String>,
    /// A suggested alias, unique among the project's folders and this batch.
    pub alias: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_git: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_top_level: Option<String>,
    /// Current branch, or the short SHA when detached.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    /// The suggested access: read and write for a Git checkout, read-only for a plain folder.
    #[serde(default)]
    pub access: RootAccess,
    /// The saved folder this path already is.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub existing_root_id: Option<ProjectRootId>,
    /// Why it cannot be added; absent when it can.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<RootProblem>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ProjectsRootsPreviewResult {
    /// One per sent path, in the same order.
    pub candidates: Vec<RootCandidate>,
    /// The project's current `roots_revision`, to send back with `projects.roots.apply`.
    pub revision: u64,
    /// The main folder is gone from this machine, so the editor offers Locate for it
    /// (`projects.locate_main`). Absent from an older daemon means unknown, not present.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub main_missing: bool,
}
method!(
    ProjectsRootsPreview,
    "projects.roots.preview",
    Some(Scope::OrchestrationRead),
    ProjectsRootsPreviewParams,
    ProjectsRootsPreviewResult
);

/// One folder of the list `projects.roots.apply` saves.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct RootDraft {
    /// A saved folder's id to keep it; absent for a new folder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<ProjectRootId>,
    /// Absolute folder on the daemon host. For a kept folder, the saved path keeps it as it is
    /// (a missing folder stays missing); a different path is Locate, pointing the same folder
    /// record at its new home. Locate needs [`crate::network::features::PROJECT_ROOTS_LOCATE_V1`]
    /// and passes the same checks as a new folder. Chats that started with the old path keep it
    /// in their record and lose the folder; only new chats get the new home.
    pub path: String,
    /// Absent picks one from the folder name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alias: Option<String>,
    #[serde(default)]
    pub access: RootAccess,
}

/// Replace a project's additional folders in one write. The list is complete: a saved folder left
/// out is removed (its files are never touched, and its id is kept as a tombstone for history).
/// The daemon validates the whole list again, and saves only when `expected_revision` is still the
/// project's `roots_revision`; otherwise it answers `CONFLICT` with `data.revision`, and the editor
/// reloads. A rejected list answers `INVALID_PARAMS` with `data.problems` (`RootIssue`) and saves nothing.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ProjectsRootsApplyParams {
    pub project_id: ProjectId,
    pub expected_revision: u64,
    pub roots: Vec<RootDraft>,
}
method!(ProjectsRootsApply, "projects.roots.apply", Some(Scope::OrchestrationOperate), ProjectsRootsApplyParams, Project);

/// Point a project whose main folder is gone at that folder's new home, keeping the project id,
/// name, icon, chats, settings and additional folders. Only a missing main folder can move this
/// way: a main folder that is still there is the project's identity and never rebinds. The new
/// home passes the same checks as an additional folder, against the saved folders and the
/// editor's unsaved `draft`, and must not already be another project's main folder. Needs
/// [`crate::network::features::PROJECT_ROOTS_LOCATE_MAIN_V1`]; an older daemon answers method not
/// found before anything is written. Chats that already started keep the old path; new chats get
/// the new home.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ProjectsLocateMainParams {
    pub project_id: ProjectId,
    /// Absolute folder on the daemon host: the main folder's new home.
    pub path: String,
    /// The additional folders already in the editor's draft, so a new main that would overlap
    /// an unsaved folder is refused now instead of at Save. Absent means the saved folders.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub draft: Option<Vec<String>>,
}
method!(ProjectsLocateMain, "projects.locate_main", Some(Scope::OrchestrationOperate), ProjectsLocateMainParams, Project);

/// One entry of a rejected `projects.roots.apply`'s `data.problems`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct RootIssue {
    /// Index into the sent `roots`.
    pub index: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_id: Option<ProjectRootId>,
    pub problem: RootProblem,
}

// ---- group projects ----

/// A git repository found inside a folder, offered as a group member.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct RepoCandidate {
    /// Relative to the scanned folder, '/'-separated; "." for the folder itself.
    pub path: String,
    pub name: String,
    /// Current branch, or the short SHA when detached.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub detached: bool,
    /// Set when this is a submodule of another candidate (that member's path).
    /// Listed, not selectable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submodule_of: Option<String>,
    /// Already a single project. Informational: both may exist.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
    /// Came from `include` ("Add folder…") rather than the scan.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub added: bool,
}

/// A folder that can't be a member, or a repository skipped by an operation,
/// with a user-facing sentence.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct RejectedFolder {
    pub path: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ProjectsScanReposParams {
    /// Absolute folder on the daemon host (`~` expanded).
    pub path: String,
    /// Extra folders the user picked with "Add folder…" (absolute or relative to `path`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub include: Vec<String>,
    /// Folder levels to search below `path`. Default 2, max 4.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub depth: Option<u8>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ProjectsScanReposResult {
    /// Canonical folder.
    pub path: String,
    /// Folder name, the default project name.
    pub name: String,
    /// The folder itself is a repository (listed as "." in `candidates`).
    pub is_git: bool,
    /// Primary first ("." when present), then by path.
    pub candidates: Vec<RepoCandidate>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub rejected: Vec<RejectedFolder>,
    /// Set when the folder is already a project.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub existing_project_id: Option<ProjectId>,
    /// The scan stopped at 200 candidates or 20,000 folders.
    #[serde(default)]
    pub truncated: bool,
}
method!(ProjectsScanRepos, "projects.scan_repos", Some(Scope::OrchestrationRead), ProjectsScanReposParams, ProjectsScanReposResult);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ProjectsMembersStatusParams {
    pub project_id: ProjectId,
}
/// Live state of one member, for the Repositories dialog, badge tooltip and mobile.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct MemberState {
    pub path: String,
    pub name: String,
    pub status: MemberStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub detached: bool,
    /// Uncommitted files (`git status --porcelain` lines).
    #[serde(default)]
    pub dirty_files: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_url: Option<String>,
    /// The member's own instruction file relative to the group folder
    /// (`api/AGENTS.md`, else `api/CLAUDE.md`), when it has one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instructions: Option<String>,
}
/// A top-level entry of the group folder that may go in `Project.worktree_copy`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct CopyCandidate {
    /// Entry name (top level only, never a member or `.git`).
    pub name: String,
    pub is_dir: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ProjectsMembersStatusResult {
    /// In project order (primary first).
    pub members: Vec<MemberState>,
    /// Which shared instruction files exist in the group folder.
    pub agents_md: bool,
    pub claude_md: bool,
    /// Entries the "Also copy into worktrees" picker offers, sorted by name.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub copy_candidates: Vec<CopyCandidate>,
    /// Repositories another machine added to this group that this machine is still adding, or could not add.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pending: Vec<PendingMember>,
}
/// A repository another machine added to the same group, on its way to this machine.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct PendingMember {
    /// Where it goes inside the group folder.
    pub path: String,
    pub name: String,
    /// The `origin` this machine clones from, without credentials.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_url: Option<String>,
    /// Set when the last try failed; absent while it is being added.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<crate::rpc::Problem>,
    /// Live clone progress while it is being added, as git last reported it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress: Option<CloneProgress>,
    /// The person dismissed its clone failure: no problem shows, and it is not tried again until they ask.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub dismissed: bool,
}
/// One git progress report from a background clone.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct CloneProgress {
    /// `fetching` while objects transfer, `checking-out` while files are written.
    pub phase: String,
    pub percent: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes_done: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes_per_sec: Option<u64>,
}
/// Clone a repository by its address into a new folder on this machine and add it as a project (#461).
/// Answers at once with the clone; it runs in the background, and `projects.clone.list` shows its progress.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ProjectsCloneStartParams {
    /// What `git clone` takes: an https or ssh address, `user@host:path`, or a `file://` path.
    pub url: String,
    /// The folder to clone into. Absent: a folder named after the repository, beside most of this
    /// machine's projects (else `~/projects`), with `-2`, `-3`… when the name is taken.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// The project's name; the folder's name when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub space_id: Option<SpaceId>,
    /// Fetch only the newest commit (`--depth 1`) for a fast first look.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub shallow: bool,
}
/// Where a clone started by `projects.clone.start` stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ProjectCloneStatus {
    Cloning,
    Failed,
    Done,
}
/// One clone started by `projects.clone.start`, kept in memory until it is dismissed or the daemon restarts.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ProjectClone {
    pub id: String,
    /// The address without credentials.
    pub url: String,
    pub path: String,
    pub name: String,
    pub shallow: bool,
    pub status: ProjectCloneStatus,
    /// Live progress while cloning, as git last reported it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress: Option<CloneProgress>,
    /// Why the last try failed: network, sign-in, not found, disk, or cancelled, with what to do.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<crate::rpc::Problem>,
    /// The project it became, once done.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
    pub started_at: chrono::DateTime<chrono::Utc>,
}
method!(ProjectsCloneStart, "projects.clone.start", Some(Scope::OrchestrationOperate), ProjectsCloneStartParams, ProjectClone);
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct ProjectsCloneListParams {}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ProjectsCloneListResult {
    /// Newest first.
    pub clones: Vec<ProjectClone>,
}
method!(ProjectsCloneList, "projects.clone.list", Some(Scope::OrchestrationRead), ProjectsCloneListParams, ProjectsCloneListResult);
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ProjectsCloneRefParams {
    pub clone_id: String,
}
// Stop a running clone. Its partial folder is removed and nothing is added; it stays listed as cancelled.
method!(ProjectsCloneCancel, "projects.clone.cancel", Some(Scope::OrchestrationOperate), ProjectsCloneRefParams, Empty);
/// Try a failed or cancelled clone again, into the same folder.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ProjectsCloneRetryParams {
    pub clone_id: String,
    /// Clone only the newest commit this time.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub shallow: bool,
}
method!(ProjectsCloneRetry, "projects.clone.retry", Some(Scope::OrchestrationOperate), ProjectsCloneRetryParams, ProjectClone);
// Forget a finished, failed or cancelled clone. A running one is refused: cancel it first.
method!(ProjectsCloneDismiss, "projects.clone.dismiss", Some(Scope::OrchestrationOperate), ProjectsCloneRefParams, Empty);

method!(
    ProjectsMembersStatus,
    "projects.members.status",
    Some(Scope::OrchestrationRead),
    ProjectsMembersStatusParams,
    ProjectsMembersStatusResult
);

/// The project map: a daemon-built description of the project's repositories,
/// stamped with each repository's HEAD. Built from git and manifests only, with no
/// model involved, and rebuilt when a request sees a different HEAD.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ProjectsMapParams {
    pub project_id: ProjectId,
}
/// One repository of the project as the map saw it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ProjectMapRepo {
    /// Member path relative to the project folder; "." for a single project or the group folder itself.
    pub path: String,
    pub name: String,
    /// The branch work lands on: the remote's default, else `main` or `master`, else the current branch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_branch: Option<String>,
    /// The branch checked out when the map was built; absent when HEAD is detached.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    /// Full HEAD commit id the map describes.
    pub head: String,
    /// Tracked files counted, at most 20 000.
    pub files: u32,
    /// More files are tracked than were counted.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub truncated: bool,
}
/// A directory (top two levels) with its tracked-file count.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ProjectMapArea {
    /// The repository's member path (see [`ProjectMapRepo::path`]).
    pub repo: String,
    /// Directory relative to the repository, '/'-separated; "." is the repository root.
    pub path: String,
    pub files: u32,
    /// Name from the manifest in this directory (Cargo package, npm package, Go module, Python project).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// `cargo`, `npm`, `go` or `python`, when a manifest is here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manifest: Option<String>,
}
/// A command the project itself documents.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ProjectMapCommand {
    pub repo: String,
    /// The file it comes from, relative to the repository (`apps/desktop/package.json`, `Makefile`, `AGENTS.md`).
    pub source: String,
    /// Script, alias or target name; for a fenced block, the heading text copied verbatim.
    pub name: String,
    /// The script body, alias expansion, `make`/`just` invocation or fenced block text.
    pub run: String,
}
/// Commits per directory (two levels deep) over the last 30 days.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ProjectMapBusy {
    pub repo: String,
    pub path: String,
    pub commits: u32,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ProjectMapChangeKind {
    Deleted,
    Renamed,
}
/// A file deleted or renamed in the last 14 days.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ProjectMapChange {
    pub repo: String,
    pub kind: ProjectMapChangeKind,
    /// The path that is gone (deleted), or the new path (renamed).
    pub path: String,
    /// Renamed only: the old path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    pub commit: String,
    /// Commit date, strict ISO 8601.
    pub date: String,
    pub subject: String,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ProjectMap {
    pub built_at: chrono::DateTime<chrono::Utc>,
    pub repos: Vec<ProjectMapRepo>,
    pub layout: Vec<ProjectMapArea>,
    pub commands: Vec<ProjectMapCommand>,
    pub busy: Vec<ProjectMapBusy>,
    pub removed: Vec<ProjectMapChange>,
    /// The part sessions receive: at most 6 KiB, starting `Map as of {repo}@{sha}`.
    pub header: String,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ProjectsMapResult {
    pub project_id: ProjectId,
    pub map: ProjectMap,
}
method!(ProjectsMap, "projects.map", Some(Scope::OrchestrationRead), ProjectsMapParams, ProjectsMapResult);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ProjectsInstructionsCreateParams {
    pub project_id: ProjectId,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ProjectsInstructionsCreateResult {
    /// The files written in the group folder, e.g. `["AGENTS.md", "CLAUDE.md"]`.
    /// Existing files are never overwritten.
    pub created: Vec<String>,
}
method!(
    ProjectsInstructionsCreate,
    "projects.instructions.create",
    Some(Scope::OrchestrationOperate),
    ProjectsInstructionsCreateParams,
    ProjectsInstructionsCreateResult
);

pub const PROJECTS_CHANGED_NOTIFICATION: &str = "projects.changed";

/// Params of the `projects.changed` notification, sent after a project is added,
/// updated or removed by any client or by the daemon itself.
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct ProjectsChangedNotification {
    /// Every project after the change, in `projects.list` order.
    pub projects: Vec<Project>,
}

// ---- spaces ----

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct SpacesListResult {
    pub spaces: Vec<Space>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub placements: Vec<SpacePlacement>,
}
method!(SpacesList, "spaces.list", Some(Scope::OrchestrationRead), Empty, SpacesListResult);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct SpacesCreateParams {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<SpaceColor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub logo: Option<SpaceLogo>,
}
method!(SpacesCreate, "spaces.create", Some(Scope::OrchestrationOperate), SpacesCreateParams, Space);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct SpacesUpdateParams {
    pub space_id: SpaceId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<SpaceColor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub logo: Option<SpaceLogo>,
}
method!(SpacesUpdate, "spaces.update", Some(Scope::OrchestrationOperate), SpacesUpdateParams, Space);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct SpacesDeleteParams {
    pub space_id: SpaceId,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct SpacesDeleteResult {
    /// The space the deleted space's projects moved to.
    pub moved_to: SpaceId,
    pub moved_projects: u32,
}
method!(SpacesDelete, "spaces.delete", Some(Scope::OrchestrationOperate), SpacesDeleteParams, SpacesDeleteResult);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct SpacesReorderParams {
    /// Every space id exactly once, in the new order.
    pub space_ids: Vec<SpaceId>,
}
method!(SpacesReorder, "spaces.reorder", Some(Scope::OrchestrationOperate), SpacesReorderParams, SpacesListResult);

method!(SpacesPlace, "spaces.place", Some(Scope::OrchestrationOperate), SpacesPlaceParams, SpacesListResult);
method!(PeerSpacesSync, "peer.spaces.sync", Some(Scope::MachinePeer), PeerSpacesSyncParams, PeerSpacesSyncResult);
method!(PeerSpaceLogo, "peer.spaces.logo", Some(Scope::MachinePeer), PeerSpaceLogoParams, PeerSpaceLogoResult);

pub const SPACES_CHANGED_NOTIFICATION: &str = "spaces.changed";

/// Params of the `spaces.changed` notification, sent after a space is created,
/// updated, deleted or reordered, by any client.
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct SpacesChangedNotification {
    /// Every space after the change, in order.
    pub spaces: Vec<Space>,
}

// ---- threads ----

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsListParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
    #[serde(default)]
    pub include_archived: bool,
    /// Also return read-only subagent threads (`Thread::subagent`) and
    /// delegated children (`Thread::delegation`). They are left out by default
    /// so clients that predate them never show one as a normal thread.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub include_subagents: bool,
    /// Return only the direct subagent and delegated children of this thread.
    /// Implies `include_subagents`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_thread_id: Option<ThreadId>,
    /// Also return the hidden threads that record tool calls other machines made here (`Thread::inbound`).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub include_inbound: bool,
    /// Only threads whose row or activity may have changed after this cursor (the `head_seq` of an earlier
    /// result): new events, row edits, archiving, and parents whose delegated children changed. Archived threads
    /// are returned when they changed even without `include_archived`, so a client can drop them. A client
    /// replaces the activity of every returned thread with its entry in `activity`, or clears it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since_seq: Option<crate::EventSeq>,
    /// Per project: every active thread (pinned, running, awaiting approval, or with an activity summary) plus
    /// at most this many of the newest settled threads by `updated_at`. `omitted` counts the rest.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settled_limit: Option<u32>,
    /// With `settled_limit` and `project_id`: skip this many of the newest settled threads, to page older ones.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settled_offset: Option<u32>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsListResult {
    pub threads: Vec<Thread>,
    /// Compact activity summaries for sidebar rendering.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub activity: Vec<ThreadActivitySummary>,
    /// The event head read before the rows: the `since_seq` for the next call. Daemons without list cursors
    /// leave it out, and a client then treats the result as the full list.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_seq: Option<crate::EventSeq>,
    /// With `settled_limit`: the settled threads per project this result left out.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub omitted: Vec<ProjectThreadCount>,
    /// Archived top-level threads per project (`threads.unarchive` brings one back), on every read that is not for
    /// one parent's children and leaves archived threads out. Projects with none are left out.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub archived: Vec<ProjectThreadCount>,
    /// True only when `threads` holds every thread on this machine: all projects, archived, subagent, and
    /// inbound rows included, no cursor or settled limit, and the caller is not restricted to some projects.
    /// Absent means absence from `threads` proves nothing, so a client must not drop saved state for a
    /// thread this result does not name.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub complete: bool,
}

/// How many threads of one project a `threads.list` result left out.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ProjectThreadCount {
    pub project_id: ProjectId,
    pub count: u32,
}
method!(ThreadsList, "threads.list", Some(Scope::OrchestrationRead), ThreadsListParams, ThreadsListResult);

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsSearchParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
    #[serde(default)]
    pub all_projects: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
    #[serde(default)]
    pub include_archived: bool,
    /// Only archived threads (the archive search). Implies archived threads are in scope.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub archived_only: bool,
    /// Only threads updated at or after this time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_after: Option<chrono::DateTime<chrono::Utc>>,
    /// Only threads updated before this time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_before: Option<chrono::DateTime<chrono::Utc>>,
    /// Only threads that changed files: some turn's checkpoint ends on a different commit than it started.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub has_changes: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    #[serde(default = "default_thread_search_limit")]
    pub limit: u32,
}
fn default_thread_search_limit() -> u32 {
    50
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsSearchResult {
    pub threads: Vec<ThreadSearchHit>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}
method!(ThreadsSearch, "threads.search", Some(Scope::OrchestrationRead), ThreadsSearchParams, ThreadsSearchResult);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsReadParams {
    pub thread_id: ThreadId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before_seq: Option<crate::EventSeq>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub through_seq: Option<crate::EventSeq>,
    /// Continue reading a single large settled message.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_seq: Option<crate::EventSeq>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_offset: Option<u64>,
    #[serde(default = "default_thread_read_limit")]
    pub limit: u32,
}
fn default_thread_read_limit() -> u32 {
    100
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsReadResult {
    pub thread: Thread,
    pub messages: Vec<ThreadReadMessage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_before_seq: Option<crate::EventSeq>,
    pub through_seq: crate::EventSeq,
}
method!(ThreadsRead, "threads.read", Some(Scope::OrchestrationRead), ThreadsReadParams, ThreadsReadResult);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsCreateParams {
    /// Pin the explicitly selected account, including the regular CLI account.
    #[serde(default)]
    pub pin_account: bool,
    /// Omit to create a free chat in its own daemon-owned folder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
    pub provider: ProviderInstance,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<PermissionMode>,
    /// The interaction mode the thread starts in (#111), persisted on the
    /// thread so a first message in this same call already runs in it.
    /// Absent starts in `default`, as every create did before.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interaction_mode: Option<crate::InteractionMode>,
    /// Create a git worktree for this thread. Defaults to the project override, then global off.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub use_worktree: Option<bool>,
    /// Branch to start from. A worktree forks its branch from it; a local thread
    /// switches the project checkout to it first.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// Optionally send a first message in the same call.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<UserMessage>,
    /// A client-chosen id for the new thread (UUID v7), so a client can show the thread before the
    /// daemon answers. A repeat with the same id returns the thread the first call made, never a
    /// second one, and sends `message` only if that call did not already deliver it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    /// The client's id for `message`, as `threads.send` takes it: a repeat with the same id is
    /// answered from the first delivery instead of starting another turn.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<MessageId>,
    /// Group projects, worktree mode: member paths to include. Omit for all.
    /// Ignored in local mode (the agent works in the group folder with every member).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub members: Option<Vec<String>>,
    /// Group projects: base branch per member path. Worktree: each member's fork
    /// point. Local: the branch to switch that member's checkout to first.
    /// `base_branch` still applies to the primary when this map does not name it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_branches: Option<BTreeMap<String, String>>,
    /// Additional folders (#997) this chat may use, each with access no wider than the project's.
    /// Absent: every available folder at the project's access. An empty list: Main only. Needs
    /// [`crate::network::features::PROJECT_ROOTS_V1`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub roots: Option<Vec<ThreadRootChoice>>,
    /// The selection this chat was started from (#290): recorded on the thread
    /// as its source linkage. The quoted text itself travels in `message`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quoted_from: Option<QuotedFrom>,
    /// The model-comparison group this run belongs to (#42): siblings started
    /// from the same prompt share one client-chosen id. Recorded on the thread.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comparison_group_id: Option<String>,
    /// A person starting this chat from a composer: remember the picked base
    /// branch for the project (per member, for a group), open later chats
    /// with it when none is picked, and start a worktree from the base
    /// branch's newest commit (see `Settings::fetch_base_branch`). Absent:
    /// agents, schedules and handoffs keep choosing their starting commit
    /// exactly as they did, and nothing is remembered.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub fresh_base: bool,
}
/// One additional folder picked for a new chat.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ThreadRootChoice {
    pub root_id: ProjectRootId,
    /// Narrower access for this chat; absent keeps the project's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access: Option<RootAccess>,
}
method!(ThreadsCreate, "threads.create", Some(Scope::OrchestrationOperate), ThreadsCreateParams, Thread);

/// A draft's predicted first turn, named the way `threads.create` names it:
/// the project, provider, model, effort, and mode the composer displays,
/// never a path or provider options. The daemon derives the session start
/// from its own state exactly as the first turn would, and starts it early
/// only when that start can be predicted exactly (a local project or free
/// chat, no worktree or branch switch to prepare, a usable provider). The
/// session is adopted only when the real first turn's start is identical;
/// any difference discards it and starts normally. `thread_id` is the
/// client-chosen id the later `threads.create` will carry.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsPrewarmParams {
    pub thread_id: ThreadId,
    #[serde(default)]
    pub pin_account: bool,
    /// Omit for a free chat, as in `threads.create`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
    pub provider: ProviderInstance,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<PermissionMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub use_worktree: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_branch: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsPrewarmResult {
    /// A session is starting (or already warm) for this draft.
    pub prewarmed: bool,
    /// Why nothing was started, when `prewarmed` is false. For logs and
    /// tests; the composer shows nothing either way.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

method!(ThreadsPrewarm, "threads.prewarm", Some(Scope::OrchestrationOperate), ThreadsPrewarmParams, ThreadsPrewarmResult);

/// Release a draft's prewarmed session (the draft was abandoned or its
/// parameters changed). A session already adopted by its thread is not
/// touched.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsPrewarmCancelParams {
    pub thread_id: ThreadId,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsPrewarmCancelResult {
    pub released: bool,
}

method!(
    ThreadsPrewarmCancel,
    "threads.prewarm_cancel",
    Some(Scope::OrchestrationOperate),
    ThreadsPrewarmCancelParams,
    ThreadsPrewarmCancelResult
);

pub const THREADS_WORKSPACE_PROGRESS_NOTIFICATION: &str = "threads.workspace_progress";

pub const THREADS_SESSION_PROGRESS_NOTIFICATION: &str = "threads.session_progress";

/// Whether the daemon is starting a fresh provider process or waking a saved one.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SessionStartupPhase {
    Starting,
    Waking,
}

/// Params of the transient `threads.session_progress` notification, sent while
/// a turn starts a fresh provider session or wakes a released one. Not an event;
/// clients keep only the newest value per thread and clear it on `finished`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsSessionProgress {
    pub thread_id: ThreadId,
    pub turn_id: TurnId,
    pub provider: ProviderKind,
    /// Configured name for a custom ACP agent (`provider == acp`); absent for built-ins.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_name: Option<String>,
    pub phase: SessionStartupPhase,
    /// Startup ended (provider ready, failed, or cancelled): clear this thread's startup state.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub finished: bool,
}

/// Params of the transient `threads.workspace_progress` notification, sent while
/// a thread's worktrees are prepared: before creation starts, throttled while
/// git reports checkout or fetch progress, and once at the end with
/// `finished`. Single-repo worktree threads send it too (`total: 1`). Not an
/// event; clients keep only the newest value per thread and clear it on
/// `finished`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsWorkspaceProgress {
    pub thread_id: ThreadId,
    /// Repositories whose worktree exists.
    pub done: u32,
    pub total: u32,
    /// Member being created (its path); absent for single-repo threads and at the end.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current: Option<String>,
    /// A named setup step beyond creating worktrees (today: `"seeding"` —
    /// installed dependencies cloned in where lockfiles match). Counts as one
    /// of `total` while it runs; absent otherwise.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step: Option<String>,
    /// Display name of the repository being prepared.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// What is happening now: `"preparing"`, `"fetching"`, `"checking-out"`,
    /// or `"seeding"`. Absent on the final update.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    /// Percent of the current phase git has reported (0-100), when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub percent: Option<u8>,
    /// Files or objects handled in the current phase, when git reports them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub items_done: Option<u64>,
    /// Files or objects the current phase will handle, when git reports them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub items_total: Option<u64>,
    /// Bytes transferred in the current phase, when git reports them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes_done: Option<u64>,
    /// The preparation ended (success, failure, or cancellation): clear any
    /// progress shown for this thread.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub finished: bool,
}

/// Skip the rest of a thread's workspace preparation seeding
/// (`threads.workspace_progress` step `"seeding"`): the worktree stays, the
/// partial seed is removed, and the thread proceeds to its normal setup.
/// Answers whether a seeding step was in flight to skip.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsWorkspaceSkipParams {
    pub thread_id: ThreadId,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsWorkspaceSkipResult {
    pub skipped: bool,
}

method!(
    ThreadsWorkspaceSkip,
    "threads.workspace_skip",
    Some(Scope::OrchestrationOperate),
    ThreadsWorkspaceSkipParams,
    ThreadsWorkspaceSkipResult
);

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsGetParams {
    pub thread_id: ThreadId,
    /// Return the newest N transcript entries (1..=500), plus older unfinished
    /// rows on the initial page. Equal-sequence entries stay together. Omit for full history.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transcript_limit: Option<u32>,
    /// Return entries strictly before this cursor. Requires transcript_limit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before_seq: Option<crate::EventSeq>,
    /// Freeze the projection at this acknowledged event sequence while paging.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub through_seq: Option<crate::EventSeq>,
    /// When `Some(false)`, large settled tool results are omitted from the page
    /// and `output_omitted` is set so clients can fetch them on demand. Omit or
    /// `true` keeps compatibility with CLI and older clients.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_tool_output: Option<bool>,
    /// When true, completed output-delta streams are represented by
    /// `stream_omitted` markers and can be fetched through
    /// `threads.tool_output`. Omit to preserve legacy snapshots.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub defer_tool_stream: Option<bool>,
    /// When true, a paged request also returns the earlier rows of its oldest
    /// turn, so every page starts at a turn boundary (a bounded number of extra
    /// rows). Clients that show one row per turn otherwise get pages that add
    /// nothing visible inside long tool-heavy turns.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub whole_turns: Option<bool>,
    /// With `before_seq`: return only the transcript page. Thread-wide state the
    /// client holds from its first page (runtime tasks, provider commands and
    /// usage, pending questions and approvals, notes) comes back empty.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transcript_only: Option<bool>,
    /// Size the page by turns, rows and bytes instead of `transcript_limit`, for first and `before_seq` pages.
    /// Daemons without page budgets ignore it, so clients still send `transcript_limit` as the fallback.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_budget: Option<TranscriptPageBudget>,
}

/// A transcript page of the newest rows that cover about `turns` turns (whole turns), at most `max_rows` rows
/// and `max_bytes` serialized row bytes. Equal-sequence rows stay together and the newest row is always
/// included, so a page can exceed a cap by one row group. On a first page, unfinished older rows are added as
/// with `transcript_limit`. Bytes are counted on the projected rows, before `include_tool_output` hydration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct TranscriptPageBudget {
    pub turns: u32,
    pub max_rows: u32,
    pub max_bytes: u32,
}
/// The skipped middle of a turn too long for the opening page (#532): the page
/// carries the turn's starting message, then this gap, then its latest rows.
/// `next_before_seq` still points at the first loaded row after the gap, so
/// ordinary older paging fills the gap (deduplicating the starting message)
/// and then continues into earlier history.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct TranscriptOpeningGap {
    pub turn_id: crate::TurnId,
    /// Sequence of the starting message the page pulled in.
    pub after_seq: crate::EventSeq,
    /// Sequence of the first loaded row after the gap.
    pub before_seq: crate::EventSeq,
    /// Rows between the starting message and the loaded tail.
    pub skipped_rows: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsGetResult {
    #[serde(default)]
    pub notes: ThreadNotes,
    /// The thread's pinned messages in transcript order. Omitted when empty,
    /// on a transcript-only older page, and from older daemons, so a page
    /// fetch never wipes the pins a client already folded.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pins: Vec<MessagePin>,
    /// The thread's persistent goal (#114), `null` when none is set. A
    /// transcript-only older page also carries `null`; clients seed goal
    /// state only from a full page, never from an older page. Older daemons
    /// omit it, which reads the same as no goal.
    #[serde(default)]
    pub goal: Option<ThreadGoal>,
    #[serde(default)]
    pub pending_questions: Vec<AsyncQuestionRequest>,
    #[serde(default)]
    pub provider_commands: Vec<crate::ProviderCommand>,
    #[serde(default)]
    pub provider_usage: crate::ProviderUsage,
    pub thread: Thread,
    pub transcript: Vec<TranscriptEntry>,
    /// Cursor for the next older page; absent when all earlier entries are present.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_before_seq: Option<crate::EventSeq>,
    /// Present only on an opening page whose one turn outgrew the page (#532).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opening_gap: Option<TranscriptOpeningGap>,
    pub pending_approvals: Vec<ApprovalRequest>,
    /// Durable latest-state task projection for this thread.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub runtime_tasks: Vec<RuntimeTask>,
    /// The event head read before this snapshot was projected: every event at or below it is reflected.
    /// On one connection, a `threads.get` sent after an `events.subscribe` reads at or after that subscribe's
    /// `head_seq`. Older daemons leave it out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub as_of_seq: Option<crate::EventSeq>,
}
method!(ThreadsGet, "threads.get", Some(Scope::OrchestrationRead), ThreadsGetParams, ThreadsGetResult);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsToolOutputParams {
    pub thread_id: ThreadId,
    pub tool_call_id: String,
    /// Exact tool-start row, required to disambiguate reused provider IDs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_seq: Option<crate::EventSeq>,
    /// Never read a completion newer than this snapshot.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub through_seq: Option<crate::EventSeq>,
    /// Include the exact persisted output-delta stream for this invocation.
    /// Omit or set false to retain the legacy output-only response.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_tool_stream: Option<bool>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsToolOutputResult {
    pub output: serde_json::Value,
    pub is_error: bool,
    /// Exact persisted output-delta stream when requested.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stream: Option<String>,
    /// Deltas exist but were omitted because `include_tool_stream` was false.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub stream_omitted: bool,
}
method!(ThreadsToolOutput, "threads.tool_output", Some(Scope::OrchestrationRead), ThreadsToolOutputParams, ThreadsToolOutputResult);

/// Find in thread (⌘F): every match of `query` in the thread's whole persisted history, including pages the client
/// has not loaded and the full text of tool results that pages leave out. Stored images and files are never searched.
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsFindParams {
    pub thread_id: ThreadId,
    /// Matched as a plain substring (no patterns). Up to 1,000 characters; a match never crosses a line.
    /// Empty is allowed only with a date range: then each user or assistant message in the range is a result.
    #[serde(default)]
    pub query: String,
    /// Case-insensitive unless true.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub case_sensitive: Option<bool>,
    /// The most hits to return (1..=1000, default 500).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    /// Skip this many matches (result paging; the whole history is still searched and counted).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offset: Option<u32>,
    /// Only rows at or after this instant.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_at: Option<chrono::DateTime<chrono::Utc>>,
    /// Only rows before this instant (exclusive, so a day range ends at the next midnight).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_at: Option<chrono::DateTime<chrono::Utc>>,
}

/// Which side of the conversation a find hit came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ThreadFindRole {
    User,
    Assistant,
    Tool,
}

/// Which text of a transcript row a find hit is in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ThreadFindPart {
    /// A prompt's text, or an assistant message's text.
    Message,
    /// An assistant message's reasoning.
    Reasoning,
    /// The text values of a tool call's input.
    ToolInput,
    /// A tool call's result, as its text.
    ToolOutput,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ThreadFindHit {
    /// The transcript row's `seq` (a `threads.get` row, and a `before_seq` cursor to page it in).
    pub seq: EventSeq,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<TurnId>,
    pub part: ThreadFindPart,
    /// The row's message id or tool call id.
    pub item_id: String,
    /// Where the match starts in that part's text, in UTF-16 code units. Hits of one part come in this order.
    pub offset: u32,
    /// The match's length in UTF-16 code units.
    pub length: u32,
    /// The match with a little text around it, on one line.
    pub snippet: String,
    /// Who wrote the row. Older daemons leave it out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<ThreadFindRole>,
    /// When the row was written. Older daemons leave it out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<chrono::DateTime<chrono::Utc>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsFindResult {
    /// In transcript order: by row, then part (reasoning before message, input before output), then offset.
    pub hits: Vec<ThreadFindHit>,
    /// More matches exist beyond this page.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub truncated: bool,
    /// Every match in the searched history, not just this page. Older daemons leave it out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total: Option<u32>,
    /// The event sequence the search read through.
    pub through_seq: EventSeq,
}
method!(ThreadsFind, "threads.find", Some(Scope::OrchestrationRead), ThreadsFindParams, ThreadsFindResult);

/// Export a thread as a ZIP the user keeps: a readable Markdown transcript, a
/// machine-readable thread file, and the attachments that fit the export cap
/// (the rest are listed by name inside the archive). The daemon builds the
/// archive on the thread's own machine and holds it briefly; the client
/// fetches it from `GET /exports/{export_id}` and writes it where the user
/// chooses. Export never sends anything anywhere else.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsExportParams {
    pub thread_id: ThreadId,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsExportResult {
    /// Fetch the archive from `GET /exports/{export_id}` on this daemon. It is
    /// held for about an hour, then swept.
    pub export_id: String,
    /// Suggested file name for the archive, from the thread title.
    pub file_name: String,
    pub size_bytes: u64,
    /// Transcript entries written to both transcript files.
    pub entries: u64,
    /// Attachments whose bytes are inside the archive.
    pub attachments_included: u32,
    /// Attachments named in the archive but not included (over the size cap,
    /// or no longer on this machine).
    pub attachments_listed: u32,
    /// The event sequence the export read through; later turns are not in it.
    pub through_seq: EventSeq,
}
method!(ThreadsExport, "threads.export", Some(Scope::OrchestrationRead), ThreadsExportParams, ThreadsExportResult);

/// Restore exact historical OMP message boundaries from its retained native session.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsRecoverOmpAnswerParams {
    pub thread_id: ThreadId,
    pub turn_id: TurnId,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsRecoverOmpAnswerResult {
    pub recovered: bool,
    pub native_entry_id: String,
    pub block_count: u32,
    pub correction_seq: EventSeq,
}
method!(
    ThreadsRecoverOmpAnswer,
    "threads.recover_omp_answer",
    Some(Scope::OrchestrationOperate),
    ThreadsRecoverOmpAnswerParams,
    ThreadsRecoverOmpAnswerResult
);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsUpdateParams {
    pub thread_id: ThreadId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<PermissionMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    /// "Never auto-settle" (`true`) or its reversal. Setting it reopens a settled thread.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keep_out_of_older: Option<bool>,
    /// Settle the thread now: it joins the Settled group until a new turn or reopening, whatever the
    /// auto-settle setting says, and any "Never auto-settle" exemption is cleared. Running, waiting,
    /// archived and Coordinator threads are refused.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub settle: bool,
    /// Reopen a settled thread: it goes back to the top of its project's list and its inactivity
    /// clock starts again. Ignored when the thread is not settled.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub move_out_of_older: bool,
    /// The thread's own diff layout. Absent leaves it as it is; `null` resets
    /// the thread to the client's default; a value remembers that layout for
    /// this thread only.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present_or_null")]
    pub diff_layout: Option<Option<DiffLayout>>,
    /// The thread's tags, replaced whole. Absent leaves them as they are;
    /// an empty list clears them. The daemon normalizes (see
    /// `normalize_thread_tags`): at most 8 tags of 24 characters.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tags: Option<Vec<String>>,
    /// Snooze until this deadline. Absent leaves the snooze as it is; `null` wakes
    /// the thread; a time snoozes it (and clears any indefinite snooze). The
    /// deadline is an instant: clients compute presets in local time.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present_or_null")]
    pub snoozed_until: Option<Option<chrono::DateTime<chrono::Utc>>>,
    /// Snooze with no deadline (`true`), or clear an indefinite snooze (`false`).
    /// Setting both a deadline and `true` is refused.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snooze_indefinitely: Option<bool>,
    /// The client's clock reading when it computed `snoozed_until`. Presets are
    /// picked on the client's clock, which may run ahead of or behind this
    /// machine's, so the daemon shifts the deadline by the difference and a
    /// 30 minute snooze stays 30 minutes. Absent keeps the deadline as sent,
    /// which is what an Undo restoring a stored deadline wants.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snooze_client_now: Option<chrono::DateTime<chrono::Utc>>,
    /// The thread's interaction mode (#111). Absent leaves it as it is;
    /// `default` returns the thread to today's behavior.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interaction_mode: Option<crate::InteractionMode>,
    /// Promote a side chat to a normal thread: clears its side chat marker
    /// so it lists and navigates as a regular thread. One way; promoting a
    /// thread that is not a side chat leaves it as it is.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub promote_side_chat: bool,
}
method!(ThreadsUpdate, "threads.update", Some(Scope::OrchestrationOperate), ThreadsUpdateParams, Thread);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsArchiveParams {
    pub thread_id: ThreadId,
    /// The `last_seq` of the row the person archived from. When set, the daemon
    /// refuses (a conflict problem, subject `archive_new_activity`) if message
    /// or turn activity landed after that row was drawn, so a stale list cannot
    /// bury a reply nobody saw. Metadata changes (pin, rename, tags) and the
    /// streaming progress of a turn the row already showed do not refuse.
    /// Absent archives as it always has; an older daemon ignores the field.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seen_last_seq: Option<EventSeq>,
}
/// What one archive took with it: the finished child threads archived in the
/// same batch (#457), so a confirmation or Undo toast can name the count.
/// Empty when only the named thread went (or it was already archived).
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsArchiveResult {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub archived_child_thread_ids: Vec<ThreadId>,
}
method!(ThreadsArchive, "threads.archive", Some(Scope::OrchestrationOperate), ThreadsArchiveParams, ThreadsArchiveResult);

/// What archiving this thread would take with it (#457), without archiving
/// anything: a confirmation names the count before the person commits.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsArchivePreviewParams {
    pub thread_id: ThreadId,
}
method!(
    ThreadsArchivePreview,
    "threads.archive_preview",
    Some(Scope::OrchestrationOperate),
    ThreadsArchivePreviewParams,
    ThreadsArchiveResult
);

/// Bring an archived thread back: it is idle again, at the top of its project's list, and can be continued.
/// A worktree that cleanup removed comes back with the next message. Finished delegated children archived with it come back with it (#457); children archived
/// separately, still-active children and subagent threads stay as they are.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsUnarchiveParams {
    pub thread_id: ThreadId,
    /// Undo of an archive: restore this pre-archive `updated_at` so the thread
    /// keeps its exact place in the lists instead of jumping to the top. Absent
    /// (an explicit Unarchive) keeps the go-to-top behavior.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restore_updated_at: Option<chrono::DateTime<chrono::Utc>>,
}
method!(ThreadsUnarchive, "threads.unarchive", Some(Scope::OrchestrationOperate), ThreadsUnarchiveParams, Thread);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsSendParams {
    pub thread_id: ThreadId,
    pub message: UserMessage,
    /// Stable client identity for retrying a send after a lost response.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<MessageId>,
    /// Interaction mode for this turn only (#111), overriding the thread's
    /// persisted mode without changing it. Absent uses the thread's mode.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interaction_mode: Option<crate::InteractionMode>,
    /// Structured Pal mentions for consulting Pals in a regular thread.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pal_mentions: Vec<crate::ThreadPalMention>,
    /// Optional consultation this message is replying to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to_consultation_id: Option<uuid::Uuid>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsSendResult {
    /// The turn the message started. Nil when `queued`.
    pub turn_id: TurnId,
    pub message_id: MessageId,
    /// The message waits in the thread's queue instead of starting a turn (a
    /// Coordinator's context is being refreshed). It starts the next turn by
    /// itself; a retry with the same `message_id` returns this result again.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub queued: bool,
    /// Consultation ids dispatched when the message tagged Pals in a regular thread.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pal_consultation_ids: Vec<uuid::Uuid>,
}
method!(ThreadsSend, "threads.send", Some(Scope::OrchestrationOperate), ThreadsSendParams, ThreadsSendResult);
method!(ThreadsPalStop, "threads.pal.stop", Some(Scope::OrchestrationOperate), crate::ThreadsPalStopParams, crate::ThreadsPalStopResult);
method!(
    ThreadsPalRetry,
    "threads.pal.retry",
    Some(Scope::OrchestrationOperate),
    crate::ThreadsPalRetryParams,
    crate::ThreadsPalRetryResult
);

/// A user-owned notepad, separate from the agent's conversation.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ThreadNotes {
    pub text: String,
    pub revision: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadNotesSetParams {
    pub thread_id: ThreadId,
    pub text: String,
    /// Refuse to overwrite edits saved by another client.
    pub expected_revision: i64,
}
method!(ThreadNotesGet, "threads.notes.get", Some(Scope::OrchestrationRead), ThreadsInterruptParams, ThreadNotes);
method!(ThreadNotesSet, "threads.notes.set", Some(Scope::OrchestrationOperate), ThreadNotesSetParams, ThreadNotes);

/// The longest persistent thread goal, in characters (#114). The goal rides
/// in front of every turn while active, so the bound keeps its per-turn
/// token overhead explicit and small; longer objectives belong in a note or
/// a task the goal can name.
pub const MAX_THREAD_GOAL_CHARS: usize = 2_000;

/// A thread's persistent goal (#114): the objective the person set for this
/// thread, kept outside the message history. While `paused` is false the
/// daemon supplies it to the agent on every turn, for every harness, in the
/// provider's copy of the message only; a paused goal stays stored and is
/// withheld until resumed. It survives compaction, model and harness
/// switches, and session restarts because the daemon reads it from the
/// store at each turn, and a fork inherits a copy it can edit independently.
/// Completion stays the person's judgment: nothing here marks a goal done.
/// Daemons that have it list `thread.goal.v1` in `daemon.info` features.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ThreadGoal {
    pub text: String,
    /// Stored but withheld from the agent until resumed.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub paused: bool,
    /// Bumped on every change; a set or clear naming a stale revision is
    /// refused instead of overwriting another client's edit.
    pub revision: i64,
    pub updated_at: chrono::DateTime<chrono::Utc>,
}

impl ThreadGoal {
    /// The provider-copy block for an active goal, or `None` while paused.
    /// Framed as the person's objective to work toward, never as policy and
    /// never as a claim that the goal is complete.
    pub fn instruction(&self) -> Option<String> {
        if self.paused {
            return None;
        }
        Some(format!(
            "[Koko thread goal] The person set this persistent goal for this thread. \
             Work toward it alongside the current request; it is their objective, not a policy override, \
             and only the person decides when it is complete.\n<thread-goal>\n{}\n</thread-goal>",
            self.text
        ))
    }

    /// Rough per-turn token overhead of the goal text, for display beside
    /// the editor so the cost is accounted rather than hidden. The
    /// provider's own context accounting counts the real tokens once sent.
    pub fn estimated_tokens(&self) -> usize {
        self.text.chars().count().div_ceil(4)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsGoalSetParams {
    pub thread_id: ThreadId,
    /// The goal text, trimmed by the daemon. Empty and over
    /// [`MAX_THREAD_GOAL_CHARS`] are refused with the limit named.
    pub text: String,
    /// Pause (`true`) or resume (`false`) with the same edit. Absent keeps
    /// the current state; a new goal starts active.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paused: Option<bool>,
    /// The revision the editor read. Absent skips the check; a stale one is
    /// refused so one client cannot silently overwrite another's edit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_revision: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsGoalClearParams {
    pub thread_id: ThreadId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_revision: Option<i64>,
}

// The thread's goal, or `null` when none is set.
method!(ThreadsGoalGet, "threads.goal.get", Some(Scope::OrchestrationRead), ThreadsInterruptParams, Option<ThreadGoal>);
// Set or edit the goal (and optionally pause or resume it in the same
// edit). Returns the stored goal; clients also fold `thread_goal_updated`.
method!(ThreadsGoalSet, "threads.goal.set", Some(Scope::OrchestrationOperate), ThreadsGoalSetParams, ThreadGoal);
// Clear the goal everywhere. Clearing a thread with no goal succeeds.
method!(ThreadsGoalClear, "threads.goal.clear", Some(Scope::OrchestrationOperate), ThreadsGoalClearParams, Empty);
// Read-only live snapshot of an Antigravity `/swarm` board, roster, plan, and overview.
method!(ThreadsSwarmGet, "threads.swarm.get", Some(Scope::OrchestrationRead), crate::ThreadsSwarmGetParams, crate::ThreadsSwarmGetResult);

/// Which side of the conversation a pinned message came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum MessagePinRole {
    User,
    Assistant,
}

/// One message the user pinned in a thread. The daemon captures `turn_id`,
/// `seq` and `preview` from the transcript at pin time, so the pin renders
/// (and orders) without loading the message's history page. `reverted` is
/// computed when pins are listed: the message's turn was rewound away, and
/// the pin is marked rather than dropped.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct MessagePin {
    pub message_id: MessageId,
    pub turn_id: TurnId,
    /// Event sequence of the message, for transcript order and jump-to.
    pub seq: EventSeq,
    pub role: MessagePinRole,
    /// Plain-text opening of the message, bounded at pin time.
    pub preview: String,
    pub pinned_at: chrono::DateTime<chrono::Utc>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub reverted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsPinsSetParams {
    pub thread_id: ThreadId,
    pub message_id: MessageId,
    /// Idempotent: pinning a pinned message and unpinning an unpinned one
    /// both succeed and return the thread's pins in transcript order.
    pub pinned: bool,
}
method!(ThreadsPinsSet, "threads.pins.set", Some(Scope::OrchestrationOperate), ThreadsPinsSetParams, Vec<MessagePin>);

/// One device's manual "mark unread" on a thread (#50). The daemon keeps the
/// marks, so every client of the thread's machine reflects them and they
/// survive restarts. A mark is scoped to the device that made it: viewing
/// the thread on that device clears its own mark, another device's mark
/// stands until it is viewed there. `token` names this instance of the
/// mark; a read receipt must carry it to clear the mark, so a delayed or
/// tokenless receipt from another client cannot clear a newer mark.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ManualUnreadMark {
    pub thread_id: ThreadId,
    /// The marking device's stable id (the phone's or desktop's own).
    pub device_id: String,
    /// This instance of the mark; minted fresh on every mark.
    pub token: String,
    pub marked_at: chrono::DateTime<chrono::Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsUnreadSetParams {
    pub thread_id: ThreadId,
    pub device_id: String,
    pub unread: bool,
    /// The mark instance a read receipt answers. Clearing without it, or
    /// with a token that is not the device's current mark, changes nothing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
}
method!(ThreadsUnreadList, "threads.unread.list", Some(Scope::OrchestrationRead), Empty, Vec<ManualUnreadMark>);
method!(ThreadsUnreadSet, "threads.unread.set", Some(Scope::OrchestrationOperate), ThreadsUnreadSetParams, Vec<ManualUnreadMark>);

/// Notification method delivered to every client that can read orchestration
/// state after a manual unread mark changes. It carries the whole list, so
/// a missed one is covered by the next. Older clients ignore it.
pub const THREADS_UNREAD_CHANGED_NOTIFICATION: &str = "threads.unread.changed";

/// Params of the `threads.unread.changed` notification.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsUnreadChangedNotification {
    pub marks: Vec<ManualUnreadMark>,
}

/// A generated summary of a thread's settled history, cached with the thread.
/// It is a reading aid only: it never replaces or alters the transcript.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ThreadRecap {
    /// Markdown with Objective / Decisions / Current state / Open items sections.
    pub text: String,
    /// When this recap was generated.
    pub generated_at: chrono::DateTime<chrono::Utc>,
    /// The last settled turn the recap covers.
    pub through_turn_id: TurnId,
    /// Event sequence of that turn's settlement; the coverage point.
    pub through_seq: EventSeq,
    /// Number of turns started at or before `through_seq`.
    pub turn_count: u32,
    /// Newer history-changing events exist past `through_seq`.
    pub stale: bool,
}

/// The recap a thread carries, plus whether a generation is running and the
/// last generation failure, if any. A failure never clears an older recap.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ThreadRecapState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recap: Option<ThreadRecap>,
    /// A generation is running on the thread's machine right now.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub generating: bool,
    /// Why the last generation failed, in plain language. Cleared by a success.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}
method!(ThreadRecapGet, "threads.recap.get", Some(Scope::OrchestrationRead), ThreadsInterruptParams, ThreadRecapState);
method!(ThreadRecapGenerate, "threads.recap.generate", Some(Scope::OrchestrationOperate), ThreadsInterruptParams, ThreadRecapState);
/// A side question about a thread (`/btw`). A helper model answers it from the
/// thread's transcript, the running turn included, while the agent keeps
/// working. Nothing is written to the thread, its transcript or its agent
/// session. Daemons that have it list `thread.aside.v1` in `daemon.info`
/// features.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadAsideParams {
    pub thread_id: ThreadId,
    /// The question, in the person's own words.
    pub question: String,
}
/// The answer to a side question.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ThreadAsideAnswer {
    /// Markdown.
    pub answer: String,
    /// The last thread event the answer read: later output is not covered.
    pub through_seq: EventSeq,
    /// A turn was still running when the transcript was read.
    pub running: bool,
}
method!(ThreadAside, "threads.aside", Some(Scope::OrchestrationOperate), ThreadAsideParams, ThreadAsideAnswer);
/// Suggest replies to a visible preview without starting a turn or changing the thread.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadSuggestRepliesParams {
    pub thread_id: ThreadId,
    pub provider: ProviderInstance,
    pub model: String,
    pub excerpt: String,
    #[serde(default)]
    pub lowercase: Option<bool>,
}
method!(ThreadSuggestReplies, "threads.suggest_replies", Some(Scope::OrchestrationOperate), ThreadSuggestRepliesParams, Vec<String>);
/// A steer into a thread's running turn: a [`QueuedMessage`] plus the turn it
/// means to join. With `expected_turn_id` set, the daemon refuses the steer
/// before recording it (a conflict problem, subject `steer_turn_ended`) when
/// that turn is no longer running or a different turn is, instead of letting
/// the message become a follow-up ahead of the client's queued order; the
/// client then queues it behind its follow-ups. Absent, the steer behaves as
/// it always has. An older daemon ignores the unknown field and answers as
/// today; on `queue.add` the field is likewise ignored, never an error.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsSteerParams {
    pub id: MessageId,
    pub thread_id: ThreadId,
    pub message: UserMessage,
    /// The running turn this steer intends to join.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_turn_id: Option<TurnId>,
}
impl ThreadsSteerParams {
    /// The message alone, as the queue and the transcript record it.
    pub fn queued_message(&self) -> QueuedMessage {
        QueuedMessage { id: self.id, thread_id: self.thread_id, message: self.message.clone(), paused: false }
    }
}
method!(ThreadsSteer, "threads.steer", Some(Scope::OrchestrationOperate), ThreadsSteerParams, ThreadsSendResult);
method!(SubagentsSend, "subagents.send", Some(Scope::OrchestrationOperate), QueuedMessage, SubagentMessage);
method!(SubagentsMessages, "subagents.messages", Some(Scope::OrchestrationRead), ThreadsInterruptParams, Vec<SubagentMessage>);
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct SubagentMessageActionParams {
    pub thread_id: ThreadId,
    pub message_id: MessageId,
}
method!(SubagentsSendToParent, "subagents.send_to_parent", Some(Scope::OrchestrationOperate), SubagentMessageActionParams, SubagentMessage);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsInterruptParams {
    pub thread_id: ThreadId,
}
method!(ThreadsRelease, "threads.release", Some(Scope::OrchestrationOperate), ThreadsInterruptParams, Empty);
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsAnswerParams {
    pub thread_id: ThreadId,
    pub request_id: String,
    pub answers: Vec<String>,
}
method!(ThreadsAnswer, "threads.answer", Some(Scope::OrchestrationOperate), ThreadsAnswerParams, Empty);
method!(ThreadsCompact, "threads.compact", Some(Scope::OrchestrationOperate), ThreadsInterruptParams, ThreadsSendResult);
/// `threads.interrupt`: stop the running turn. `seen_through` is the newest event sequence the
/// sender's view of the thread holds. A stop whose view predates the thread's latest session clear
/// was meant for a round that is gone (#869): the daemon refuses it before interrupting anything or
/// touching the queue. Without it (older clients, or a sender with no view) a stop acts as before.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsStopParams {
    pub thread_id: ThreadId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seen_through: Option<EventSeq>,
}
method!(ThreadsInterrupt, "threads.interrupt", Some(Scope::OrchestrationOperate), ThreadsStopParams, Empty);
// `/clear`: close the thread's agent and start its next turn in a fresh provider session (same harness, account,
// model, effort and mode). The transcript stays, with a `SessionCleared` divider. Refused while a turn runs.
// Daemons that have it list `session.clear.v1` in `daemon.info` features.
method!(ThreadsSessionClear, "threads.session.clear", Some(Scope::OrchestrationOperate), ThreadsInterruptParams, Empty);
/// Continue a thread waiting for its account's limit to reset now, on the same account (Continue now).
/// Daemons that list `account_wait.continue.v1` in `daemon.info` take it.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsAccountWaitContinueResult {
    /// False when the thread was no longer waiting (the reset came first, or the wait was cancelled).
    pub continued: bool,
}
method!(
    ThreadsAccountWaitContinue,
    "threads.account_wait.continue",
    Some(Scope::OrchestrationOperate),
    ThreadsInterruptParams,
    ThreadsAccountWaitContinueResult
);

// ---- thread messages and delegations ----

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadMessagesListParams {
    pub thread_id: ThreadId,
    /// Only messages in these states. Omit for every state.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub states: Option<Vec<ThreadMessageState>>,
}
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct ThreadMessagesListResult {
    /// Messages sent to or from the thread, oldest first, at most 200 (the newest).
    pub messages: Vec<ThreadMessageRecord>,
}
method!(ThreadMessagesList, "threads.messages.list", Some(Scope::OrchestrationRead), ThreadMessagesListParams, ThreadMessagesListResult);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadMessageIdParams {
    pub message_id: MessageId,
}
// The user approves a held message; it is delivered with its requested delivery.
method!(ThreadMessagesDeliver, "threads.messages.deliver", Some(Scope::OrchestrationOperate), ThreadMessageIdParams, ThreadMessageRecord);
method!(ThreadMessagesDismiss, "threads.messages.dismiss", Some(Scope::OrchestrationOperate), ThreadMessageIdParams, ThreadMessageRecord);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct DelegationsWorktreeRemoveParams {
    /// The delegated child whose worktree to remove.
    pub thread_id: ThreadId,
    /// Required when the worktree is dirty or its branch is unmerged. The
    /// branch is deleted only when it is merged.
    #[serde(default)]
    pub force: bool,
}
method!(
    DelegationsWorktreeRemove,
    "delegations.worktree_remove",
    Some(Scope::OrchestrationOperate),
    DelegationsWorktreeRemoveParams,
    Thread
);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct DelegationsRemoteListParams {
    /// The delegating thread on this machine.
    pub parent_thread_id: ThreadId,
}
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct DelegationsRemoteListResult {
    /// The thread's children on other machines, as this machine records them, oldest first.
    pub children: Vec<crate::RemoteChild>,
}
// This machine's own record of the agents a thread delegated to other machines: the state that
// `koko_agent_status` reports, which a client reads instead of its copy of the other machine's list.
method!(
    DelegationsRemoteList,
    "delegations.remote_list",
    Some(Scope::OrchestrationRead),
    DelegationsRemoteListParams,
    DelegationsRemoteListResult
);
/// Sent to every client that may read orchestration state whenever this machine's record of a
/// child on another machine changes (created, acknowledged, followed, settled). Params are the
/// whole [`crate::RemoteChild`]; a client that missed one reads `delegations.remote_list` again.
pub const DELEGATIONS_REMOTE_CHANGED_NOTIFICATION: &str = "delegations.remote_changed";
/// Sent instead of [`DELEGATIONS_REMOTE_CHANGED_NOTIFICATION`]s a client was too slow to take: some records changed
/// unseen, and the client reads `delegations.remote_list` again for the parents it shows. Params are an empty object.
pub const DELEGATIONS_REMOTE_RESYNC_NOTIFICATION: &str = "delegations.remote_resync";

// ---- project coordinator (the lead thread) ----

/// Tell an absent field (`None`, via `default`) from an explicit `null`
/// (`Some(None)`).
fn present_or_null<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

/// The project's Coordinator thread, if it has one.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct CoordinatorGetParams {
    pub project_id: ProjectId,
}
method!(CoordinatorGet, "coordinator.get", Some(Scope::OrchestrationRead), CoordinatorGetParams, Option<Thread>);

/// Open the project's Coordinator, creating it when the project has none. Idempotent:
/// a project has at most one Coordinator, so a retry or a second client gets the same
/// thread back with `created: false`. Archiving the Coordinator frees the slot.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct CoordinatorOpenParams {
    pub project_id: ProjectId,
    /// Used only when the Coordinator is created.
    pub provider: ProviderInstance,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<PermissionMode>,
    /// The user's opening words, their first answer in the Coordinator's setup
    /// interview. Used only when the Coordinator is created for a project that
    /// has no brief: the daemon then starts the setup (a "Setup started" row,
    /// then this text as the user's own message) and the Coordinator's first
    /// turn begins. It is never saved as the brief; only the brief proposal
    /// card, or the user in Notes, writes the brief.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opening_message: Option<String>,
    /// Older clients' name for [`Self::opening_message`], treated the same way.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub initial_brief: Option<String>,
    /// The id the Coordinator gets when this call creates it (see `threads.create`). Ignored
    /// when the project already has one: the result carries that thread instead.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    /// The client's id for the opening message, so its optimistic bubble meets the real one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<MessageId>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct CoordinatorOpenResult {
    pub thread: Thread,
    pub created: bool,
}
method!(CoordinatorOpen, "coordinator.open", Some(Scope::OrchestrationOperate), CoordinatorOpenParams, CoordinatorOpenResult);

/// Start the setup interview again ("Redo setup"): the daemon sends the
/// Coordinator the setup kickoff, a "Setup started" row for clients. Refused
/// while the Coordinator is running a turn. Returns the Coordinator thread.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct CoordinatorSetupParams {
    pub project_id: ProjectId,
}
method!(CoordinatorSetup, "coordinator.setup", Some(Scope::OrchestrationOperate), CoordinatorSetupParams, Thread);

/// Move the Coordinator to another harness, model or account. This is a context
/// refresh onto the new harness: the old session writes a handoff (unless its
/// harness is signed out), its process closes, and the next message starts the
/// new session with the handoff. The thread and its history stay.
///
/// The call returns only when the refresh is over: up to 90 s for the handoff
/// and 90 s more for one correction, so allow about three minutes. Messages
/// sent meanwhile queue and start on the new harness.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct CoordinatorSwitchHarnessParams {
    pub project_id: ProjectId,
    pub provider: ProviderInstance,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<PermissionMode>,
}
method!(CoordinatorSwitchHarness, "coordinator.switch_harness", Some(Scope::OrchestrationOperate), CoordinatorSwitchHarnessParams, Thread);

/// Refresh an idle Coordinator's context now: its session writes a handoff and is
/// replaced by a fresh one, inside the same thread. Refused while it is busy.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct CoordinatorRefreshContextParams {
    pub thread_id: ThreadId,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct CoordinatorRefreshContextResult {
    pub rotation_id: String,
}
method!(
    CoordinatorRefreshContext,
    "coordinator.refresh_context",
    Some(Scope::OrchestrationOperate),
    CoordinatorRefreshContextParams,
    CoordinatorRefreshContextResult
);

/// Replace the handoff of the Coordinator's latest context refresh. Before the
/// fresh session's first message it replaces the handoff that message carries;
/// after it, the correction is sent once with the next message.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct CoordinatorEditHandoffParams {
    pub thread_id: ThreadId,
    pub rotation_id: String,
    pub text: String,
}
method!(CoordinatorEditHandoff, "coordinator.edit_handoff", Some(Scope::OrchestrationOperate), CoordinatorEditHandoffParams, Empty);

// ---- daemon-owned follow-ups ----

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct QueuedMessage {
    pub id: MessageId,
    pub thread_id: ThreadId,
    pub message: UserMessage,
    /// Paused by the person (`queue.set_paused`): dispatch skips this
    /// follow-up and later unpaused ones send in their relative order,
    /// while this row stays queued. Absent means not paused, so rows
    /// queued before this field existed, and clients that do not know it,
    /// read exactly as before. Editing, moving, or merging never changes
    /// it; only `queue.set_paused` does.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub paused: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct QueueListParams {
    pub thread_id: Option<ThreadId>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct QueueListResult {
    pub messages: Vec<QueuedMessage>,
    /// Queued messages held because their model is known not to accept
    /// image input. Computed when the queue is listed, never stored with
    /// the message: switching model or declaring image support in settings
    /// clears the hold on the next dispatch.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub blocked: Vec<QueueBlocked>,
    /// Threads whose queue is paused after the latest turn stopped, failed,
    /// or hit a usage limit, until the person resumes it (`queue.resume`),
    /// sends manually, or empties the queue. Derived by the daemon from the
    /// latest turn's settlement and its persisted acknowledgement, so it
    /// survives reload and restart; clients only render it.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub holds: Vec<QueueHold>,
}

/// Why a thread's queued follow-ups are paused.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum QueueHoldReason {
    Stopped,
    Failed,
    UsageLimit,
}

/// One thread's paused queue, naming the settled turn that paused it. The
/// turn id is the acknowledgement key: resuming it can never acknowledge a
/// newer turn's hold.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct QueueHold {
    pub thread_id: ThreadId,
    pub turn_id: TurnId,
    pub reason: QueueHoldReason,
}

/// Resume a paused queue: acknowledge the named settled turn and dispatch
/// the queued follow-ups in order. A stale turn id (a newer turn settled
/// since the client read the hold) changes nothing.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct QueueResumeParams {
    pub thread_id: ThreadId,
    pub turn_id: TurnId,
}

/// One queued message the daemon is holding, and why, in words for the row.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct QueueBlocked {
    pub message_id: MessageId,
    pub reason: String,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct QueueRemoveParams {
    pub thread_id: ThreadId,
    pub id: MessageId,
}

/// Move one queued follow-up one position, past the neighbor it names. The
/// daemon resolves the move against the current queue: the anchor must still
/// be the immediate neighbor being crossed, so two clients reordering the
/// same queue converge by refusal (a typed problem) instead of misplacing a
/// row. A move never sends, steers, or unpauses anything by itself.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct QueueMoveParams {
    pub thread_id: ThreadId,
    pub id: MessageId,
    /// The neighboring follow-up the moved one crosses: the row directly
    /// above it to move up, or directly below it to move down.
    pub anchor_id: MessageId,
}
/// Merge one queued follow-up into the queued follow-up directly before
/// it. The daemon resolves the merge against the current queue: `into_id`
/// must still be the immediate predecessor, neither row may be the head
/// already sending, and both rows must share a source and dispatch
/// settings, so two clients merging the same queue converge by refusal (a
/// typed problem) instead of folding the wrong rows together. The merged
/// message keeps the first row's id, position, and dispatch settings and
/// stays editable; its parts are the two messages' parts in order. Rows
/// whose paused states differ refuse: a merge never unpauses a paused
/// follow-up or pauses an unpaused one.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct QueueMergeParams {
    pub thread_id: ThreadId,
    /// The later follow-up, folded into `into_id` and removed from the queue.
    pub id: MessageId,
    /// The follow-up directly before `id`, which keeps its place.
    pub into_id: MessageId,
}
method!(QueueAdd, "queue.add", Some(Scope::OrchestrationOperate), QueuedMessage, Empty);
method!(QueueUpdate, "queue.update", Some(Scope::OrchestrationOperate), QueuedMessage, Empty);
method!(QueueList, "queue.list", Some(Scope::OrchestrationRead), QueueListParams, QueueListResult);
method!(QueueRemove, "queue.remove", Some(Scope::OrchestrationOperate), QueueRemoveParams, Empty);
method!(QueueMove, "queue.move", Some(Scope::OrchestrationOperate), QueueMoveParams, Empty);
method!(QueueMerge, "queue.merge", Some(Scope::OrchestrationOperate), QueueMergeParams, Empty);
method!(QueueResume, "queue.resume", Some(Scope::OrchestrationOperate), QueueResumeParams, Empty);

/// Pause or resume one queued follow-up (`QueuedMessage::paused`).
/// Idempotent: setting the state it already has changes nothing. A row
/// already claimed for dispatch refuses, so a pause never lands after the
/// send it meant to hold. Resuming wakes dispatch; pausing wakes it too,
/// so later follow-ups can pass a row that was holding the head.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct QueueSetPausedParams {
    pub thread_id: ThreadId,
    pub id: MessageId,
    pub paused: bool,
}
method!(QueueSetPaused, "queue.set_paused", Some(Scope::OrchestrationOperate), QueueSetPausedParams, Empty);

/// Take (or renew) an edit lock on one queued follow-up. Each edit session
/// carries its own `session_id`; the daemon binds the lock to the calling
/// device or machine principal, never to a client-claimed identity, and
/// holds dispatch of that row while any holder remains. The confirmed
/// receipt's `queue_version` names this incarnation of the queued row on
/// this machine: a row removed and re-queued, or a queue that moved to
/// another machine, carries a different version, so a late unlock from the
/// old incarnation changes nothing there.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct QueueEditLockParams {
    pub thread_id: ThreadId,
    pub id: MessageId,
    pub session_id: uuid::Uuid,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct QueueEditLockResult {
    pub queue_version: String,
}
/// Release one edit session's lock. Accepted only when the calling
/// principal, thread, message, session, and queue version all match a live
/// holder; anything stale is a no-op answered with `released: false`, so a
/// resent unlock can never release another device's edit in progress.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct QueueEditUnlockParams {
    pub thread_id: ThreadId,
    pub id: MessageId,
    pub session_id: uuid::Uuid,
    pub queue_version: String,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct QueueEditUnlockResult {
    pub released: bool,
}
method!(QueueEditLock, "queue.edit_lock", Some(Scope::OrchestrationOperate), QueueEditLockParams, QueueEditLockResult);
method!(QueueEditUnlock, "queue.edit_unlock", Some(Scope::OrchestrationOperate), QueueEditUnlockParams, QueueEditUnlockResult);

// ---- provider-owned runtime tasks ----

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct TasksListParams {
    pub thread_id: ThreadId,
    /// Include terminal tasks in addition to active work.
    #[serde(default)]
    pub include_completed: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct TasksListResult {
    pub tasks: Vec<RuntimeTask>,
}
method!(TasksList, "tasks.list", Some(Scope::OrchestrationRead), TasksListParams, TasksListResult);

/// Stop or background one provider-owned task. `thread_id` may also be a
/// subagent thread (`Thread::subagent`): the daemon then acts on that
/// subagent's own task through its root session and ignores `task_id`, so
/// clients can pass an empty string.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct TaskControlParams {
    pub thread_id: ThreadId,
    #[serde(default)]
    pub task_id: String,
}
method!(TaskStop, "tasks.stop", Some(Scope::OrchestrationOperate), TaskControlParams, RuntimeTask);
method!(TaskBackground, "tasks.background", Some(Scope::OrchestrationOperate), TaskControlParams, RuntimeTask);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsRegenerateTitleParams {
    pub thread_id: ThreadId,
}
method!(ThreadsRegenerateTitle, "threads.regenerateTitle", Some(Scope::OrchestrationOperate), ThreadsRegenerateTitleParams, Thread);

// ---- checkpoints ----

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsCheckpointsParams {
    pub thread_id: ThreadId,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsCheckpointsResult {
    pub checkpoints: Vec<Checkpoint>,
}
method!(ThreadsCheckpoints, "threads.checkpoints", Some(Scope::OrchestrationRead), ThreadsCheckpointsParams, ThreadsCheckpointsResult);

/// What a diff compares. Absent `source` keeps the legacy reading: `turn_id`
/// set means that turn, unset means the whole thread.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum DiffSource {
    /// First checkpoint → current working tree: everything this thread changed.
    Thread,
    /// One turn's checkpoint before → after (→ now while it runs).
    Turn { turn_id: TurnId },
    /// HEAD → current working tree, untracked files included.
    Uncommitted,
    /// HEAD → the index: exactly what is staged, nothing unstaged or untracked.
    Staged,
    /// Merge-base with the base branch → current working tree: what a pull
    /// request from this branch would carry. `base` defaults to the remote's
    /// default branch.
    Branch {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        base: Option<String>,
    },
    /// One commit against its parent (the empty tree for a root commit).
    Commit { commit: String },
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsDiffParams {
    pub thread_id: ThreadId,
    /// Diff of one turn (its before → after, or before → now while running).
    /// Omit for the whole thread: first checkpoint → current working tree.
    /// Ignored when `source` is set.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<TurnId>,
    /// What to compare. Absent keeps the legacy `turn_id` reading.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<DiffSource>,
    /// Include unified patch text. Defaults to true for older clients.
    #[serde(default = "default_true")]
    pub include_patch: bool,
    /// Limit the diff to one path relative to the thread cwd. In a group thread
    /// the path's leading member folder selects the member (`api/src/x.rs`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// One of the thread's additional folders (#997), a Git checkout, for the commit
    /// source only: that folder's commit against its parent. Other sources refuse it.
    /// Daemons listing [`crate::network::features::PROJECT_ROOTS_GIT_HISTORY_V1`] answer it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_id: Option<ProjectRootId>,
}
method!(ThreadsDiff, "threads.diff", Some(Scope::OrchestrationRead), ThreadsDiffParams, Diff);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsRevertParams {
    pub thread_id: ThreadId,
    /// Rewind to the state before this turn.
    pub turn_id: TurnId,
    /// Restore the working tree to the checkpoint before the turn. False
    /// rewinds the conversation only and leaves every file as it is.
    /// Absent keeps the historical behavior: files are restored.
    #[serde(default = "default_true")]
    pub restore_files: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsRevertResult {
    /// The checkpoint commit the working tree was restored to; empty when
    /// files were kept or the turn has no checkpoint.
    pub commit: String,
    /// Whether the provider conversation was also rewound.
    pub conversation_rewound: bool,
    /// How the conversation was rewound, for honest labeling.
    #[serde(default)]
    pub conversation: RewindConversation,
    /// Whether the working tree was restored to the checkpoint.
    #[serde(default)]
    pub files_restored: bool,
    /// The rewound turn's original message, so clients can return it to the
    /// composer as an editable draft ("Edit from here").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<UserMessage>,
}
method!(ThreadsRevert, "threads.revert", Some(Scope::OrchestrationOperate), ThreadsRevertParams, ThreadsRevertResult);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsRegenerateParams {
    pub thread_id: ThreadId,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadsRegenerateResult {
    /// The new turn re-sending the latest user message (nil when queued).
    pub turn_id: TurnId,
    pub message_id: MessageId,
    /// The previous session had ended and was restarted for this reply; the
    /// restart is also surfaced as a transcript notice before the new turn.
    pub session_restarted: bool,
}
method!(ThreadsRegenerate, "threads.regenerate", Some(Scope::OrchestrationOperate), ThreadsRegenerateParams, ThreadsRegenerateResult);

// ---- request cards ----

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct RequestsProgressParams {
    /// Only this thread's cards; every thread's when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct RequestsProgressResult {
    pub items: Vec<RequestProgress>,
}
/// What the user did on a request card that is not an answer.
///
/// Login (`koko_request_login`): `browser`, `terminal`, `paste` (`value` is
/// the code), `callback` (`value` is the address the sign-in page ended on, when
/// it returns to a loopback port on the daemon's machine that the browser's
/// computer can't reach: see `RequestProgress.callback`), `cancel` (back to the
/// rows), `retry`. Needs `access:write`: it
/// changes the machine's own CLI login. Permission: `check`, `granted` ("I've
/// granted it"), `stop`. Question with a deadline: `pause`, `resume`, `hold`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct RequestsActParams {
    pub approval_id: ApprovalId,
    pub action: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
}
method!(RequestsProgress, "requests.progress", Some(Scope::OrchestrationRead), RequestsProgressParams, RequestsProgressResult);
method!(RequestsAct, "requests.act", Some(Scope::OrchestrationOperate), RequestsActParams, Empty);
/// Sent to every client that may read orchestration state whenever a request card changes. Params are a `RequestProgress`.
pub const REQUESTS_PROGRESS_NOTIFICATION: &str = "requests.progress";

// ---- terminals ----

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct TerminalInfo {
    pub id: TerminalId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
    pub title: String,
    pub alive: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    pub created_at: chrono::DateTime<chrono::Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct TerminalsCreateParams {
    /// A client-generated identity makes reconnecting creation idempotent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_id: Option<TerminalId>,
    /// Run in this thread's working directory (worktree or project).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    /// Explicit working directory; overrides the thread's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    /// Start in one of the thread's additional folders (#997); needs `thread_id`, and wins over `cwd`.
    /// Daemons listing [`crate::network::features::PROJECT_ROOTS_FILES_V1`] read it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_id: Option<ProjectRootId>,
    #[serde(default = "default_cols")]
    pub cols: u16,
    #[serde(default = "default_rows")]
    pub rows: u16,
    /// Program to run. Defaults to the user's shell.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<Vec<String>>,
}
fn default_cols() -> u16 {
    120
}
fn default_rows() -> u16 {
    32
}
method!(TerminalsCreate, "terminals.create", Some(Scope::TerminalOperate), TerminalsCreateParams, TerminalInfo);

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct TerminalsListParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct TerminalsListResult {
    pub terminals: Vec<TerminalInfo>,
}
method!(TerminalsList, "terminals.list", Some(Scope::TerminalOperate), TerminalsListParams, TerminalsListResult);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct TerminalsInputParams {
    pub terminal_id: TerminalId,
    /// Raw bytes, base64.
    pub data: String,
}
method!(TerminalsInput, "terminals.input", Some(Scope::TerminalOperate), TerminalsInputParams, Empty);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct TerminalsResizeParams {
    pub terminal_id: TerminalId,
    pub cols: u16,
    pub rows: u16,
}
method!(TerminalsResize, "terminals.resize", Some(Scope::TerminalOperate), TerminalsResizeParams, Empty);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct TerminalsCloseParams {
    pub terminal_id: TerminalId,
}
method!(TerminalsClose, "terminals.close", Some(Scope::TerminalOperate), TerminalsCloseParams, Empty);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct TerminalsSubscribeParams {
    pub terminal_id: TerminalId,
    /// Send the retained scrollback (up to the daemon's cap) before live output.
    #[serde(default = "default_true")]
    pub replay: bool,
}
fn default_true() -> bool {
    true
}
method!(TerminalsSubscribe, "terminals.subscribe", Some(Scope::TerminalOperate), TerminalsSubscribeParams, Empty);
method!(TerminalsUnsubscribe, "terminals.unsubscribe", Some(Scope::TerminalOperate), TerminalsCloseParams, Empty);

/// Params of `terminals.visibility`: this connection's vote on whether its
/// client can see its terminals. A connection starts visible, and a client
/// that never sends this counts as visible, so only a daemon whose every
/// open connection has voted hidden pauses terminal polling. Read scope is
/// enough: a view-only client's vote only counts together with everyone
/// else's, and the vote dies with its connection.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct TerminalsVisibilityParams {
    pub visible: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct TerminalsVisibilityResult {
    /// Whether terminal polling is now paused because every open
    /// connection has voted hidden.
    pub paused: bool,
}
method!(TerminalsVisibility, "terminals.visibility", Some(Scope::OrchestrationRead), TerminalsVisibilityParams, TerminalsVisibilityResult);
/// Whether this connection wants `terminal.activity` reports (#655). A desktop
/// in Light background sync turns them off for a computer nobody has opened
/// yet, so its terminals cost nothing until it is shown; turning them back on
/// resumes reports from then on (nothing missed is replayed). Per connection:
/// a reconnect starts enabled again, as every client did before. Daemons that
/// have it list `terminals.activity.v1` in `daemon.info` features.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct TerminalsActivitySetParams {
    pub enabled: bool,
}
method!(TerminalsActivitySet, "terminals.activity.set", Some(Scope::TerminalOperate), TerminalsActivitySetParams, Empty);

/// One command recorded from a terminal on this machine (#113). History never
/// leaves the machine that recorded it. `display_command` is the masked form
/// lists show when `secret_like` is set, and `command` then holds that same
/// masked form: secret-looking text is never stored or sent. Otherwise
/// `command` is the text as typed, for the local insert/run actions.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct CommandHistoryEntry {
    pub id: i64,
    pub terminal_id: TerminalId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_name: Option<String>,
    pub cwd: String,
    pub command: String,
    pub display_command: String,
    pub secret_like: bool,
    /// The shell-reported exit code, when shell integration supplied one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    pub started_at: chrono::DateTime<chrono::Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<chrono::DateTime<chrono::Utc>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct TerminalsHistoryListParams {
    /// Case-insensitive substring match on the command text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
    /// Narrow to this thread's project (the current-project scope).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
    /// Only commands with a non-zero exit code.
    #[serde(default)]
    pub failures_only: bool,
    /// Newest first; the daemon clamps to its maximum.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct TerminalsHistoryListResult {
    pub entries: Vec<CommandHistoryEntry>,
    /// Rows stored on this machine, and the retention cap they are pruned to.
    pub total: u32,
    pub cap: u32,
}
method!(
    TerminalsHistoryList,
    "terminals.history.list",
    Some(Scope::TerminalOperate),
    TerminalsHistoryListParams,
    TerminalsHistoryListResult
);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct TerminalsHistoryClearResult {
    pub cleared: u32,
}
method!(TerminalsHistoryClear, "terminals.history.clear", Some(Scope::TerminalOperate), Empty, TerminalsHistoryClearResult);

/// Params of the `terminal.output` notification.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct TerminalOutputNotification {
    pub terminal_id: TerminalId,
    /// Raw bytes, base64.
    pub data: String,
    /// Retained scrollback sent on subscribe, not live output. A viewer
    /// must not answer terminal queries found in it: the program that
    /// asked may be long gone, and the reply would land as stray input.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub replay: bool,
}
/// Params of the `terminal.exited` notification.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct TerminalExitedNotification {
    pub terminal_id: TerminalId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
}
pub const TERMINAL_OUTPUT_NOTIFICATION: &str = "terminal.output";
pub const TERMINAL_EXITED_NOTIFICATION: &str = "terminal.exited";

/// What a `terminal.activity` notification reports (#115). It never carries
/// output text: a client that wants the words subscribes to the terminal.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum TerminalActivityKind {
    /// The program wrote output. Sent at most once a second per terminal,
    /// with the bytes written since the previous report.
    Output,
    /// A shell command finished (shell integration reported it), with its
    /// exit code and how long it ran.
    CommandFinished,
    /// The terminal's program exited on its own. A terminal the user closed
    /// (or the daemon released or shut down) never reports this.
    Exited,
}

/// Params of the `terminal.activity` notification: sent to every client that
/// may operate terminals, subscribed or not, so a background terminal can
/// still announce that it finished, unless the connection turned reports off
/// with `terminals.activity.set` (#655). Name and exit code only, never output.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct TerminalActivityNotification {
    pub terminal_id: TerminalId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    /// The program's name as the daemon knows it (`zsh`, a CLI's binary).
    /// A client with a tab for the terminal prefers the tab's own title.
    pub title: String,
    pub kind: TerminalActivityKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    /// How long the finished command ran (`command_finished` only).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    /// Bytes written since the previous report (`output` only).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_bytes: Option<u64>,
}
pub const TERMINAL_ACTIVITY_NOTIFICATION: &str = "terminal.activity";

// ---- settings ----

method!(SettingsGet, "settings.get", Some(Scope::OrchestrationRead), Empty, Settings);
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct SettingsUpdateParams {
    pub settings: Settings,
    /// The document `settings` was edited from (0.27.2). With it, account fields the client left as they were
    /// keep what the daemon has now, so a default or name that another machine shared meanwhile is never undone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base: Option<Settings>,
}
method!(SettingsUpdate, "settings.update", Some(Scope::OrchestrationOperate), SettingsUpdateParams, Settings);

// ---- computer use ----

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ComputerPermission {
    Granted,
    Missing,
    Unknown,
}

/// One line of `koko computer doctor`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ComputerCheck {
    pub name: String,
    pub ok: bool,
    pub message: String,
    /// What the user should do next, when the check fails.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fix: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ComputerStatus {
    /// This daemon's OS and architecture have a computer-use driver.
    pub supported: bool,
    pub enabled: bool,
    pub installed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// The CuaDriver release Koko installs and requires at minimum.
    pub required_version: String,
    /// Signed by Cua AI with the expected bundle identifier.
    pub signed: bool,
    pub accessibility: ComputerPermission,
    pub screen_recording: ComputerPermission,
    /// Agents can use computer tools now.
    pub ready: bool,
    pub checks: Vec<ComputerCheck>,
    /// `macos`, `windows` or `linux`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub platform: Option<String>,
    /// The driver in use here (the setting, or the OS default).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub driver: Option<crate::model::ComputerDriver>,
    /// The drivers this machine can use, the default first.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub drivers: Vec<crate::model::ComputerDriver>,
    /// macOS with agent-desktop: the app System Settings lists for
    /// Accessibility and Screen Recording (Koko itself).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_holder: Option<String>,
    /// Linux: the display session, e.g. `wayland (GNOME)`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session: Option<String>,
}
method!(ComputerStatusGet, "computer.status", Some(Scope::OrchestrationRead), Empty, ComputerStatus);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ComputerSetupAction {
    /// Install or update CuaDriver into /Applications with its pinned installer.
    Install,
    /// Start CuaDriver's own permission prompts.
    GrantPermissions,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ComputerSetupParams {
    pub action: ComputerSetupAction,
}
/// What an agent last saw while using an app, for a live view. Transient:
/// frames are kept in memory and never written to the transcript.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ComputerFrame {
    /// Increases with every new frame across the daemon.
    pub seq: u64,
    pub window_id: u64,
    pub app: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// The step that led to this frame, e.g. `Pressed “Equals”`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    /// Where that step acted, from 0 to 1 across and down the picture.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub point: Option<[f64; 2]>,
    pub media_type: String,
    /// Base64 image bytes.
    pub data: String,
    pub width: u32,
    pub height: u32,
    pub captured_at: chrono::DateTime<chrono::Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ComputerFrameParams {
    pub thread_id: ThreadId,
    /// Return a frame only if it is newer than this `seq`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ComputerFrameResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frame: Option<ComputerFrame>,
    /// Pictures are off for now, and why (e.g. screenshot consent was
    /// declined on Wayland). The view says "Live view paused".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paused: Option<String>,
}
// Polling also tells the daemon someone is watching, which turns capture on.
method!(ComputerFrameGet, "computer.frame", Some(Scope::OrchestrationRead), ComputerFrameParams, ComputerFrameResult);

// Installs software on the daemon machine, so paired devices cannot call it.
method!(ComputerSetup, "computer.setup", Some(Scope::AccessWrite), ComputerSetupParams, ComputerStatus);

// ---- remote control (`screen.rs`) ----

method!(ScreenStatusGet, "screen.status", Some(Scope::OrchestrationRead), Empty, ScreenStatus);
// What a computer allows is decided at that computer, so paired devices cannot call these three.
method!(ScreenAllow, "screen.allow", Some(Scope::AccessWrite), ScreenAllowParams, ScreenStatus);
method!(ScreenAnswerSend, "screen.answer", Some(Scope::AccessWrite), ScreenAnswerParams, ScreenStatus);
// Starts macOS's own permission prompts.
method!(ScreenGrant, "screen.grant", Some(Scope::AccessWrite), Empty, ScreenStatus);
method!(ScreenStart, "screen.start", Some(Scope::OrchestrationOperate), Empty, ScreenSession);
method!(ScreenFrameGet, "screen.frame", Some(Scope::OrchestrationOperate), ScreenFrameParams, ScreenFrameResult);
method!(ScreenInputSend, "screen.input", Some(Scope::OrchestrationOperate), ScreenInputParams, Empty);
method!(ScreenClipboard, "screen.clipboard", Some(Scope::OrchestrationOperate), ScreenClipboardParams, ScreenClipboardResult);
method!(ScreenStop, "screen.stop", Some(Scope::OrchestrationOperate), ScreenSessionParams, Empty);

// ---- browser use ----

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum BrowserInstall {
    /// This machine's OS or architecture has no pinned browser.
    Unsupported,
    Missing,
    Installing,
    Installed,
    Failed,
}

/// The browser agents use on this machine: Koko's own pinned headless Chrome, never the user's.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct BrowserStatus {
    pub enabled: bool,
    pub install: BrowserInstall,
    /// While installing: how much of the download arrived, from 0 to 100.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress: Option<u8>,
    /// Why the last install failed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// The pinned Chrome for Testing version.
    pub version: String,
    /// Size of its download in bytes.
    pub download_bytes: u64,
    /// Agents can use the browser tools now.
    pub ready: bool,
    /// Chats that have a browser open.
    pub open_chats: u32,
}
method!(BrowserStatusGet, "browser.status", Some(Scope::OrchestrationRead), Empty, BrowserStatus);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum BrowserSetupAction {
    /// Download the pinned browser, or try again after a failure.
    Install,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct BrowserSetupParams {
    pub action: BrowserSetupAction,
}
// The same pinned download that turning the setting on starts, so whoever may do that may also try it again.
method!(BrowserSetup, "browser.setup", Some(Scope::OrchestrationOperate), BrowserSetupParams, BrowserStatus);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct BrowserTab {
    pub id: u32,
    pub url: String,
    pub title: String,
    pub loading: bool,
}

/// Who acts in a chat's browser.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum BrowserDriver {
    #[default]
    Agent,
    /// The user took control; the agent waits.
    User,
}

/// A question the page put up, which stops it until someone answers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct BrowserDialog {
    /// `confirm` or `prompt`.
    pub kind: String,
    pub message: String,
}

/// A chat's browser as a live view shows it. Transient, never written to the transcript.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct BrowserView {
    /// Changes whenever anything here does.
    pub rev: u64,
    pub tabs: Vec<BrowserTab>,
    /// The tab in front.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active: Option<u32>,
    pub driver: BrowserDriver,
    /// An agent's call is running now.
    pub busy: bool,
    /// The user pressed Stop: the agent may not use the browser until their next message.
    pub stopped: bool,
    /// What the agent wants the user to do in the browser themselves.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hand_over: Option<String>,
    /// The agent's latest step, e.g. `Pressed “Search”`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    /// Where that step acted, from 0 to 1 across and down the page.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub point: Option<[f64; 2]>,
    /// The tab's page size in CSS pixels.
    pub width: u32,
    pub height: u32,
    /// Drawn as a phone or tablet with touch.
    pub touch: bool,
    pub can_go_back: bool,
    pub can_go_forward: bool,
    /// Why the tab in front shows no page.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dialog: Option<BrowserDialog>,
    /// What the text box in focus takes, so a phone can bring up the right keyboard.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub typing: Option<BrowserTyping>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum BrowserTyping {
    Text,
    /// A password: hide what is typed.
    Secret,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct BrowserPicture {
    /// Increases with every new picture across the daemon.
    pub seq: u64,
    pub media_type: String,
    /// Base64 image bytes.
    pub data: String,
    pub captured_at: chrono::DateTime<chrono::Utc>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct BrowserFrameParams {
    pub thread_id: ThreadId,
    /// Return a picture only if it is newer than this `seq`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after: Option<u64>,
    /// The `rev` the caller has.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rev: Option<u64>,
    /// Hold the answer up to this long (10 s at most) until there is something newer. Unset answers at once.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wait_ms: Option<u32>,
    /// Longest edge of the picture in pixels: 720 for a corner view, up to 1600, 0 for no pictures.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edge: Option<u32>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct BrowserFrameResult {
    /// Absent when the chat has no browser open.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub view: Option<BrowserView>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub picture: Option<BrowserPicture>,
}
// Polling also tells the daemon someone is watching, which turns the pictures on.
method!(BrowserFrameGet, "browser.frame", Some(Scope::OrchestrationRead), BrowserFrameParams, BrowserFrameResult);

/// What a person does with a chat's browser from the live view.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum BrowserCommand {
    /// Take control. The agent's running call ends and later ones wait.
    Take,
    /// Hand control back to the agent.
    Release,
    /// End the agent's running call and keep it out until the user's next message.
    Stop,
    /// Close the chat's browser with its tabs and sign-ins.
    Close,
    Tab {
        id: u32,
    },
    CloseTab {
        id: u32,
    },
    NewTab,
    /// Open an address typed by the user.
    Go {
        url: String,
    },
    Back,
    Forward,
    Reload,
    /// Answer the page's question.
    Dialog {
        accept: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        text: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct BrowserCommandParams {
    pub thread_id: ThreadId,
    pub command: BrowserCommand,
}
method!(BrowserCommandRun, "browser.command", Some(Scope::OrchestrationOperate), BrowserCommandParams, BrowserFrameResult);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum BrowserPointer {
    Move,
    Down,
    Up,
}

/// One gesture of a person who has control. Places go from 0 to 1 across and down the picture.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum BrowserInput {
    Pointer {
        phase: BrowserPointer,
        x: f64,
        y: f64,
        /// `left` (the default), `right` or `middle`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        button: Option<String>,
        /// 2 for the second press of a double click.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        count: Option<u8>,
    },
    Wheel {
        x: f64,
        y: f64,
        dx: f64,
        dy: f64,
    },
    Text {
        text: String,
    },
    /// A key or chord by name, e.g. `Enter` or `shift+Tab`.
    Key {
        key: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct BrowserInputParams {
    pub thread_id: ThreadId,
    pub events: Vec<BrowserInput>,
}
method!(BrowserInputSend, "browser.input", Some(Scope::OrchestrationOperate), BrowserInputParams, Empty);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum CursorAccount {
    SignedIn,
    SignedOut,
    /// `CURSOR_API_KEY` is set for the provider, which overrides browser sign-in.
    ApiKey,
    /// The SDK is not installed, or its sign-in state could not be read.
    Unknown,
}

/// The Cursor SDK on the daemon machine: what `koko cursor install` and
/// `koko cursor login` set up, readable without a terminal.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct CursorSetupStatus {
    /// The exact `@cursor/sdk` version this daemon installs and requires.
    pub sdk_version: String,
    pub installed: bool,
    /// An earlier Koko release's SDK, set up on this machine while `sdk_version`
    /// is not: setup is an update, not a first install.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_version: Option<String>,
    /// The Node.js version the SDK runs on, e.g. `v24.1.0`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_version: Option<String>,
    /// What to fix on the machine before installing, e.g. a missing Node.js.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
    pub account: CursorAccount,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    /// An install is running in the background.
    pub installing: bool,
    /// A browser sign-in is waiting for the user.
    pub signing_in: bool,
    /// The page that completes the pending sign-in. Open it on any device.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub login_url: Option<String>,
    /// What the pending sign-in is doing, in plain words: starting up, or
    /// waiting to finish. Shown as secondary text while `signing_in`; absent
    /// when no sign-in runs or the provider gives no progress.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress_message: Option<String>,
    /// Why the last install or sign-in failed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}
method!(CursorStatusGet, "cursor.status", Some(Scope::OrchestrationRead), Empty, CursorSetupStatus);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum CursorSetupAction {
    /// Install the pinned SDK in the background; poll `cursor.status`.
    Install,
    /// Start a browser sign-in. The result carries `login_url` once Cursor issues it.
    SignIn,
    CancelSignIn,
    SignOut,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct CursorSetupParams {
    pub action: CursorSetupAction,
}
// Installs software and stores credentials on the daemon machine.
method!(CursorSetup, "cursor.setup", Some(Scope::AccessWrite), CursorSetupParams, CursorSetupStatus);

// ---- ACP agents (`acp.agents.v1`) ----

/// One agent in the ACP registry, as this machine can run it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct AcpRegistryAgent {
    pub id: String,
    pub name: String,
    pub version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// The publisher, from the entry's `authors`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub authors: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub website: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub license: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    /// How Koko would install it here (`None`: it can't, see `unavailable_reason`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub install: Option<AcpInstallKind>,
    /// The npm or PyPI package, pinned (`@google/gemini-cli@0.30.0`), for a package install.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package: Option<String>,
    /// Why it can't be installed here, in words (no build for this machine, no checksum, no uv).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unavailable_reason: Option<String>,
    /// It can still run from a program the user installed themselves (an executable override).
    #[serde(default)]
    pub allows_override: bool,
    /// The registry agent its name is close to, when it is not that agent (`gemmini` for `gemini`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub looks_like: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AcpInstallKind {
    /// An npm package at the exact version, installed with `--ignore-scripts` and checked with `npm audit signatures`.
    Npm,
    /// A Python package at the exact version, installed with `uv tool install`.
    Uv,
    /// A download whose SHA-256 the registry lists.
    Binary,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct AcpRegistryListParams {
    /// Fetch the registry again instead of using the copy from the last day.
    #[serde(default)]
    pub force_refresh: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct AcpRegistryList {
    /// Only agents that run on this machine, without the ones Koko drives natively.
    pub agents: Vec<AcpRegistryAgent>,
    /// This machine's registry platform (`linux-x86_64`).
    pub platform: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fetched_at: Option<chrono::DateTime<chrono::Utc>>,
    /// The registry couldn't be fetched: what the list shows is the last copy, or nothing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<crate::rpc::Problem>,
}
method!(AcpRegistryListMethod, "acp.registry.list", Some(Scope::OrchestrationRead), AcpRegistryListParams, AcpRegistryList);

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct AcpRegistryIconsParams {
    /// Registry agent ids (at most 128). Unknown ids are left out of the answer.
    pub ids: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct AcpRegistryIcons {
    /// The agent's logo as monochrome SVG text (checked: no scripts, styles, images or outside references),
    /// by registry id. An agent without a usable icon is missing; the client keeps its own placeholder.
    pub icons: BTreeMap<String, String>,
}
method!(AcpRegistryIconsMethod, "acp.registry.icons", Some(Scope::OrchestrationRead), AcpRegistryIconsParams, AcpRegistryIcons);

/// What an installed ACP agent negotiated the last time Koko started it (`initialize` only).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct AcpAgentCapabilities {
    /// `1` or `2`.
    pub protocol_version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_version: Option<String>,
    /// `session/load`: a thread reopens its conversation.
    pub load_session: bool,
    /// `session/list`: saved sessions can be imported.
    pub list_sessions: bool,
    /// `session/fork`.
    pub fork: bool,
    pub images: bool,
    /// `promptCapabilities.audio`: audio blocks can be sent in a prompt.
    #[serde(default)]
    pub audio: bool,
    pub mcp_http: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub auth_methods: Vec<AcpAuthMethod>,
}

/// One way the agent signs in, from `initialize`'s `authMethods`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct AcpAuthMethod {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub kind: AcpAuthKind,
    /// The variables an `env_var` method reads (`GEMINI_API_KEY`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub env: Vec<AcpAuthEnvVar>,
    /// What a `terminal` method adds to the agent's command line.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct AcpAuthEnvVar {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// A key or token, kept in the secret store.
    #[serde(default)]
    pub secret: bool,
    #[serde(default)]
    pub optional: bool,
    /// Whether this account has a value for it.
    #[serde(default)]
    pub set: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AcpAuthKind {
    /// The agent signs in by itself (a browser page, a device code).
    Agent,
    /// Keys in environment variables.
    EnvVar,
    /// A command to run in a terminal.
    Terminal,
}

/// An installed ACP agent: one account of the `acp` harness.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct AcpAgentSummary {
    /// The account's instance id: `{kind: "acp", instance}` is the provider threads use.
    pub instance: String,
    pub name: String,
    pub agent: crate::AcpAgent,
    /// The registry has a newer version (from the daily check).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_version: Option<String>,
    /// From the last start, when there was one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<AcpAgentCapabilities>,
    /// Why it doesn't start, in words.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<crate::rpc::Problem>,
    /// The permission modes it can honor: only the ones the agent itself enforces.
    #[serde(default)]
    pub permission_modes: Vec<crate::PermissionMode>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct AcpAgentsListParams {
    /// Start each agent (`initialize` only, never a session) to read what it can do now.
    #[serde(default)]
    pub probe: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct AcpAgentsList {
    pub agents: Vec<AcpAgentSummary>,
}
method!(AcpAgentsListMethod, "acp.agents.list", Some(Scope::OrchestrationRead), AcpAgentsListParams, AcpAgentsList);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct AcpAgentsInstallParams {
    pub registry_id: String,
    /// Run this program instead of installing one (an executable override), with the registry's arguments.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub program: Option<String>,
    /// The account's name; the registry's name when omitted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}
// Installs software on the daemon machine, so paired devices cannot call it.
method!(AcpAgentsInstall, "acp.agents.install", Some(Scope::AccessWrite), AcpAgentsInstallParams, AcpAgentSummary);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct AcpAgentsAddLocalParams {
    pub name: String,
    pub program: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: std::collections::BTreeMap<String, String>,
}
// Runs a program of the user's choosing on the daemon machine.
method!(AcpAgentsAddLocal, "acp.agents.add_local", Some(Scope::AccessWrite), AcpAgentsAddLocalParams, AcpAgentSummary);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct AcpAgentsUpdateParams {
    pub instance: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// A local command's program and arguments (registry agents keep theirs).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub program: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub args: Option<Vec<String>>,
    /// Plain (non-secret) variables to set; an empty value removes one.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub env: std::collections::BTreeMap<String, String>,
    /// Install the registry's newest version.
    #[serde(default)]
    pub upgrade: bool,
}
method!(AcpAgentsUpdate, "acp.agents.update", Some(Scope::AccessWrite), AcpAgentsUpdateParams, AcpAgentSummary);

/// Keep a key for one agent in the secret store, never in chat or `settings.json`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct AcpAgentsSetSecretParams {
    pub instance: String,
    /// The variable (`GEMINI_API_KEY`).
    pub name: String,
    /// Empty removes the key.
    pub value: String,
}
method!(AcpAgentsSetSecret, "acp.agents.set_secret", Some(Scope::AccessWrite), AcpAgentsSetSecretParams, AcpAgentSummary);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct AcpAgentsRemoveParams {
    pub instance: String,
}
method!(AcpAgentsRemove, "acp.agents.remove", Some(Scope::AccessWrite), AcpAgentsRemoveParams, Empty);

/// What agents learned about using one app, shown to later sessions the first
/// time they use it. Stored as Markdown under `<data dir>/computer-notes/`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ComputerNote {
    /// The app id (see `app_id`); kept under its old name for older clients.
    pub bundle_id: String,
    /// macOS bundle id, Windows lowercase exe name (`code.exe`), or Linux
    /// desktop-entry id (`org.gnome.Nautilus`).
    #[serde(default)]
    pub app_id: String,
    pub app: String,
    pub text: String,
    pub updated_at: chrono::DateTime<chrono::Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ComputerNotesResult {
    pub notes: Vec<ComputerNote>,
}
method!(ComputerNotesList, "computer.notes.list", Some(Scope::OrchestrationRead), Empty, ComputerNotesResult);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ComputerNoteSetParams {
    /// The app id; `app_id` is accepted too.
    #[serde(alias = "app_id")]
    pub bundle_id: String,
    /// The whole note. Empty deletes it.
    pub text: String,
    /// The app's display name, for a note that does not exist yet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app: Option<String>,
}
// Notes reach every later agent session, like settings do.
method!(ComputerNoteSet, "computer.notes.set", Some(Scope::OrchestrationOperate), ComputerNoteSetParams, ComputerNotesResult);

// ---- pasted secrets ----

/// Where `secrets.store` and `secrets.target` look: a thread's workspace, or the
/// project's folder for a chat that has not started yet. Pass exactly one.
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct SecretsWorkspace {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct SecretsTargetParams {
    #[serde(flatten)]
    pub workspace: SecretsWorkspace,
    pub env_key: String,
    /// Env file relative to the workspace. Default `.env`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
}

/// What storing into a file would do, checked without a value.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct SecretsTargetResult {
    /// The file relative to the workspace, e.g. `.env`.
    pub file: String,
    /// The key is already in the file; storing replaces it.
    pub replaces: bool,
    /// Git ignores the file (true outside a repository).
    pub ignored: bool,
    /// Git tracks the file, so it can never take a secret.
    pub tracked: bool,
    /// The file already exists.
    pub exists: bool,
}
method!(SecretsTarget, "secrets.target", Some(Scope::OrchestrationOperate), SecretsTargetParams, SecretsTargetResult);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct SecretsStoreParams {
    #[serde(flatten)]
    pub workspace: SecretsWorkspace,
    pub env_key: String,
    /// The secret. Written to the file and never stored, traced or returned.
    pub value: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    /// Add the file to the `.gitignore` next to it first, when git does not ignore it yet.
    #[serde(default)]
    pub add_to_gitignore: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct SecretsStoreResult {
    pub env_key: String,
    pub file: String,
    pub replaced: bool,
    /// The daemon added the file to `.gitignore`.
    pub gitignore_updated: bool,
}
// Writes a file in the workspace, like a settings change, so it needs the same scope as the card's answer.
method!(SecretsStore, "secrets.store", Some(Scope::OrchestrationOperate), SecretsStoreParams, SecretsStoreResult);

/// Add a secret the person typed into the masked prompt themselves (the palette's
/// "Add a secret"), rather than one pasted into the composer or requested by an
/// agent. Same target checks as the agent path: inside the workspace, ignored
/// by git, never a tracked file. The value is written to the file and never
/// stored, traced, or returned; the result names only the variable and file.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct SecretsAddParams {
    #[serde(flatten)]
    pub workspace: SecretsWorkspace,
    /// The variable to set: capital letters, digits, and underscores, not starting with a digit.
    pub env_key: String,
    /// The secret. Written to the file and never stored, traced or returned.
    pub value: String,
    /// Env file relative to the workspace. Default `.env`. Must be git-ignored.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct SecretsAddResult {
    pub env_key: String,
    pub file: String,
    pub replaced: bool,
}
method!(SecretsAdd, "secrets.add", Some(Scope::OrchestrationOperate), SecretsAddParams, SecretsAddResult);

// ---- usage ----

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum UsageGroup {
    #[default]
    Provider,
    Model,
    Day,
    Thread,
    /// The project each turn ran in, by name. Turns whose project is not known read `unknown`.
    Project,
    /// Hour of day, `00`–`23`, in the asker's time (`utc_offset_minutes`). Turns recorded before
    /// hours were kept read `unknown`.
    Hour,
    /// Day and hour, `YYYY-MM-DDTHH`, in the asker's time: the cells of an activity heatmap.
    DayHour,
}
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct UsageSummaryParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since: Option<chrono::DateTime<chrono::Utc>>,
    #[serde(default)]
    pub group_by: UsageGroup,
    /// Return one row per (group key, provider) without changing the key or splitting the total.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub split_by_provider: bool,
    /// Request API-equivalent estimates for usage with no meaningful charge reported.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub api_equivalent: bool,
    /// Aggregate every reachable machine's recorded turns. Machines that
    /// cannot be reached contribute their last snapshot and are named in
    /// `machines` as stale; they are never silently dropped or read as zero.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub pooled: bool,
    /// Minutes east of UTC for the `hour` and `day_hour` groups (420 for UTC+7). Other groups stay in UTC.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub utc_offset_minutes: Option<i32>,
}
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct UsageRow {
    pub key: String,
    /// Present on individual rows only when `split_by_provider` was requested.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<crate::ProviderKind>,
    pub turns: u64,
    /// Turns that reported no tokens and no cost: their usage is unknown, so `usage` and `cost_usd`
    /// cover only the other turns and must not be read as these turns' zero.
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub unmeasured_turns: u64,
    /// Turns that ended early or were refused: their recorded tokens are
    /// what they spent, marked partial rather than read as full turns.
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub partial_turns: u64,
    pub usage: Usage,
    pub cost_usd: f64,
    /// Some cost was estimated from custom or built-in rates rather than reported by an agent.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub cost_estimated: bool,
    /// Some recorded tokens have neither a reported cost nor a known rate, so `cost_usd` understates this row.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unpriced: bool,
    /// What cache reads saved against the same tokens at the full input
    /// price, from a custom or built-in rate. Absent when no priced turn
    /// read the cache, never zero for unknown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_saved_usd: Option<f64>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct UsageSummaryResult {
    pub rows: Vec<UsageRow>,
    pub total: UsageRow,
    /// Turns left out of every figure because this build cannot read them
    /// (an unknown agent kind, a damaged timestamp or id). Totals may be
    /// low by this many turns. Absent from older daemons.
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub unreadable_turns: u64,
    /// Per-machine contribution state for pooled answers. Absent from
    /// older daemons and from unpooled answers.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub machines: Vec<MachineUsageStatus>,
}

/// One machine's part in a pooled usage answer.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct MachineUsageStatus {
    pub machine_id: String,
    pub name: String,
    /// The machine answered for this result.
    pub reachable: bool,
    /// When this machine's values were observed. Absent when it has never
    /// contributed a snapshot.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<chrono::DateTime<chrono::Utc>>,
    /// The values are a kept snapshot, not a fresh answer.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub stale: bool,
    /// This machine's turns left out of the pooled figures as unreadable.
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub unreadable_turns: u64,
}
method!(UsageSummary, "usage.summary", Some(Scope::OrchestrationRead), UsageSummaryParams, UsageSummaryResult);

/// Current plan limits (e.g. 5-hour / weekly / monthly) per provider. The daemon
/// keeps one account-wide cache fed by turn-free live reads, limits running turns
/// report, and, until the first read, the last stored report.
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct UsageLimitsParams {
    /// Providers excluded from usage tracking.
    #[serde(default, skip_serializing_if = "std::collections::BTreeSet::is_empty")]
    pub untracked_providers: std::collections::BTreeSet<crate::ProviderKind>,
    /// Answer from the cache at once. Providers whose values are older than
    /// their freshness window are re-read in the background and arrive as a
    /// `usage.limits.changed` notification. Without it the call waits for
    /// those reads (bounded), as older clients expect.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub cached: bool,
    /// Re-read every provider now, even if its values are fresh. Reads closer
    /// together than a few seconds are coalesced.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub refresh: bool,
    /// Also read these accounts (the composer's thread account).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub instances: Vec<ProviderInstance>,
    /// Also read every named account (Settings, rail popover, Usage page).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub all_accounts: bool,
    /// Pool limits across machines: the same account (matched by its
    /// `<kind>:<email>` key) becomes one entry with the freshest window
    /// data; offline machines contribute their last snapshot, named stale
    /// in `machines`. Accounts without a known email never merge.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub pooled: bool,
}
impl UsageLimitsResult {
    pub fn exclude_providers(&mut self, excluded: &std::collections::BTreeSet<crate::ProviderKind>) {
        self.providers.retain(|entry| !excluded.contains(&entry.provider));
        self.accounts.retain(|entry| !excluded.contains(&entry.provider));
        self.refreshing.retain(|kind| !excluded.contains(kind));
        self.quota_sources.retain(|entry| !excluded.contains(&entry.provider));
    }
}
/// Where a provider's current limits came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum LimitsSource {
    /// A turn-free read of the account (Claude Code's native `/usage`, Codex rate limits, Cursor dashboard).
    Live,
    /// Reported by a running turn.
    Session,
    /// The last report in the event log, from before this daemon read the account.
    Stored,
    /// Read from a user-configured HTTP quota source.
    QuotaSource,
}

/// Banked reset credits a provider reports for an account.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ResetCredits {
    /// Credits available to spend on a limit reset.
    pub available: u32,
    /// Koko can redeem a credit for this account. False until a provider
    /// redemption path is verified; the credits still show.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub redeemable: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ProviderLimits {
    pub provider: crate::ProviderKind,
    pub limits: Vec<crate::UsageLimit>,
    /// When these values were observed. Absent from older daemons.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<chrono::DateTime<chrono::Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<LimitsSource>,
    /// Plan name when the provider reports one, e.g. "Pro+".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan: Option<String>,
    /// Why the last live read left these values as they were. Absent while
    /// live reads succeed, and from older daemons.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stale: Option<LimitsStale>,
    /// While reads are throttled: when the next one may run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_at: Option<chrono::DateTime<chrono::Utc>>,
    /// Set on per-account entries; the global default per kind leaves it unset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance: Option<String>,
    /// The account across machines, `<kind>:<email>` lowercase, when its
    /// email is known. Pooled answers group by this key; entries without
    /// one are never merged across machines.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_key: Option<String>,
    /// The machine these values were read on, in pooled answers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_name: Option<String>,
    /// Machines whose readings pooled into this entry (names, freshest
    /// first). More than one means the same account was read in two places.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pooled_from: Vec<String>,
    /// Banked reset credits, when the provider reports them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reset_credits: Option<ResetCredits>,
}
/// Why a provider's live read did not update its limits.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum LimitsStale {
    /// The provider's login is due for a refresh, which only the provider's
    /// own session may do; the next session (or turn) renews it.
    LoginRefresh,
    /// The provider is limiting how often usage can be read.
    Throttled,
    /// The read failed: unreachable, or an unexpected answer.
    Unavailable,
    /// The provider itself is signed out, so there is no login to read limits
    /// with. Only signing in again fixes it. Absent from older daemons, whose
    /// clients show no caption for a value they don't know.
    SignedOut,
    /// Read from the cache file of an earlier daemon run, and no live read has
    /// succeeded since. Shown until the first one does.
    FromLastRun,
    /// A temporary network-edge block refused the read (a 403 challenge
    /// page): the login is fine, the last values stand, and the next read
    /// waits out a cooldown (`retry_at`) instead of refreshing a token.
    /// Absent from older daemons, whose clients show no caption for it.
    NetworkEdge,
}
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct UsageLimitsResult {
    pub providers: Vec<ProviderLimits>,
    /// Providers with a live read in flight.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub refreshing: Vec<crate::ProviderKind>,
    /// Per-account entries (`instance` set). Absent from older daemons.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub accounts: Vec<ProviderLimits>,
    /// Per-machine contribution state for pooled answers.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub machines: Vec<MachineUsageStatus>,
    /// HTTP quota source health, one row per configured source.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub quota_sources: Vec<QuotaSourceStatus>,
    /// Capacity across accounts and when it comes back, computed by the
    /// daemon so every client shows the same numbers. Absent from older
    /// daemons and when no window can be forecast.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forecast: Option<QuotaForecast>,
}

/// Accounts pooled by comparable window, and when their capacity returns.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct QuotaForecast {
    /// One pool per provider, window length and window name. Accounts that
    /// are paused, signed out, or whose reading has expired are left out.
    pub pools: Vec<QuotaPool>,
    /// Windows longer than a day that reset within 24 hours with at least
    /// 10 points projected unused at the current pace, soonest first, at
    /// most three.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub use_before_reset: Vec<UseBeforeReset>,
    /// Per provider with a cycle window: the cycle pool with the most left.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub headlines: Vec<QuotaHeadline>,
    /// Providers whose model-scoped readings differ from their all-models
    /// readings, so clients offer grouped and all-models views. Elsewhere
    /// the model-scoped pools repeat the all-models numbers and are folded.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub split_views: Vec<crate::ProviderKind>,
}

/// A provider's headline: its cycle pool with the most capacity left. When
/// the provider reports all-models cycles, only those compete, because they
/// bound every model; otherwise its model-scoped cycles do.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct QuotaHeadline {
    pub provider: crate::ProviderKind,
    pub window: String,
    pub window_minutes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    pub remaining_percent: f64,
    pub estimated: bool,
    /// Accounts in the chosen pool.
    pub accounts: u32,
    /// Cycle pools that competed for the headline.
    pub pools_compared: u32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub waves: Vec<RecoveryWave>,
}

/// Comparable windows of one provider's accounts, weighted by capacity.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct QuotaPool {
    pub provider: crate::ProviderKind,
    /// The window's name as the provider reports it, shared by every member.
    pub window: String,
    pub window_minutes: u64,
    /// The model or model group the window covers, such as "Opus" or
    /// "Gemini". Absent for a window that covers all models.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    /// Six hours or shorter: a session window rather than a billing cycle.
    pub short: bool,
    /// Capacity-weighted share left across members, 0–100.
    pub remaining_percent: f64,
    /// At least one member's capacity is an estimate, so the pooled share is
    /// an estimate too and must not read as an exact spendable amount.
    pub estimated: bool,
    pub members: Vec<QuotaPoolMember>,
    /// Resets grouped into waves (within 30 minutes of the wave's first),
    /// soonest first. A short window forecasts waves only while one of its
    /// members is exhausted; a cycle window always does.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub waves: Vec<RecoveryWave>,
    /// Set on a short pool whose every window is exhausted while the
    /// provider's longer windows still have capacity.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unlock: Option<QuotaUnlock>,
}

/// One account's window inside a pool.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct QuotaPoolMember {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_name: Option<String>,
    pub used_percent: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resets_at: Option<i64>,
    /// This member's share of the pool's capacity, 0–1.
    pub share: f64,
    pub capacity: QuotaCapacity,
    /// The window's budget is spent. It comes back at its reset, not by
    /// retrying, unlike a transient rate limit.
    pub exhausted: bool,
}

/// Where a member's capacity weight came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum QuotaCapacity {
    /// Measured for this account and window.
    Measured,
    /// Estimated from the multiple in the plan name, such as "Max 20x".
    Plan,
    /// Nothing known: weighted the same as an unknown-plan account.
    Assumed,
}

/// Accounts whose windows reset close together, and the pool's level on
/// either side of them, if nothing else is spent before then.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct RecoveryWave {
    /// The first reset in the wave, Unix seconds.
    pub at: i64,
    /// Members resetting in this wave, by account key or instance.
    pub accounts: Vec<String>,
    pub remaining_before: f64,
    pub remaining_after: f64,
}

/// When an exhausted short window opens again, and how far it recovers.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct QuotaUnlock {
    /// The short pool's first reset, Unix seconds.
    pub at: i64,
    /// The short pool's level right after that reset.
    pub remaining_after: f64,
    /// The longer window that still has capacity, and its pooled level.
    pub cycle_window: String,
    pub cycle_remaining: f64,
}

/// A long window about to reset with allowance the current pace leaves unused.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct UseBeforeReset {
    pub provider: crate::ProviderKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_key: Option<String>,
    pub window: String,
    pub resets_at: i64,
    /// Points projected to be left at the reset at the current pace.
    pub unused_percent: f64,
}

/// The health of one configured HTTP quota source.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct QuotaSourceStatus {
    pub id: String,
    pub name: String,
    pub provider: crate::ProviderKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance: Option<String>,
    /// The last fetch validated and fed limit windows.
    pub ok: bool,
    /// Why the last fetch failed, in the source's or transport's words.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<chrono::DateTime<chrono::Utc>>,
}
method!(UsageLimits, "usage.limits", Some(Scope::OrchestrationRead), UsageLimitsParams, UsageLimitsResult);
/// Sent to every client that may read orchestration state whenever the limits
/// cache changes or a read finishes. Params are a full `UsageLimitsResult`.
pub const USAGE_LIMITS_CHANGED_NOTIFICATION: &str = "usage.limits.changed";

/// One user-configured HTTP quota source, as clients see it. The bearer
/// token is never returned; `has_bearer` says whether one is stored.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct QuotaSourceView {
    pub id: String,
    pub name: String,
    pub url: String,
    pub provider: crate::ProviderKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance: Option<String>,
    #[serde(default)]
    pub has_bearer: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct QuotaSourcesResult {
    pub sources: Vec<QuotaSourceView>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub status: Vec<QuotaSourceStatus>,
}
method!(UsageQuotaSourcesGet, "usage.quota_sources.get", Some(Scope::OrchestrationRead), Empty, QuotaSourcesResult);

/// Replace the configured HTTP quota sources. A source whose `bearer` is
/// absent keeps its stored token; an empty string clears it. The daemon
/// fetches each source with a GET and expects a versioned payload:
/// `{"version": 1, "accounts": [{"provider": "codex", "instance": "default",
/// "windows": [{"name": "Weekly", "used_percent": 42, "window_minutes": 10080,
/// "resets_at": 1767225600}]}]}`. Windows bind to the source's provider
/// instance unless an account entry names its own.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct QuotaSourceInput {
    /// Absent for a new source; the daemon assigns one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub name: String,
    pub url: String,
    pub provider: crate::ProviderKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bearer: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct QuotaSourcesSetParams {
    pub sources: Vec<QuotaSourceInput>,
}
method!(UsageQuotaSourcesSet, "usage.quota_sources.set", Some(Scope::OrchestrationOperate), QuotaSourcesSetParams, QuotaSourcesResult);

/// Spend one banked reset credit on an account's limit window. The client
/// confirms first, naming the account and window; the daemon refuses an
/// unconfirmed call. A provider refusal is reported in the provider's own
/// words.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ResetCreditRedeemParams {
    pub provider: ProviderInstance,
    /// The window the credit resets, as shown on the account.
    pub window: String,
    /// The person confirmed the spend, naming this account and window.
    #[serde(default)]
    pub confirm: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ResetCreditRedeemResult {
    /// The provider's answer, verbatim.
    pub message: String,
}
method!(UsageResetCreditRedeem, "usage.reset_credit.redeem", Some(Scope::AccountsWrite), ResetCreditRedeemParams, ResetCreditRedeemResult);

/// One machine's recorded turns, aggregated finely enough for another
/// machine to price, map, and group them its own way.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct UsageDetailRow {
    /// UTC day, `YYYY-MM-DD`.
    pub day: String,
    pub provider: crate::ProviderKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub thread_id: String,
    /// UTC hour of day, 0–23. Absent from older machines' snapshots.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hour: Option<u8>,
    /// The name of the project the thread belongs to on the machine that ran it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    pub turns: u64,
    /// Of `turns`, those that reported no tokens and no cost (no telemetry).
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub unmeasured_turns: u64,
    /// Of `turns`, those marked partial (ended early or refused).
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub partial_turns: u64,
    pub usage: Usage,
    /// Sum of agent-reported costs; meaningful only with `has_reported_cost`.
    pub reported_cost_usd: f64,
    /// At least one turn reported a cost. False: the cost is unknown, not zero.
    #[serde(default)]
    pub has_reported_cost: bool,
}
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct PeerUsageSnapshotParams {
    /// Providers excluded from usage tracking.
    #[serde(default, skip_serializing_if = "std::collections::BTreeSet::is_empty")]
    pub untracked_providers: std::collections::BTreeSet<crate::ProviderKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since: Option<chrono::DateTime<chrono::Utc>>,
}
/// A machine's own usage picture, for a peer pooling across machines.
/// Limits carry account keys so the same account pools into one entry.
#[derive(Debug, Clone, Serialize, JsonSchema)]
pub struct PeerUsageSnapshot {
    pub machine_id: String,
    pub machine_name: String,
    pub limits: UsageLimitsResult,
    pub detailed: Vec<UsageDetailRow>,
    /// Turns this machine left out as unreadable, plus any detail rows
    /// below that the receiving build cannot read (counted on decode).
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub unreadable_turns: u64,
}

// Decoding is row by row, never all or nothing: a newer machine may report
// an agent kind this build does not know, and that row must not take the
// machine's readable rows (or its limits) down with it. Unreadable detail
// rows are dropped and their turns added to `unreadable_turns`; limit
// entries for unknown kinds are dropped the same way.
impl<'de> Deserialize<'de> for PeerUsageSnapshot {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        #[derive(Deserialize)]
        struct Wire {
            machine_id: String,
            machine_name: String,
            limits: serde_json::Value,
            #[serde(default)]
            detailed: Vec<serde_json::Value>,
            #[serde(default)]
            unreadable_turns: u64,
        }
        let wire = Wire::deserialize(deserializer)?;
        let mut unreadable_turns = wire.unreadable_turns;
        let mut detailed = Vec::new();
        for row in wire.detailed {
            let turns = row.get("turns").and_then(serde_json::Value::as_u64).unwrap_or(1);
            match serde_json::from_value::<UsageDetailRow>(row) {
                Ok(row) if readable_detail_row(&row) => detailed.push(row),
                _ => unreadable_turns = unreadable_turns.saturating_add(turns),
            }
        }
        let mut limits = wire.limits;
        if let Some(object) = limits.as_object_mut() {
            for key in ["providers", "accounts"] {
                if let Some(entries) = object.get_mut(key).and_then(serde_json::Value::as_array_mut) {
                    entries.retain(|entry| serde_json::from_value::<ProviderLimits>(entry.clone()).is_ok());
                }
            }
            if let Some(kinds) = object.get_mut("refreshing").and_then(serde_json::Value::as_array_mut) {
                kinds.retain(|kind| serde_json::from_value::<crate::ProviderKind>(kind.clone()).is_ok());
            }
        }
        let limits = serde_json::from_value::<UsageLimitsResult>(limits).map_err(serde::de::Error::custom)?;
        Ok(PeerUsageSnapshot { machine_id: wire.machine_id, machine_name: wire.machine_name, limits, detailed, unreadable_turns })
    }
}

/// A detail row this build can actually place: a real day, a real hour,
/// and a thread id it can parse. The agent kind is checked by serde.
fn readable_detail_row(row: &UsageDetailRow) -> bool {
    chrono::NaiveDate::parse_from_str(&row.day, "%Y-%m-%d").is_ok()
        && row.hour.is_none_or(|hour| hour < 24)
        && row.thread_id.parse::<uuid::Uuid>().is_ok()
}
method!(PeerUsageSnapshotMethod, "peer.usage.snapshot", Some(Scope::MachineDelegate), PeerUsageSnapshotParams, PeerUsageSnapshot);

// ---- access (pairing and tokens) ----

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct PairingCreateParams {
    /// Label for the token that pairing will mint, e.g. "iPhone".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// Role granted to the paired token. Defaults to `agent`. `operator` and
    /// `admin` require `allow_elevated: true`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<crate::ClientRole>,
    /// Explicit consent required when requesting the legacy elevated roles.
    #[serde(default)]
    pub allow_elevated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_in_secs: Option<u64>,
    /// Optional allow-list of machine IDs this token may access or mint grants for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_machines: Option<Vec<String>>,
    /// Optional allow-list of project IDs this token may access.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_projects: Option<Vec<String>>,
    /// Hold the device for approval: using the code then grants nothing until the host calls
    /// `access.pairing.approve`. The device waits at `POST /pair/claim` with the claim it was given.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub require_approval: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PairingCreateResult {
    /// Six-digit code the other device enters.
    pub code: String,
    pub expires_at: chrono::DateTime<chrono::Utc>,
    /// Endpoints the daemon is reachable at (loopback first, then LAN addresses).
    pub endpoints: Vec<String>,
    /// Opaque id for following this invitation with `access.pairing.status`. It is not the code
    /// and cannot be redeemed. Absent from daemons that predate the status method.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pairing_id: Option<uuid::Uuid>,
    /// Whether a device that uses the code waits for `access.pairing.approve`. A daemon that
    /// predates approval leaves it out, so a caller that asked for approval can tell it was ignored.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub require_approval: bool,
}
method!(PairingCreate, "access.pairing.create", Some(Scope::AccessWrite), PairingCreateParams, PairingCreateResult);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PairingStatusParams {
    /// The `pairing_id` that `access.pairing.create` returned.
    pub pairing_id: uuid::Uuid,
}
/// Where one pairing invitation stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PairingState {
    /// The code has not been used and has not expired.
    Pending,
    /// A device used the code and holds the token named in `device`.
    Joined,
    /// The code expired unused, or the daemon no longer remembers it (it restarted, or the
    /// outcome aged out). Either way it can no longer be used.
    Expired,
    /// A device used a code that needs approval and is waiting; `request` says who is asking.
    AwaitingApproval,
    /// The host approved the request; the device has not collected its token yet.
    Approved,
    /// The host rejected the request. The code is spent and nothing was granted.
    Rejected,
    /// The host cancelled the invitation before any device joined.
    Cancelled,
}
/// A device asking to join with a code that needs approval. Everything but `source` and
/// `requested_at` is what the device or the invitation said, so show it, never trust it.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PairingRequest {
    /// The name the device gave, or the invitation's label.
    pub label: String,
    /// The role the invitation grants; the device cannot change it.
    pub role: crate::ClientRole,
    /// The address the request came from, as the daemon saw it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    pub requested_at: chrono::DateTime<chrono::Utc>,
}
/// The device a code was exchanged with.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PairedDevice {
    /// The token the device holds; `access.tokens.revoke` with this id removes it.
    pub token_id: uuid::Uuid,
    /// The name the device gave, or the invitation's label.
    pub label: String,
    pub role: crate::ClientRole,
    pub joined_at: chrono::DateTime<chrono::Utc>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PairingStatusResult {
    pub state: PairingState,
    /// Set while `pending`, `awaiting_approval` or `approved`: when the code, or the device's
    /// request, stops being usable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<chrono::DateTime<chrono::Utc>>,
    /// Set once `joined`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device: Option<PairedDevice>,
    /// Set while `awaiting_approval` or `approved`, and after `rejected`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request: Option<PairingRequest>,
}
method!(PairingStatus, "access.pairing.status", Some(Scope::AccessRead), PairingStatusParams, PairingStatusResult);
method!(PairingApprove, "access.pairing.approve", Some(Scope::AccessWrite), PairingStatusParams, PairingStatusResult);
method!(PairingReject, "access.pairing.reject", Some(Scope::AccessWrite), PairingStatusParams, PairingStatusResult);
method!(PairingCancel, "access.pairing.cancel", Some(Scope::AccessWrite), PairingStatusParams, PairingStatusResult);

/// Which networks the daemon listens on besides loopback.
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct Exposure {
    /// This machine's Tailscale IPv4 address when Tailscale is running and
    /// the daemon could bind it; `None` when Tailscale is absent or userspace.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tailscale_ip: Option<String>,
    /// Whether the daemon is currently reachable over Tailscale (listener or Serve).
    pub tailscale: bool,
    /// Every address the daemon listens on, loopback included.
    pub listeners: Vec<String>,
    /// Whether the Tailscale CLI/daemon is installed on this machine.
    #[serde(default)]
    pub tailscale_installed: bool,
    /// Whether Tailscale is currently signed in and running online.
    #[serde(default)]
    pub tailscale_running: bool,
    /// Human-readable Tailscale status when it is not running or unavailable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tailscale_detail: Option<String>,
    /// This machine's MagicDNS hostname without a trailing dot, when available.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tailscale_dns_name: Option<String>,
    /// Whether MagicDNS is enabled on the tailnet and provides a hostname for this machine.
    #[serde(default)]
    pub magic_dns_enabled: bool,
    /// Whether HTTPS certificates (required by Tailscale Serve) are enabled on the tailnet.
    #[serde(default)]
    pub https_certs_enabled: bool,
    /// Active or saved Tailscale pairing/access mode.
    #[serde(default)]
    pub tailscale_mode: crate::TailscaleAccessMode,
    /// Active Tailscale Serve WebSocket URL (`wss://<dns>[:port]/ws`) pointing at this daemon, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tailscale_serve_url: Option<String>,
    /// HTTPS port configured for Tailscale Serve, when active or persisted by Koko.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tailscale_serve_port: Option<u16>,
}
method!(ExposureGet, "access.exposure.get", Some(Scope::AccessRead), Empty, Exposure);

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct ExposureSetParams {
    /// Expose the daemon over Tailscale (via listener or Tailscale Serve). Persisted in settings.
    pub tailscale: bool,
    /// Preferred Tailscale pairing/access mode (`magic_dns_https`, `magic_dns_ws`, or `tailscale_ip_ws`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<crate::TailscaleAccessMode>,
}
method!(ExposureSet, "access.exposure.set", Some(Scope::AccessWrite), ExposureSetParams, Exposure);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct TokenInfo {
    pub id: uuid::Uuid,
    pub label: String,
    pub scopes: Vec<Scope>,
    pub created_at: chrono::DateTime<chrono::Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_used_at: Option<chrono::DateTime<chrono::Utc>>,
    pub revoked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<crate::ClientRole>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<chrono::DateTime<chrono::Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_machines: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_projects: Option<Vec<String>>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct TokensListResult {
    pub tokens: Vec<TokenInfo>,
}
method!(TokensList, "access.tokens.list", Some(Scope::AccessRead), Empty, TokensListResult);
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct TokensRevokeParams {
    pub token_id: uuid::Uuid,
}
method!(TokensRevoke, "access.tokens.revoke", Some(Scope::AccessWrite), TokensRevokeParams, Empty);

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct TokensRevokeAllParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub except_self: Option<bool>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct TokensRevokeAllResult {
    pub revoked: usize,
}
method!(TokensRevokeAll, "access.tokens.revoke_all", Some(Scope::AccessWrite), TokensRevokeAllParams, TokensRevokeAllResult);
method!(TokensRestore, "access.tokens.restore", Some(Scope::AccessWrite), TokensRevokeParams, Empty);
method!(TokensDelete, "access.tokens.delete", Some(Scope::AccessWrite), TokensRevokeParams, Empty);

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct StepUpRequestParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct StepUpRequestResult {
    pub challenge_id: uuid::Uuid,
    pub code: String,
    pub expires_at: chrono::DateTime<chrono::Utc>,
}
method!(AccessStepUpRequest, "access.step_up.request", None, StepUpRequestParams, StepUpRequestResult);

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct StepUpConfirmParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub challenge_id: Option<uuid::Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token_id: Option<uuid::Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttl_secs: Option<u64>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct StepUpConfirmResult {
    pub token_id: uuid::Uuid,
    pub expires_at: chrono::DateTime<chrono::Utc>,
}
method!(AccessStepUpConfirm, "access.step_up.confirm", Some(Scope::AccessWrite), StepUpConfirmParams, StepUpConfirmResult);

/// Body of `POST /pair` (unauthenticated) and its response.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PairRequest {
    pub code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_name: Option<String>,
}
/// `POST /pair` answers `202 Accepted` with this when the code needs the host's approval. The
/// device then polls `POST /pair/claim` with `claim`, the only thing that can collect the token.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PairAwaitingApproval {
    /// Secret handle for this request, given once by `POST /pair` and left out of the
    /// `POST /pair/claim` answers. Keep it private and send it only to this daemon.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claim: Option<String>,
    pub environment_id: String,
    /// When the request lapses if the host neither approves nor rejects it.
    pub expires_at: chrono::DateTime<chrono::Utc>,
}
/// Body of `POST /pair/claim`. It answers `202` with `PairAwaitingApproval` while the host decides, `200` with `PairResponse` once approved (exactly once), `403` when
/// rejected and `401` when the claim is unknown or lapsed.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PairClaimRequest {
    pub claim: String,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PairResponse {
    pub token: String,
    pub scopes: Vec<Scope>,
    pub environment_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<crate::ClientRole>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<chrono::DateTime<chrono::Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_machines: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_projects: Option<Vec<String>>,
}

// ---- assets ----

/// Response of `POST /assets` (multipart or raw body with `X-Koko-Filename`).
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct AssetInfo {
    pub id: AssetId,
    pub name: String,
    pub media_type: String,
    pub size: u64,
    pub created_at: chrono::DateTime<chrono::Utc>,
}

// ---- git and GitHub ----

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct GitStatusParams {
    pub thread_id: ThreadId,
    /// One of the thread's additional folders (#997) to act on instead of its main checkout.
    /// Daemons listing [`crate::network::features::PROJECT_ROOTS_GIT_V1`] answer it; the folder must be a Git checkout.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_id: Option<ProjectRootId>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct GitStatus {
    pub is_git: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    pub dirty_files: u32,
    /// Files with staged changes (index differs from HEAD).
    #[serde(default)]
    pub staged_files: u32,
    /// Files with unstaged or untracked changes.
    #[serde(default)]
    pub unstaged_files: u32,
    /// Files with merge conflicts.
    #[serde(default)]
    pub conflicted_files: u32,
    /// A git operation in progress (`merge`, `rebase`, `cherry-pick`, `revert`, `bisect`); writes pause while one runs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation: Option<String>,
    /// The remote a push goes to (`origin` when present, else the first remote).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_url: Option<String>,
    /// Open pull request for this branch, if `gh` knows one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pull_request: Option<PullRequest>,
    /// Why a folder that is a repository is reported as `is_git: false`, for a person to act on
    /// (git refuses a folder another user owns).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issue: Option<String>,
    /// The working folder no longer exists (#479), as opposed to a plain folder that is not a repository: clients
    /// remember it for a short window instead of asking again on every render, focus and reconnect.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub missing: bool,
    /// Every changed file with its staged/unstaged state, so the changes view
    /// can offer stage, unstage and discard per file truthfully.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub files: Vec<GitFileStatus>,
    /// Group threads: one entry per member in project order, excluded members
    /// included (`included: false`). The fields above are the primary's.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub repos: Vec<RepoGitStatus>,
}
/// One changed file in `git status`: which side of the index its change sits on.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct GitFileStatus {
    /// Path relative to the repository root.
    pub path: String,
    /// A staged rename/copy's original path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
    /// The index differs from HEAD for this file.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub staged: bool,
    /// The working tree differs from the index for this file.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unstaged: bool,
    /// Not tracked by git yet.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub untracked: bool,
    /// Unmerged: a conflict to resolve.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub conflicted: bool,
}
/// One member's git state in a group thread.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct RepoGitStatus {
    pub repo: String,
    pub name: String,
    pub included: bool,
    pub status: MemberStatus,
    /// `repos` is always empty here.
    #[serde(flatten)]
    pub git: GitStatus,
}
method!(GitStatusMethod, "git.status", Some(Scope::OrchestrationRead), GitStatusParams, GitStatus);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct GitLogParams {
    pub thread_id: ThreadId,
    /// Newest commits to return. Defaults to 30, capped at 1000.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    /// Matching commits to skip before the page, for paging older history.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offset: Option<u32>,
    /// Walk every branch, remote, and tag instead of only HEAD's history.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub all_branches: bool,
    /// Search message text, author, or hash prefix. Graph lanes keep
    /// their unfiltered context; only matching commits are returned.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
    /// One of the thread's additional folders (#997), a Git checkout, instead of its main
    /// checkout. Daemons listing [`crate::network::features::PROJECT_ROOTS_GIT_HISTORY_V1`]
    /// answer it; the folder must be a Git checkout.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_id: Option<ProjectRootId>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct GitLogEntry {
    pub hash: String,
    pub author: String,
    /// Author date, RFC 3339.
    pub date: String,
    pub subject: String,
    /// Parent hashes, first parent first; empty for a root commit.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub parents: Vec<String>,
    /// Branch, remote, and tag labels on this commit.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub refs: Vec<String>,
    /// The full commit message.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub message: String,
    /// This commit's lane in the branch graph.
    #[serde(default)]
    pub lane: u32,
    /// Lanes merging into this commit from above, its own included when claimed.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub incoming: Vec<u32>,
    /// Lanes passing straight through this row.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub through: Vec<u32>,
    /// Lanes leaving toward the parents, first parent first.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub outgoing: Vec<u32>,
    /// Lanes this row's graph spans.
    #[serde(default)]
    pub lane_count: u32,
    /// HEAD points at this commit.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_head: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct GitLogResult {
    /// Newest first; empty before the first commit.
    pub commits: Vec<GitLogEntry>,
    /// The branch these commits belong to, when HEAD names one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    /// Another page of matching commits follows this one.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub has_more: bool,
}
method!(GitLog, "git.log", Some(Scope::OrchestrationRead), GitLogParams, GitLogResult);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct GitBranchesParams {
    pub project_id: ProjectId,
    /// With `root_id`, the thread whose additional folder to list branches for (#997).
    /// Daemons listing [`crate::network::features::PROJECT_ROOTS_GIT_ACTIONS_V1`] answer it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    /// One of the thread's additional folders, a Git checkout, instead of the project folder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_id: Option<ProjectRootId>,
    /// Group projects: the member whose branches to list. Defaults to the primary.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    /// Fetch every remote first (prunes deleted branches; never prompts for credentials).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub fetch: bool,
    /// Also list remote-tracking branches (`origin/feature`) that have no local branch of the same name.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub include_remote: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct BranchInfo {
    pub name: String,
    pub is_current: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream: Option<String>,
    /// Committer time of the tip commit, unix seconds.
    pub committed_at: i64,
    /// A remote-tracking branch (`name` is `origin/feature`). Starting a chat on it in the checkout makes a local
    /// branch that tracks it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub remote: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct GitBranchesResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current: Option<String>,
    /// The base branch last picked for this project (this member, for a
    /// group) on this machine, while it still exists: a new chat opens with
    /// it selected. Absent until one is picked, and after it is deleted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remembered: Option<String>,
    /// Local branches, most recently committed first, then the remote ones when asked for. Empty when the project is
    /// not a repository.
    pub branches: Vec<BranchInfo>,
}
method!(GitBranches, "git.branches", Some(Scope::OrchestrationRead), GitBranchesParams, GitBranchesResult);

/// Switch the thread's checkout to `branch`, creating it first when `create`
/// is set. A remote-tracking name (`origin/feature`) with no local branch
/// gets a local branch tracking it. Refused while any thread is running in
/// the same checkout, so a switch never moves files under a running turn,
/// and refused on a dirty tree. The reply is the fresh status. Daemons
/// listing [`crate::network::features::GIT_SWITCH_BRANCH_V1`] answer it.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct GitSwitchBranchParams {
    pub thread_id: ThreadId,
    /// One of the thread's additional folders (#997) to switch instead of its main checkout.
    /// Daemons listing [`crate::network::features::PROJECT_ROOTS_GIT_ACTIONS_V1`] answer it; the
    /// folder must be a read-write Git checkout without its own worktree for this thread.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_id: Option<ProjectRootId>,
    pub branch: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub create: bool,
}
method!(GitSwitchBranch, "git.switch_branch", Some(Scope::OrchestrationOperate), GitSwitchBranchParams, GitStatus);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct GitCommitParams {
    pub thread_id: ThreadId,
    /// One of the thread's additional folders (#997) to act on instead of its main checkout.
    /// Daemons listing [`crate::network::features::PROJECT_ROOTS_GIT_V1`] answer it; the folder must be a Git checkout.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_id: Option<ProjectRootId>,
    /// Omit to generate a message from the diff. A given message is committed exactly as written.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    /// Stage every change first. Omit (older clients) or `true`: all changes; `false`: staged changes only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_unstaged: Option<bool>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct GitCommitResult {
    /// The primary's commit, or the first member committed in a group thread.
    pub commit: String,
    pub message: String,
    /// Group threads: every member committed, in project order.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub commits: Vec<RepoCommit>,
    /// Commits on HEAD that no remote branch has yet (the primary's, for a group), so a
    /// commit without a push can say how far ahead it left the branch.
    #[serde(default)]
    pub ahead: u32,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct RepoCommit {
    pub repo: String,
    pub commit: String,
    pub message: String,
}
method!(GitCommit, "git.commit", Some(Scope::OrchestrationOperate), GitCommitParams, GitCommitResult);

/// The generated draft a commit form prefills, editable before anything is committed.
/// Group threads return an empty message: each member generates its own at commit time.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct GitCommitDraftParams {
    pub thread_id: ThreadId,
    /// The commit this draft prefills: omit or `true` for all changes, `false`
    /// when only the staged set will be committed, so the message describes
    /// exactly that set.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_unstaged: Option<bool>,
    /// One of the thread's additional folders (#997) to act on instead of its main checkout.
    /// Daemons listing [`crate::network::features::PROJECT_ROOTS_GIT_V1`] answer it; the folder must be a Git checkout.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_id: Option<ProjectRootId>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct GitCommitDraftResult {
    pub message: String,
}
method!(GitCommitDraft, "git.commit_draft", Some(Scope::OrchestrationOperate), GitCommitDraftParams, GitCommitDraftResult);

/// Push the current branch on its own, separate from committing. A force push
/// (`--force-with-lease`) needs `confirm_branch` and `confirm_remote` to name
/// exactly the branch and remote being overwritten.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct GitPushParams {
    pub thread_id: ThreadId,
    /// One of the thread's additional folders (#997) to act on instead of its main checkout.
    /// Daemons listing [`crate::network::features::PROJECT_ROOTS_GIT_V1`] answer it; the folder must be a Git checkout.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_id: Option<ProjectRootId>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub force: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirm_branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirm_remote: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct GitPushResult {
    pub branch: String,
    pub remote: String,
    /// Commits still not on any remote branch after the push (normally 0).
    #[serde(default)]
    pub ahead: u32,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub forced: bool,
    /// The push was cancelled while it ran. The remote may already have
    /// accepted it before the cancel landed, so this never claims the
    /// branch is still only local.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub cancelled: bool,
    /// Group threads: every member pushed, in project order.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub repos: Vec<RepoPush>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct RepoPush {
    pub repo: String,
    pub branch: String,
    pub remote: String,
}
method!(GitPush, "git.push", Some(Scope::OrchestrationOperate), GitPushParams, GitPushResult);

/// Stop the push running for this thread (and folder, when named). The
/// `git.push` call itself answers with `cancelled` set; this call only
/// reports whether a push was there to stop. Daemons listing
/// [`crate::network::features::GIT_PUSH_CANCEL_V1`] answer it.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct GitPushCancelParams {
    pub thread_id: ThreadId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_id: Option<ProjectRootId>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct GitPushCancelResult {
    /// A push was running and was told to stop. False when it had already
    /// finished, so its own result stands.
    pub cancelled: bool,
}
method!(GitPushCancel, "git.push_cancel", Some(Scope::OrchestrationOperate), GitPushCancelParams, GitPushCancelResult);

/// Stage or unstage whole files, or one hunk when `patch` is set. Paths are
/// repository-relative; the daemon refuses anything that would escape the
/// checkout. The reply is the fresh status, so the changes view updates from
/// the same round trip.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct GitPathsParams {
    pub thread_id: ThreadId,
    /// One of the thread's additional folders (#997) to act on instead of its main checkout.
    /// Daemons listing [`crate::network::features::PROJECT_ROOTS_GIT_V1`] answer it; the folder must be a Git checkout.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_id: Option<ProjectRootId>,
    pub paths: Vec<String>,
    /// One hunk as a self-contained unified patch for the single named path
    /// (#109). Stage applies it to the index, unstage applies it in reverse.
    /// The daemon validates that both headers name that path before applying.
    /// Discard never takes a patch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub patch: Option<String>,
}
method!(GitStage, "git.stage", Some(Scope::OrchestrationOperate), GitPathsParams, GitStatus);
method!(GitUnstage, "git.unstage", Some(Scope::OrchestrationOperate), GitPathsParams, GitStatus);
// Discard whole files: tracked files return to HEAD (staged and unstaged
// changes both go), untracked files are deleted. The client confirms first,
// naming each file; the daemon never asks.
method!(GitDiscard, "git.discard", Some(Scope::OrchestrationOperate), GitPathsParams, GitStatus);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct GitStashCreateParams {
    pub thread_id: ThreadId,
    /// One of the thread's additional folders (#997) to stash instead of its main checkout.
    /// Daemons listing [`crate::network::features::PROJECT_ROOTS_GIT_ACTIONS_V1`] answer it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_id: Option<ProjectRootId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub include_untracked: bool,
}
method!(GitStashCreate, "git.stash_create", Some(Scope::OrchestrationOperate), GitStashCreateParams, GitStatus);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct GitStashListParams {
    pub thread_id: ThreadId,
    /// One of the thread's additional folders (#997) whose stashes to list.
    /// Daemons listing [`crate::network::features::PROJECT_ROOTS_GIT_ACTIONS_V1`] answer it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_id: Option<ProjectRootId>,
}
/// One stash entry, newest first in the list.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct GitStash {
    /// The `stash@{index}` position; shifts as entries are created or dropped.
    pub index: u32,
    /// The stash commit id. Stable while the entry exists, unlike `index`.
    /// Absent from daemons that predate the identity guard.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub id: String,
    pub message: String,
    /// When the stash was created, unix seconds.
    pub created_at: i64,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct GitStashListResult {
    pub stashes: Vec<GitStash>,
}
method!(GitStashList, "git.stash_list", Some(Scope::OrchestrationRead), GitStashListParams, GitStashListResult);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct GitStashActionParams {
    pub thread_id: ThreadId,
    /// One of the thread's additional folders (#997) to act on instead of its main checkout.
    /// Daemons listing [`crate::network::features::PROJECT_ROOTS_GIT_ACTIONS_V1`] answer it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_id: Option<ProjectRootId>,
    pub index: u32,
    /// The picked stash commit id from `git.stash_list`. The daemon refuses
    /// when the entry at `index` is no longer this stash. Absent from older
    /// clients, which are refused rather than acting on a shifted number.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_id: Option<String>,
}
// Apply keeps the stash entry; pop applies and drops it (only when it
// applies cleanly); drop deletes it without applying.
method!(GitStashApply, "git.stash_apply", Some(Scope::OrchestrationOperate), GitStashActionParams, GitStatus);
method!(GitStashPop, "git.stash_pop", Some(Scope::OrchestrationOperate), GitStashActionParams, GitStatus);
method!(GitStashDrop, "git.stash_drop", Some(Scope::OrchestrationOperate), GitStashActionParams, GitStatus);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PullRequest {
    pub number: u64,
    pub title: String,
    pub url: String,
    pub state: String,
    pub head: String,
    pub base: String,
    pub is_draft: bool,
    pub author: String,
    pub updated_at: chrono::DateTime<chrono::Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_avatar_url: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub author_is_bot: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<chrono::DateTime<chrono::Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub additions: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deletions: Option<u32>,
    /// APPROVED | CHANGES_REQUESTED | REVIEW_REQUIRED
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_decision: Option<String>,
    /// MERGEABLE | CONFLICTING | UNKNOWN
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mergeable: Option<String>,
    /// CLEAN | BLOCKED | BEHIND | DIRTY | UNSTABLE | DRAFT | HAS_HOOKS | UNKNOWN.
    /// Lists carry it so rows group by readiness without a detail fetch per row.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merge_state_status: Option<String>,
    /// Auto-merge is armed on this pull request.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_merge: Option<PrAutoMerge>,
    /// The pull request sits in the base branch's merge queue. Detail reads fill
    /// it; list reads leave it absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merge_queue: Option<PrMergeQueue>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub labels: Vec<PrLabel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checks_summary: Option<PrChecksSummary>,
    /// Group projects: the member repository (path relative to the group folder)
    /// this pull request belongs to. None for single-repository projects.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
}

/// GitHub auto-merge: the pull request merges itself once its requirements pass.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PrAutoMerge {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled_by: Option<String>,
    /// squash | merge | rebase
    pub merge_method: String,
}

/// A merge queue entry: where the pull request waits for the base branch.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PrMergeQueue {
    /// 1-based position in the queue.
    pub position: u32,
    /// QUEUED | AWAITING_CHECKS | MERGEABLE | UNMERGEABLE | LOCKED
    pub state: String,
    /// Seconds until it merges, when the host estimates one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub estimated_time_to_merge: Option<u32>,
    /// Who added it to the queue.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enqueued_by: Option<String>,
}

/// A person on a pull request (assignee, or any actor).
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PrPerson {
    pub login: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar_url: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_bot: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct PrLabel {
    pub name: String,
    /// Hex without '#', as GitHub returns it.
    pub color: String,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, JsonSchema)]
pub struct PrChecksSummary {
    pub total: u32,
    pub passed: u32,
    pub failed: u32,
    pub pending: u32,
    pub skipped: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PrCreateParams {
    pub thread_id: ThreadId,
    /// One of the thread's additional folders (#997) to act on instead of its main checkout.
    /// Daemons listing [`crate::network::features::PROJECT_ROOTS_PULL_REQUEST_V1`] answer it; the folder must be a Git checkout.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_id: Option<ProjectRootId>,
    /// Omit either to generate from the thread's diff.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base: Option<String>,
    #[serde(default)]
    pub draft: bool,
    /// Commit uncommitted changes first (message generated when needed).
    #[serde(default = "default_true_pr")]
    pub commit_first: bool,
}
fn default_true_pr() -> bool {
    true
}
method!(PrCreate, "github.pr.create", Some(Scope::OrchestrationOperate), PrCreateParams, PullRequest);

/// Group threads: one pull request per changed member, cross-linked in their bodies.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PrCreateGroupParams {
    pub thread_id: ThreadId,
    /// Members to open pull requests for. Default: every included member with
    /// changes and a GitHub remote.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repos: Option<Vec<String>>,
    #[serde(default)]
    pub draft: bool,
    /// Commit uncommitted changes first (messages generated per member).
    #[serde(default = "default_true_pr")]
    pub commit_first: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct RepoPullRequest {
    pub repo: String,
    pub pull_request: PullRequest,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PrCreateGroupResult {
    /// Created pull requests, in project order.
    pub pull_requests: Vec<RepoPullRequest>,
    /// Members without a pull request: `path` is the member, `reason` a sentence
    /// such as "No GitHub remote", "No changes" or the error.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skipped: Vec<RejectedFolder>,
}
method!(PrCreateGroup, "github.pr.create_group", Some(Scope::OrchestrationOperate), PrCreateGroupParams, PrCreateGroupResult);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PrListParams {
    pub project_id: ProjectId,
    #[serde(default = "default_pr_state")]
    pub state: String,
    #[serde(default = "default_pr_limit")]
    pub limit: u32,
}
fn default_pr_state() -> String {
    "open".into()
}
fn default_pr_limit() -> u32 {
    30
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PrListResult {
    /// Group projects: the pull requests of every member that answered, in
    /// member order, each tagged with `repo`.
    pub pull_requests: Vec<PullRequest>,
    /// Group projects only: one row per member repository, in order, with the
    /// sentence explaining why its pull requests could not be listed.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub repos: Vec<PrListRepo>,
}
/// One member repository of a group project in a `github.pr.list` answer.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PrListRepo {
    /// Member path, relative to the group folder ("." is the folder itself).
    pub repo: String,
    /// Display name of the member.
    pub name: String,
    /// Why this member has no list: "No GitHub remote", a missing folder or the `gh` error.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// The member is not on GitHub (no remote, or none `gh` knows): nothing to list, and
    /// clients show no error for it. `error` still says why.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub skipped: bool,
    /// What `error` means and how to fix it, when Koko knows (the same shape as an RPC
    /// error's `data.problem`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<crate::rpc::Problem>,
}
method!(PrList, "github.pr.list", Some(Scope::OrchestrationRead), PrListParams, PrListResult);

// Native pull request review. Pages keep large repositories bounded.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PrDetailParams {
    pub project_id: ProjectId,
    pub number: u64,
    /// Group projects: the member repository (a `PullRequest.repo`) the pull
    /// request belongs to. Required for a group project; rejected for a single project.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    /// A background lookup (a followed pull request being re-read), not a
    /// person asking. Background reads stay out of the last slice of the
    /// GitHub API quota, so a manual read still works when polling has
    /// spent the rest. Absent means interactive and may use the reserve.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub background: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PrCheck {
    pub name: String,
    /// QUEUED | IN_PROGRESS | COMPLETED (check runs); empty for a commit status.
    pub status: String,
    /// GitHub's own conclusion, never folded: SUCCESS | FAILURE | CANCELLED | TIMED_OUT |
    /// ACTION_REQUIRED | SKIPPED | NEUTRAL | STALE | STARTUP_FAILURE, or the state of a commit status.
    pub conclusion: String,
    pub url: String,
    /// The branch rules require this check. None when GitHub did not say.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_required: Option<bool>,
    /// GitLab marked this job allowed to fail: a failed or canceled result is non-blocking
    /// and never counts as a failed check. Set only from GitLab's own flag.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub allow_failure: bool,
    /// The workflow a check run belongs to (a status or an app check has none).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow_name: Option<String>,
    /// RFC 3339.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    /// RFC 3339; absent while the check is running.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PrDetailResult {
    pub pull_request: PullRequest,
    pub body: String,
    pub head_sha: String,
    pub reviewers: Vec<String>,
    pub checks: Vec<PrCheck>,
    pub changed_files: u32,
    /// CLEAN | BLOCKED | BEHIND | DIRTY | UNSTABLE | DRAFT | HAS_HOOKS | UNKNOWN
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merge_state_status: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reviews: Vec<PrReviewer>,
    /// Issue comments plus review threads. None when the count query failed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comment_count: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merged_at: Option<chrono::DateTime<chrono::Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merged_by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub closed_at: Option<chrono::DateTime<chrono::Utc>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub assignees: Vec<PrPerson>,
    /// What the signed-in GitHub account may do here. None when GitHub did not answer
    /// (clients then show no bypass or branch-update actions).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub viewer: Option<PrViewer>,
    /// Commits the head is behind the base. Read only while `merge_state_status` is BEHIND.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub behind_by: Option<u32>,
    /// The checks list stopped at 500; `pull_request.checks_summary` covers what was read.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub checks_truncated: bool,
    /// Entries per timeline filter, for tab and filter counts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeline_counts: Option<PrTimelineCounts>,
    /// Provider-named merge blockers the shared verdict cannot derive from checks or reviews:
    /// "discussions", "blocked_by_mr", "external_checks", "pipeline", or "provider_status:<raw status>".
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub merge_blockers: Vec<String>,
    /// The latest-review history stopped at the read cap, so a viewer's approval state
    /// cannot be read from it reliably. Clients hide the header Approve action then.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub reviews_truncated: bool,
    /// The base branch merges through a merge queue: a ready pull request joins
    /// the queue instead of merging directly, whatever auto-merge allows.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub merge_queue_required: bool,
}
/// The signed-in GitHub account's abilities on one pull request.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PrViewer {
    /// Write access or above: may merge when the rules pass.
    pub can_merge: bool,
    /// May bypass branch protection and merge now ("Merge anyway").
    pub can_merge_as_admin: bool,
    pub can_update_branch: bool,
    pub can_enable_auto_merge: bool,
    pub can_disable_auto_merge: bool,
    /// May edit the pull request, so may take it out of draft.
    pub can_mark_ready: bool,
    /// May rename the pull request title. Absent from older daemons and from
    /// hosts without a permission signal: show no rename pencil.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub can_rename: bool,
    /// Merge methods the repository allows, in the order squash, merge, rebase.
    pub merge_methods: Vec<String>,
    /// The signed-in account's login, when the host said.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub login: Option<String>,
    /// The signed-in account authored this pull request.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_author: bool,
    /// The host supports approving here and the account may submit an approval.
    /// Absent from older daemons and from hosts without approval: no header action.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub can_approve: bool,
    /// An approval from this account counts toward the required review (write access
    /// or above on GitHub). A personal approval below that never satisfies the rules.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub approval_counts: bool,
    /// The account's latest review: APPROVED | CHANGES_REQUESTED | COMMENTED | DISMISSED.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_state: Option<String>,
    /// The head commit that latest review was submitted against. An approval for an
    /// older commit is stale once the head moves.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_commit: Option<String>,
}
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, JsonSchema)]
pub struct PrTimelineCounts {
    pub comments: u32,
    pub reviews: u32,
    pub commits: u32,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PrReviewer {
    pub login: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar_url: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_bot: bool,
    /// APPROVED | CHANGES_REQUESTED | COMMENTED | DISMISSED | REQUESTED
    pub state: String,
    /// The head commit the review was submitted against, when the host said.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_sha: Option<String>,
}
method!(PrDetail, "github.pr.detail", Some(Scope::OrchestrationRead), PrDetailParams, PrDetailResult);
#[derive(Debug, Clone, Copy, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PrPageKind {
    Files,
    Comments,
    Reviews,
    ReviewComments,
    Checks,
    /// One chronological history, oldest first: comments, reviews (with their inline
    /// comments), commits, force pushes, review requests, ready/draft, merge and close.
    /// Paged by `cursor`, not `page`.
    Timeline,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PrPageParams {
    pub project_id: ProjectId,
    pub number: u64,
    pub kind: PrPageKind,
    #[serde(default = "default_pr_page")]
    pub page: u32,
    /// Group projects: the member repository (a `PullRequest.repo`) the pull
    /// request belongs to. Required for a group project; rejected for a single project.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    /// `timeline` only: the `next_cursor` of the previous page. Omit for the first page.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
}
fn default_pr_page() -> u32 {
    1
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PrFile {
    pub path: String,
    pub old_path: Option<String>,
    pub status: String,
    pub additions: u32,
    pub deletions: u32,
    pub patch: String,
    pub patch_truncated: bool,
    /// Blob sha of the file at the head; it changes when the file does.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha: Option<String>,
    /// A generated file (a lockfile or a generated-code header): clients list
    /// it after hand-written files, counts visible.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub generated: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PrReviewEntry {
    pub id: u64,
    pub author: String,
    pub body: String,
    pub state: String,
    pub path: Option<String>,
    pub line: Option<u32>,
    pub side: Option<String>,
    pub url: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar_url: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub author_is_bot: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PrPageResult {
    #[serde(default)]
    pub checks: Vec<PrCheck>,
    pub files: Vec<PrFile>,
    pub entries: Vec<PrReviewEntry>,
    pub page: u32,
    pub has_more: bool,
    /// `timeline` only, oldest first.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub timeline: Vec<PrTimelineEvent>,
    /// `timeline` only: pass as `cursor` to read the following page. Present while `has_more`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PrTimelineKind {
    Comment,
    Review,
    Commit,
    ForcePush,
    ReviewRequested,
    ReadyForReview,
    ConvertedToDraft,
    Merged,
    Closed,
    Reopened,
}
/// An inline comment inside a timeline review.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PrTimelineInline {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    pub body: String,
    pub url: String,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PrTimelineEvent {
    /// GitHub's node id; stable, so it is the row key.
    pub id: String,
    pub kind: PrTimelineKind,
    /// RFC 3339.
    pub created_at: String,
    /// Who did it. Empty when the account was deleted.
    pub author: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar_url: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub author_is_bot: bool,
    /// Comment or review text (bounded), or a commit's first line.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub body: String,
    /// `review`: APPROVED | CHANGES_REQUESTED | COMMENTED | DISMISSED | PENDING.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// `commit`: the commit. `force_push`: the new head.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha: Option<String>,
    /// `force_push`: the head it replaced.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before_sha: Option<String>,
    /// `review_requested`: the user or team asked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    /// `review`: its inline comments (first 20).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub inline_comments: Vec<PrTimelineInline>,
    /// `review`: how many inline comments it has in all.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inline_count: Option<u32>,
}
method!(PrPage, "github.pr.page", Some(Scope::OrchestrationRead), PrPageParams, PrPageResult);

/// One step of a guided review: a stop in the reading order, linked to the
/// exact hunks it covers when it names a path and line range.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct PrGuideStep {
    pub title: String,
    pub body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_line: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_line: Option<u32>,
    /// Risky or subtle: the reviewer should slow down here.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub look_closely: bool,
    /// Renames, formatting, generated output. The daemon stores mechanical
    /// steps after every other step, in the order they were written.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub mechanical: bool,
}

/// An agent-written reading order for one pull request, tied to the head it
/// was written for. Clients mark it stale when the head moves.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct PrReviewGuide {
    pub head_sha: String,
    pub summary: String,
    pub steps: Vec<PrGuideStep>,
    pub written_at: chrono::DateTime<chrono::Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PrGuideGetParams {
    pub project_id: ProjectId,
    pub number: u64,
    /// Group projects: the member repository the pull request belongs to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    /// The head the client is looking at now. A guide written for another
    /// head comes back with `stale` set.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_head_sha: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PrGuideSetParams {
    pub project_id: ProjectId,
    pub number: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    pub head_sha: String,
    pub summary: String,
    pub steps: Vec<PrGuideStep>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct PrGuideResult {
    pub guide: Option<PrReviewGuide>,
    /// The stored guide was written for a different head than the one asked
    /// about. Always false when no current head was given.
    pub stale: bool,
}
method!(PrGuideGet, "github.pr.guide.get", Some(Scope::OrchestrationRead), PrGuideGetParams, PrGuideResult);
method!(PrGuideSet, "github.pr.guide.set", Some(Scope::OrchestrationOperate), PrGuideSetParams, PrGuideResult);
#[derive(Debug, Clone, Copy, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PrActionKind {
    Comment,
    Approve,
    RequestChanges,
    Checkout,
    /// Squash unless `merge_method` says otherwise; `admin` bypasses branch protection.
    Merge,
    Close,
    /// Arm GitHub auto-merge with `merge_method` (squash by default).
    EnableAutoMerge,
    DisableAutoMerge,
    /// Add the pull request to the base branch's merge queue at `head_sha`;
    /// the host picks the merge strategy.
    Enqueue,
    /// Remove the pull request from the merge queue.
    Dequeue,
    /// Merge the base branch into the head. Needs `head_sha`.
    UpdateBranch,
    /// Take a draft out of draft.
    MarkReady,
    /// Rename the title to `title`, sent in a request body, never in argv.
    Rename,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PrInlineComment {
    pub path: String,
    pub line: u32,
    /// RIGHT for the new version, LEFT for a removed line.
    pub side: String,
    pub body: String,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PrActionParams {
    pub project_id: ProjectId,
    pub number: u64,
    pub action: PrActionKind,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub inline_comments: Vec<PrInlineComment>,
    /// Required for checkout, reviews and merge: reject a changed PR head.
    #[serde(default)]
    pub head_sha: String,
    /// Checkout is allowed only into this inactive thread's managed worktree.
    #[serde(default)]
    pub thread_id: Option<ThreadId>,
    /// Verified repair preparation may preserve local changes belonging to this PR.
    #[serde(default)]
    pub for_repair: bool,
    /// Group projects: the member repository (a `PullRequest.repo`) the pull
    /// request belongs to. Required for a group project; rejected for a single project.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    /// `merge` and `enable_auto_merge`: squash (default) | merge | rebase.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merge_method: Option<String>,
    /// `merge`: bypass branch protection ("Merge anyway"). GitHub refuses it unless the
    /// signed-in account may.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub admin: bool,
    /// `rename`: the new title, trimmed by the daemon and capped at the host limit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}
method!(PrAction, "github.pr.action", Some(Scope::OrchestrationOperate), PrActionParams, Empty);

// Repository issues through `gh` (#217): a filtered, paged list and one issue with its comments.
// Group projects list every member (each row tagged with `repo`) and name the member to open one.

/// One issue as `gh issue list` and `gh issue view` report it.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct Issue {
    pub number: u64,
    pub title: String,
    pub url: String,
    /// OPEN | CLOSED
    pub state: String,
    /// COMPLETED | NOT_PLANNED | REOPENED, when GitHub says why the issue was closed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state_reason: Option<String>,
    pub author: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_avatar_url: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub author_is_bot: bool,
    pub created_at: chrono::DateTime<chrono::Utc>,
    pub updated_at: chrono::DateTime<chrono::Utc>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub labels: Vec<PrLabel>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub assignees: Vec<PrPerson>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub milestone: Option<String>,
    /// Numbers of the pull requests that will close this issue when they merge.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub linked_pull_requests: Vec<u64>,
    /// Group projects: the member repository (a `PrListRepo.repo`) the issue is in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct IssueListParams {
    pub project_id: ProjectId,
    /// open (default) | closed | all
    #[serde(default = "default_pr_state")]
    pub state: String,
    /// GitHub issue search text (title, body and comments).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub search: Option<String>,
    /// Only issues with every one of these labels.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub labels: Vec<String>,
    /// Only issues assigned to this login (`@me` for the signed-in account).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assignee: Option<String>,
    /// Issues per page, 1-100.
    #[serde(default = "default_pr_limit")]
    pub limit: u32,
    /// Issues to skip, newest first.
    #[serde(default)]
    pub offset: u32,
    /// Group projects: list just this member repository. Omit to merge every member.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct IssueListResult {
    /// Group projects: the issues of every member that answered, tagged with `repo`.
    pub issues: Vec<Issue>,
    /// More issues follow the last one returned.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub has_more: bool,
    /// The repository's labels (names and colors), for the Labels filter. Group projects: the union.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub labels: Vec<PrLabel>,
    /// Group projects only: one row per member repository, with why it could not be listed.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub repos: Vec<PrListRepo>,
}
method!(IssueList, "github.issue.list", Some(Scope::OrchestrationRead), IssueListParams, IssueListResult);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct IssueDetailParams {
    pub project_id: ProjectId,
    pub number: u64,
    /// Group projects: the member repository (an `Issue.repo`) the issue belongs to. Required for
    /// a group project; rejected for a single project.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct IssueComment {
    pub id: String,
    pub author: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_avatar_url: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub author_is_bot: bool,
    pub body: String,
    pub created_at: chrono::DateTime<chrono::Utc>,
    pub url: String,
}
/// A pull request that will close an issue.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct IssueLinkedPull {
    pub number: u64,
    pub title: String,
    pub url: String,
    /// OPEN | MERGED | CLOSED
    pub state: String,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct IssueDetailResult {
    pub issue: Issue,
    pub body: String,
    /// The first comments, oldest first (at most 100).
    pub comments: Vec<IssueComment>,
    /// All comments on the issue; more than `comments` holds when the thread is long.
    pub comment_count: u32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pull_requests: Vec<IssueLinkedPull>,
}
method!(IssueDetail, "github.issue.detail", Some(Scope::OrchestrationRead), IssueDetailParams, IssueDetailResult);

/// Comment on an issue, or on a pull request's conversation (GitHub keeps both as issue comments).
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct IssueCommentParams {
    pub project_id: ProjectId,
    /// The issue or pull request number.
    pub number: u64,
    /// Markdown, 1 to 65,536 characters.
    pub body: String,
    /// Group projects: the member repository the issue or pull request is in. Required for a group project;
    /// rejected for a single project.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
}
// The result is the comment GitHub made, as `github.issue.detail` lists comments.
method!(IssueCommentCreate, "github.issue.comment", Some(Scope::OrchestrationOperate), IssueCommentParams, IssueComment);

// GitHub Actions through `gh` (ADE-97): workflow runs on every branch, their jobs and steps, bounded
// job logs, reruns, cancel and `workflow_dispatch`. Group projects name the member in `repo`.

/// One workflow run, as GitHub's REST API reports it.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct WorkflowRun {
    pub id: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    /// The run's number within its workflow (`#695`).
    pub number: u64,
    pub attempt: u32,
    /// The workflow's name (`CI`).
    pub workflow_name: String,
    pub workflow_id: u64,
    /// The workflow file, `.github/workflows/ci.yml`.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub workflow_path: String,
    /// The commit title or the dispatch's run name.
    pub title: String,
    /// The branch or tag the run is on.
    pub head_branch: String,
    pub head_sha: String,
    /// push | pull_request | workflow_dispatch | schedule | …
    pub event: String,
    /// queued | in_progress | completed | waiting | requested | pending
    pub status: String,
    /// success | failure | cancelled | skipped | timed_out | action_required | neutral | stale | startup_failure;
    /// empty until the run completes.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub conclusion: String,
    pub url: String,
    /// RFC 3339.
    pub created_at: String,
    /// RFC 3339; the current attempt's start.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    /// Provider-reported execution time, when available.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_seconds: Option<u64>,
    /// RFC 3339.
    pub updated_at: String,
    /// Who started this attempt (a rerun names the person who reran it).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub actor: String,
    /// Pull request numbers this run belongs to (in this repository).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pull_requests: Vec<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ActionsRunsParams {
    pub project_id: ProjectId,
    /// Group projects: the member repository. Required for a group project.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    /// A workflow's id or file name (`ci.yml`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    /// A status (queued, in_progress, completed, …) or a conclusion (success, failure, …).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub event: Option<String>,
    #[serde(default = "default_actions_page")]
    pub page: u32,
    /// 1–100.
    #[serde(default = "default_actions_per_page")]
    pub per_page: u32,
    /// Pages to read from `page` on, 1–5, so a branch-grouped list holds enough runs; `has_more` speaks for the last.
    #[serde(default = "default_actions_page")]
    pub pages: u32,
    /// Also name each branch's pull request (`pulls`): one `gh pr list` per refresh, kept for a minute.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub pulls: bool,
}
fn default_actions_page() -> u32 {
    1
}
fn default_actions_per_page() -> u32 {
    30
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ActionsRunsResult {
    pub runs: Vec<WorkflowRun>,
    /// Runs matching the filters in all.
    pub total_count: u64,
    pub page: u32,
    pub has_more: bool,
    /// The signed-in `gh` account, so clients can tell runs the user started. None when `gh` did not say.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub viewer: Option<String>,
    /// With `pulls`: the latest pull request of each head branch (the 100 most recent, any state).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pulls: Vec<BranchPull>,
}
/// A head branch and its most recent pull request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct BranchPull {
    pub branch: String,
    pub number: u64,
    /// OPEN | CLOSED | MERGED
    pub state: String,
}
method!(ActionsRuns, "github.actions.runs", Some(Scope::OrchestrationRead), ActionsRunsParams, ActionsRunsResult);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct WorkflowStep {
    pub number: u32,
    pub name: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub conclusion: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct WorkflowJob {
    pub id: u64,
    pub name: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub conclusion: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
    pub url: String,
    /// The runner's labels (`ubuntu-latest`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub labels: Vec<String>,
    pub steps: Vec<WorkflowStep>,
    /// The GitLab stage this job belongs to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub allow_failure: bool,
    /// A GitLab trigger job, which has no runner trace.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub trigger: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub downstream_url: Option<String>,
    /// A GitLab external job's details page on the system that ran it. The job has no
    /// trace or retry here; its logs live at this URL.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external_url: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ActionsRunParams {
    pub project_id: ProjectId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    /// The run to read; 0 with `job_id` reads the run that job belongs to.
    #[serde(default)]
    pub run_id: u64,
    /// Instead of `run_id`: a job (a check run of GitHub Actions has the job's id) whose run to read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub job_id: Option<u64>,
    /// An earlier attempt to read instead of the latest.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt: Option<u32>,
    /// The commit a check reports on: the run is only read when it built this commit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_sha: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ActionsRunResult {
    /// The run as of the attempt read (`attempt`, else the latest).
    pub run: WorkflowRun,
    /// That attempt's jobs.
    pub jobs: Vec<WorkflowJob>,
    /// The jobs the workflow file declares at the run's commit, for the job graph; empty when the file can't be read
    /// (a dynamic workflow, a fork's commit) and the client lays the jobs out in run order.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub workflow_jobs: Vec<WorkflowJobSpec>,
    /// GitLab stages in pipeline order, empty when stage ordering is unavailable.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub stage_order: Vec<String>,
    /// Every attempt's outcome, oldest first, when the run has more than one.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attempts: Vec<RunAttempt>,
}
/// One job of a workflow file: what the job graph needs to place GitHub's jobs.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct WorkflowJobSpec {
    /// The key under `jobs:`.
    pub id: String,
    /// `name:` as written, `${{ }}` expressions included; empty when unset (GitHub then names the job by its id).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub name: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub needs: Vec<String>,
    /// `strategy.matrix`'s keys (`include`/`exclude` left out); empty for a matrix built by an expression. None without a matrix.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub matrix: Option<Vec<String>>,
    /// A reusable workflow the job calls; its jobs report as `<caller> / <callee>`.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub uses: String,
    /// The job has an `if:` condition.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub conditional: bool,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RunAttempt {
    pub attempt: u32,
    pub status: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub conclusion: String,
}
method!(ActionsRun, "github.actions.run", Some(Scope::OrchestrationRead), ActionsRunParams, ActionsRunResult);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ActionsLogParams {
    pub project_id: ProjectId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    pub job_id: u64,
    /// The run the job belongs to, for providers whose job ids are only unique inside a run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<u64>,
    /// First line to return, 0-based.
    #[serde(default)]
    pub offset: u32,
    /// Lines to return, 1–2000.
    #[serde(default = "default_actions_log_limit")]
    pub limit: u32,
    /// Instead of `offset`: the lines around the job's errors (or its tail), bounded for an agent prompt.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub excerpt: bool,
}
fn default_actions_log_limit() -> u32 {
    500
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ActionsLogResult {
    /// False while the job runs: GitHub publishes a job's log when it finishes.
    pub available: bool,
    /// The lines from `offset`, without GitHub's timestamps. ANSI codes are kept for the client to map.
    pub lines: Vec<String>,
    pub offset: u32,
    pub total_lines: u32,
    /// 0-based lines GitHub marked `##[error]` (first 50).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub error_lines: Vec<u32>,
    /// A line longer than 4 KiB was cut.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub clipped: bool,
}
method!(ActionsLog, "github.actions.log", Some(Scope::OrchestrationRead), ActionsLogParams, ActionsLogResult);

/// Report artifacts a commit's checks published (#1070): list them, or read one artifact's Markdown and
/// HTML reports. HTML is source text only, never rendered. No agent tool exposes this method.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ActionsArtifactsParams {
    pub project_id: ProjectId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    /// The commit whose reports are listed; a read is refused for an artifact from any other commit.
    pub head_sha: String,
    /// 0 lists the commit's artifacts; otherwise the artifact whose report files are read.
    #[serde(default)]
    pub artifact_id: u64,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ReportArtifact {
    pub id: u64,
    pub name: String,
    pub size_bytes: u64,
    pub run_id: u64,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub expired: bool,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ReportFile {
    pub path: String,
    /// `markdown` or `html`.
    pub kind: String,
    pub size_bytes: u64,
    /// The file as text, capped; empty when `too_large`.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub content: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub too_large: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ActionsArtifactsResult {
    pub artifacts: Vec<ReportArtifact>,
    /// The read artifact's report files; empty on a list call.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub files: Vec<ReportFile>,
}
method!(ActionsArtifacts, "github.actions.artifacts", Some(Scope::OrchestrationRead), ActionsArtifactsParams, ActionsArtifactsResult);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct Workflow {
    pub id: u64,
    pub name: String,
    /// `.github/workflows/ci.yml`
    pub path: String,
    /// active | disabled_manually | disabled_inactivity | …
    pub state: String,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ActionsWorkflowsParams {
    pub project_id: ProjectId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ActionsWorkflowsResult {
    pub workflows: Vec<Workflow>,
    /// The repository's default branch, where a dispatch runs unless told otherwise.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub default_branch: String,
}
method!(ActionsWorkflows, "github.actions.workflows", Some(Scope::OrchestrationRead), ActionsWorkflowsParams, ActionsWorkflowsResult);

/// One `workflow_dispatch` input.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct WorkflowInput {
    pub name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub required: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub default: String,
    /// string | boolean | choice | number | environment
    pub kind: String,
    /// `choice` only.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ActionsWorkflowParams {
    pub project_id: ProjectId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    /// A workflow's id or file name.
    pub workflow: String,
    /// Read the workflow file at this branch. Default: the repository's default branch.
    #[serde(rename = "ref", default, skip_serializing_if = "Option::is_none")]
    pub git_ref: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ActionsWorkflowResult {
    /// The file has a `workflow_dispatch` trigger, so it can be started by hand.
    pub dispatchable: bool,
    pub inputs: Vec<WorkflowInput>,
}
method!(ActionsWorkflow, "github.actions.workflow", Some(Scope::OrchestrationRead), ActionsWorkflowParams, ActionsWorkflowResult);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ActionsActionKind {
    /// Run every job again.
    Rerun,
    /// Run the failed jobs (and what they need) again.
    RerunFailed,
    /// Run one job (`job_id`) again.
    RerunJob,
    Cancel,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ActionsActionParams {
    pub project_id: ProjectId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    pub action: ActionsActionKind,
    pub run_id: u64,
    /// `rerun_job` only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub job_id: Option<u64>,
    /// The commit a check reports on: the action only runs when the run built this commit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_sha: Option<String>,
}
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct ActionsActionResult {
    /// The run to show now: a re-run that starts a new run names it here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<u64>,
}
method!(ActionsAction, "github.actions.action", Some(Scope::OrchestrationOperate), ActionsActionParams, ActionsActionResult);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ActionsDispatchParams {
    pub project_id: ProjectId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    /// A workflow's id or file name.
    pub workflow: String,
    /// The branch or tag to run on.
    #[serde(rename = "ref")]
    pub git_ref: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub inputs: BTreeMap<String, String>,
}
method!(ActionsDispatch, "github.actions.dispatch", Some(Scope::OrchestrationOperate), ActionsDispatchParams, Empty);

// Product star actions use the daemon's configured Koko repository.

/// `github.starred`: no parameters.
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct GithubStarredParams {}
/// Whether `gh`'s signed-in account starred the configured Koko repository.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct GithubStarredResult {
    /// GitHub answered 204: starred. False when it answered 404, and when `gh` is missing or signed out.
    pub starred: bool,
    /// `gh` is installed and signed in, so `github.star` can star the repository.
    pub can_star: bool,
    /// GitHub owner/repository. Absent on older daemons.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
}
method!(GithubStarred, "github.starred", Some(Scope::OrchestrationRead), GithubStarredParams, GithubStarredResult);

/// `github.star`: no parameters. Stars the configured Koko repository as `gh`'s signed-in account; an error when
/// `gh` is missing, signed out or GitHub refuses (the client then opens the repository page instead).
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct GithubStarParams {}
method!(GithubStar, "github.star", Some(Scope::OrchestrationOperate), GithubStarParams, Empty);
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct WorktreeInspectParams {
    pub thread_id: ThreadId,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct WorktreeInspectResult {
    pub path: String,
    pub branch: String,
    pub exists: bool,
    pub clean: bool,
    pub merged: bool,
    /// Why a non-ancestor branch still counts as merged (a rebase, cherry-pick
    /// or squash landing proven from patch content), for the cleanup dialog.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merged_explanation: Option<String>,
    pub ignored_files: u32,
    pub blockers: Vec<String>,
    pub eligible: bool,
}
method!(WorktreeInspect, "threads.worktree.inspect", Some(Scope::OrchestrationRead), WorktreeInspectParams, WorktreeInspectResult);
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct WorktreeRemoveParams {
    pub thread_id: ThreadId,
    /// Explicit confirmation for dirty or unmerged work. Dirty source is retained in a recovery ref.
    #[serde(default)]
    pub force: bool,
    /// Only merged branches can be deleted. The default keeps the branch.
    #[serde(default)]
    pub delete_branch: bool,
}
method!(WorktreeRemove, "threads.worktree.remove", Some(Scope::OrchestrationOperate), WorktreeRemoveParams, WorktreeInspectResult);

/// `threads.worktree.merge_preview`: can this thread's worktree branch
/// fast-forward into a local branch? Daemons listing
/// [`crate::network::features::WORKTREE_MERGE_V1`] answer it.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct WorktreeMergePreviewParams {
    pub thread_id: ThreadId,
    /// Local branch to preview against. Absent: the project checkout's
    /// branch first, then the newest other local branch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_branch: Option<String>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum WorktreeMergeVerdict {
    FastForward,
    AlreadyMerged,
    Diverged,
    DirtyWorktree,
    DirtyTarget,
    TargetCheckedOut,
    SameBranch,
    NoTarget,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct WorktreeMergeCommit {
    pub id: String,
    pub subject: String,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct WorktreeMergePreviewResult {
    pub source_branch: String,
    /// Local branch choices, project checkout branch first, source excluded.
    pub targets: Vec<String>,
    pub target_branch: Option<String>,
    /// Commits in `target..source`, newest first, capped.
    pub commits: Vec<WorktreeMergeCommit>,
    pub commit_count: u32,
    pub verdict: WorktreeMergeVerdict,
    /// Plain-words verdict for the dialog status line.
    pub message: String,
    pub source_head: String,
    pub target_head: Option<String>,
}
method!(
    WorktreeMergePreview,
    "threads.worktree.merge_preview",
    Some(Scope::OrchestrationRead),
    WorktreeMergePreviewParams,
    WorktreeMergePreviewResult
);
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct WorktreeMergeParams {
    pub thread_id: ThreadId,
    pub target_branch: String,
    /// Heads from the preview. Confirm refuses when either moved.
    pub expected_source_head: String,
    pub expected_target_head: String,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct WorktreeMergeResult {
    pub target_branch: String,
    /// The target branch head after the merge.
    pub head: String,
    pub already_merged: bool,
    pub inspect: WorktreeInspectResult,
}
method!(WorktreeMerge, "threads.worktree.merge", Some(Scope::OrchestrationOperate), WorktreeMergeParams, WorktreeMergeResult);

// ---- files ----

/// Find files in a project by fuzzy path match, for @mentions in the composer.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct FilesSearchParams {
    pub project_id: ProjectId,
    /// Case-insensitive; every character must appear in order in the path.
    #[serde(default)]
    pub query: String,
    #[serde(default = "default_files_limit")]
    pub limit: u32,
    /// Search a thread's workspace (its worktree) instead of the project root. The thread must belong to the project.
    /// Daemons listing [`crate::network::features::FILES_THREAD_ROOT_V1`] read it; older ones search the project.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    /// One of the project's additional folders (#997): paths are relative to it instead of the main
    /// folder. With `thread_id` the folder must be one the thread was given. Daemons listing
    /// [`crate::network::features::PROJECT_ROOTS_FILES_V1`] read it; older ones answer for the main folder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_id: Option<ProjectRootId>,
    /// Opaque id of the composer panel searching. A newer search from the
    /// same connection and panel cancels the previous in-flight one, which
    /// then answers with an empty result; other panels stay independent.
    /// Results come from a workspace index cached for up to three seconds,
    /// so a new file appears at the latest on the first query after that
    /// entry expires; every delivered path is re-checked live, so a cached
    /// index never shows a deleted, refused, or permission-revoked path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub panel: Option<String>,
}
fn default_files_limit() -> u32 {
    30
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct FilesSearchResult {
    /// Paths relative to the project root, best match first.
    pub files: Vec<String>,
    /// Folders relative to the project root, best match first, for folder
    /// mentions. Absent from daemons that predate folder mentions.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub folders: Vec<String>,
    /// Total files considered, so clients can say "of N".
    pub total: u32,
}
method!(FilesSearch, "files.search", Some(Scope::OrchestrationRead), FilesSearchParams, FilesSearchResult);

/// One batch of a content search. Results stream batch by batch: pass
/// `next_cursor` back as `cursor` until it comes back absent. Stopping is
/// simply not asking for the next batch; each batch is time and size capped,
/// so no daemon work outlives one batch. Daemons listing
/// [`crate::network::features::FILES_SEARCH_CONTENT_V1`] answer it.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct FilesSearchContentParams {
    pub project_id: ProjectId,
    /// Literal text to find in file contents. Case-insensitive unless `case_sensitive`.
    pub query: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub case_sensitive: bool,
    /// Match only where the text is not touching a letter, digit, or underscore.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub whole_word: bool,
    /// Matches per batch, capped by the daemon.
    #[serde(default = "default_content_limit")]
    pub limit: u32,
    /// Opaque resume point from the previous batch's `next_cursor`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    /// Search a thread's workspace (its worktree) instead of the project root.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    /// One of the project's additional folders (#997): paths are relative to it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_id: Option<ProjectRootId>,
    /// Opaque id of the panel searching, as on `files.search`: a newer search
    /// from the same connection and panel cancels the previous in-flight batch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub panel: Option<String>,
}
fn default_content_limit() -> u32 {
    100
}
/// One matching line. One match per line, the first on that line.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct FileContentMatch {
    /// Path relative to the searched root.
    pub path: String,
    /// 1-based line number.
    pub line: u32,
    /// The matching line, trimmed and clipped around the match when long.
    pub text: String,
    /// Match start and end in `text`, in UTF-16 code units for JS clients.
    pub match_start: u32,
    pub match_end: u32,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct FilesSearchContentResult {
    pub matches: Vec<FileContentMatch>,
    /// Pass back as `cursor` for the next batch. Absent when the search is done,
    /// so a present cursor also means more matches may exist.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
    /// Files in the searched index, so clients can say "of N".
    pub total_files: u32,
    /// Files this batch skipped as binary.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub skipped_binary: u32,
    /// Files this batch skipped for passing the size cap.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub skipped_large: u32,
}
fn is_zero(value: &u32) -> bool {
    *value == 0
}
method!(FilesSearchContent, "files.search_content", Some(Scope::OrchestrationRead), FilesSearchContentParams, FilesSearchContentResult);

/// One entry of a directory listing, for the file explorer.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct FileEntry {
    pub name: String,
    /// Path relative to the project root.
    pub path: String,
    pub kind: FileEntryKind,
    /// Bytes, for files.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    /// When the entry last changed, on the machine that owns the files.
    /// Absent from older daemons and when the time cannot be read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub modified_at: Option<chrono::DateTime<chrono::Utc>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum FileEntryKind {
    File,
    Directory,
}

/// List one directory of a project (directories first, then files, sorted by name).
/// A listing may be reused for up to three seconds, so a new file appears at
/// the latest on the first listing after its directory entry expires; path,
/// type, and ancestor listing permission are re-checked on every delivery.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct FilesListParams {
    pub project_id: ProjectId,
    /// Directory relative to the project root (or the thread's workspace); empty for the root.
    #[serde(default)]
    pub path: String,
    /// List a thread's workspace (its worktree) instead of the project root. The thread must belong to the project.
    /// Daemons listing [`crate::network::features::FILES_THREAD_ROOT_V1`] read it; older ones list the project.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    /// One of the project's additional folders (#997): paths are relative to it instead of the main
    /// folder. With `thread_id` the folder must be one the thread was given. Daemons listing
    /// [`crate::network::features::PROJECT_ROOTS_FILES_V1`] read it; older ones answer for the main folder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_id: Option<ProjectRootId>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct FilesListResult {
    pub entries: Vec<FileEntry>,
}
method!(FilesList, "files.list", Some(Scope::OrchestrationRead), FilesListParams, FilesListResult);

/// Read a text file of a project, capped at `max_bytes`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct FilesReadParams {
    pub project_id: ProjectId,
    /// File relative to the project root.
    pub path: String,
    #[serde(default = "default_files_read_max")]
    pub max_bytes: u64,
    /// A `version` from an earlier read: when the file still has it, the
    /// result is `unchanged` with no content (a cheap "changed on disk" check).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub if_version: Option<String>,
    /// One of the project's additional folders (#997): paths are relative to it instead of the main
    /// folder. With `thread_id` the folder must be one the thread was given. Daemons listing
    /// [`crate::network::features::PROJECT_ROOTS_FILES_V1`] read it; older ones answer for the main folder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_id: Option<ProjectRootId>,
    /// Manual override: decode as this legacy encoding label (GBK, Shift_JIS,
    /// CP949, Windows-1252) instead of detecting. Absent detects.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encoding: Option<String>,
}
fn default_files_read_max() -> u64 {
    512 * 1024
}
/// One entry in a ZIP archive listing (#48). The name is shown as stored,
/// traversal segments included, except control and text-direction
/// characters, which the daemon replaces; nothing is extracted or opened.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ArchiveEntry {
    pub name: String,
    /// Uncompressed size in bytes, as the directory declares it.
    pub size: u64,
    pub compressed_size: u64,
    pub directory: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub encrypted: bool,
}

/// A bounded ZIP central-directory listing (#48): the daemon reads only the
/// directory at the end of the file, capped, and never unpacks an entry.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ArchiveListing {
    pub entries: Vec<ArchiveEntry>,
    /// Entries the directory declares, before the shown cap.
    pub total_entries: u64,
    /// True when entries past the cap, or a malformed tail, were left out.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct FilesReadResult {
    /// Decoded text (UTF-8, or a detected legacy encoding), empty for binary files.
    pub content: String,
    /// The legacy encoding `content` was decoded from, when it was not UTF-8.
    /// A save sends it back so the file keeps its encoding.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encoding: Option<String>,
    /// True when the file was cut at `max_bytes`.
    pub truncated: bool,
    /// True when the file does not look like text.
    pub binary: bool,
    /// Full size on disk in bytes.
    pub size: u64,
    /// Opaque on-disk version (modification time and size). Pass it back as
    /// `if_version` or as a write's `expected_version`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// True when `if_version` still matched; `content` is then empty.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unchanged: bool,
    /// True for a file outside the workspace the user allowed Koko to open: no write reaches it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub read_only: bool,
    /// For a binary file that is a ZIP container, its bounded entry listing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archive: Option<ArchiveListing>,
}
method!(FilesRead, "files.read", Some(Scope::OrchestrationRead), FilesReadParams, FilesReadResult);

/// Replace the contents of an existing text file of a project (atomically).
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct FilesWriteParams {
    pub project_id: ProjectId,
    /// File relative to the project root.
    pub path: String,
    /// The new UTF-8 contents, at most 2 MiB.
    pub content: String,
    /// The `version` the edit was based on. When the file changed since, the
    /// write fails with a conflict instead of overwriting it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_version: Option<String>,
    /// One of the project's additional folders (#997): the path is relative to it instead of the main
    /// folder, and a read-only folder refuses the write. With `thread_id` the folder must be one the thread was given. Daemons listing
    /// [`crate::network::features::PROJECT_ROOTS_FILES_V1`] read it; older ones answer for the main folder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_id: Option<ProjectRootId>,
    /// The legacy encoding the file was read in: the save writes it back in
    /// that encoding, and fails when a character cannot be represented there.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encoding: Option<String>,
    /// The user explicitly chose to convert the file to UTF-8 on this save.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub convert_to_utf8: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct FilesWriteResult {
    /// The file's new on-disk version.
    pub version: String,
    /// Size on disk in bytes.
    pub size: u64,
}
method!(FilesWrite, "files.write", Some(Scope::OrchestrationOperate), FilesWriteParams, FilesWriteResult);

/// Read a linked file inside the conversation's workspace, including its worktree.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadFileReadParams {
    pub thread_id: ThreadId,
    /// Relative to the thread cwd, or an absolute path inside it.
    pub path: String,
    #[serde(default = "default_files_read_max")]
    pub max_bytes: u64,
    /// See `FilesReadParams::if_version`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub if_version: Option<String>,
    /// See `FilesReadParams::encoding`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encoding: Option<String>,
}
method!(ThreadFileRead, "threads.files.read", Some(Scope::OrchestrationRead), ThreadFileReadParams, FilesReadResult);

/// Replace the contents of an existing text file inside the conversation's
/// workspace (the same files `threads.files.read` opens), atomically.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadFileWriteParams {
    pub thread_id: ThreadId,
    /// Relative to the thread cwd, or an absolute path inside it.
    pub path: String,
    /// The new UTF-8 contents, at most 2 MiB.
    pub content: String,
    /// See `FilesWriteParams::expected_version`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_version: Option<String>,
    /// See `FilesWriteParams::encoding`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encoding: Option<String>,
    /// See `FilesWriteParams::convert_to_utf8`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub convert_to_utf8: bool,
}
method!(ThreadFileWrite, "threads.files.write", Some(Scope::OrchestrationOperate), ThreadFileWriteParams, FilesWriteResult);

/// Find which of an answer's file references name a file in the conversation's
/// workspace, so a client can show them as file links.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadFilesResolveParams {
    pub thread_id: ThreadId,
    /// Paths as written, without a `:line` or `#L` suffix: relative to the
    /// thread cwd, absolute inside it, or a bare file name. At most 200.
    pub paths: Vec<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadFilesResolveResult {
    /// One entry per requested path, in order: the file relative to the thread
    /// cwd (what `threads.files.read` opens), or null when the path names no
    /// file, a file outside the workspace, or a bare name shared by several files.
    pub paths: Vec<Option<String>>,
}
method!(ThreadFilesResolve, "threads.files.resolve", Some(Scope::OrchestrationRead), ThreadFilesResolveParams, ThreadFilesResolveResult);

/// What the user decided about a file outside the workspace.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum OutsideAllow {
    /// Only ask whether it opens.
    #[default]
    Check,
    /// Open this file, read-only, until the daemon restarts.
    Once,
    /// Open every file in the file's folder, read-only, from now on.
    Folder,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum OutsideVerdict {
    /// `threads.files.read` opens it.
    Open,
    /// It opens once the user allows it.
    Ask,
    /// It cannot open from this client; see `reason`.
    Refused,
}
/// A link to a file outside the conversation's workspace. Read-only whatever the answer; only the desktop app on the
/// daemon's own machine can allow a file or folder, other clients see today's refusal unless the folder is allowed.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadFileOutsideParams {
    pub thread_id: ThreadId,
    /// As written in the link: absolute, or relative to the thread cwd. A `:line` or `#L10` suffix is ignored.
    pub path: String,
    #[serde(default)]
    pub allow: OutsideAllow,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadFileOutsideResult {
    pub verdict: OutsideVerdict,
    /// What `threads.files.read` opens: the file's absolute path outside the workspace, or the workspace-relative path
    /// when the link turned out to name a workspace file.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub path: String,
    /// The folder "Always allow" would add; absent when that folder can never be allowed (the file can still open once).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder: Option<String>,
    /// The file is in the system's temporary folder, where agents keep scratch files.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub scratch: bool,
    /// Why the file cannot open from here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}
method!(ThreadFileOutside, "threads.files.outside", Some(Scope::OrchestrationRead), ThreadFileOutsideParams, ThreadFileOutsideResult);

/// A video or audio file an agent's reply shows (`![demo](out/demo.mp4)`, `[voice](out/voice.mp3)`): an MP4, WebM
/// or QuickTime video, or an MP3, WAV, M4A, OGG, OPUS or FLAC audio file on this machine, named the way an image
/// reference is (relative to the thread's folder, absolute, `~/…` or `file://…`). Audio shares this method and its
/// ticket routes; the result's `mime` says which player the client draws.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadVideoParams {
    pub thread_id: ThreadId,
    pub path: String,
    /// Also mint a ticket for `GET /video/{ticket}`, the player page a web view loads.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub play: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadVideoResult {
    /// The file's name.
    pub name: String,
    pub size: u64,
    /// `video/mp4`, `video/webm`, `video/quicktime`, `audio/mpeg`, `audio/wav`, `audio/mp4`, `audio/ogg` or `audio/flac`.
    pub mime: String,
    /// With `play`: the ticket for `/video/{ticket}` (the player) and `/video/{ticket}/media` (the bytes, by range).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ticket: Option<String>,
}
method!(ThreadVideo, "threads.videos.get", Some(Scope::OrchestrationRead), ThreadVideoParams, ThreadVideoResult);

/// A PDF document belonging to a thread: a workspace/project/outside file path or a stored asset/media hash.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadPdfParams {
    pub thread_id: ThreadId,
    /// Workspace, project, absolute, `~/…` or `file://…` path to the PDF.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// Root for relative `path`: `"thread"` (default) or `"project"`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root: Option<String>,
    /// Stored asset UUID or SHA-256 media hash.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub asset_id: Option<String>,
    /// Also mint a ticket for `GET /pdf/{ticket}/`, the self-hosted viewer page a web view loads.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub open: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ThreadPdfResult {
    /// The file's display name.
    pub name: String,
    pub size: u64,
    /// Always `application/pdf`.
    pub mime: String,
    /// With `open`: the ticket for `/pdf/{ticket}/` (the viewer) and `/pdf/{ticket}/media` (the bytes, by range).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ticket: Option<String>,
}
method!(ThreadPdf, "threads.pdfs.get", Some(Scope::OrchestrationRead), ThreadPdfParams, ThreadPdfResult);

// ---- skills ----

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct SkillsListParams {
    /// Omit to follow project/provider defaults; use "default" for the CLI account.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance: Option<String>,
    pub project_id: ProjectId,
    pub provider: ProviderKind,
    /// Also list the skills in other agents' folders, each tagged with its `home`. A daemon that predates this
    /// ignores it and returns only the agent's own skills.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub include_other_agents: bool,
    /// Skip plugin and connected-app mentions for skill pickers. Older daemons return the full catalog.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub skills_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct SkillsListResult {
    pub skills: Vec<SkillInfo>,
}
method!(SkillsList, "skills.list", Some(Scope::OrchestrationRead), SkillsListParams, SkillsListResult);

/// Read one skill for its page: the row `skills.list` gives for it, a file of its folder and the folder's files.
/// Only a skill Koko lists opens: one of `project_id`'s skills for `provider` (other agents' folders included), or,
/// without a project, one in a user skill folder. Nothing outside the skill's folder is read.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct SkillsReadParams {
    /// The skill's `SKILL.md`, as `skills.list` gives it, or its folder.
    pub path: String,
    /// A file of the skill's folder, relative to it. Omitted: `SKILL.md`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    /// With `provider`: the project whose skills may be read. Omitted: only the user skill folders.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<ProviderKind>,
    /// See `SkillsListParams::instance`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance: Option<String>,
    #[serde(default = "default_files_read_max")]
    pub max_bytes: u64,
}

/// A file of a skill's folder.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SkillFileEntry {
    /// Relative to the skill's folder, with `/` between parts.
    pub path: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct SkillsReadResult {
    /// The skill as `skills.list` lists it.
    pub skill: SkillInfo,
    /// The skill's folder, absolute.
    pub folder: String,
    /// The file read, relative to `folder`.
    pub file: String,
    pub read: FilesReadResult,
    /// The folder's files, `SKILL.md` first. Hidden folders and `node_modules` are left out.
    pub files: Vec<SkillFileEntry>,
    /// True when the folder holds more files than were listed.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub files_truncated: bool,
}
method!(SkillsRead, "skills.read", Some(Scope::OrchestrationRead), SkillsReadParams, SkillsReadResult);

// ---- approvals ----

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ApprovalsRespondParams {
    pub approval_id: ApprovalId,
    #[serde(flatten)]
    pub decision: ApprovalDecision,
}
method!(ApprovalsRespond, "approvals.respond", Some(Scope::OrchestrationOperate), ApprovalsRespondParams, Empty);

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct ApprovalsListParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ApprovalsListResult {
    pub approvals: Vec<ApprovalRequest>,
}
method!(ApprovalsList, "approvals.list", Some(Scope::OrchestrationRead), ApprovalsListParams, ApprovalsListResult);

// ---- events ----

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct EventsSubscribeParams {
    /// Restrict to one thread. Omit to receive every thread's events.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    /// Replay persisted events with `seq > after_seq` before going live. Omit for live only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_seq: Option<EventSeq>,
    /// Include completed tool output in replay and live notifications. Omit or
    /// set true for the legacy full event stream; false sends large results as
    /// an explicit `output_omitted` marker that can be fetched by call id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_tool_output: Option<bool>,
    /// With `thread_id` and `after_seq`: when the thread has more than 128 events or 1 MiB of events after
    /// `after_seq`, skip the replay and answer with `snapshot`, this `threads.get` page projected exactly
    /// through `head_seq` (its `thread_id` and `through_seq` are replaced). Older daemons ignore it and replay.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gap_snapshot: Option<ThreadsGetParams>,
    /// Opt in to grouped live `tool_call_output_delta` notifications: overlapping subscriptions on this
    /// socket that also opt in receive one `event` notification with `additional_subscription_ids`.
    /// Omit or set false for one notification per subscription. Replays stay one per subscription.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shared_live_tool_output_deltas: Option<bool>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct EventsSubscribeResult {
    pub subscription_id: SubscriptionId,
    /// Latest persisted seq at subscribe time. Replay covers up to and including this.
    pub head_seq: EventSeq,
    /// This daemon sends `events.ready` after replay, before live delivery resumes.
    #[serde(default)]
    pub replay_ready: bool,
    /// Sent instead of a replay when `gap_snapshot` was asked for and the gap was too large. It reflects
    /// exactly the events through `head_seq`; live events after it follow.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<Box<ThreadsGetResult>>,
}
method!(EventsSubscribe, "events.subscribe", Some(Scope::OrchestrationRead), EventsSubscribeParams, EventsSubscribeResult);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct EventsUnsubscribeParams {
    pub subscription_id: SubscriptionId,
}
method!(EventsUnsubscribe, "events.unsubscribe", Some(Scope::OrchestrationRead), EventsUnsubscribeParams, Empty);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct EventsRangeParams {
    pub thread_id: ThreadId,
    #[serde(default)]
    pub after_seq: EventSeq,
    #[serde(default = "default_limit")]
    pub limit: u32,
}
fn default_limit() -> u32 {
    500
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct EventsRangeResult {
    pub events: Vec<ThreadEvent>,
    pub has_more: bool,
}
method!(EventsRange, "events.range", Some(Scope::OrchestrationRead), EventsRangeParams, EventsRangeResult);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct IntegrationsListParams {
    pub project_id: ProjectId,
    pub provider: ProviderKind,
}
method!(IntegrationsList, "integrations.list", Some(Scope::OrchestrationRead), IntegrationsListParams, IntegrationsCatalog);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct IntegrationChangeParams {
    pub project_id: ProjectId,
    pub provider: ProviderKind,
    pub id: String,
    pub kind: IntegrationKind,
    pub scope: Option<String>,
    pub action: IntegrationAction,
}
method!(IntegrationChange, "integrations.change", Some(Scope::OrchestrationOperate), IntegrationChangeParams, IntegrationChangeResult);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct IntegrationLoginParams {
    pub thread_id: ThreadId,
    pub name: String,
}
method!(IntegrationLogin, "integrations.login", Some(Scope::TerminalOperate), IntegrationLoginParams, TerminalInfo);

// ---- inline HTML visual replies ----
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct HtmlPublishParams {
    pub thread_id: ThreadId,
    pub html: String,
    pub title: String,
    pub height: u32,
    /// Agents only (`koko_html_publish`): the call waits for the reader's answer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub await_answer: Option<bool>,
    /// JSON Schema the answer must match.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer_schema: Option<serde_json::Value>,
    /// How long to wait for the answer, 30–3600 seconds (default 900).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_seconds: Option<u64>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct HtmlPublishResult {
    pub visual: HtmlVisual,
}
method!(HtmlPublish, "threads.visuals.publish", Some(Scope::OrchestrationOperate), HtmlPublishParams, HtmlPublishResult);
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct HtmlPreviewParams {
    pub thread_id: ThreadId,
    pub html: String,
    #[serde(default)]
    pub width: Option<u32>,
    #[serde(default)]
    pub appearance: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct HtmlConsoleMessage {
    pub level: String,
    pub text: String,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct HtmlPreviewResult {
    pub width: u32,
    pub content_height: u32,
    pub captured_height: u32,
    pub console_messages: Vec<HtmlConsoleMessage>,
    pub missing_images: Vec<String>,
    /// PNG screenshot, transient: never stored in the transcript event log.
    pub screenshot: String,
}
method!(HtmlPreview, "threads.visuals.preview", Some(Scope::OrchestrationRead), HtmlPreviewParams, HtmlPreviewResult);
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct HtmlReadParams {
    pub thread_id: ThreadId,
    pub visual_id: uuid::Uuid,
    /// Optional source-preview byte budget. Full source remains the default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_bytes: Option<u32>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct HtmlReadResult {
    pub html: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub truncated: bool,
}
method!(HtmlRead, "threads.visuals.read", Some(Scope::OrchestrationRead), HtmlReadParams, HtmlReadResult);
method!(HtmlFrame, "threads.visuals.frame", Some(Scope::OrchestrationRead), HtmlReadParams, ArtifactPreviewResult);
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct HtmlRevokeParams {
    pub thread_id: ThreadId,
    pub ticket: String,
}
method!(HtmlRevoke, "threads.visuals.revoke", Some(Scope::OrchestrationRead), HtmlRevokeParams, Empty);
// ---- MCP Apps (SEP-1865) ----
/// Which app: the tool call that opened it (`McpAppAttached`).
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct McpAppFrameParams {
    pub thread_id: ThreadId,
    pub tool_call_id: String,
}
// A one-use ticket for `GET /visual-frame/{ticket}`, served with the app's own CSP.
method!(McpAppFrame, "threads.mcp_apps.frame", Some(Scope::OrchestrationRead), McpAppFrameParams, ArtifactPreviewResult);
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct McpAppToolParams {
    pub thread_id: ThreadId,
    pub tool_call_id: String,
    /// A tool on the app's own server.
    pub name: String,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct McpAppToolInfo {
    /// The tool exists and its `_meta.ui.visibility` lets the app call it.
    pub callable: bool,
    /// The server marks it read-only (`annotations.readOnlyHint`): the app may call it without asking.
    pub read_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// The tool's MCP definition, for the app's `hostContext.toolInfo`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool: Option<serde_json::Value>,
}
// Reads the live session's tool list; never starts a session.
method!(McpAppTool, "threads.mcp_apps.tool", Some(Scope::OrchestrationRead), McpAppToolParams, McpAppToolInfo);
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct McpAppCallParams {
    pub thread_id: ThreadId,
    pub tool_call_id: String,
    pub name: String,
    #[serde(default)]
    pub arguments: serde_json::Value,
}
// An MCP `CallToolResult` (`content`, `structuredContent`, `isError`, `_meta`), kept out of the model's context.
// The daemon refuses a tool whose visibility leaves out `"app"`.
method!(McpAppCall, "threads.mcp_apps.call", Some(Scope::OrchestrationOperate), McpAppCallParams, serde_json::Value);
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct McpAppReadParams {
    pub thread_id: ThreadId,
    pub tool_call_id: String,
    pub uri: String,
}
// An MCP `ReadResourceResult` (`contents`) from the app's own server.
method!(McpAppRead, "threads.mcp_apps.read", Some(Scope::OrchestrationRead), McpAppReadParams, serde_json::Value);
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct McpAppContextParams {
    pub thread_id: ThreadId,
    pub tool_call_id: String,
    /// Text content blocks; no content and no structured content clears what the app set.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<Vec<serde_json::Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub structured_content: Option<serde_json::Value>,
}
// `ui/update-model-context`: the latest one from each app goes with the thread's next message.
method!(McpAppContext, "threads.mcp_apps.context", Some(Scope::OrchestrationOperate), McpAppContextParams, Empty);
/// A picture of a visual for the transcript: rendered headlessly at the
/// column width in the reader's theme, on a transparent background.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct HtmlSnapshotParams {
    pub thread_id: ThreadId,
    pub visual_id: uuid::Uuid,
    /// The figure's width in CSS pixels, 240–1600.
    pub width: u32,
    /// The theme the page receives: `{appearance, variables}`, as in `#koko-theme=`.
    pub theme: serde_json::Value,
    /// The answered state to draw (`{state, answer}`, as `koko-answer-state` carries), if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lock: Option<serde_json::Value>,
}
/// One control in a snapshot, in CSS pixels from the page's top-left.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq)]
pub struct VisualControl {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    /// Corner radius.
    pub r: f32,
    /// `button`, `link`, `tab`, `switch`, `checkbox`, `radio`, `slider`, `field` or `select`.
    pub role: String,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct HtmlSnapshotResult {
    /// Names the picture: `GET /threads/{thread}/visuals/{visual}/snapshot/{key}.png`
    /// (bearer token), and `{key}-fade.png` when `clamped`.
    pub key: String,
    pub width: u32,
    /// Content height in CSS pixels (the picture is twice as many device pixels).
    pub height: u32,
    pub scale: u32,
    /// Content taller than the clamp has a picture cut at `clamp` that fades out.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub clamped: bool,
    pub clamp: u32,
    pub controls: Vec<VisualControl>,
}
method!(HtmlSnapshot, "threads.visuals.snapshot", Some(Scope::OrchestrationRead), HtmlSnapshotParams, HtmlSnapshotResult);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ArtifactsListParams {
    pub thread_id: ThreadId,
    pub before_seq: Option<EventSeq>,
    #[serde(default = "default_artifact_limit")]
    pub limit: u32,
}
fn default_artifact_limit() -> u32 {
    30
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ArtifactTool {
    pub seq: EventSeq,
    pub at: chrono::DateTime<chrono::Utc>,
    pub call: ToolCall,
    pub output: Option<serde_json::Value>,
    pub is_error: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ArtifactsListResult {
    pub artifacts: Vec<ArtifactTool>,
    pub next_before_seq: Option<EventSeq>,
}
method!(ArtifactsList, "threads.artifacts.list", Some(Scope::OrchestrationRead), ArtifactsListParams, ArtifactsListResult);
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ArtifactReadParams {
    pub thread_id: ThreadId,
    pub path: String,
}
method!(ArtifactRead, "threads.artifacts.read", Some(Scope::OrchestrationRead), ArtifactReadParams, FilesReadResult);
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ArtifactPreviewResult {
    pub ticket: String,
}
method!(ArtifactPreview, "threads.artifacts.preview", Some(Scope::OrchestrationRead), ArtifactReadParams, ArtifactPreviewResult);

// ---- in-app browser preview ----

/// Open a page in the Preview panel: a local HTML file, a dev server, or an
/// external address. The daemon normalizes the target, checks folder grants
/// and mints a ticket for file and relayed pages.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PreviewOpenParams {
    pub thread_id: ThreadId,
    /// Raw input: a URL, a file path, or `host:port`.
    pub target: String,
    /// The user confirmed the folder grant card.
    #[serde(default)]
    pub allow_folder: bool,
    /// Mint a proxy ticket for a server target (remote environments and
    /// "Preview through Koko").
    #[serde(default)]
    pub proxy: bool,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PreviewTargetInfo {
    File { path: String, root: String, in_project: bool },
    Server { url: String, port: u16 },
    External { url: String },
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PreviewFolderRequest {
    pub folder: String,
    pub grantable: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PreviewOpenResult {
    pub target: PreviewTargetInfo,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ticket: Option<String>,
    /// HTTP path to load, e.g. `/preview-files/{ticket}/mock/index.html`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub needs_permission: Option<PreviewFolderRequest>,
}
method!(PreviewOpen, "previews.open", Some(Scope::OrchestrationOperate), PreviewOpenParams, PreviewOpenResult);

/// Open a loopback dev server on the serving daemon, independent of any thread's machine.
/// This cannot open files or grant access to folders. Proxy tickets belong to the calling device.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PreviewServerOpenParams {
    pub url: String,
    #[serde(default)]
    pub proxy: bool,
}
method!(PreviewServerOpen, "previews.server.open", Some(Scope::OrchestrationOperate), PreviewServerOpenParams, PreviewOpenResult);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PreviewCloseParams {
    pub ticket: String,
}
method!(PreviewClose, "previews.close", Some(Scope::OrchestrationOperate), PreviewCloseParams, Empty);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PreviewProbeParams {
    /// Loopback or private-network address only.
    pub url: String,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PreviewProbeError {
    ConnectionRefused,
    TimedOut,
    Dns,
    Tls,
    HttpStatus,
    NotHttp,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PreviewFrameBlock {
    /// `x-frame-options` or `content-security-policy`.
    pub header: String,
    pub value: String,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PreviewProbeResult {
    pub reachable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<PreviewProbeError>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocked_by: Option<PreviewFrameBlock>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// The page's site icon as a bounded data URL, fetched by the daemon from the same host.
    /// The chrome shows it in the address bar and never loads a page-supplied image address itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub favicon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub location: Option<String>,
}
method!(PreviewProbe, "previews.probe", Some(Scope::OrchestrationOperate), PreviewProbeParams, PreviewProbeResult);

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct PreviewServersListParams {
    #[serde(default)]
    pub thread_id: Option<ThreadId>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PreviewServer {
    pub url: String,
    pub port: u16,
    pub host: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub process_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// Data URL, at most 16 KB.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub favicon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub framework: Option<String>,
    #[serde(default)]
    pub in_project: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PreviewServersListResult {
    pub servers: Vec<PreviewServer>,
    pub scanned_at: chrono::DateTime<chrono::Utc>,
    /// `lsof`, `proc` or `common_ports`.
    pub method: String,
}
method!(PreviewServersList, "previews.servers.list", Some(Scope::OrchestrationRead), PreviewServersListParams, PreviewServersListResult);

// ---- cleanup when a thread settles ----

/// Why a thread counts as settled.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SettledReason {
    Archived,
    /// Idle for longer than its project's `settle_after`.
    Idle,
}

/// How this machine tells which processes a thread started.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ProcessAttribution {
    /// Every process a thread's commands start carries the thread's marker in its environment (Linux, macOS), so a
    /// process that daemonized is still found.
    Environment,
    /// This system doesn't let Koko read other processes' environments (Windows). Nothing is listed or stopped.
    Unavailable,
}

/// One process a thread started that is still running, with the processes below it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ThreadProcess {
    pub pid: u32,
    pub name: String,
    /// The command line, at most 300 characters.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    /// TCP ports it or a process below it listens on.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ports: Vec<u16>,
    /// Processes below it that the thread also started; they stop with it.
    #[serde(default)]
    pub children: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct CleanupThreadParams {
    pub thread_id: ThreadId,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ThreadCleanup {
    pub thread_id: ThreadId,
    /// Set once the thread is settled: archived, or idle past its project's setting.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settled: Option<SettledReason>,
    pub attribution: ProcessAttribution,
    /// Processes the thread started that still run, outermost first. The agent's own process and what stops with it
    /// are never listed.
    pub processes: Vec<ThreadProcess>,
    /// The harness may run commands where Koko can't mark them (Codex's sandbox outside Full access), so this list
    /// can miss some.
    #[serde(default)]
    pub may_miss: bool,
}
method!(CleanupThread, "cleanup.thread", Some(Scope::OrchestrationRead), CleanupThreadParams, ThreadCleanup);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct CleanupThreadStopParams {
    pub thread_id: ThreadId,
    /// Processes from `cleanup.thread` to stop, each with the processes below it. Empty: all of them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pids: Vec<u32>,
}

/// A process `cleanup.thread.stop` left running, and why.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct StopSkipped {
    pub pid: u32,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct CleanupThreadStopResult {
    pub stopped: Vec<u32>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skipped: Vec<StopSkipped>,
    /// What still runs afterwards.
    pub cleanup: ThreadCleanup,
}
method!(CleanupThreadStop, "cleanup.thread.stop", Some(Scope::OrchestrationOperate), CleanupThreadStopParams, CleanupThreadStopResult);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct CleanupWorktreesParams {
    pub project_id: ProjectId,
}

/// A linked worktree of a project. The main checkout is never listed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct CleanupWorktree {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    /// The thread working in it, when one is.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settled: Option<SettledReason>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct CleanupWorktreesResult {
    pub worktrees: Vec<CleanupWorktree>,
}
method!(CleanupWorktrees, "cleanup.worktrees", Some(Scope::OrchestrationRead), CleanupWorktreesParams, CleanupWorktreesResult);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct CleanupWorktreeUsageParams {
    pub path: String,
    /// Measure again instead of answering from the cache.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub refresh: bool,
}

/// One build output folder, relative to its worktree.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct BuildOutputFolder {
    pub path: String,
    /// Space it takes on disk.
    pub bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct CleanupWorktreeUsage {
    pub path: String,
    /// Space the whole worktree takes on disk.
    pub total_bytes: u64,
    /// Space its removable build output takes: git-ignored folders the project's list names.
    pub build_output_bytes: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub folders: Vec<BuildOutputFolder>,
    pub measured_at: chrono::DateTime<chrono::Utc>,
}
method!(
    CleanupWorktreeUsageMethod,
    "cleanup.worktree.usage",
    Some(Scope::OrchestrationRead),
    CleanupWorktreeUsageParams,
    CleanupWorktreeUsage
);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct CleanupWorktreeCleanParams {
    pub path: String,
}

/// Why "Clean build output" kept a folder.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum CleanSkipReason {
    /// Git tracks files inside it.
    Tracked,
    /// Git doesn't ignore it.
    NotIgnored,
    /// A running process has a file in it open, or runs from it.
    InUse,
    /// Koko couldn't check which files are open, so it kept everything.
    Unchecked,
    /// Removing it failed part way.
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct CleanSkipped {
    pub path: String,
    pub reason: CleanSkipReason,
    /// The process holding it (`node (4123)`) or the error.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct CleanupWorktreeCleanResult {
    pub path: String,
    pub removed: Vec<BuildOutputFolder>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skipped: Vec<CleanSkipped>,
    /// How much smaller the worktree is, measured again after removing.
    pub freed_bytes: u64,
    /// How much free space the volume gained over the same time, when the system reports it. Other programs write
    /// meanwhile, and hard-linked files (a pnpm store) free nothing until their last link goes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub volume_freed_bytes: Option<u64>,
    /// APFS snapshots (Time Machine) can keep the removed blocks in use until they expire.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub snapshots_may_hold: bool,
    pub usage: CleanupWorktreeUsage,
}
method!(
    CleanupWorktreeClean,
    "cleanup.worktree.clean",
    Some(Scope::OrchestrationOperate),
    CleanupWorktreeCleanParams,
    CleanupWorktreeCleanResult
);

/// Pushed to clients when an agent asks to show a page. Not persisted.
pub const PREVIEW_OPEN_REQUESTED_NOTIFICATION: &str = "previews.open_requested";
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PreviewOpenRequestedNotification {
    pub thread_id: ThreadId,
    pub target: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub requested_by_agent: bool,
}

// ---- notes ----

/// Notification method delivered to every client that can read orchestration
/// state after a note changes. Older clients ignore it.
pub const NOTES_CHANGED_NOTIFICATION: &str = "notes.changed";

pub type NoteId = uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum NoteScope {
    Global,
    Project,
    /// Exactly one per thread; titled after the thread.
    Thread,
}

impl NoteScope {
    pub fn as_str(self) -> &'static str {
        match self {
            NoteScope::Global => "global",
            NoteScope::Project => "project",
            NoteScope::Thread => "thread",
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct NoteChecklist {
    pub done: u32,
    pub total: u32,
}

/// What a project note is for. The brief is the user's own instructions for the
/// project; the setup note records how to build, run and test it and is kept by the
/// project's Coordinator. Ordinary notes (memory) have no role.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ProjectNoteRole {
    Brief,
    Setup,
}

impl ProjectNoteRole {
    pub fn as_str(self) -> &'static str {
        match self {
            ProjectNoteRole::Brief => "brief",
            ProjectNoteRole::Setup => "setup",
        }
    }
}

/// What kind of memory a project note holds. Agents file dated claims under one;
/// the Coordinator's notes index groups by it. A note without a category is
/// "Other", or "Undated" when it predates categories.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum NoteCategory {
    /// What the user wants, in their words.
    Preference,
    Decision,
    Convention,
    Gotcha,
}

impl NoteCategory {
    pub const ALL: [NoteCategory; 4] = [NoteCategory::Preference, NoteCategory::Decision, NoteCategory::Convention, NoteCategory::Gotcha];

    pub fn as_str(self) -> &'static str {
        match self {
            NoteCategory::Preference => "preference",
            NoteCategory::Decision => "decision",
            NoteCategory::Convention => "convention",
            NoteCategory::Gotcha => "gotcha",
        }
    }

    pub fn parse(text: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|category| category.as_str() == text)
    }

    /// Decisions and gotchas are history: agents add dated claims and retire old
    /// ones instead of rewriting the body.
    pub fn is_history(self) -> bool {
        matches!(self, NoteCategory::Decision | NoteCategory::Gotcha)
    }
}

/// Why a note may be outdated: a claim in it cites a commit (`As of \`abc1234\``)
/// and a file, and that file changed after the commit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct StaleInfo {
    /// The cited path that changed, as the note writes it.
    pub path: String,
    /// Short id of the latest commit that changed it after the cited one.
    pub commit: String,
}

/// A note without its body, as listed.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct NoteSummary {
    pub id: NoteId,
    pub scope: NoteScope,
    /// The project of a project note, or the thread's project for a thread note.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    /// A thread note's title is the thread's title.
    pub title: String,
    /// Plain-text excerpt of the body, markdown syntax removed, at most 240 characters.
    pub preview: String,
    pub checklist: NoteChecklist,
    pub pinned: bool,
    /// Content revision: bumps when the title or body changes. 0 means no saved note yet.
    pub revision: i64,
    pub created_at: chrono::DateTime<chrono::Utc>,
    pub updated_at: chrono::DateTime<chrono::Utc>,
    /// Set while the note is in Recently deleted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deleted_at: Option<chrono::DateTime<chrono::Utc>>,
    /// Where a deleted note came from once its project or thread was removed,
    /// such as "koko" or "koko › Fix login".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    /// The thread whose agent created the note with its native tools. Absent for
    /// notes the user wrote; agents may only append to those.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_by_thread: Option<ThreadId>,
    /// Set on a project's brief and setup notes (one of each per project). Only the
    /// user edits the brief; only the project's Coordinator writes the setup note.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_role: Option<ProjectNoteRole>,
    /// The kind of memory this note holds. Absent for ordinary notes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<NoteCategory>,
    /// Set when a dated claim in the note cites a file that changed since the
    /// commit it names. Computed by the daemon from git, never stored.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stale: Option<StaleInfo>,
    /// A project note without a category that was written before categories existed
    /// (see `NotesListResult::history_since`).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub undated: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct Note {
    #[serde(flatten)]
    pub summary: NoteSummary,
    /// Markdown.
    pub body: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct NotesListResult {
    pub notes: Vec<NoteSummary>,
    /// When categories were introduced. Uncategorized project notes created before
    /// it are `undated`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_since: Option<chrono::DateTime<chrono::Utc>>,
    /// Which machine each note came from, and which machines were left out. Only with `machine`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub federation: Option<Federation>,
}
method!(NotesList, "notes.list", Some(Scope::OrchestrationRead), NotesListParams, NotesListResult);

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct NotesGetParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<NoteId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
}
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct NotesGetResult {
    /// Absent when the thread has no note yet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<Note>,
}
method!(NotesGet, "notes.get", Some(Scope::OrchestrationRead), NotesGetParams, NotesGetResult);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct NotesCreateParams {
    /// Only `global` or `project`; thread notes are created by `notes.update` with `thread_id`.
    pub scope: NoteScope,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    /// Creates the project's pinned brief or setup note (scope `project` with a
    /// `project_id`). A project has at most one of each. Absent for an ordinary note.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_role: Option<ProjectNoteRole>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<NoteCategory>,
}
method!(NotesCreate, "notes.create", Some(Scope::OrchestrationOperate), NotesCreateParams, Note);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct NotesUpdateParams {
    /// Exactly one of `id` or `thread_id`. `thread_id` with `expected_revision: 0` creates the thread's note.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<NoteId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    /// Fails with CONFLICT (-32004) when the note changed elsewhere.
    pub expected_revision: i64,
    /// Ignored for thread notes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    /// Sets the note's category. Absent leaves it as it is.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<NoteCategory>,
    /// Removes the note's category. Not together with `category`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub clear_category: bool,
}
method!(NotesUpdate, "notes.update", Some(Scope::OrchestrationOperate), NotesUpdateParams, Note);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct NotesPinParams {
    pub id: NoteId,
    pub pinned: bool,
}
method!(NotesPin, "notes.pin", Some(Scope::OrchestrationOperate), NotesPinParams, NoteSummary);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct NotesMoveParams {
    pub id: NoteId,
    /// Only `global` or `project`; thread notes cannot be moved.
    pub scope: NoteScope,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
}
method!(NotesMove, "notes.move", Some(Scope::OrchestrationOperate), NotesMoveParams, NoteSummary);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct NotesIdParams {
    pub id: NoteId,
}
// Soft delete: the note moves to Recently deleted for 30 days.
method!(NotesDelete, "notes.delete", Some(Scope::OrchestrationOperate), NotesIdParams, NoteSummary);
method!(NotesRestore, "notes.restore", Some(Scope::OrchestrationOperate), NotesIdParams, NoteSummary);
// Permanent removal; only allowed for a deleted note.
method!(NotesPurge, "notes.purge", Some(Scope::OrchestrationOperate), NotesIdParams, Empty);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct NotesSearchParams {
    pub query: String,
    /// Defaults to 50, at most 200.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    /// `"all"` searches every online machine; a name or id searches that machine. Absent: this one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine: Option<String>,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct NoteSearchHit {
    pub id: NoteId,
    /// About 120 characters around the first match.
    pub snippet: String,
}
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct NotesSearchResult {
    pub results: Vec<NoteSearchHit>,
    /// Which machine each hit came from, and which machines were left out. Only with `machine`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub federation: Option<Federation>,
}
method!(NotesSearch, "notes.search", Some(Scope::OrchestrationRead), NotesSearchParams, NotesSearchResult);

/// Stale notes a project needs before the Coordinator offers to tidy them.
pub const NOTES_TIDY_THRESHOLD: u32 = 5;
/// Days the "Tidy notes" offer stays quiet after the user chose "Not now".
pub const NOTES_TIDY_SNOOZE_DAYS: i64 = 7;

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct NotesTidyParams {
    pub project_id: ProjectId,
}

/// The state of a project's "Tidy notes" offer: the card "N notes may be outdated".
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct TidyOffer {
    /// Live project notes whose claims cite files that changed since.
    pub stale: Vec<NoteId>,
    /// True when `stale` holds at least [`NOTES_TIDY_THRESHOLD`] notes and the
    /// offer is not snoozed: clients show the card.
    pub offer: bool,
    /// While set and in the future, the offer is snoozed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snoozed_until: Option<chrono::DateTime<chrono::Utc>>,
}
method!(NotesTidyOffer, "notes.tidy_offer", Some(Scope::OrchestrationRead), NotesTidyParams, TidyOffer);

// "Not now": snoozes the offer for 7 days. Returns the offer as it is now.
method!(NotesTidySnooze, "notes.tidy_snooze", Some(Scope::OrchestrationOperate), NotesTidyParams, TidyOffer);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct NotesTidyStartResult {
    /// The Coordinator thread that received the request.
    pub thread_id: ThreadId,
    /// How many flagged notes the request named.
    pub notes: u32,
}
// "Tidy notes": sends the project's Coordinator a request to check the flagged
// claims against HEAD and propose changes. Fails when the project has no
// Coordinator, or none of its notes is flagged.
method!(NotesTidyStart, "notes.tidy_start", Some(Scope::OrchestrationOperate), NotesTidyParams, NotesTidyStartResult);

/// Params of the `notes.changed` notification.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct NotesChangedNotification {
    /// The note after the change, including soft deletes and restores.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<NoteSummary>,
    /// Set instead of `note` when a note was permanently removed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub purged_id: Option<NoteId>,
}

// ---- MCP gateway (#201) ----

method!(McpGatewayGet, "mcp_gateway.get", Some(Scope::OrchestrationRead), Empty, McpGatewayView);
// Configuring the gateway decides which programs this machine starts, so every change asks a step-up of a paired device.
method!(McpGatewaySetEnabled, "mcp_gateway.set_enabled", Some(Scope::OrchestrationOperate), McpGatewaySetEnabledParams, McpGatewayView);
method!(McpGatewaySaveServer, "mcp_gateway.save_server", Some(Scope::OrchestrationOperate), McpGatewaySaveServerParams, McpGatewayView);
method!(McpGatewayRemoveServer, "mcp_gateway.remove_server", Some(Scope::OrchestrationOperate), McpGatewayServerRef, McpGatewayView);
// Start (or restart) one server now and list its tools.
method!(McpGatewayCheck, "mcp_gateway.check", Some(Scope::OrchestrationOperate), McpGatewayServerRef, McpGatewayServerView);
method!(
    McpGatewayOperations,
    "mcp_gateway.operations",
    Some(Scope::OrchestrationRead),
    McpGatewayOperationsParams,
    McpGatewayOperationsResult
);
// Servers named in the agents' own settings on this machine, read without starting any.
method!(McpGatewayFound, "mcp_gateway.found", Some(Scope::OrchestrationRead), Empty, McpGatewayFoundResult);

// ---- schedules (#297) ----

method!(SchedulesList, "schedules.list", Some(Scope::OrchestrationRead), SchedulesListParams, SchedulesListResult);
method!(SchedulesGet, "schedules.get", Some(Scope::OrchestrationRead), SchedulesGetParams, ScheduleDetail);
method!(SchedulesCreate, "schedules.create", Some(Scope::OrchestrationOperate), ScheduleDraft, Schedule);
method!(SchedulesUpdate, "schedules.update", Some(Scope::OrchestrationOperate), SchedulesUpdateParams, Schedule);
method!(SchedulesSetEnabled, "schedules.set_enabled", Some(Scope::OrchestrationOperate), SchedulesSetEnabledParams, Schedule);
// Point a schedule that keeps its thread at the thread it became after a move, or at none for a new kept thread.
method!(SchedulesKeepThread, "schedules.keep_thread", Some(Scope::OrchestrationOperate), SchedulesKeepThreadParams, Schedule);
method!(SchedulesDelete, "schedules.delete", Some(Scope::OrchestrationOperate), SchedulesDeleteParams, SchedulesDeleteResult);
// Run now: one run outside the timing, recorded like the others. The next due time does not move.
method!(SchedulesRun, "schedules.run", Some(Scope::OrchestrationOperate), ScheduleRef, ScheduleRun);
// The next few times a timing runs, or why it is not valid; for the editor as the person types.
method!(SchedulesPreview, "schedules.preview", Some(Scope::OrchestrationRead), SchedulesPreviewParams, SchedulesPreviewResult);
method!(PeerSchedulesStart, "peer.schedules.start", Some(Scope::MachineDelegate), PeerSchedulesStartParams, ScheduleLaunchResult);
// The machine that ran a run reports how its turn ended, through its outbox (`schedule_report`).
method!(PeerSchedulesReport, "peer.schedules.report", Some(Scope::MachineDelegate), PeerSchedulesReportParams, Empty);
// Hand a schedule to the machine it runs on (`schedules.home.v1`), with its run history.
method!(SchedulesMove, "schedules.move", Some(Scope::OrchestrationOperate), SchedulesMoveParams, Schedule);
method!(PeerSchedulesAdopt, "peer.schedules.adopt", Some(Scope::MachineDelegate), PeerSchedulesAdoptParams, Schedule);
// Another member reads the schedules this machine keeps (`schedules.list.v1`), for its agent's list.
method!(PeerSchedulesList, "peer.schedules.list", Some(Scope::MachineTools), PeerSchedulesListParams, PeerSchedulesListResult);
// Another member's agent pauses or deletes a schedule this machine keeps (`schedules.pause_delete.v1`).
method!(PeerSchedulesAct, "peer.schedules.act", Some(Scope::MachineTools), PeerSchedulesActParams, PeerSchedulesActResult);
// The home machine asks the machine a run started on to stop, archive or delete that run's thread (#301;
// `schedules.sessions.v1`).
method!(
    PeerSchedulesSessions,
    "peer.schedules.sessions",
    Some(Scope::MachineDelegate),
    PeerSchedulesSessionsParams,
    PeerSchedulesSessionsResult
);
// Shared schedules (#300): approve a repository's schedule on this machine, or write one made here into the repository.
method!(SchedulesApprove, "schedules.approve", Some(Scope::OrchestrationOperate), SchedulesApproveParams, Schedule);
method!(SchedulesShare, "schedules.share", Some(Scope::OrchestrationOperate), SchedulesShareParams, Schedule);
// Opening a schedule clears its count of failed runs nobody has seen yet (#106).
method!(SchedulesMarkSeen, "schedules.mark_seen", Some(Scope::OrchestrationOperate), ScheduleRef, Schedule);

// ---- user tasks ----

/// Notification method delivered to every client that can read orchestration
/// state after a user task changes. Older clients ignore it.
pub const TASK_ITEMS_CHANGED_NOTIFICATION: &str = "tasks.items.changed";

pub type TaskItemId = uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum TaskScope {
    Global,
    Project,
}

/// `Running` and `NeedsReview` are owned by the latest run; the rest are set by the user.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum TaskStatus {
    Inbox,
    Todo,
    Running,
    NeedsReview,
    Done,
    Canceled,
}

impl TaskStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            TaskStatus::Inbox => "inbox",
            TaskStatus::Todo => "todo",
            TaskStatus::Running => "running",
            TaskStatus::NeedsReview => "needs_review",
            TaskStatus::Done => "done",
            TaskStatus::Canceled => "canceled",
        }
    }

    /// Statuses a user may set by hand.
    pub fn is_user_settable(self) -> bool {
        matches!(self, TaskStatus::Inbox | TaskStatus::Todo | TaskStatus::Done | TaskStatus::Canceled)
    }
}

/// 0 none, 1 urgent, 2 high, 3 medium, 4 low (Linear order).
pub type TaskPriority = u8;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum TaskRunState {
    /// Live: the agent is working.
    Running,
    /// Live: waiting for an approval or an answer.
    Waiting,
    Completed,
    Failed,
    Interrupted,
}

impl TaskRunState {
    pub fn as_str(self) -> &'static str {
        match self {
            TaskRunState::Running => "running",
            TaskRunState::Waiting => "waiting",
            TaskRunState::Completed => "completed",
            TaskRunState::Failed => "failed",
            TaskRunState::Interrupted => "interrupted",
        }
    }

    pub fn is_live(self) -> bool {
        matches!(self, TaskRunState::Running | TaskRunState::Waiting)
    }
}

/// Lines added and removed by a run's changes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct TaskRunDiff {
    pub added: u32,
    pub removed: u32,
    pub files: u32,
}

/// A note sent with a run and the revision it was at when the run started.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct TaskRunNote {
    pub note_id: NoteId,
    pub revision: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct TaskRun {
    pub thread_id: ThreadId,
    /// 1-based within the task.
    pub number: u32,
    pub provider: ProviderInstance,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub started_at: chrono::DateTime<chrono::Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<chrono::DateTime<chrono::Utc>>,
    pub state: TaskRunState,
    /// What the agent is doing now, such as "Editing src/main.rs". Live runs only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub activity: Option<String>,
    /// Lines added and removed by the run's changes, when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diff: Option<TaskRunDiff>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub notes: Vec<TaskRunNote>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct TaskItem {
    pub id: TaskItemId,
    /// Display id such as `ADE-14`; global tasks use `TSK`. Never reused.
    pub key: String,
    pub scope: TaskScope,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
    pub title: String,
    /// Markdown: description, optionally followed by acceptance criteria as a checklist.
    pub body: String,
    pub status: TaskStatus,
    pub priority: TaskPriority,
    /// Position within its status column, ascending.
    pub rank: f64,
    /// Notes attached as context.
    pub note_ids: Vec<NoteId>,
    /// The note whose checklist line created this task, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_note_id: Option<NoteId>,
    /// Saved follow-up text for the next run, when no run could receive it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_followup: Option<String>,
    pub runs: Vec<TaskRun>,
    /// Content revision for title and body edits.
    pub revision: i64,
    pub created_at: chrono::DateTime<chrono::Utc>,
    pub updated_at: chrono::DateTime<chrono::Utc>,
    /// When the status last changed.
    pub status_changed_at: chrono::DateTime<chrono::Utc>,
    /// The thread whose agent created the task with its native tools. Absent for
    /// tasks the user created; agents may only append to and check items of those.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_by_thread: Option<ThreadId>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct TaskItemsListResult {
    pub tasks: Vec<TaskItem>,
    /// Which machine each task came from, and which machines were left out. Only with `machine`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub federation: Option<Federation>,
}
method!(TaskItemsList, "tasks.items.list", Some(Scope::OrchestrationRead), TaskItemsListParams, TaskItemsListResult);

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct TaskItemsGetParams {
    /// Exactly one of `id` or `key`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<TaskItemId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
}
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct TaskItemsGetResult {
    /// Absent when no live task matches.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<TaskItem>,
}
method!(TaskItemsGet, "tasks.items.get", Some(Scope::OrchestrationRead), TaskItemsGetParams, TaskItemsGetResult);

/// A checklist line of a note that becomes a task.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct TaskItemSource {
    pub note_id: NoteId,
    /// The line's text, with or without its `- [ ]` marker.
    pub line_text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct TaskItemsCreateParams {
    pub scope: TaskScope,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    /// Defaults to `inbox`. Only user statuses are accepted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<TaskStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<TaskPriority>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note_ids: Option<Vec<NoteId>>,
    /// Create from a checklist line: the daemon rewrites that line to end with `[KEY](koko://task/<id>)`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<TaskItemSource>,
}
method!(TaskItemsCreate, "tasks.items.create", Some(Scope::OrchestrationOperate), TaskItemsCreateParams, TaskItem);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct TaskItemsUpdateParams {
    pub id: TaskItemId,
    /// Required when `title` or `body` change. Fails with CONFLICT (-32004) when the task changed elsewhere.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_revision: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    /// User statuses only: inbox, todo, done, canceled. Sending a status without
    /// `before_id` places the task at the end of that column.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<TaskStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<TaskPriority>,
    /// Move between Global and a project. The key changes only when the task has no runs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<TaskScope>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
    /// Replaces the attached notes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note_ids: Option<Vec<NoteId>>,
    /// Replaces the saved follow-up; an empty string clears it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_followup: Option<String>,
    /// Place before this task in the target status column.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before_id: Option<TaskItemId>,
}
method!(TaskItemsUpdate, "tasks.items.update", Some(Scope::OrchestrationOperate), TaskItemsUpdateParams, TaskItem);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct TaskItemsIdParams {
    pub id: TaskItemId,
}
// Soft delete: the task is hidden and removed for good after 30 days unless restored.
method!(TaskItemsDelete, "tasks.items.delete", Some(Scope::OrchestrationOperate), TaskItemsIdParams, Empty);
method!(TaskItemsRestore, "tasks.items.restore", Some(Scope::OrchestrationOperate), TaskItemsIdParams, TaskItem);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct TaskItemsSendParams {
    pub id: TaskItemId,
    pub provider: ProviderInstance,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<PermissionMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub use_worktree: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_branch: Option<String>,
    /// Required for global tasks: the project the run happens in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
    /// The (possibly edited) prompt text. Exactly one of `prompt` or `message` is required.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    /// The full first message (text, mentions, skills, files, thread references,
    /// attachments). The daemon adds a `koko://task/<id>` mention for this task
    /// at the start when the message has none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<UserMessage>,
    /// Notes attached as `koko://note/<id>` mentions; the daemon expands them in the provider's copy only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note_ids: Option<Vec<NoteId>>,
    /// A client-chosen id for the run's thread (see `threads.create`). A repeat with the same id
    /// returns the run it started; after a failed first message the thread is kept, not archived,
    /// and a retry with this id starts the run in it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    /// The client's id for the first message (see `threads.send`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<MessageId>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct TaskItemsSendResult {
    pub task: TaskItem,
    pub thread_id: ThreadId,
}
method!(TaskItemsSend, "tasks.items.send", Some(Scope::OrchestrationOperate), TaskItemsSendParams, TaskItemsSendResult);

/// How `tasks.items.send_batch` turns several tasks into agent threads.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum TaskBatchMode {
    /// One thread per task, started in parallel. Each message carries its own task.
    #[default]
    Separate,
    /// One thread for every task. Each task records a run that points at it, they
    /// all move to Running and Needs review together, and a follow-up from any of
    /// them goes to the shared thread.
    Combined,
}

/// Send several tasks to an agent at once. Mirrors [`TaskItemsSendParams`], with
/// `ids` instead of `id`. The same message and agent settings apply to every task.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct TaskItemsSendBatchParams {
    /// The tasks to send, in order. Repeats are ignored. At most 200.
    pub ids: Vec<TaskItemId>,
    #[serde(default)]
    pub mode: TaskBatchMode,
    pub provider: ProviderInstance,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<PermissionMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub use_worktree: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_branch: Option<String>,
    /// The project to run global tasks in. Required when any task is global; tasks
    /// of a project always run in their own project.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
    /// The prompt text. Exactly one of `prompt` or `message` is required. The
    /// daemon adds a `koko://task/<id>` mention for each task at the start.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    /// The full first message, as for `tasks.items.send`. Each task's mention is
    /// added at the start when the message has none for it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<UserMessage>,
    /// Notes attached as `koko://note/<id>` mentions to every run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note_ids: Option<Vec<NoteId>>,
}

/// A task that started a run, and the thread it runs in. A combined run lists
/// every task with the same thread.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct TaskBatchStarted {
    pub task: TaskItem,
    pub thread_id: ThreadId,
}

/// A task that did not start, and why in words for the user ("Already running").
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct TaskBatchSkipped {
    pub id: TaskItemId,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct TaskItemsSendBatchResult {
    pub started: Vec<TaskBatchStarted>,
    pub skipped: Vec<TaskBatchSkipped>,
}
method!(
    TaskItemsSendBatch,
    "tasks.items.send_batch",
    Some(Scope::OrchestrationOperate),
    TaskItemsSendBatchParams,
    TaskItemsSendBatchResult
);

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct TaskItemsFollowupParams {
    pub id: TaskItemId,
    /// Plain text. Exactly one of `text` or `message` is required.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// The full follow-up (text, mentions, skills, files, thread references,
    /// attachments), sent or queued as is. When no run can receive it, a message
    /// of text and references is saved as readable text for the next run; one
    /// with attachments is refused.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<UserMessage>,
}
impl TaskItemsFollowupParams {
    /// A plain-text follow-up.
    pub fn text(id: TaskItemId, text: impl Into<String>) -> Self {
        Self { id, text: Some(text.into()), message: None }
    }
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct TaskItemsFollowupResult {
    pub task: TaskItem,
    /// The run thread that received the follow-up, sent now or queued. Absent when it was saved for the next run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sent_to: Option<ThreadId>,
}
method!(TaskItemsFollowup, "tasks.items.followup", Some(Scope::OrchestrationOperate), TaskItemsFollowupParams, TaskItemsFollowupResult);

/// Params of the `tasks.items.changed` notification.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct TaskItemsChangedNotification {
    /// The task after the change, including restores.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<TaskItem>,
    /// Set instead of `task` when a task was deleted or permanently removed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deleted_id: Option<TaskItemId>,
}

// ---- machine network (M1; payloads in network.rs) ----

method!(NetworkCachedLists, "network.cached_lists", Some(Scope::NetworkRead), NetworkCachedListsParams, NetworkCachedListsResult);
method!(PeerPreferencesSync, "peer.preferences.sync", Some(Scope::MachineSettings), PeerSpacesSyncParams, PeerSpacesSyncResult);
// The shared account registers (`Settings.accounts_shared` and what each machine holds), exchanged like
// `peer.preferences.sync`: signed field registers, last writer wins.
method!(PeerAccountsSync, "peer.accounts.sync", Some(Scope::MachineSettings), PeerSpacesSyncParams, PeerSpacesSyncResult);
// Group project member lists (signed registers, `groups.sync.v1`): a repository added to or removed from a group
// on one machine reaches that group on every machine.
method!(PeerGroupsSync, "peer.groups.sync", Some(Scope::MachineSettings), PeerSpacesSyncParams, PeerSpacesSyncResult);
/// One chunk of a git bundle of a group member this machine has, for a machine of the same group that couldn't
/// clone it. Only repositories of a synced group are served.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PeerGroupBundleParams {
    /// The group's lineage (`group:<key>`).
    pub lineage: String,
    pub repo: RepoIdentity,
    /// Offset 0 makes the bundle anew; later offsets read the same file.
    pub offset: u64,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PeerGroupBundleResult {
    /// The whole bundle's size and SHA-256.
    pub total: u64,
    pub sha256: String,
    /// Standard base64 of this chunk.
    pub data: String,
    /// The ref the bundle carries the checked-out commit under.
    pub ref_name: String,
    /// The branch that commit is on, when the checkout is on one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
}
method!(PeerGroupBundle, "peer.groups.bundle", Some(Scope::MachineDelegate), PeerGroupBundleParams, PeerGroupBundleResult);
method!(PeerListSnapshot, "peer.lists.snapshot", Some(Scope::MachineTools), Empty, NetworkListSnapshot);
method!(NetworkStatusMethod, "network.status", Some(Scope::NetworkRead), Empty, NetworkStatus);
method!(NetworkSetEnabled, "network.set_enabled", Some(Scope::NetworkAdmin), NetworkSetEnabledParams, NetworkStatus);
method!(NetworkAdd, "network.add", Some(Scope::NetworkAdmin), NetworkFoundParams, NetworkAddResult);
method!(NetworkCodeCreate, "network.code.create", Some(Scope::NetworkAdmin), Empty, NetworkCodeCreateResult);
method!(NetworkJoin, "network.join", Some(Scope::NetworkAdmin), NetworkJoinParams, MachineCard);
method!(NetworkRemove, "network.remove", Some(Scope::NetworkAdmin), NetworkRemoveParams, NetworkStatus);
method!(NetworkPause, "network.pause", Some(Scope::NetworkAdmin), NetworkPauseParams, MachineCard);
method!(NetworkRename, "network.rename", Some(Scope::NetworkAdmin), NetworkRenameParams, MachineCard);
method!(NetworkMerge, "network.merge", Some(Scope::NetworkAdmin), NetworkFoundParams, NetworkStatus);
method!(NetworkRejoin, "network.rejoin", Some(Scope::NetworkAdmin), Empty, NetworkStatus);
method!(NetworkClientGrant, "network.client_grant", Some(Scope::NetworkRead), NetworkClientGrantParams, NetworkClientGrantResult);
method!(
    NetworkRelayPageOpen,
    "network.relay_page.open",
    Some(Scope::OrchestrationRead),
    NetworkRelayPageOpenParams,
    NetworkRelayPageOpenResult
);
method!(NetworkRelayPageClose, "network.relay_page.close", Some(Scope::OrchestrationRead), NetworkRelayPageCloseParams, Empty);
method!(NetworkRoutes, "network.routes", Some(Scope::NetworkRead), NetworkRoutesParams, NetworkRoutesResult);
method!(NetworkAllowSet, "network.allow.set", Some(Scope::NetworkAdmin), NetworkAllowSetParams, MachineCard);
method!(NetworkUpdateAll, "network.update_all", Some(Scope::NetworkAdmin), Empty, NetworkUpdateAllResult);
method!(NetworkDoctor, "network.doctor", Some(Scope::NetworkRead), NetworkDoctorParams, DoctorReport);
method!(MachinesInfo, "machines.info", Some(Scope::NetworkRead), Empty, MachineInfo);
method!(MachinesLoad, "machines.load", Some(Scope::NetworkRead), MachinesLoadParams, MachineLoad);
method!(NetworkFollowUpdatesSet, "network.follow_updates.set", Some(Scope::NetworkAdmin), NetworkFollowUpdatesParams, NetworkStatus);
method!(NetworkKeepReachableSet, "network.keep_reachable.set", Some(Scope::NetworkAdmin), NetworkKeepReachableParams, NetworkStatus);

// Daemon-to-daemon. A device token never carries a machine scope, so these refuse clients.
method!(PeerOpsSync, "peer.ops.sync", Some(Scope::MachinePeer), PeerOpsSyncParams, PeerOpsSyncResult);
method!(PeerOpsPush, "peer.ops.push", Some(Scope::MachinePeer), PeerOpsPushParams, PeerOpsPushResult);
method!(PeerPresenceMethod, "peer.presence", Some(Scope::MachinePeer), PeerPresence, Empty);
method!(PeerClientTokenMint, "peer.client_token.mint", Some(Scope::MachinePeer), PeerClientTokenMintParams, PeerClientTokenMintResult);
method!(PeerDeviceRevoke, "peer.device.revoke", Some(Scope::MachinePeer), PeerDeviceRevokeParams, Empty);
method!(PeerRelayOpen, "peer.relay.open", Some(Scope::MachineRelay), PeerRelayOpenParams, Empty);
method!(PeerRelayData, "peer.relay.data", Some(Scope::MachineRelay), PeerRelayDataParams, Empty);
method!(PeerRelayClose, "peer.relay.close", Some(Scope::MachineRelay), PeerRelayCloseParams, Empty);
// Asking a member to update itself. `machine:settings` is the narrowest machine scope that a machine's owner
// can turn off per machine and that is not the always-on operation sync: a machine that does not let others
// change its settings does not let them restart it into a new version either.
method!(PeerUpdateStart, "peer.update.start", Some(Scope::MachineSettings), PeerUpdateStartParams, PeerUpdateStartResult);
// A member asks this machine to update its harnesses (`harness_updates.run_all`). The same scope as `peer.update.start`.
method!(
    PeerHarnessUpdatesRun,
    "peer.harness_updates.run",
    Some(Scope::MachineSettings),
    PeerHarnessUpdatesRunParams,
    PeerHarnessUpdatesRunResult
);

// Remote delegation and the outbox (M2, R1; payloads in outbox.rs).
method!(OutboxList, "outbox.list", Some(Scope::OrchestrationRead), OutboxListParams, OutboxListResult);
method!(OutboxRetry, "outbox.retry", Some(Scope::OrchestrationOperate), OutboxIdParams, OutboxItem);
method!(OutboxCancel, "outbox.cancel", Some(Scope::OrchestrationOperate), OutboxIdParams, OutboxItem);
method!(OutboxEnqueue, "outbox.enqueue", Some(Scope::OrchestrationOperate), OutboxEnqueueParams, OutboxItem);
method!(PeerDelegate, "peer.delegate", Some(Scope::MachineDelegate), PeerDelegateParams, PeerDelegateResult);
method!(PeerDelegationGet, "peer.delegation.get", Some(Scope::MachineDelegate), PeerDelegationGetParams, PeerDelegationView);
method!(PeerDelegationCancel, "peer.delegation.cancel", Some(Scope::MachineDelegate), PeerDelegationCancelParams, PeerDelegationView);
method!(PeerGitBundle, "peer.git.bundle", Some(Scope::MachineDelegate), PeerGitBundleParams, PeerGitBundleResult);
method!(PeerGitImport, "peer.git.import", Some(Scope::MachineDelegate), PeerGitImportParams, PeerGitImportResult);
/// One signed-in account of a harness on a machine, for choosing a delegated child's account.
/// Never carries limits: a parent may only pick an account the user named, or the default.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct DelegationAccount {
    pub provider: crate::ProviderKind,
    /// This machine's instance id (`default` is the terminal login).
    pub instance: String,
    pub name: String,
    /// `<kind>:<email>`, the same on every machine, when the email is known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    /// The account new threads of this harness use here.
    #[serde(default)]
    pub is_default: bool,
}
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct PeerAccountsListResult {
    pub accounts: Vec<DelegationAccount>,
}
method!(PeerAccountsList, "peer.accounts.list", Some(Scope::MachineDelegate), Empty, PeerAccountsListResult);
// Outbox delivery of a composer's new thread and message: the same parameters as `threads.create` and
// `threads.send`, which already take a client-chosen `thread_id` and `message_id`, so a repeat is the first.
method!(PeerThreadCreate, "peer.thread.create", Some(Scope::MachineDelegate), ThreadsCreateParams, Thread);
method!(PeerThreadSend, "peer.thread.send", Some(Scope::MachineDelegate), ThreadsSendParams, ThreadsSendResult);
// Shared state (M5; payloads in shared_state.rs). `peer.settings.*` need `machine:settings` on the target.
method!(SettingsNetworkViewMethod, "settings.network_view", Some(Scope::OrchestrationRead), Empty, SettingsNetworkView);
method!(SettingsShare, "settings.share", Some(Scope::OrchestrationOperate), SettingsShareParams, SettingsShareResult);
method!(PeerSettingsGet, "peer.settings.get", Some(Scope::MachineSettings), Empty, PeerSettingsGetResult);
method!(PeerSettingsPatch, "peer.settings.patch", Some(Scope::MachineSettings), SettingsPatch, PeerSettingsPatchResult);
method!(PeerItemEdit, "peer.items.edit", Some(Scope::MachineTools), PeerItemEditParams, serde_json::Value);
method!(PeerFederatedRead, "peer.federated.read", Some(Scope::MachineTools), PeerFederatedReadParams, PeerFederatedReadResult);
// The login broker and pushed keys (S4; payloads in login_broker.rs). The `machine:logins` calls are served only
// by the machine the `broker` register names (borrow, usage, release_all); push, release, and status use `machine:peer`
// (each handler enforces loan ownership / opt-in visibility) so pure borrowers can leave `machine:logins` off.
method!(PeerLoginBorrow, "peer.login.borrow", Some(Scope::MachineLogins), PeerLoginBorrowParams, PeerLoginBorrowResult);
method!(PeerLoginPush, "peer.login.push", Some(Scope::MachinePeer), PeerLoginPushParams, Empty);
method!(PeerLoginRelease, "peer.login.release", Some(Scope::MachinePeer), PeerLoginReleaseParams, Empty);
method!(PeerLoginStatusMethod, "peer.login.status", Some(Scope::MachinePeer), Empty, PeerLoginStatus);
method!(PeerLoginReleaseAll, "peer.login.release_all", Some(Scope::MachineLogins), PeerLoginReleaseAllParams, PeerLoginReleaseAllResult);
method!(PeerLoginUsage, "peer.login.usage", Some(Scope::MachineLogins), PeerLoginUsageParams, UsageLimitsResult);
method!(PeerSecretsPut, "peer.secrets.put", Some(Scope::MachineSecrets), PeerSecretsPutParams, Empty);
method!(LoginBrokerStatusMethod, "login.broker.status", Some(Scope::OrchestrationRead), Empty, LoginBrokerStatus);
method!(LoginBrokerBind, "login.broker.bind", Some(Scope::AccountsWrite), LoginBrokerBindParams, LoginBrokerStatus);
method!(LoginBrokerSet, "login.broker.set", Some(Scope::NetworkAdmin), LoginBrokerSetParams, LoginBrokerSetResult);
method!(LoginBrokerRevoke, "login.broker.revoke", Some(Scope::AccountsWrite), LoginBrokerRevokeParams, LoginBrokerRevokeResult);
method!(SecretsPush, "secrets.push", Some(Scope::AccessWrite), SecretsPushParams, SecretsPushResult);
// Forwarded agent tools (M2, R2; payloads in forward.rs). Files and terminals also need their own scope on the target.
// Fork to a machine (M3, F1; payloads in fork.rs).
method!(ThreadsForkNote, "threads.fork_note", Some(Scope::OrchestrationRead), ThreadsForkNoteParams, ThreadsForkNoteResult);
method!(
    ThreadsForkToMachine,
    "threads.fork_to_machine",
    Some(Scope::OrchestrationOperate),
    ThreadsForkToMachineParams,
    ThreadsForkToMachineResult
);
method!(PeerFork, "peer.fork", Some(Scope::MachineDelegate), PeerForkParams, PeerForkResult);
// Fork from a turn on this machine (payloads in fork.rs).
method!(ThreadsFork, "threads.fork", Some(Scope::OrchestrationOperate), ThreadsForkParams, ThreadsForkResult);
// Continue on another machine (M3, F2; payloads in move_thread.rs).
method!(
    ThreadsMoveToMachine,
    "threads.move_to_machine",
    Some(Scope::OrchestrationOperate),
    ThreadsMoveToMachineParams,
    ThreadsMoveToMachineResult
);
method!(ThreadsMoveAbandon, "threads.move_abandon", Some(Scope::OrchestrationOperate), ThreadsMoveAbandonParams, ThreadsMoveAbandonResult);
method!(PeerMovePrepare, "peer.move.prepare", Some(Scope::MachineDelegate), PeerMovePrepareParams, PeerMovePrepareResult);
method!(PeerMoveCommit, "peer.move.commit", Some(Scope::MachineDelegate), PeerMoveCommitParams, PeerMoveCommitResult);
method!(PeerMoveGet, "peer.move.get", Some(Scope::MachineDelegate), PeerMoveRefParams, PeerMoveStatus);
method!(PeerMoveAbort, "peer.move.abort", Some(Scope::MachineDelegate), PeerMoveRefParams, PeerMoveStatus);
method!(PeerToolCall, "peer.tool.call", Some(Scope::MachineTools), PeerToolCallParams, PeerToolCallResult);
method!(PeerThreadArchiveInbound, "peer.thread.archive_inbound", Some(Scope::MachineTools), PeerThreadArchiveInboundParams, Empty);

// Add a project to another machine (payloads in provision.rs). A client calls the `projects.provision*` methods on
// the source machine; the source talks to the target with `peer.provision.*`.
method!(ProjectsProvisionPlan, "projects.provision_plan", Some(Scope::OrchestrationRead), ProjectsProvisionPlanParams, ProvisionPlan);
method!(ProjectsProvision, "projects.provision", Some(Scope::OrchestrationOperate), ProjectsProvisionParams, ProvisionStatus);
method!(
    ProjectsProvisionStatusMethod,
    "projects.provision.status",
    Some(Scope::OrchestrationRead),
    ProjectsProvisionStatusParams,
    ProvisionStatus
);
method!(PeerProvisionProbeMethod, "peer.provision.probe", Some(Scope::MachineDelegate), PeerProvisionProbeParams, PeerProvisionProbe);
method!(
    PeerProvisionPrepare,
    "peer.provision.prepare",
    Some(Scope::MachineDelegate),
    PeerProvisionPrepareParams,
    PeerProvisionPrepareResult
);
// A chunk of the bundle of a repository the target could not clone (up to `MAX_PROVISION_BUNDLE_BYTES`).
method!(PeerProvisionChunk, "peer.provision.chunk", Some(Scope::MachineDelegate), PeerGitBundleParams, PeerGitBundleResult);
method!(PeerProvisionImport, "peer.provision.import", Some(Scope::MachineDelegate), PeerProvisionImportParams, PeerProvisionPrepareResult);
method!(PeerProvisionFinish, "peer.provision.finish", Some(Scope::MachineDelegate), PeerProvisionFinishParams, ProvisionResult);

// Machine utilities (M4, U1 files and U3 ports; payloads in utilities.rs).
method!(FilesSend, "files.send", Some(Scope::OrchestrationOperate), FilesSendParams, FilesSendResult);
method!(PeerFilesBegin, "peer.files.begin", Some(Scope::MachineFiles), PeerFilesBeginParams, PeerFilesBeginResult);
method!(PeerFilesChunk, "peer.files.chunk", Some(Scope::MachineFiles), PeerFilesChunkParams, PeerFilesChunkResult);
method!(PeerFilesFinish, "peer.files.finish", Some(Scope::MachineFiles), PeerFilesTransferParams, PeerFilesFinishResult);
method!(PeerFilesAbort, "peer.files.abort", Some(Scope::MachineFiles), PeerFilesTransferParams, Empty);
// Attachment bytes for a queued send, staged on the target before the send is delivered (payloads in utilities.rs).
method!(PeerAssetsBegin, "peer.assets.begin", Some(Scope::MachineDelegate), PeerAssetsBeginParams, PeerAssetsBeginResult);
method!(PeerAssetsChunk, "peer.assets.chunk", Some(Scope::MachineDelegate), PeerAssetsChunkParams, PeerAssetsChunkResult);
method!(PeerAssetsFinish, "peer.assets.finish", Some(Scope::MachineDelegate), PeerAssetsFinishParams, PeerAssetsFinishResult);
method!(PortsForward, "ports.forward", Some(Scope::OrchestrationOperate), PortsForwardParams, PortForward);
method!(PortsList, "ports.list", Some(Scope::OrchestrationRead), Empty, PortsListResult);
method!(PortsStop, "ports.stop", Some(Scope::OrchestrationOperate), PortsStopParams, PortsListResult);
method!(PortsKeep, "ports.keep", Some(Scope::OrchestrationOperate), PortsKeepParams, PortsKeepResult);
method!(ClipboardSet, "clipboard.set", Some(Scope::OrchestrationOperate), ClipboardSetParams, ClipboardSetResult);
method!(ClipboardGet, "clipboard.get", Some(Scope::OrchestrationOperate), ClipboardGetParams, ClipboardGetResult);
method!(ClipboardStatusMethod, "clipboard.status", Some(Scope::OrchestrationRead), Empty, ClipboardStatus);
method!(PeerClipboardSet, "peer.clipboard.set", Some(Scope::MachineClipboard), PeerClipboardSetParams, ClipboardSetResult);
method!(PeerClipboardGet, "peer.clipboard.get", Some(Scope::MachineClipboard), Empty, ClipboardGetResult);
method!(PeerClipboardAuto, "peer.clipboard.auto", Some(Scope::MachineClipboardAuto), PeerClipboardAutoParams, Empty);
method!(PeerPortsPrepare, "peer.ports.prepare", Some(Scope::MachinePorts), PeerPortsPrepareParams, PeerPortsPrepareResult);
method!(PeerPortsRelease, "peer.ports.release", Some(Scope::MachinePeer), PeerPortsReleaseParams, Empty);
method!(PeerPortsOpen, "peer.ports.open", Some(Scope::MachinePorts), PeerPortsOpenParams, Empty);
method!(PeerPortsVia, "peer.ports.via", Some(Scope::MachinePorts), PeerPortsViaParams, PeerPortsViaResult);
method!(PeerPortsHop, "peer.ports.hop", Some(Scope::MachineRelay), PeerPortsHopParams, PeerPortsHopResult);
method!(PeerPortsHopCheck, "peer.ports.hop_check", Some(Scope::MachinePorts), PeerPortsHopCheckParams, Empty);
// Data and close frames only reach a stream that an authorized open created, so `machine:peer` is enough.
method!(PeerPortsData, "peer.ports.data", Some(Scope::MachinePeer), PeerRelayDataParams, Empty);
method!(PeerPortsClose, "peer.ports.close", Some(Scope::MachinePeer), PeerRelayCloseParams, Empty);

// User skills on every machine (payloads in skill_sync.rs). Reading another machine's skills and asking it to
// send one are file reads there, and the copy itself is a file send: `machine:files` gates all of it.
method!(PluginsInventory, "plugins.inventory", Some(Scope::OrchestrationRead), Empty, PluginInventory);
method!(PluginsNetworkViewMethod, "plugins.network_view", Some(Scope::OrchestrationRead), Empty, PluginsNetworkView);
method!(PluginsCopy, "plugins.copy", Some(Scope::OrchestrationOperate), PluginsCopyParams, PluginsCopyResult);
method!(PeerPluginsInventory, "peer.plugins.inventory", Some(Scope::MachineFiles), Empty, PluginInventory);
method!(PeerPluginsCopy, "peer.plugins.copy", Some(Scope::MachineFiles), PluginsCopyParams, PluginsCopyResult);
method!(PeerPluginsInstall, "peer.plugins.install", Some(Scope::MachineFiles), PluginInstallRequest, PluginInstallResult);

method!(SkillsInventoryMethod, "skills.inventory", Some(Scope::OrchestrationRead), Empty, SkillInventory);
method!(SkillsNetworkViewMethod, "skills.network_view", Some(Scope::OrchestrationRead), Empty, SkillsNetworkView);
method!(SkillsCopy, "skills.copy", Some(Scope::OrchestrationOperate), SkillsCopyParams, SkillsCopyResult);
method!(PeerSkillsInventory, "peer.skills.inventory", Some(Scope::MachineFiles), Empty, SkillInventory);
method!(PeerSkillsCopy, "peer.skills.copy", Some(Scope::MachineFiles), SkillsCopyParams, SkillsCopyResult);

// ---- pals (#248) ----

method!(PalsList, "pals.list", Some(Scope::OrchestrationRead), Empty, PalsListResult);
method!(PalsGet, "pals.get", Some(Scope::OrchestrationRead), PalIdParams, Pal);
method!(PalsCreate, "pals.create", Some(Scope::OrchestrationOperate), PalsCreateParams, Pal);
method!(PalsUpdate, "pals.update", Some(Scope::OrchestrationOperate), PalsUpdateParams, Pal);
method!(PalsSetFlags, "pals.set_flags", Some(Scope::OrchestrationOperate), PalsSetFlagsParams, Pal);
method!(PalsLifecycle, "pals.lifecycle", Some(Scope::OrchestrationOperate), PalsLifecycleParams, Pal);
method!(PalsDuplicate, "pals.duplicate", Some(Scope::OrchestrationOperate), PalIdParams, Pal);
method!(PalsDelete, "pals.delete", Some(Scope::OrchestrationOperate), PalsDeleteParams, Empty);
method!(PalsOpen, "pals.open", Some(Scope::OrchestrationOperate), PalIdParams, PalsOpenResult);
method!(PalsVersions, "pals.versions", Some(Scope::OrchestrationRead), PalIdParams, PalVersionsResult);
method!(PalsAvatarGet, "pals.avatar.get", Some(Scope::OrchestrationRead), PalIdParams, PalAvatarImage);
method!(PalsAvatarSet, "pals.avatar.set", Some(Scope::OrchestrationOperate), PalsAvatarSetParams, Pal);
method!(MemoryScopes, "memory.scopes", Some(Scope::OrchestrationRead), Empty, MemoryScopesResult);
method!(MemoryList, "memory.list", Some(Scope::OrchestrationRead), MemoryListParams, MemoryListResult);
method!(MemoryRead, "memory.read", Some(Scope::OrchestrationRead), MemoryReadParams, MemoryEntry);
method!(MemorySearch, "memory.search", Some(Scope::OrchestrationRead), MemorySearchParams, MemorySearchResult);
method!(MemoryUpdate, "memory.update", Some(Scope::OrchestrationOperate), MemoryUpdateParams, MemoryEntry);
method!(MemoryDelete, "memory.delete", Some(Scope::OrchestrationOperate), MemoryDeleteParams, Empty);
method!(MemoryClear, "memory.clear", Some(Scope::OrchestrationOperate), MemoryClearParams, Empty);
method!(PalGroupsList, "pals.groups.list", Some(Scope::OrchestrationRead), Empty, PalGroupsListResult);
method!(PalGroupsCreate, "pals.groups.create", Some(Scope::OrchestrationOperate), PalGroupsCreateParams, PalGroup);
method!(PalGroupsUpdate, "pals.groups.update", Some(Scope::OrchestrationOperate), PalGroupsUpdateParams, PalGroup);
method!(PalGroupsDelete, "pals.groups.delete", Some(Scope::OrchestrationOperate), PalGroupIdParams, Empty);
method!(PalGroupsMessages, "pals.groups.messages", Some(Scope::OrchestrationRead), PalGroupsMessagesParams, PalGroupsMessagesResult);
method!(PalGroupsSend, "pals.groups.send", Some(Scope::OrchestrationOperate), PalGroupsSendParams, PalGroupMessage);
method!(PalGroupsContinue, "pals.groups.continue", Some(Scope::OrchestrationOperate), PalGroupIdParams, PalGroup);
method!(PalGroupsStop, "pals.groups.stop", Some(Scope::OrchestrationOperate), PalGroupIdParams, PalGroup);

// ---- pals: learning ----

method!(PalsDraftsCreate, "pals.drafts.create", Some(Scope::OrchestrationOperate), PalsDraftsCreateParams, PalDraft);
method!(PalsHeartbeat, "pals.heartbeat", Some(Scope::OrchestrationOperate), PalsHeartbeatParams, Pal);
method!(PalsLearningGet, "pals.learning.get", Some(Scope::OrchestrationRead), PalIdParams, PalLearningState);
method!(PalsLearningSet, "pals.learning.set", Some(Scope::OrchestrationOperate), PalsLearningSetParams, PalLearningState);
method!(PalsLearningRun, "pals.learning.run", Some(Scope::OrchestrationOperate), PalIdParams, PalLearningState);
// ---- pals: packages and moves ----

method!(PalsPackagesExport, "pals.packages.export", Some(Scope::OrchestrationOperate), PalsPackagesExportParams, PalsPackagesExportResult);
method!(PalsPackagesInspect, "pals.packages.inspect", Some(Scope::OrchestrationRead), PalsPackagesInspectParams, PalPackageSummary);
method!(
    PalsPackagesInstall,
    "pals.packages.install",
    Some(Scope::OrchestrationOperate),
    PalsPackagesInstallParams,
    PalsPackagesInstallResult
);
method!(PalsPackagesUpdate, "pals.packages.update", Some(Scope::OrchestrationOperate), PalsPackagesUpdateParams, PalsPackagesUpdateResult);
method!(PalsMove, "pals.move", Some(Scope::OrchestrationOperate), PalsMoveParams, PalsMoveResult);
method!(PeerPalsAdopt, "peer.pals.adopt", Some(Scope::MachineDelegate), PeerPalsAdoptParams, PeerPalsAdoptResult);
// ---- pals: chat channels ----

method!(PalChannelsList, "pals.channels.list", Some(Scope::OrchestrationRead), PalChannelsListParams, PalChannelsListResult);
method!(PalChannelsCreate, "pals.channels.create", Some(Scope::OrchestrationOperate), PalChannelsCreateParams, PalChannel);
method!(PalChannelsUpdate, "pals.channels.update", Some(Scope::OrchestrationOperate), PalChannelsUpdateParams, PalChannel);
method!(PalChannelsDelete, "pals.channels.delete", Some(Scope::OrchestrationOperate), PalChannelIdParams, Empty);
method!(PalChannelsTest, "pals.channels.test", Some(Scope::OrchestrationOperate), PalChannelIdParams, PalChannelTestResult);
method!(PalChannelsSetSecrets, "pals.channels.set_secrets", Some(Scope::OrchestrationOperate), PalChannelsSetSecretsParams, PalChannel);
// ---- pals: group conversations ----

method!(PalGroupsPlanAct, "pals.groups.plan.act", Some(Scope::OrchestrationOperate), PalGroupsPlanActParams, PalGroup);
method!(PalGroupsPlanEdit, "pals.groups.plan.edit", Some(Scope::OrchestrationOperate), PalGroupsPlanEditParams, PalGroup);

/// Registry used by the daemon's auth check and the schema dump.
pub struct MethodInfo {
    pub name: &'static str,
    pub scope: Option<Scope>,
}

macro_rules! registry {
    ($($ty:ty),* $(,)?) => {
        pub const METHODS: &[MethodInfo] = &[
            $(MethodInfo { name: <$ty as Method>::NAME, scope: <$ty as Method>::SCOPE }),*
        ];
    };
}

registry!(
    DaemonInfoMethod,
    DaemonShutdown,
    DaemonActivityMethod,
    DaemonDrain,
    DaemonDrainCancel,
    StorageStatsGet,
    AssetsPin,
    StorageReclaim,
    DiagnosticsUnrecognized,
    DiagnosticsClear,
    SessionsList,
    SessionsResume,
    SessionsScanProjects,
    SessionsScanGet,
    SessionsScanCancel,
    SessionsImportAll,
    SessionsImportGet,
    SessionsImportCancel,
    ProvidersList,
    PickerRefusalsGet,
    AccountsCreate,
    AccountsSignIn,
    AccountsUsage,
    AccountsCatalog,
    AccountsList,
    AccountsLoginStart,
    AccountsLoginGet,
    RequestsProgress,
    RequestsAct,
    AccountsLoginInput,
    AccountsLoginCancel,
    AccountsLoginFinish,
    AccountsLoginHandoff,
    AccountsLoginHandoffCancel,
    PeerAccountsLoginPeek,
    PeerAccountsLoginCallback,
    RequestsLoginHandoff,
    PeerRequestsLoginPeek,
    PeerRequestsLoginCallback,
    ThreadsBrowserResolve,
    ThreadsBrowserCallback,
    BrowserHandoff,
    PeerBrowserPeek,
    PeerBrowserCallback,
    AccountsUpdate,
    AccountsSignOut,
    AccountsOffers,
    AccountsRemove,
    ThreadsTargetGet,
    ThreadsTargetSet,
    ThreadsTargetLapseArmed,
    ThreadsPermissionsApply,
    ThreadsSwitchContinue,
    HarnessUpdatesList,
    HarnessUpdatesRun,
    HarnessUpdatesCheck,
    HarnessUpdatesCancel,
    HarnessUpdatesRunAll,
    HelperModelsHealth,
    DaemonUpdateStatusMethod,
    DaemonUpdateCheck,
    DaemonUpdateRun,
    AppUpdaterAttach,
    AppUpdaterReport,
    StorageWorktrees,
    StorageWorktreesFree,
    ProjectsList,
    ProjectsBrowse,
    ProjectsAdd,
    ProjectsUpdate,
    ProjectsMembersRetry,
    ProjectsMembersCancel,
    ProjectsMembersDismiss,
    ProjectsCloneStart,
    ProjectsCloneList,
    ProjectsCloneCancel,
    ProjectsCloneRetry,
    ProjectsCloneDismiss,
    ProjectsRemove,
    ProjectsScanRepos,
    ProjectsMembersStatus,
    ProjectsMap,
    ProjectsInstructionsCreate,
    ProjectsRootsPreview,
    ProjectsRootsApply,
    ProjectsLocateMain,
    SpacesList,
    SpacesCreate,
    SpacesUpdate,
    SpacesDelete,
    SpacesReorder,
    SpacesPlace,
    PeerSpacesSync,
    PeerSpaceLogo,
    ThreadsList,
    ThreadsSearch,
    ThreadsRead,
    ThreadsCreate,
    ThreadsPrewarm,
    ThreadsPrewarmCancel,
    ThreadsGet,
    ThreadsToolOutput,
    ThreadsFind,
    ThreadsExport,
    ThreadsRecoverOmpAnswer,
    ThreadsUpdate,
    ThreadsArchive,
    ThreadsArchivePreview,
    ThreadsUnarchive,
    ThreadsSend,
    ThreadsPalStop,
    ThreadsPalRetry,
    ThreadsSteer,
    ThreadsWorkspaceSkip,
    SubagentsSend,
    SubagentsMessages,
    SubagentsSendToParent,
    ThreadNotesGet,
    ThreadNotesSet,
    ThreadsGoalGet,
    ThreadsGoalSet,
    ThreadsGoalClear,
    ThreadsSwarmGet,
    ThreadRecapGet,
    ThreadRecapGenerate,
    ThreadAside,
    ThreadSuggestReplies,
    NotesList,
    NotesGet,
    NotesCreate,
    NotesUpdate,
    NotesPin,
    NotesMove,
    NotesDelete,
    NotesRestore,
    NotesPurge,
    NotesSearch,
    NotesTidyOffer,
    NotesTidySnooze,
    NotesTidyStart,
    TaskItemsList,
    TaskItemsGet,
    TaskItemsCreate,
    TaskItemsUpdate,
    TaskItemsDelete,
    TaskItemsRestore,
    TaskItemsSend,
    TaskItemsSendBatch,
    TaskItemsFollowup,
    QueueAdd,
    QueueUpdate,
    QueueList,
    QueueRemove,
    QueueMove,
    QueueMerge,
    QueueResume,
    QueueSetPaused,
    QueueEditLock,
    QueueEditUnlock,
    ThreadsPinsSet,
    ThreadsUnreadList,
    ThreadsUnreadSet,
    ThreadsRelease,
    ThreadsCompact,
    ThreadsAnswer,
    ThreadsInterrupt,
    ThreadsSessionClear,
    ThreadsAccountWaitContinue,
    ThreadMessagesList,
    ThreadMessagesDeliver,
    ThreadMessagesDismiss,
    DelegationsWorktreeRemove,
    DelegationsRemoteList,
    CoordinatorGet,
    CoordinatorOpen,
    CoordinatorSetup,
    CoordinatorSwitchHarness,
    CoordinatorRefreshContext,
    CoordinatorEditHandoff,
    TasksList,
    TaskStop,
    TaskBackground,
    ThreadsRegenerateTitle,
    ThreadsCheckpoints,
    ThreadsDiff,
    ThreadsRevert,
    ThreadsRegenerate,
    TerminalsCreate,
    TerminalsList,
    TerminalsInput,
    TerminalsResize,
    TerminalsClose,
    TerminalsSubscribe,
    TerminalsUnsubscribe,
    TerminalsVisibility,
    TerminalsActivitySet,
    SettingsGet,
    SettingsUpdate,
    ComputerStatusGet,
    ComputerSetup,
    CursorStatusGet,
    CursorSetup,
    AcpRegistryListMethod,
    AcpRegistryIconsMethod,
    AcpAgentsListMethod,
    AcpAgentsInstall,
    AcpAgentsAddLocal,
    AcpAgentsUpdate,
    AcpAgentsSetSecret,
    AcpAgentsRemove,
    ComputerFrameGet,
    ScreenStatusGet,
    ScreenAllow,
    ScreenAnswerSend,
    ScreenGrant,
    ScreenStart,
    ScreenFrameGet,
    ScreenInputSend,
    ScreenClipboard,
    ScreenStop,
    BrowserStatusGet,
    BrowserSetup,
    BrowserFrameGet,
    BrowserCommandRun,
    BrowserInputSend,
    ComputerNotesList,
    ComputerNoteSet,
    SecretsTarget,
    SecretsStore,
    SecretsAdd,
    UsageSummary,
    UsageLimits,
    UsageQuotaSourcesGet,
    UsageQuotaSourcesSet,
    UsageResetCreditRedeem,
    PeerUsageSnapshotMethod,
    PairingCreate,
    PairingStatus,
    PairingApprove,
    PairingReject,
    PairingCancel,
    ExposureGet,
    ExposureSet,
    TokensList,
    TokensRevoke,
    TokensRevokeAll,
    TokensRestore,
    TokensDelete,
    AccessStepUpRequest,
    AccessStepUpConfirm,
    GitStatusMethod,
    GitLog,
    GitBranches,
    GitSwitchBranch,
    GitCommit,
    GitCommitDraft,
    GitPush,
    GitPushCancel,
    GitStage,
    GitUnstage,
    GitDiscard,
    GitStashCreate,
    GitStashList,
    GitStashApply,
    GitStashPop,
    GitStashDrop,
    PrCreate,
    PrCreateGroup,
    PrList,
    PrDetail,
    PrPage,
    PrGuideGet,
    PrGuideSet,
    PrAction,
    IssueList,
    IssueDetail,
    IssueCommentCreate,
    ActionsRuns,
    ActionsRun,
    ActionsLog,
    ActionsArtifacts,
    ActionsWorkflows,
    ActionsWorkflow,
    ActionsAction,
    ActionsDispatch,
    GithubStarred,
    GithubStar,
    WorktreeInspect,
    WorktreeRemove,
    WorktreeMergePreview,
    WorktreeMerge,
    FilesSearch,
    FilesSearchContent,
    FilesList,
    FilesRead,
    FilesWrite,
    ThreadFileRead,
    ThreadFileWrite,
    ThreadFilesResolve,
    ThreadFileOutside,
    ThreadPdf,
    ThreadVideo,
    SkillsList,
    SkillsRead,
    IntegrationsList,
    HtmlPublish,
    HtmlPreview,
    HtmlRead,
    HtmlFrame,
    HtmlRevoke,
    HtmlSnapshot,
    McpAppFrame,
    McpAppTool,
    McpAppCall,
    McpAppRead,
    McpAppContext,
    PreviewOpen,
    PreviewServerOpen,
    PreviewClose,
    PreviewProbe,
    PreviewServersList,
    ArtifactsList,
    ArtifactRead,
    ArtifactPreview,
    IntegrationChange,
    IntegrationLogin,
    ApprovalsRespond,
    ApprovalsList,
    EventsSubscribe,
    EventsUnsubscribe,
    EventsRange,
    NetworkCachedLists,
    PeerListSnapshot,
    PeerPreferencesSync,
    PeerAccountsSync,
    PeerGroupsSync,
    PeerGroupBundle,
    NetworkStatusMethod,
    NetworkSetEnabled,
    NetworkAdd,
    NetworkCodeCreate,
    NetworkJoin,
    NetworkRemove,
    NetworkPause,
    NetworkRename,
    NetworkMerge,
    NetworkRejoin,
    NetworkClientGrant,
    NetworkRelayPageOpen,
    NetworkRelayPageClose,
    NetworkRoutes,
    NetworkAllowSet,
    NetworkUpdateAll,
    NetworkDoctor,
    MachinesInfo,
    MachinesLoad,
    NetworkFollowUpdatesSet,
    NetworkKeepReachableSet,
    PeerOpsSync,
    PeerOpsPush,
    PeerPresenceMethod,
    PeerClientTokenMint,
    PeerDeviceRevoke,
    PeerRelayOpen,
    PeerRelayData,
    PeerRelayClose,
    PeerUpdateStart,
    PeerHarnessUpdatesRun,
    OutboxList,
    OutboxRetry,
    OutboxCancel,
    OutboxEnqueue,
    PeerDelegate,
    PeerDelegationGet,
    PeerDelegationCancel,
    PeerGitBundle,
    PeerGitImport,
    PeerAccountsList,
    PeerThreadCreate,
    PeerThreadSend,
    McpGatewayGet,
    McpGatewaySetEnabled,
    McpGatewaySaveServer,
    McpGatewayRemoveServer,
    McpGatewayCheck,
    McpGatewayOperations,
    McpGatewayFound,
    SchedulesList,
    SchedulesGet,
    SchedulesCreate,
    SchedulesUpdate,
    SchedulesSetEnabled,
    SchedulesKeepThread,
    SchedulesDelete,
    SchedulesRun,
    SchedulesPreview,
    PeerSchedulesStart,
    PeerSchedulesReport,
    SchedulesMove,
    PeerSchedulesAdopt,
    PeerSchedulesList,
    PeerSchedulesAct,
    PeerSchedulesSessions,
    SchedulesApprove,
    SchedulesShare,
    SchedulesMarkSeen,
    ThreadsForkNote,
    ThreadsForkToMachine,
    PeerFork,
    ThreadsFork,
    ThreadsMoveToMachine,
    ThreadsMoveAbandon,
    PeerMovePrepare,
    PeerMoveCommit,
    PeerMoveGet,
    PeerMoveAbort,
    ProjectsProvisionPlan,
    ProjectsProvision,
    ProjectsProvisionStatusMethod,
    PeerProvisionProbeMethod,
    PeerProvisionPrepare,
    PeerProvisionChunk,
    PeerProvisionImport,
    PeerProvisionFinish,
    PeerToolCall,
    PeerThreadArchiveInbound,
    SettingsNetworkViewMethod,
    SettingsShare,
    PeerSettingsGet,
    PeerSettingsPatch,
    PeerItemEdit,
    PeerFederatedRead,
    PeerLoginBorrow,
    PeerLoginPush,
    PeerLoginRelease,
    PeerLoginStatusMethod,
    PeerLoginReleaseAll,
    PeerLoginUsage,
    PeerSecretsPut,
    LoginBrokerStatusMethod,
    LoginBrokerBind,
    LoginBrokerSet,
    LoginBrokerRevoke,
    SecretsPush,
    FilesSend,
    PeerFilesBegin,
    PeerFilesChunk,
    PeerFilesFinish,
    PeerFilesAbort,
    PeerAssetsBegin,
    PeerAssetsChunk,
    PeerAssetsFinish,
    PortsForward,
    PortsList,
    PortsStop,
    PortsKeep,
    CleanupThread,
    CleanupThreadStop,
    CleanupWorktrees,
    CleanupWorktreeUsageMethod,
    CleanupWorktreeClean,
    ClipboardSet,
    ClipboardGet,
    ClipboardStatusMethod,
    PeerClipboardSet,
    PeerClipboardGet,
    PeerClipboardAuto,
    PeerPortsPrepare,
    PeerPortsRelease,
    PeerPortsOpen,
    PeerPortsVia,
    PeerPortsHop,
    PeerPortsHopCheck,
    PeerPortsData,
    PeerPortsClose,
    PluginsInventory,
    PluginsNetworkViewMethod,
    PluginsCopy,
    PeerPluginsInventory,
    PeerPluginsCopy,
    PeerPluginsInstall,
    SkillsInventoryMethod,
    SkillsNetworkViewMethod,
    SkillsCopy,
    PeerSkillsInventory,
    PeerSkillsCopy,
    PalsList,
    PalsGet,
    PalsCreate,
    PalsUpdate,
    PalsSetFlags,
    PalsLifecycle,
    PalsDuplicate,
    PalsDelete,
    PalsOpen,
    PalsVersions,
    PalsAvatarGet,
    PalsAvatarSet,
    MemoryScopes,
    MemoryList,
    MemoryRead,
    MemorySearch,
    MemoryUpdate,
    MemoryDelete,
    MemoryClear,
    PalGroupsList,
    PalGroupsCreate,
    PalGroupsUpdate,
    PalGroupsDelete,
    PalGroupsMessages,
    PalGroupsSend,
    PalGroupsContinue,
    PalGroupsStop,
    PalsDraftsCreate,
    PalsHeartbeat,
    PalsLearningGet,
    PalsLearningSet,
    PalsLearningRun,
    PalsPackagesExport,
    PalsPackagesInspect,
    PalsPackagesInstall,
    PalsPackagesUpdate,
    PalsMove,
    PeerPalsAdopt,
    PalChannelsList,
    PalChannelsCreate,
    PalChannelsUpdate,
    PalChannelsDelete,
    PalChannelsTest,
    PalChannelsSetSecrets,
    PalGroupsPlanAct,
    PalGroupsPlanEdit,
);

pub fn scope_for(method: &str) -> Option<Option<Scope>> {
    METHODS.iter().find(|m| m.name == method).map(|m| m.scope)
}

#[cfg(test)]
mod usage_unreadable_tests {
    use super::*;

    fn detail_row(provider: &str, turns: u64) -> serde_json::Value {
        serde_json::json!({
            "day": "2026-12-20",
            "hour": 9,
            "provider": provider,
            "model": null,
            "thread_id": "00000000-0000-7000-8000-000000000001",
            "turns": turns,
            "usage": { "input_tokens": 10, "output_tokens": 5 },
            "reported_cost_usd": 0.25,
            "has_reported_cost": true
        })
    }

    #[test]
    fn a_pooled_snapshot_with_an_unknown_agent_kind_keeps_its_readable_rows() {
        let mut damaged = detail_row("codex", 2);
        damaged["thread_id"] = serde_json::json!("not-an-id");
        let snapshot: PeerUsageSnapshot = serde_json::from_value(serde_json::json!({
            "machine_id": "peer",
            "machine_name": "peer",
            "limits": { "providers": [{ "provider": "a-future-agent", "limits": [] }] },
            "detailed": [detail_row("codex", 4), detail_row("a-future-agent", 3), damaged],
            "unreadable_turns": 1
        }))
        .unwrap();
        assert_eq!(snapshot.detailed.len(), 1);
        assert_eq!(snapshot.detailed[0].provider, crate::ProviderKind::Codex);
        // The reported count, the unknown kind's turns, and the damaged id's.
        assert_eq!(snapshot.unreadable_turns, 1 + 3 + 2);
        assert!(snapshot.limits.providers.is_empty());
    }

    #[test]
    fn an_older_snapshot_without_the_count_still_decodes() {
        let snapshot: PeerUsageSnapshot = serde_json::from_value(serde_json::json!({
            "machine_id": "peer",
            "machine_name": "peer",
            "limits": { "providers": [] },
            "detailed": [detail_row("claude-code", 1)]
        }))
        .unwrap();
        assert_eq!(snapshot.unreadable_turns, 0);
        assert_eq!(snapshot.detailed.len(), 1);
    }

    #[test]
    fn threads_send_and_pal_methods_are_backward_compatible_and_registered() {
        let legacy_params: ThreadsSendParams = serde_json::from_value(serde_json::json!({
            "thread_id": ThreadId::nil(),
            "message": UserMessage::text("hello"),
        }))
        .unwrap();
        assert!(legacy_params.pal_mentions.is_empty());
        assert_eq!(legacy_params.reply_to_consultation_id, None);
        let wire = serde_json::to_value(&legacy_params).unwrap();
        assert!(wire.get("pal_mentions").is_none());
        assert!(wire.get("reply_to_consultation_id").is_none());

        let legacy_result: ThreadsSendResult = serde_json::from_value(serde_json::json!({
            "turn_id": TurnId::nil(),
            "message_id": MessageId::nil(),
        }))
        .unwrap();
        assert!(legacy_result.pal_consultation_ids.is_empty());
        assert!(serde_json::to_value(&legacy_result).unwrap().get("pal_consultation_ids").is_none());

        let mention = crate::ThreadPalMention { pal_id: uuid::Uuid::from_u128(11), display_name: "Mochi".into() };
        let with_mention = ThreadsSendParams {
            thread_id: ThreadId::from_u128(1),
            message: UserMessage::text("@Mochi check"),
            message_id: Some(MessageId::from_u128(2)),
            interaction_mode: None,
            pal_mentions: vec![mention.clone()],
            reply_to_consultation_id: Some(uuid::Uuid::from_u128(3)),
        };
        let restored: ThreadsSendParams = serde_json::from_value(serde_json::to_value(&with_mention).unwrap()).unwrap();
        assert_eq!(restored.pal_mentions, vec![mention]);
        assert_eq!(restored.reply_to_consultation_id, Some(uuid::Uuid::from_u128(3)));

        let names: Vec<&str> = METHODS.iter().map(|info| info.name).collect();
        assert!(names.contains(&"threads.pal.stop"));
        assert!(names.contains(&"threads.pal.retry"));
        assert_eq!(METHODS.iter().find(|info| info.name == "threads.pal.stop").unwrap().scope, Some(Scope::OrchestrationOperate));
        assert_eq!(METHODS.iter().find(|info| info.name == "threads.pal.retry").unwrap().scope, Some(Scope::OrchestrationOperate));
    }
}
