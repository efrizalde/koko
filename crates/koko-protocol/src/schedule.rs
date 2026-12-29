//! Schedules (#297): a prompt the daemon runs on a chosen harness, model and machine at set times.
//!
//! A schedule lives on the daemon of its home machine, which computes the next run, fires it once per due time
//! and records every run. A schedule whose Runs on names a fixed machine has that machine as its home when the
//! machine lists `schedules.home.v1` (created there, moved there when Runs on changes, `peer.schedules.adopt`);
//! otherwise, and for "this computer" and "any machine", its home is the machine where it was made. The
//! methods are in `methods.rs`.
//!
//! **Shared schedules** (#300). A repository can carry schedules in [`REPO_SCHEDULES_FILE`]. Each daemon reads that file
//! in its own checkout and lists every entry as a schedule with a [`ScheduleRepoSource`]. Such a schedule is inert until
//! a person approves it on this machine (`schedules.approve`); the approval names the entry's content hash, so any change
//! to the entry stops it again until it is approved again. It is edited through the file only. An entry that leaves the
//! file (or a file that is removed) retires its schedule: it never runs again and its run history stays.

use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::model::{PermissionMode, ProjectId, ProviderInstance, ThreadId};
use crate::network::{GroupMatch, RepoIdentity};

pub type ScheduleId = uuid::Uuid;

/// Where a repository keeps its shared schedules, relative to the project folder (#300).
pub const REPO_SCHEDULES_FILE: &str = ".koko/schedules.json";
pub type ScheduleRunId = uuid::Uuid;

/// Notification sent to every orchestration reader after a schedule or one of its runs changed.
pub const SCHEDULES_CHANGED_NOTIFICATION: &str = "schedules.changed";

/// When a schedule runs. Wall-clock rules (`daily`, `weekly`, `cron`) are read in the schedule's
/// `time_zone`, so 09:00 stays 09:00 across daylight-saving changes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ScheduleTiming {
    /// One run at this moment.
    Once { at: DateTime<Utc> },
    /// Every `hours` hours of elapsed time, counted from `from`.
    EveryHours { hours: u32, from: DateTime<Utc> },
    /// `minutes` after the previous run finishes (#299): the next due time is computed from that run's end,
    /// however it ended, so a long run pushes the next one out instead of overlapping it. The first run is
    /// `minutes` after the schedule is created or resumed.
    AfterFinish { minutes: u32 },
    /// Every day at `time` (`HH:MM`).
    Daily { time: String },
    /// On the chosen weekdays (0 is Sunday) at `time` (`HH:MM`).
    Weekly { days: Vec<u8>, time: String },
    /// A five-field cron line: minute, hour, day of month, month, day of week.
    Cron { expr: String },
}

impl ScheduleTiming {
    /// The finish-relative interval in minutes, when this timing is `after_finish` (#299).
    pub fn after_finish_minutes(&self) -> Option<u32> {
        match self {
            ScheduleTiming::AfterFinish { minutes } => Some(*minutes),
            _ => None,
        }
    }
}

/// Which machine a run starts on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ScheduleMachine {
    /// The schedule's home machine.
    Home,
    /// Always this member of the network.
    Fixed { machine_id: String, name: String },
    /// Any online machine with the project, the home machine first.
    Any,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleThreadPolicy {
    /// Every run is a message in one kept thread.
    Continue,
    /// Every run starts its own thread.
    #[default]
    NewEach,
    /// Every run is a message in one kept thread, in a new agent session: the thread shows a "New session"
    /// divider before it, and the agent starts without the earlier runs' context (T3 Code's `fresh_session`).
    FreshSession,
}

impl ScheduleThreadPolicy {
    /// Runs go to one kept thread.
    pub fn keeps_thread(self) -> bool {
        matches!(self, Self::Continue | Self::FreshSession)
    }
}

/// How a run for a kept thread is delivered while a turn is in progress (#531).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleDelivery {
    /// Wait in the thread's queue behind the turn in progress.
    #[default]
    Queue,
    /// Steer into the running turn when it can accept the prompt safely; start a turn when idle,
    /// and queue instead whenever steering is unsafe or refused.
    SteerOrStart,
}

impl ScheduleDelivery {
    pub fn is_queue(&self) -> bool {
        matches!(self, Self::Queue)
    }
}

/// What happens to a due time that passed while the daemon was off or asleep.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleMissed {
    /// Run once when the daemon is back, however many times were missed.
    #[default]
    RunOnce,
    /// Skip them and wait for the next time.
    Skip,
}

/// Everything a person sets on a schedule.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ScheduleDraft {
    /// Empty: the prompt's first line.
    #[serde(default)]
    pub name: String,
    /// Empty only for a script-only schedule (`script` set).
    #[serde(default)]
    pub prompt: String,
    /// Optional pre-run check command (#298), run in the project folder on the machine that would run
    /// the schedule: exit zero runs, non-zero records a skipped run with its bounded output, and a
    /// check that hangs fails the run. `KOKO_SCHEDULE_STATE_FILE` names a file kept across runs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pre_run_check: Option<String>,
    /// Script-only execution (#298): this command runs instead of a prompt, its bounded output is the
    /// run's result, and no thread or model turn is created.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub script: Option<String>,
    pub project_id: ProjectId,
    pub provider: ProviderInstance,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<PermissionMode>,
    pub machine: ScheduleMachine,
    pub timing: ScheduleTiming,
    /// IANA name, such as `Europe/Berlin`. Empty: the home machine's zone.
    #[serde(default)]
    pub time_zone: String,
    #[serde(default)]
    pub thread_policy: ScheduleThreadPolicy,
    /// Absent in rows and drafts from before #531, and omitted for the default, so an older paired
    /// machine still decodes every schedule row (it queues, as it always did).
    #[serde(default, skip_serializing_if = "ScheduleDelivery::is_queue")]
    pub delivery: ScheduleDelivery,
    #[serde(default)]
    pub missed: ScheduleMissed,
    #[serde(default = "enabled_default")]
    pub enabled: bool,
}

fn enabled_default() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct Schedule {
    pub id: ScheduleId,
    pub name: String,
    pub prompt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pre_run_check: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub script: Option<String>,
    pub project_id: ProjectId,
    pub provider: ProviderInstance,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<PermissionMode>,
    pub machine: ScheduleMachine,
    pub timing: ScheduleTiming,
    pub time_zone: String,
    pub thread_policy: ScheduleThreadPolicy,
    #[serde(default, skip_serializing_if = "ScheduleDelivery::is_queue")]
    pub delivery: ScheduleDelivery,
    pub missed: ScheduleMissed,
    pub enabled: bool,
    /// The next due time; `None` when paused or when a one-time schedule has run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_run_at: Option<DateTime<Utc>>,
    /// `continue`: the kept thread, once the first run made it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    /// The machine the kept thread is on; empty for the home machine.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub thread_machine_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run: Option<ScheduleRun>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    /// The machine that keeps this schedule (stores it and fires its timer), as that machine's daemon says.
    /// Empty from a daemon outside a network or from before `schedules.home.v1`.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub home_machine_id: String,
    /// Why the daemon paused this schedule on its own (the kept thread moved to another machine, or two
    /// scheduled runs in a row needed permission nobody answered, #460), worded for a person. Set only
    /// while `enabled` is false for that reason; resuming or re-pointing clears it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paused_reason: Option<String>,
    /// Why a due run is waiting before it starts (a confirmed wake after sleep, #419, or a free run slot,
    /// #299), worded for a person. Set by the home daemon while the wait lasts; never stored.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waiting_reason: Option<String>,
    /// When the home daemon removes this finished one-time schedule and its run history on its own (#1523).
    /// The home daemon persists this date when the schedule first becomes eligible, a full grace period
    /// ahead, and clears it on an edit, run or pause. Absent while it can still run or needs a person
    /// (paused, an unseen failed run, a run still going, a proposal waiting) and for repository schedules.
    /// Its threads and files are kept.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cleanup_at: Option<DateTime<Utc>>,
    /// Where the kept thread went, when the schedule is paused because it moved: the thread to point the
    /// schedule at to follow it. Absent when the move's target is not known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moved_thread: Option<MovedThreadTarget>,
    /// Set when the schedule comes from the repository's [`REPO_SCHEDULES_FILE`] (#300). Its settings then follow the
    /// file, and it runs only while approved on this machine.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<ScheduleRepoSource>,
    /// Set when an agent proposed this schedule (#106). It runs only while a person approved its current content; an
    /// agent's revision or an edit of what it runs or when changes that content, so it waits for approval again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proposal: Option<ScheduleProposal>,
    /// Unresolved failed runs since a person last opened this schedule (#106): a later run that started,
    /// succeeded, skipped, or is still starting supersedes older failures, so they stop counting.
    /// Opening it (`schedules.mark_seen`) clears the count.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub unseen_failed_runs: u32,
}

fn is_zero(value: &u32) -> bool {
    *value == 0
}

/// An agent's proposal behind a schedule (#106), and whether a person approved its current content.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ScheduleProposal {
    /// The thread whose agent proposed it.
    pub thread_id: ThreadId,
    /// When the latest revision was proposed or edited.
    pub proposed_at: DateTime<Utc>,
    /// 1 for the first proposal; each change to what it runs or when adds one. Its runs keep their history across revisions.
    pub revision: u32,
    /// SHA-256 (hex) of what the schedule runs and when, as it is now.
    pub content_hash: String,
    /// The content hash a person approved. The schedule runs only while it equals `content_hash`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approved_hash: Option<String>,
}

impl ScheduleProposal {
    /// Approved for exactly what it runs now: the only state that runs.
    pub fn approved(&self) -> bool {
        !self.content_hash.is_empty() && self.approved_hash.as_deref() == Some(self.content_hash.as_str())
    }
}

/// A shared schedule's entry in [`REPO_SCHEDULES_FILE`], and whether this machine approved it (#300).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ScheduleRepoSource {
    /// The entry's key in the file.
    pub key: String,
    /// SHA-256 (hex) of the entry as this daemon last read it. Empty while the entry can't be read (the file or the
    /// entry is not valid): nothing can be approved then.
    pub content_hash: String,
    /// The content hash a person approved on this machine. The schedule runs only while it equals `content_hash`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approved_hash: Option<String>,
    /// When the entry (or the whole file) left the repository. A retired schedule never runs; its history stays.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retired_at: Option<DateTime<Utc>>,
    /// Why the entry can't be read now, worded for a person.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
}

impl ScheduleRepoSource {
    /// Approved for exactly the content in the file, and still in it: the only state that runs.
    pub fn approved(&self) -> bool {
        self.retired_at.is_none() && !self.content_hash.is_empty() && self.approved_hash.as_deref() == Some(self.content_hash.as_str())
    }

    pub fn state(&self) -> ScheduleRepoState {
        if self.retired_at.is_some() {
            ScheduleRepoState::Retired
        } else if self.approved() {
            ScheduleRepoState::Approved
        } else if self.content_hash.is_empty() {
            ScheduleRepoState::Invalid
        } else if self.approved_hash.is_some() {
            ScheduleRepoState::Changed
        } else {
            ScheduleRepoState::Pending
        }
    }
}

/// A shared schedule's standing on this machine, as [`ScheduleRepoSource::state`] reads it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleRepoState {
    /// Never approved here: inert.
    Pending,
    /// Approved for this content: runs as a local schedule does.
    Approved,
    /// Approved before, but the entry changed since: inert until approved again.
    Changed,
    /// The entry can't be read now: inert.
    Invalid,
    /// Gone from the repository: never runs again; its history stays.
    Retired,
}

/// The thread a kept thread became on another machine after a move.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct MovedThreadTarget {
    pub thread_id: ThreadId,
    /// The machine the thread is on now; empty for the schedule's home machine.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub machine_id: String,
    /// That machine's name when the move was recorded, for showing while it is offline.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub machine_name: String,
}

impl Schedule {
    pub fn draft(&self) -> ScheduleDraft {
        ScheduleDraft {
            name: self.name.clone(),
            prompt: self.prompt.clone(),
            pre_run_check: self.pre_run_check.clone(),
            script: self.script.clone(),
            project_id: self.project_id,
            provider: self.provider.clone(),
            model: self.model.clone(),
            effort: self.effort.clone(),
            permission_mode: self.permission_mode,
            machine: self.machine.clone(),
            timing: self.timing.clone(),
            time_zone: self.time_zone.clone(),
            thread_policy: self.thread_policy,
            delivery: self.delivery,
            missed: self.missed,
            enabled: self.enabled,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleRunTrigger {
    /// At its due time.
    Scheduled,
    /// Late, after the daemon was off or asleep at the due time.
    CatchUp,
    /// Run now.
    Manual,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleRunOutcome {
    /// Claimed and being started. A daemon that stops here marks it failed when it is back (T3 Code's rule).
    Starting,
    /// The agent got the prompt. A queue-delivery run also reads this once its prompt is queued
    /// behind the turn in progress, as it always has; a steer-or-start run queued instead stays
    /// `starting` with `queued` set until delivery.
    Started,
    /// Nothing ran; `reason` says why.
    Skipped,
    /// A script-only run finished with exit zero; `output` is its result and `ended_at` its end.
    Succeeded,
    /// It did not start, or its turn failed or was stopped; `reason` says why.
    Failed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ScheduleRun {
    pub id: ScheduleRunId,
    pub schedule_id: ScheduleId,
    /// The due time it ran for; `None` for Run now.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub due_at: Option<DateTime<Utc>>,
    /// How many due times this run stands for (missed ones coalesce into one run).
    #[serde(default = "one")]
    pub occurrences: u32,
    pub trigger: ScheduleRunTrigger,
    pub started_at: DateTime<Utc>,
    /// Where it ran (or would have); empty for the home machine.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub machine_id: String,
    #[serde(default)]
    pub machine_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    pub outcome: ScheduleRunOutcome,
    /// A steer-or-start run whose prompt is waiting in the kept thread's queue (#531): the outcome
    /// stays `starting` and this is set until the agent actually receives the prompt, then the run
    /// becomes `started`. Omitted when false, so older machines still decode the row.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub queued: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// How late this run was, worded for a person with its due time and delay, when it started
    /// meaningfully after its due time. Kept apart from `reason` so a failure keeps both. Sleep is
    /// named only with sleep evidence; otherwise this is plain lateness.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub late_note: Option<String>,
    /// The lateness followed sleep, on the home machine's sleep evidence (never a clock gap alone).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub after_sleep: bool,
    /// When its turn ended (completed, failed or stopped), here or as the machine that ran it reported. A run
    /// that ended takes no further report.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<DateTime<Utc>>,
    /// The pre-run check's bounded output (#298), when one ran.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check_output: Option<String>,
    /// A script-only run's bounded output (#298).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
}

fn one() -> u32 {
    1
}

// ---- method params ----

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SchedulesListParams {
    /// Only this project's schedules.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SchedulesListResult {
    pub schedules: Vec<Schedule>,
    /// The home machine's time zone, for new schedules.
    pub time_zone: String,
    /// Shared-schedule files (#300) this daemon could not read, one per project.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub repo_problems: Vec<RepoScheduleProblem>,
}

/// A project whose [`REPO_SCHEDULES_FILE`] can't be read as a whole (#300). An entry that can't be read is on its schedule.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RepoScheduleProblem {
    pub project_id: ProjectId,
    /// The file, relative to the project folder.
    pub file: String,
    /// What is wrong, worded for a person.
    pub message: String,
}

/// `schedules.approve`: let a shared schedule (#300) or an agent's proposed schedule (#106) run on this machine.
/// `content_hash` is the hash of the content the person reviewed; the approval fails when it changed since, so what runs
/// is exactly what they saw.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SchedulesApproveParams {
    pub id: ScheduleId,
    pub content_hash: String,
}

/// `schedules.share`: write a schedule made on this machine into its project's [`REPO_SCHEDULES_FILE`] (#300), so the
/// repository carries it. It keeps its id and history and stays approved here; other checkouts see it unapproved.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SchedulesShareParams {
    pub id: ScheduleId,
    /// The entry's key in the file. Empty: made from the schedule's name.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub key: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ScheduleRef {
    pub id: ScheduleId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SchedulesGetParams {
    pub id: ScheduleId,
    /// Newest runs first; default 50.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ScheduleDetail {
    pub schedule: Schedule,
    pub runs: Vec<ScheduleRun>,
    /// Older runs exist beyond `runs`, so the list is cut off at the limit.
    #[serde(default)]
    pub older_runs_exist: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SchedulesUpdateParams {
    pub id: ScheduleId,
    pub draft: ScheduleDraft,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SchedulesSetEnabledParams {
    pub id: ScheduleId,
    pub enabled: bool,
}

/// What deleting a schedule does with the threads its runs started (#301). The default keeps them.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleSessionsOnDelete {
    /// The threads stay as they are; a run still in progress is stopped.
    #[default]
    Keep,
    /// Archive exactly the threads this schedule's runs started (its kept thread included).
    Archive,
    /// Delete exactly those threads, history included. Delegated children stay, archived and detached.
    Delete,
}

/// `schedules.delete`: remove the schedule and its run history, stopping a run still in progress, and do
/// `sessions` with the threads its runs started. Archiving or deleting them is all-or-nothing across
/// machines as far as the home machine can tell: when a machine that holds some cannot be reached (or is
/// too old to be asked), the schedule is kept and the error says so, so the person can retry or keep them.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SchedulesDeleteParams {
    pub id: ScheduleId,
    #[serde(default)]
    pub sessions: ScheduleSessionsOnDelete,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SchedulesDeleteResult {
    /// In-progress runs stopped (with `keep`, the threads themselves stay).
    #[serde(default)]
    pub stopped: u32,
    #[serde(default)]
    pub archived: u32,
    #[serde(default)]
    pub deleted: u32,
    /// Machines whose in-progress run could not be stopped (offline, or too old to be asked), by name.
    /// Only with `keep`: archiving or deleting refuses instead of leaving some behind.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unreachable: Vec<String>,
}

/// What a home machine asks the machine a run started on to do with that run's thread (#301,
/// `peer.schedules.sessions`, sent only to a machine listing `schedules.sessions.v1`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleSessionAction {
    /// Stop the turn in progress, if any; the thread stays.
    Stop,
    Archive,
    Delete,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct PeerSchedulesSessionsParams {
    /// The schedule whose runs started these threads. The machine asked checks each thread really carries
    /// that schedule's row before touching it, so this never becomes a delete-any-thread call.
    pub schedule_id: ScheduleId,
    pub thread_ids: Vec<ThreadId>,
    pub action: ScheduleSessionAction,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PeerSchedulesSessionsResult {
    /// Threads the action reached. A thread already gone counts as reached for archive and delete.
    pub touched: u32,
}

/// `schedules.keep_thread`: point a schedule that keeps its thread at another thread (the one its kept
/// thread became after a move), or at none so the next run starts a new kept thread. The schedule's home
/// and Runs on do not change; later runs go to the thread's machine, as they do for any kept thread.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SchedulesKeepThreadParams {
    pub id: ScheduleId,
    /// The thread later runs continue; `None` starts a new kept thread on the next run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    /// The machine that thread is on; empty for the schedule's home machine.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub machine_id: String,
}

/// `schedules.move`: hand a schedule to another machine of the network, which keeps and fires it from then on
/// (`schedules.home.v1`). Its settings (with `draft`'s changes) and run history go along; the copy here is
/// deleted once that machine has it. The result is the schedule as the new home stores it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SchedulesMoveParams {
    pub id: ScheduleId,
    /// The new home.
    pub machine_id: String,
    /// Changes saved with the move, as `schedules.update` takes them (`project_id` is this machine's). Absent: the
    /// settings as they are, running on the new home.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub draft: Option<ScheduleDraft>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SchedulesPreviewParams {
    pub timing: ScheduleTiming,
    /// Empty: the home machine's zone.
    #[serde(default)]
    pub time_zone: String,
    /// How many times to list; default 3, at most 10.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub count: Option<u32>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SchedulesPreviewResult {
    pub times: Vec<DateTime<Utc>>,
    /// Why the timing is not valid, worded for a person.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SchedulesChangedNotification {
    /// The schedule after the change.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schedule: Option<Schedule>,
    /// Set instead of `schedule` when one was deleted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deleted_id: Option<ScheduleId>,
    /// A block or pause a person must see even when the schedule is otherwise quiet (#460): clients
    /// surface it at once (a toast), not only on the schedule's page. Absent for ordinary changes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attention: Option<String>,
}

/// `peer.schedules.start`: the home machine asks another member to start one run. The target finds its
/// own checkout of the repository, then starts (or, with `continue_thread`, continues) an ordinary thread.
/// `thread_id` and `message_id` are fixed by the home machine, so a repeated request starts nothing new.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct PeerSchedulesStartParams {
    pub repo: RepoIdentity,
    /// The project's name on the home machine, to choose between several checkouts.
    #[serde(default)]
    pub project_name: String,
    pub launch: ScheduleLaunch,
    /// Set for a group project (to targets listing `schedules.group.v1`): the run starts in the target's copy of
    /// this group rather than in a checkout of `repo`, which is then the group's primary member.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<GroupMatch>,
}

/// One run as the machine that starts it needs it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ScheduleLaunch {
    pub schedule_id: ScheduleId,
    pub schedule_name: String,
    pub prompt: String,
    /// Neutral timing context for a meaningfully late run (due time, start time, delay, and sleep
    /// only with evidence), for the model of this run only. The stored prompt stays as written;
    /// absent on an on-time run. An older machine ignores it and runs the prompt as before.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub late_context: Option<String>,
    /// The short form of `late_context` for the run's row in its thread ("ran 2 hours late").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub late_label: Option<String>,
    /// Sent only to a machine that lists `schedules.script.v1`; it runs the check in its checkout.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pre_run_check: Option<String>,
    /// As `pre_run_check`: the command to run instead of the prompt.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub script: Option<String>,
    pub provider: ProviderInstance,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<PermissionMode>,
    /// The id a new thread gets.
    pub thread_id: ThreadId,
    pub message_id: uuid::Uuid,
    /// Continue this thread instead of starting one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continue_thread: Option<ThreadId>,
    /// Start the continued thread's run in a new agent session (`threads.session.clear` first). Sent only to a
    /// machine that lists `schedules.fresh_session.v1`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub fresh_session: bool,
    /// Steer into the kept thread's running turn when safe (#531). Sent only to a machine that
    /// lists `schedules.steer.v1`; an older machine queues, as it always did.
    #[serde(default, skip_serializing_if = "ScheduleDelivery::is_queue")]
    pub delivery: ScheduleDelivery,
    /// The home machine's run: when its turn ends, the target reports how with `peer.schedules.report`. Sent only
    /// to a machine that lists `schedules.report.v1`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<ScheduleRunId>,
    /// This run fired on its timer, not by Run now (#460): a permission request nobody answers fails it
    /// fast instead of waiting. Sent only to a machine that lists `schedules.permission_block.v1`; an
    /// older machine never sees it and keeps waiting as before.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unattended: bool,
}

/// `peer.schedules.report`: the machine that ran a run tells its home machine how the run's turn ended. Queued in
/// the runner's outbox (it waits for a home machine that is offline) and idempotent: a run that ended already, or
/// whose schedule was deleted, takes nothing from it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct PeerSchedulesReportParams {
    pub schedule_id: ScheduleId,
    pub run_id: ScheduleRunId,
    pub thread_id: ThreadId,
    /// Why the turn failed or was stopped; `None` when it completed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure: Option<String>,
    /// The prompt reached the agent after waiting in the queue (#531): the run leaves its queued
    /// state but its turn has not ended. Sent only to a home machine listing `schedules.steer.v1`,
    /// since an older home would read any report as the turn ending.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub delivered: bool,
    /// A steer the agent did not take went back to the thread's queue (#531): the run is queued
    /// again until delivery. Sent only to a home machine listing `schedules.steer.v1`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub queued: bool,
}

/// `peer.schedules.list` (`schedules.list.v1`): another member reads the schedules this machine keeps, for
/// its agent's list. `repo` and `group` name the project as a hand-over names it, and this machine answers
/// for its own copy of that project; `all_projects` answers for every project, for a thread with none of
/// its own. Read-only: nothing is created, approved, or changed.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct PeerSchedulesListParams {
    /// The project's repository identity on the asking machine. Absent with `all_projects`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<RepoIdentity>,
    /// The project's name on the asking machine, to choose between several checkouts.
    #[serde(default)]
    pub project_name: String,
    /// Set for a group project, as `PeerSchedulesStartParams::group`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<GroupMatch>,
    /// Every project's schedules, not one project's.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub all_projects: bool,
}

/// One schedule a keeper holds, with its most recent runs.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct PeerScheduleRow {
    pub schedule: Schedule,
    /// Newest first, at most three.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub runs: Vec<ScheduleRun>,
    /// The project's name on the keeping machine.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub project_name: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct PeerSchedulesListResult {
    pub schedules: Vec<PeerScheduleRow>,
    /// More schedules are kept there than this answer carries.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub truncated: bool,
}

/// What an agent may do to a schedule that already exists (#1713): only make it run less.
/// Editing, resuming, approving and running one now stay with the person, so no variant names them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PeerScheduleAction {
    Pause,
    Delete,
}

/// `peer.schedules.act` (`schedules.pause_delete.v1`): another member's agent pauses or deletes a
/// schedule this machine keeps, for its copy of the project named as `peer.schedules.list` names
/// it. This machine checks the same guards itself: the schedule belongs to that project, and its
/// permission mode is no wider than `caller_permission_mode`, the calling thread's mode. Delete
/// keeps the threads past runs started.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct PeerSchedulesActParams {
    /// The project's repository identity on the asking machine. Absent with `all_projects`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<RepoIdentity>,
    /// The project's name on the asking machine, to choose between several checkouts.
    #[serde(default)]
    pub project_name: String,
    /// Set for a group project, as `PeerSchedulesStartParams::group`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<GroupMatch>,
    /// Every project's schedules, not one project's.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub all_projects: bool,
    pub schedule_id: ScheduleId,
    pub action: PeerScheduleAction,
    /// The calling thread's permission mode. The schedule's own mode must be no wider.
    pub caller_permission_mode: PermissionMode,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct PeerSchedulesActResult {
    /// The schedule's name, kept for a delete, whose row is gone.
    pub name: String,
    /// The schedule as it now stands after a pause. Absent after a delete.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schedule: Option<Schedule>,
    /// It was on before this call, so a pause stopped a timer that was going to fire.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub was_enabled: bool,
    /// In-progress runs a delete stopped. Their threads stay.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub stopped: u32,
    /// Machines whose in-progress run a delete could not stop, by name.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unreachable: Vec<String>,
}

/// `peer.schedules.adopt`: another machine hands this one a schedule to keep and fire (`schedules.home.v1`), new
/// or moved with its run history. This machine finds its own checkout of the project, as `peer.schedules.start`
/// does, and stores the schedule under the same id; a repeated request replaces the copy it stored. Machine ids in
/// the schedule and its runs are the sender's view: empty means the sender.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct PeerSchedulesAdoptParams {
    pub repo: RepoIdentity,
    /// The project's name on the sending machine, to choose between several checkouts.
    #[serde(default)]
    pub project_name: String,
    pub schedule: Schedule,
    /// Its runs, newest first.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub runs: Vec<ScheduleRun>,
    /// Set for a group project (as `PeerSchedulesStartParams::group`): the schedule is kept with this machine's copy of
    /// the group, and `repo` is the group's primary member.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<GroupMatch>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ScheduleLaunchResult {
    Started {
        thread_id: ThreadId,
        /// The pre-run check's bounded output, when one ran and passed.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        check_output: Option<String>,
        /// A steer-or-start prompt queued instead of steering (#531): the agent has not received
        /// it yet, so the run stays queued until delivery.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        queued: bool,
    },
    /// The pre-run check exited non-zero: nothing ran, and this is its bounded output.
    CheckSkipped {
        reason: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        check_output: Option<String>,
    },
    /// A script-only run exited zero; no thread was created.
    ScriptSucceeded {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        check_output: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        output: Option<String>,
    },
    /// The check hung or could not start, or the script exited non-zero, hung, or could not start.
    ScriptFailed {
        reason: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        check_output: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        output: Option<String>,
    },
    /// The kept thread is still busy with the previous run.
    Busy,
    /// The kept thread moved to another machine: nothing ran, and no replacement thread was started.
    /// Sent only to a home machine listing `schedules.moved_thread.v1`.
    Moved {
        /// The thread it became there, when known.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        thread_id: Option<ThreadId>,
        /// The machine it moved to (a network machine id).
        machine_id: String,
        /// That machine's name when the move started.
        #[serde(default, skip_serializing_if = "String::is_empty")]
        machine_name: String,
    },
    /// The kept thread is moving to another machine and the move has not finished: nothing ran.
    /// Sent only to a home machine listing `schedules.moved_thread.v1`.
    Moving {
        /// The machine it is moving to, named for the run's reason.
        #[serde(default, skip_serializing_if = "String::is_empty")]
        machine_name: String,
    },
}
