//! Orchestrator V2 delegation engine: `koko_agent_*` tools, child threads,
//! completion batching, stop/archive cascades, restart recovery and cleanup of
//! delegated worktrees. See `docs/design/orchestrator-v2.md` (sections 2 and 3).
//!
//! The hooks in `orchestrator.rs` stay small and call into this module. Two
//! rules keep it free of lock inversions: completion work is spawned after
//! `emit` returns (never from inside `update_thread` or the `commands` mutex),
//! and every status change goes through [`Orchestrator::delegation_update`],
//! which re-reads the thread under `thread_updates` so a stale copy elsewhere
//! can never roll a delegation back.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Result, anyhow, bail, ensure};
use chrono::{DateTime, Utc};
use koko_git::Repo;
use koko_protocol::*;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::Notify;
use uuid::Uuid;

use super::{LiveSession, Orchestrator, SteerSource, derived_operation_id, truncate_utf8};

/// Names of the tools this module serves.
pub(crate) const TOOL_NAMES: [&str; 6] = [
    "koko_agent_capabilities",
    "koko_agent_delegate",
    "koko_agent_status",
    "koko_agent_cancel",
    "koko_agent_wait",
    "koko_thread_interrupt",
];

/// Tools that can block for up to a minute and so need the long request timeout.
pub(crate) const BLOCKING_TOOLS: [&str; 2] = ["koko_agent_delegate", "koko_agent_wait"];

pub(crate) fn is_tool(name: &str) -> bool {
    TOOL_NAMES.contains(&name)
}

/// What a wait that ended on a child's question tells the caller.
const QUESTION_NOTE: &str = "An agent is waiting on a question. Answer it with koko_answer_question if the answer follows from your task or the user's instructions; otherwise tell the user it is waiting in Koko.";

/// Child result text kept on the thread (UTF-8 bytes).
const RESULT_CAP: usize = 16 * 1024;
/// Result text returned by `koko_agent_status`.
const STATUS_RESULT_CAP: usize = 4 * 1024;
const FILES_CAP_ITEM: usize = 50;
const MAX_TITLE_CHARS: usize = 60;
const MAX_OWNS: usize = 32;
const WAIT_DEFAULT_MS: u64 = 55_000;
const WAIT_MAX_MS: u64 = 60_000;
/// `koko_agent_delegate` in wait mode: a worktree snapshot plus the wait must
/// fit inside the 65 s native tool timeout.
const DELEGATE_WAIT_DEFAULT_MS: u64 = 45_000;
const DELEGATE_WAIT_MAX_MS: u64 = 50_000;
/// Longest error kept on a delegation (UTF-8 bytes).
const ERROR_CAP: usize = 4 * 1024;
/// Most conflicts recorded on one delegation.
pub(super) const CONFLICTS_CAP: usize = 50;
/// Largest merged `AgentResults` batch, as flattened for the provider.
const BATCH_CAP: usize = 64 * 1024;
/// What an older item's result shrinks to when a batch is over [`BATCH_CAP`].
const PREVIEW_CHARS: usize = 500;
/// Rescans of a stopped thread's descendants before giving up.
const STOP_PASSES: usize = 5;
/// The one acknowledgement deadline a Stop gives the root and its subagents.
const STOP_GRACE: Duration = Duration::from_secs(5);
const DEFAULT_DEBOUNCE_MS: u64 = 1_500;
/// Failed deliveries of one outcome before Koko gives up for this run and
/// says so on the parent thread. The outcome stays unnotified, so a restart
/// still recovers it.
pub(super) const DELIVERY_MAX_ATTEMPTS: u32 = 8;
/// First retry wait after a failed delivery; each later failure doubles it,
/// capped at sixty times this.
const DELIVERY_RETRY_BASE_MS: u64 = 1_000;

/// How long the `failures`-th failed delivery waits before the next try.
pub(super) fn delivery_retry_delay(base: Duration, failures: u32) -> Duration {
    let doublings = failures.saturating_sub(1).min(16);
    base.saturating_mul(1u32 << doublings).min(base.saturating_mul(60))
}

/// One provider account and model whose delegate launches are paused (#918).
/// The account instance is part of the key: a limit on one account or model
/// must not stall another. The model is the exact model a limit named, a
/// model family a usage window covers (`Opus`), or `*` for a window that
/// covers every model on the account. Foreground turns never read this map.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct LaunchPauseKey {
    kind: ProviderKind,
    instance: String,
    model: Option<String>,
}

impl LaunchPauseKey {
    fn new(provider: &ProviderInstance, model: Option<&str>) -> Self {
        Self {
            kind: provider.kind,
            instance: provider.instance.clone(),
            model: model.map(str::trim).filter(|model| !model.is_empty()).map(str::to_owned),
        }
    }
}

/// Model key for a pause that holds every model on the account, such as a
/// full all-models usage window. Never a real model id.
const LAUNCH_PAUSE_ALL_MODELS: &str = "*";

/// Whether a pause keyed on `paused` holds a launch on `model`. An exact
/// model holds only itself. A family or alias (`opus`) also holds the
/// canonical ids that name it (`claude-opus-5-5`), and a canonical pause
/// holds a launch asked for by that alias, since both run the same model.
fn launch_pause_model_matches(paused: Option<&str>, model: Option<&str>) -> bool {
    fn family_in(family: &str, model: &str) -> bool {
        family.len() >= 3
            && !family.contains(['-', '_', '.', ' '])
            && model.split(['-', '_', '.']).any(|part| part.eq_ignore_ascii_case(family))
    }
    match (paused, model) {
        (Some(LAUNCH_PAUSE_ALL_MODELS), _) => true,
        (None, None) => true,
        (Some(paused), Some(model)) => paused.eq_ignore_ascii_case(model) || family_in(paused, model) || family_in(model, paused),
        _ => false,
    }
}

impl LaunchPauseKey {
    fn matches(&self, provider: &ProviderInstance, model: Option<&str>) -> bool {
        self.kind == provider.kind && self.instance == provider.instance && launch_pause_model_matches(self.model.as_deref(), model)
    }
}

#[derive(Debug, Clone, Copy)]
struct LaunchPause {
    /// No delegate launch for this key before this time.
    until: DateTime<Utc>,
    /// Next staggered launch slot once `until` passes, so resumption is
    /// gradual instead of every waiting delegate firing at once.
    next_slot: Option<DateTime<Utc>>,
}

/// Gap between staggered delegate launches while a pause lifts.
const LAUNCH_RAMP_GAP_SECONDS: i64 = 2;
/// Pause used when a limit signal names no retry or reset time.
const LAUNCH_PAUSE_DEFAULT_SECONDS: i64 = 60;
/// Longest pause kept from one signal, so a misread date cannot stall
/// delegates for months. Weekly windows reset inside this.
const LAUNCH_PAUSE_MAX_SECONDS: i64 = 8 * 24 * 60 * 60;
/// How long a lifted pause still staggers launches before it is forgotten.
const LAUNCH_RAMP_KEEP_SECONDS: i64 = 10 * 60;

/// Whether `text` or its classified `problem` reports a rate, usage, or
/// overload limit a delegate launch should slow down for.
pub(super) fn is_limit_signal(text: &str, problem: Option<&koko_protocol::rpc::Problem>) -> bool {
    if problem.is_some_and(|problem| problem.subject.as_deref() == Some("rate_limit")) {
        return true;
    }
    let lower = text.to_ascii_lowercase();
    // The wording providers use when a turn is retrying through a limit.
    // A warning retry notice carries no classified problem, so this list
    // is the only signal that pauses delegate launches for it: keep it as
    // wide as the failure classifier, with quota phrases specific enough
    // that a usage warning mentioning quota does not pause anything.
    [
        "overloaded",
        "overload",
        "529",
        "rate limit",
        "rate_limit",
        "ratelimit",
        "usage limit",
        "hit your limit",
        "limit reached",
        "too many requests",
        "resource_exhausted",
        "quota exhausted",
        "quota exceeded",
        "quota limit",
        "insufficient_quota",
        "credit balance is too low",
        "api error: 429",
        "status 429",
        "http 429",
        "error 429",
        "(429)",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

/// The retry or reset time a limit signal names, if it names one. Reads the
/// shapes providers already send: an RFC 3339 reset stamp, a Go-style delay
/// field, an epoch `resets_at`, a pipe epoch after a limit message, and
/// plain waits like "retry after 60 seconds" or "resets in 2 hours".
pub(super) fn limit_retry_at(text: &str, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    let lower = text.to_ascii_lowercase();
    // RFC 3339 stamp after a reset or retry marker.
    for marker in ["quotaresettimestamp:", "resets at ", "reset at ", "retry at ", "resets_at:", "resets_at="] {
        if let Some(at) = lower.find(marker) {
            let rest = text[at + marker.len()..].trim_start();
            let token: String = rest.chars().take_while(|c| !c.is_whitespace() && *c != ']' && *c != '"' && *c != ',').collect();
            if let Ok(parsed) = DateTime::parse_from_rfc3339(&token) {
                return Some(parsed.with_timezone(&Utc));
            }
            if let Ok(epoch) = token.parse::<i64>()
                && epoch > 1_000_000_000
            {
                return DateTime::from_timestamp(epoch, 0);
            }
        }
    }
    // Go-style delay fields, such as retryDelay:42s or quotaResetDelay:1h30m.
    for marker in ["quotaresetdelay:", "retrydelay:", "retry_after:", "retry-after:"] {
        if let Some(at) = lower.find(marker) {
            let rest = text[at + marker.len()..].trim_start();
            let token: String = rest.chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '.').collect();
            if let Some(seconds) = parse_delay_seconds(&token) {
                return Some(now + chrono::TimeDelta::seconds(seconds));
            }
            if let Ok(seconds) = token.parse::<i64>()
                && seconds > 0
            {
                return Some(now + chrono::TimeDelta::seconds(seconds));
            }
        }
    }
    // A pipe epoch after a limit message, such as
    // "Claude AI usage limit reached|1767225600".
    if lower.contains("limit") {
        for part in lower.split('|').skip(1) {
            let token: String = part.trim_start().chars().take_while(|c| c.is_ascii_digit()).collect();
            if let Ok(epoch) = token.parse::<i64>()
                && epoch > 1_000_000_000
            {
                return DateTime::from_timestamp(epoch, 0);
            }
        }
    }
    // Plain waits: "retry after 60 seconds", "retrying in 13 s",
    // "try again in 5 minutes", "resets in 2 hours", "wait 30 seconds".
    for marker in ["retry after ", "retrying in ", "retry in ", "try again in ", "resets in ", "reset in ", "wait "] {
        let mut from = 0;
        while let Some(at) = lower[from..].find(marker) {
            let rest = &lower[from + at + marker.len()..];
            if let Some(seconds) = parse_plain_wait(rest) {
                return Some(now + chrono::TimeDelta::seconds(seconds));
            }
            from += at + marker.len();
        }
    }
    None
}

/// Name the reset time in a limit problem's hint, so a turn that gives up
/// says when the limit lifts instead of only telling the user to wait. A
/// hint that already names a reset (the quota fields some harnesses send)
/// stays as it is, and other problems are untouched.
pub(super) fn name_limit_reset(problem: &mut koko_protocol::rpc::Problem, until: DateTime<Utc>) {
    if problem.subject.as_deref() != Some("rate_limit") {
        return;
    }
    if problem.hint.as_deref().is_some_and(|hint| hint.contains("resets at")) {
        return;
    }
    let fmt = if until.timestamp().rem_euclid(60) == 0 { "%Y-%m-%d %H:%M UTC" } else { "%Y-%m-%d %H:%M:%S UTC" };
    problem.hint =
        Some(format!("Your limit resets at {}. Switch to another account or model, or send your message again then.", until.format(fmt)));
}

/// `42s`, `1h30m`, `500ms` as whole seconds, rounded up.
fn parse_delay_seconds(token: &str) -> Option<i64> {
    let mut rest = token;
    let mut total = 0.0f64;
    let mut parts = 0;
    while !rest.is_empty() {
        let digits = rest.bytes().take_while(|b| b.is_ascii_digit() || *b == b'.').count();
        if digits == 0 {
            return None;
        }
        let amount: f64 = rest[..digits].parse().ok()?;
        rest = &rest[digits..];
        let (unit, scale) = if let Some(stripped) = rest.strip_prefix("ms") {
            (stripped, 0.001)
        } else if let Some(stripped) = rest.strip_prefix('s') {
            (stripped, 1.0)
        } else if let Some(stripped) = rest.strip_prefix('m') {
            (stripped, 60.0)
        } else {
            let stripped = rest.strip_prefix('h')?;
            (stripped, 3600.0)
        };
        total += amount * scale;
        parts += 1;
        rest = unit;
    }
    (parts > 0 && total > 0.0).then(|| total.ceil() as i64)
}

/// A wait at the start of `rest`: `60 seconds`, `5 minutes`, `2 hours`,
/// `13 s`, or a bare count of seconds.
fn parse_plain_wait(rest: &str) -> Option<i64> {
    let rest = rest.trim_start();
    let digits = rest.bytes().take_while(|b| b.is_ascii_digit()).count();
    if digits == 0 {
        return None;
    }
    let amount: i64 = rest[..digits].parse().ok()?;
    if amount <= 0 {
        return None;
    }
    let unit = rest[digits..].trim_start();
    let scale = if unit.starts_with("day") || unit == "d" || unit.starts_with("d ") || unit.starts_with("d.") {
        86_400
    } else if unit.starts_with("hour") || unit.starts_with("hr") || unit.starts_with('h') && !unit.starts_with("http") {
        3600
    } else if unit.starts_with("minute") || unit.starts_with("min") || unit == "m" || unit.starts_with("m ") || unit.starts_with("m.") {
        60
    } else if unit.starts_with("second") || unit.starts_with("sec") || unit.starts_with('s') || unit.is_empty() {
        1
    } else {
        return None;
    };
    Some(amount.saturating_mul(scale))
}

/// How long `koko_agent_capabilities` waits for a fresh catalog before it
/// answers from the last one it has.
const CATALOG_BUDGET_MS: u64 = 10_000;
const STATUS_LIMIT: usize = 20;
/// Longest `override_reason` kept on a delegation (UTF-8 bytes).
const OVERRIDE_REASON_CAP: usize = 500;

/// "Claude Code / sonnet", for an error that names a harness and model.
fn describe_choice(kind: Option<ProviderKind>, model: Option<&str>) -> String {
    match (kind, model) {
        (Some(kind), Some(model)) => format!("{kind} / {model}"),
        (Some(kind), None) => kind.to_string(),
        (None, Some(model)) => model.to_owned(),
        (None, None) => "your own harness".to_owned(),
    }
}

/// Harnesses whose sessions accept a message inside a running turn. Antigravity does on `agy acp`
/// (agy 1.5+); its `-p` fallback can't, and its session answers a steer with a queued follow-up, which
/// callers already handle (`SteerSent::queued`).
pub(crate) fn harness_supports_steer(kind: ProviderKind) -> bool {
    matches!(
        kind,
        ProviderKind::ClaudeCode
            | ProviderKind::Codex
            | ProviderKind::Cursor
            | ProviderKind::Pi
            | ProviderKind::Omp
            | ProviderKind::Antigravity
            | ProviderKind::GrokBuild
            | ProviderKind::Muse
    )
}

/// Daemon-side state of the delegation engine.
pub(super) struct DelegationState {
    /// Results waiting for the debounce window to close, per delegating thread.
    pending: std::sync::Mutex<HashMap<ThreadId, PendingBatch>>,
    /// Tasks whose outcome a blocked `wait` call already returned; skipped in batches.
    inline_delivered: std::sync::Mutex<HashSet<Uuid>>,
    /// Notified after every delegation change, and when a child asks a question, so `wait` calls re-check.
    pub(super) changed: Notify,
    /// Serializes the limit check with the insert, per delegating thread, so
    /// parallel delegations cannot overshoot while other parents are not held up
    /// behind a slow worktree snapshot.
    create: std::sync::Mutex<HashMap<ThreadId, std::sync::Arc<tokio::sync::Mutex<()>>>>,
    /// Threads being stopped or archived: they may not delegate any more work.
    stopping: std::sync::Mutex<HashMap<ThreadId, usize>>,
    pub(super) debounce_ms: std::sync::atomic::AtomicU64,
    /// Children's questions a wait returned, and notices that can still be taken back.
    pub(super) questions: std::sync::Mutex<super::child_questions::ChildQuestions>,
    /// How long `koko_agent_capabilities` waits for a fresh harness catalog.
    catalog_budget_ms: std::sync::atomic::AtomicU64,
    /// First wait before a failed delivery is retried.
    retry_base_ms: std::sync::atomic::AtomicU64,
    /// Names each scheduled flush, so a superseded timer cannot flush a
    /// newer batch early or twice.
    flush_generation: std::sync::atomic::AtomicU64,
    /// Provider limit pauses for new delegate launches, in memory only (#918).
    launch_pauses: std::sync::Mutex<HashMap<LaunchPauseKey, LaunchPause>>,
    /// Deliveries left to fail on purpose (tests only).
    #[cfg(test)]
    delivery_failures: std::sync::atomic::AtomicU64,
}

impl Default for DelegationState {
    fn default() -> Self {
        Self {
            pending: Default::default(),
            inline_delivered: Default::default(),
            changed: Notify::new(),
            create: Default::default(),
            stopping: Default::default(),
            debounce_ms: std::sync::atomic::AtomicU64::new(DEFAULT_DEBOUNCE_MS),
            questions: Default::default(),
            catalog_budget_ms: std::sync::atomic::AtomicU64::new(CATALOG_BUDGET_MS),
            retry_base_ms: std::sync::atomic::AtomicU64::new(DELIVERY_RETRY_BASE_MS),
            flush_generation: Default::default(),
            launch_pauses: Default::default(),
            #[cfg(test)]
            delivery_failures: Default::default(),
        }
    }
}

/// Marks a thread as stopping until dropped.
pub(super) struct StopFlag {
    orchestrator: Orchestrator,
    thread_id: ThreadId,
}

impl Drop for StopFlag {
    fn drop(&mut self) {
        let mut stopping = self.orchestrator.inner.delegation.stopping.lock().unwrap_or_else(|error| error.into_inner());
        if let Some(count) = stopping.get_mut(&self.thread_id) {
            *count -= 1;
            if *count == 0 {
                stopping.remove(&self.thread_id);
            }
        }
    }
}

#[derive(Default)]
struct PendingBatch {
    items: Vec<PendingResult>,
    scheduled: bool,
    /// The scheduled flush is a delivery retry waiting out its backoff, not
    /// the debounce window: a newer result then reschedules at the debounce
    /// instead of waiting for the backoff to end.
    retrying: bool,
    generation: u64,
}

/// One outcome waiting to reach its parent, with the deliveries that have
/// already failed for it. The count is per outcome, so a newer result that
/// merges into a retrying batch still gets its own full set of attempts.
struct PendingResult {
    item: AgentResultItem,
    failures: u32,
}

/// How a turn of a delegated child ended.
pub(super) enum TurnOutcome {
    Completed { stop_reason: StopReason, terminal_message_id: Option<MessageId> },
    Failed(String),
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
enum DelegateMode {
    #[default]
    Async,
    Wait,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EmptyArgs {}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DelegateArgs {
    #[serde(default)]
    operation_id: Option<Uuid>,
    task: String,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    role: Option<DelegationRole>,
    #[serde(default)]
    provider: Option<ProviderKind>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    effort: Option<String>,
    /// The account the child runs on (a name or `<kind>:<email>` key the user named); omit for
    /// the harness's default account on the machine that runs it.
    #[serde(default)]
    account: Option<String>,
    /// A Coordinator that picks another harness or model than its default for
    /// this role says why here.
    #[serde(default)]
    override_reason: Option<String>,
    #[serde(default)]
    permission_mode: Option<PermissionMode>,
    #[serde(default)]
    workspace: Option<DelegationWorkspace>,
    #[serde(default)]
    owns: Option<Vec<String>>,
    #[serde(default)]
    mode: Option<DelegateMode>,
    #[serde(default)]
    timeout_ms: Option<u64>,
    /// Run the child on another machine of the network (a name or id from `koko_agent_capabilities`).
    #[serde(default)]
    machine: Option<String>,
    /// With `machine`: which of that machine's checkouts to use when it has several of the repository.
    #[serde(default)]
    project: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StatusArgs {
    #[serde(default)]
    task_ids: Option<Vec<Uuid>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CancelArgs {
    #[serde(default)]
    #[allow(dead_code)]
    operation_id: Option<Uuid>,
    task_id: Uuid,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WaitArgs {
    #[serde(default)]
    task_ids: Option<Vec<Uuid>>,
    #[serde(default)]
    timeout_ms: Option<u64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct InterruptArgs {
    #[serde(default)]
    #[allow(dead_code)]
    operation_id: Option<Uuid>,
    thread_id: ThreadId,
}

/// The mode a delegated child gets: the parent's unless a subset is asked for.
///
/// A child may never hold more authority than its parent. Crossing to another
/// harness cannot carry an `accept-edits` or `auto` mapping, so it drops to
/// `supervised` unless the parent has full access. An explicit request must be
/// `supervised`, the parent's own mode on the same harness, or anything when
/// the parent has full access.
pub(super) fn resolve_child_permission(
    parent_mode: PermissionMode,
    parent_kind: ProviderKind,
    child_kind: ProviderKind,
    requested: Option<PermissionMode>,
) -> Result<PermissionMode> {
    let crosses_provider = child_kind != parent_kind;
    let requested = requested.unwrap_or(if crosses_provider && parent_mode != PermissionMode::FullAccess {
        PermissionMode::Supervised
    } else {
        parent_mode
    });
    let allowed = parent_mode == PermissionMode::FullAccess
        || requested == PermissionMode::Supervised
        || (!crosses_provider && requested == parent_mode);
    if child_kind == ProviderKind::Muse && (!allowed || requested == PermissionMode::Supervised) {
        return Err(anyhow!(
            "Muse Code never asks before it edits files, so it has no supervised mode. Delegate to it from a thread in Full access, or from another Muse Code thread in that thread's own mode."
        ));
    }
    if !allowed {
        return Err(anyhow!(
            "child permission mode has no conservative subset mapping for the parent harness; use supervised or delegate from a full-access parent"
        ));
    }
    Ok(requested)
}

pub(super) fn truncate_with_marker(text: &str, max_bytes: usize) -> String {
    let mut text = text.to_owned();
    if text.len() > max_bytes {
        truncate_utf8(&mut text, max_bytes);
        text.push_str("\n\n[result truncated]");
    }
    text
}

/// An error text kept on a delegation or sent to a parent.
pub(super) fn cap_error(error: impl Into<String>) -> String {
    let mut error = error.into();
    if error.len() > ERROR_CAP {
        truncate_utf8(&mut error, ERROR_CAP);
        error.push_str(" [truncated]");
    }
    error
}

/// Keep a merged batch under [`BATCH_CAP`]: older items' results shrink to a
/// short preview (oldest first) until it fits.
pub(super) fn cap_batch(items: &mut [AgentResultItem]) {
    for index in 0..items.len() {
        if agent_results_text(items).len() <= BATCH_CAP {
            return;
        }
        let item = &mut items[index];
        let Some(result) = item.result.as_ref().filter(|result| koko_store::text::exceeds_graphemes(result, PREVIEW_CHARS)) else {
            continue;
        };
        let mut preview: String = koko_store::text::grapheme_prefix(result, PREVIEW_CHARS).to_string();
        preview.push_str("… [preview only; use koko_agent_status for the full result]");
        item.result = Some(preview);
    }
}

pub(super) fn child_title(title: Option<&str>, task: &str) -> String {
    let source = title
        .map(str::trim)
        .filter(|title| !title.is_empty())
        .unwrap_or_else(|| task.lines().map(str::trim).find(|line| !line.is_empty()).unwrap_or("Delegated task"));
    let collapsed = source.split_whitespace().collect::<Vec<_>>().join(" ");
    if !koko_store::text::exceeds_graphemes(&collapsed, MAX_TITLE_CHARS) {
        return collapsed;
    }
    let mut short: String = koko_store::text::grapheme_prefix(&collapsed, MAX_TITLE_CHARS - 1).to_string();
    short.push('…');
    short
}

pub(super) fn validate_owns(owns: &[String]) -> Result<()> {
    ensure!(owns.len() <= MAX_OWNS, "owns takes at most {MAX_OWNS} globs. Group paths with ** instead.");
    for glob in owns {
        ensure!(
            !glob.trim().is_empty() && glob.len() <= 256,
            "each owns glob must be a non-empty path pattern of at most 256 bytes, such as src/api/**"
        );
        let path = Path::new(glob);
        ensure!(
            !path.is_absolute() && path.components().all(|part| !matches!(part, std::path::Component::ParentDir)),
            "owns globs are relative to the checkout root and cannot leave it: {glob}"
        );
    }
    Ok(())
}

/// The first user message of a delegated child (contract section 2.2, step 6).
pub(super) fn delegation_brief(
    role: DelegationRole,
    parent_title: &str,
    workspace: DelegationWorkspace,
    owns: &[String],
    branch: Option<&str>,
    task: &str,
) -> String {
    let rules = match workspace {
        DelegationWorkspace::Shared => {
            let mut rules = String::from(
                "You share the parent's checkout and branch. Do not commit, stash, reset, checkout, rebase or switch branches; the parent integrates.",
            );
            if owns.is_empty() {
                rules.push_str(" Other agents may be editing this checkout; keep edits focused on your task.");
            } else {
                rules.push_str(&format!(" You own: {}. Avoid editing other paths; other agents may own them.", owns.join(", ")));
            }
            rules
        }
        DelegationWorkspace::Worktree => format!(
            "You work in your own worktree on branch {}, seeded from the parent's current changes. Commit your work on top of the branch's current history before you finish; do not rewrite, squash or rebase what is already there. Do not push.",
            branch.unwrap_or("koko/<child>")
        ),
    };
    format!(
        "You are a delegated {role} agent working for thread \"{parent_title}\".\n{rules}\nYour final message is returned to the parent as your result, so end with a concise summary of what you did, what changed, and anything unresolved.\n\nTask:\n{task}"
    )
}

/// One finished (or running) delegation as an [`AgentResultItem`].
pub(super) fn agent_result_item(thread: &Thread) -> Option<AgentResultItem> {
    let info = thread.delegation.as_ref()?;
    Some(AgentResultItem {
        task_id: info.task_id,
        thread_id: thread.id,
        title: thread.title.clone(),
        provider: thread.provider.kind,
        model: thread.model.clone(),
        role: info.role,
        status: info.status,
        result: info.result.clone(),
        error: info.error.clone().map(cap_error),
        terminal_reason: info.terminal_reason,
        workspace: info.workspace,
        branch: info.branch.clone(),
        head_commit: info.head_commit.clone(),
        base_commit: info.base_commit.clone(),
        diffstat: info.diffstat,
        files_touched: info.files_touched.iter().take(FILES_CAP_ITEM).cloned().collect(),
        conflicts: info.conflicts.iter().take(CONFLICTS_CAP).cloned().collect(),
    })
}

/// The JSON a tool returns for one delegation. `waiting_until` names a
/// launch pause still holding a delegate that has not started (#918), so
/// status and wait views do not read as plain running work.
fn delegation_view(thread: &Thread, result_cap: usize, waiting_until: Option<DateTime<Utc>>) -> Value {
    let Some(info) = thread.delegation.as_ref() else { return json!({"thread_id": thread.id}) };
    let end = info.completed_at.unwrap_or_else(Utc::now);
    let elapsed_ms = (end - info.started_at).num_milliseconds().max(0);
    let mut view = json!({
        "task_id": info.task_id,
        "thread_id": thread.id,
        "title": thread.title,
        "provider": thread.provider.kind,
        "model": thread.model,
        "role": info.role,
        "workspace": info.workspace,
        "status": info.status,
        "elapsed_ms": elapsed_ms,
        "started_at": info.started_at,
    });
    let object = view.as_object_mut().expect("view is an object");
    if let Some(result) = &info.result {
        object.insert("result".into(), json!(truncate_with_marker(result, result_cap)));
    }
    if let Some(error) = &info.error {
        object.insert("error".into(), json!(error));
    }
    if let Some(reason) = info.terminal_reason {
        object.insert("terminal_reason".into(), json!(reason));
    }
    if let Some(at) = info.completed_at {
        object.insert("completed_at".into(), json!(at));
    }
    if let Some(until) = waiting_until {
        object.insert("waiting_until".into(), json!(until.to_rfc3339()));
        object.insert(
            "note".into(),
            json!(
                "The agent is waiting to start: its provider reported a rate or usage limit. It starts when the limit lifts and can be cancelled while it waits. End your turn instead of polling."
            ),
        );
    }
    if !info.files_touched.is_empty() {
        object.insert("files_touched".into(), json!(info.files_touched.iter().take(FILES_CAP_ITEM).collect::<Vec<_>>()));
    }
    if !info.conflicts.is_empty() {
        object.insert("conflicts".into(), json!(info.conflicts));
    }
    if let Some(branch) = &info.branch {
        object.insert("branch".into(), json!(branch));
    }
    if let Some(commit) = &info.head_commit {
        object.insert("head_commit".into(), json!(commit));
    }
    if let Some(diffstat) = info.diffstat {
        object.insert("diffstat".into(), json!(diffstat));
    }
    if let Some(state) = info.worktree_state {
        object.insert("worktree_state".into(), json!(state));
    }
    view
}

impl Orchestrator {
    /// Shorten the batching window (tests only).
    #[cfg(test)]
    pub(crate) fn set_delegation_debounce(&self, delay: Duration) {
        self.inner.delegation.debounce_ms.store(delay.as_millis() as u64, std::sync::atomic::Ordering::Relaxed);
    }

    /// Shorten the wait for a fresh harness catalog (tests only).
    #[cfg(test)]
    pub(crate) fn set_catalog_budget(&self, budget: Duration) {
        self.inner.delegation.catalog_budget_ms.store(budget.as_millis() as u64, std::sync::atomic::Ordering::Relaxed);
    }

    /// Shorten the first delivery-retry wait (tests only).
    #[cfg(test)]
    pub(crate) fn set_delegation_retry_base(&self, delay: Duration) {
        self.inner.delegation.retry_base_ms.store(delay.as_millis() as u64, std::sync::atomic::Ordering::Relaxed);
    }

    /// Fail the next `count` delegated-result deliveries (tests only).
    #[cfg(test)]
    pub(crate) fn fail_next_delegation_deliveries(&self, count: u64) {
        self.inner.delegation.delivery_failures.store(count, std::sync::atomic::Ordering::Relaxed);
    }

    /// Injected delivery failures not yet spent (tests only).
    #[cfg(test)]
    pub(crate) fn delegation_delivery_failures_left(&self) -> u64 {
        self.inner.delegation.delivery_failures.load(std::sync::atomic::Ordering::Relaxed)
    }

    // ---- delegate launch pauses (#918) ----

    /// Record a provider limit signal from any turn on `thread`: new delegate
    /// launches for the same account and model pause until the retry or
    /// reset time it names, or a short default when it names none. The
    /// reporting turn itself, and every foreground turn, keep running.
    /// Returns the reset time the signal itself named, when it named one,
    /// so the reporting thread can show the same time the launch queue
    /// waits for. A signal naming no time returns `None`: the short
    /// default pause is Koko's guess, not a provider reset to display.
    pub(super) fn note_limit_signal(
        &self,
        thread: &Thread,
        text: &str,
        problem: Option<&koko_protocol::rpc::Problem>,
    ) -> Option<DateTime<Utc>> {
        if !is_limit_signal(text, problem) {
            return None;
        }
        let now = Utc::now();
        let named = limit_retry_at(text, now).filter(|at| *at > now);
        let until = named
            .unwrap_or(now + chrono::TimeDelta::seconds(LAUNCH_PAUSE_DEFAULT_SECONDS))
            .min(now + chrono::TimeDelta::seconds(LAUNCH_PAUSE_MAX_SECONDS));
        for limit in full {
            match crate::quota_forecast::model_scope(thread.provider.kind, &limit.name) {
                Some(family) if thread.provider.kind != ProviderKind::Cursor => {
                    self.pause_delegate_launches(&thread.provider, Some(&family), until);
                }
                Some(_) => self.pause_delegate_launches(&thread.provider, thread.model.as_deref(), until),
                None => self.pause_delegate_launches(&thread.provider, Some(LAUNCH_PAUSE_ALL_MODELS), until),
            }
        }
        named
    }

    /// Record full usage windows with a known reset, from a usage update.
    /// Plan windows are account-wide unless the window names the model
    /// family it covers, so each full window pauses what it actually
    /// covers: an all-models week holds every model on the account, an
    /// `Opus this week` window holds Opus launches only, and neither is
    /// keyed on whichever model the reporting thread happened to run.
    /// Cursor's meters are billing pools, not models, so they keep pausing
    /// the reporting model as before.
    pub(super) fn note_usage_limit(&self, thread: &Thread, limits: &[UsageLimit]) {
        let now = Utc::now();
        for limit in limits.iter().filter(|limit| limit.used_percent >= 100.0) {
            let Some(until) = limit.resets_at.and_then(|reset| DateTime::from_timestamp(reset, 0)).filter(|at| *at > now) else {
                continue;
            };
            // A minute past the reset, so the provider has counted it.
            let until = (until + chrono::TimeDelta::seconds(60)).min(now + chrono::TimeDelta::seconds(LAUNCH_PAUSE_MAX_SECONDS));
            match crate::quota_forecast::model_scope(thread.provider.kind, &limit.name) {
                Some(family) if thread.provider.kind != ProviderKind::Cursor => {
                    self.pause_delegate_launches(&thread.provider, Some(&family), until);
                }
                Some(_) => self.pause_delegate_launches(&thread.provider, thread.model.as_deref(), until),
                None => self.pause_delegate_launches(&thread.provider, Some(LAUNCH_PAUSE_ALL_MODELS), until),
            }
        }
    }

    /// Record a full usage window from a usage update. A window whose reset
    /// is only named in words that do not read as a time, or not named at
    /// all, still pauses launches for the short default: a delegate launched
    /// into a full window only piles into the limit (#918). Later usage
    /// updates extend the pause while the window stays full.
    pub(super) fn note_usage_limit(&self, thread: &Thread, limits: &[UsageLimit]) {
        let now = Utc::now();
        let full: Vec<&UsageLimit> = limits.iter().filter(|limit| limit.used_percent >= 100.0).collect();
        if full.is_empty() {
            return;
        }
        let until = full
            .iter()
            .filter_map(|limit| limit.resets_at)
            .filter_map(|reset| DateTime::from_timestamp(reset, 0))
            .filter(|at| *at > now)
            .max()
            // A minute past the reset, so the provider has counted it.
            .map(|at| at + chrono::TimeDelta::seconds(60))
            .or_else(|| {
                full.iter()
                    .filter_map(|limit| limit.resets_text.as_deref())
                    .filter_map(|text| limit_retry_at(text, now))
                    .filter(|at| *at > now)
                    .max()
            })
            .unwrap_or(now + chrono::TimeDelta::seconds(LAUNCH_PAUSE_DEFAULT_SECONDS))
            .min(now + chrono::TimeDelta::seconds(LAUNCH_PAUSE_MAX_SECONDS));
        for limit in full {
            match crate::quota_forecast::model_scope(thread.provider.kind, &limit.name) {
                Some(family) if thread.provider.kind != ProviderKind::Cursor => {
                    self.pause_delegate_launches(&thread.provider, Some(&family), until);
                }
                Some(_) => self.pause_delegate_launches(&thread.provider, thread.model.as_deref(), until),
                None => self.pause_delegate_launches(&thread.provider, Some(LAUNCH_PAUSE_ALL_MODELS), until),
            }
        }
    }

    fn pause_delegate_launches(&self, provider: &ProviderInstance, model: Option<&str>, until: DateTime<Utc>) {
        let key = LaunchPauseKey::new(provider, model);
        let mut pauses = self.inner.delegation.launch_pauses.lock().unwrap_or_else(|error| error.into_inner());
        let entry = pauses.entry(key).or_insert(LaunchPause { until, next_slot: None });
        if until > entry.until {
            entry.until = until;
            entry.next_slot = None;
        }
        drop(pauses);
        self.inner.delegation.changed.notify_waiters();
    }

    /// A turn on this account and model finished cleanly after the pause
    /// lifted: launches are succeeding again, so waiting delegates stop
    /// staggering and launch now. A turn that was already running when the
    /// limit hit finishing during the pause proves nothing and clears
    /// nothing.
    pub(super) fn clear_limit_pause(&self, thread: &Thread) {
        let now = Utc::now();
        let mut pauses = self.inner.delegation.launch_pauses.lock().unwrap_or_else(|error| error.into_inner());
        let before = pauses.len();
        pauses.retain(|key, pause| !(key.matches(&thread.provider, thread.model.as_deref()) && pause.until <= now));
        let cleared = pauses.len() != before;
        drop(pauses);
        if cleared {
            self.inner.delegation.changed.notify_waiters();
        }
    }

    /// The latest time a matching pause holds launches for this account and
    /// model until, while a pause still holds. `None` once it has lifted,
    /// even if the entry stays for the stagger ramp.
    fn launch_pause_until(&self, provider: &ProviderInstance, model: Option<&str>) -> Option<DateTime<Utc>> {
        let now = Utc::now();
        self.inner
            .delegation
            .launch_pauses
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .iter()
            .filter(|(key, pause)| key.matches(provider, model) && pause.until > now)
            .map(|(_, pause)| pause.until)
            .max()
    }

    /// Whether any pause entry still matches this account and model,
    /// including one that has lifted and only staggers launches now.
    fn has_launch_pause(&self, provider: &ProviderInstance, model: Option<&str>) -> bool {
        self.inner.delegation.launch_pauses.lock().unwrap_or_else(|error| error.into_inner()).keys().any(|key| key.matches(provider, model))
    }

    /// Claim this delegate's launch time: `None` to start now, or the time
    /// to wait until. While a pause holds, each launch claims the next
    /// staggered slot after it lifts, in claim order.
    pub(super) fn claim_delegate_launch(&self, provider: &ProviderInstance, model: Option<&str>) -> Option<DateTime<Utc>> {
        let now = Utc::now();
        let mut pauses = self.inner.delegation.launch_pauses.lock().unwrap_or_else(|error| error.into_inner());
        // Every matching pause claims a slot: an account-wide window and a
        // model limit can hold the same launch, and the later slot wins.
        let mut slot: Option<DateTime<Utc>> = None;
        for (key, pause) in pauses.iter_mut() {
            if !key.matches(provider, model) {
                continue;
            }
            if pause.until <= now - chrono::TimeDelta::seconds(LAUNCH_RAMP_KEEP_SECONDS) {
                continue;
            }
            let claimed = pause.next_slot.unwrap_or(pause.until).max(pause.until).max(now);
            pause.next_slot = Some(claimed + chrono::TimeDelta::seconds(LAUNCH_RAMP_GAP_SECONDS));
            slot = Some(slot.map_or(claimed, |slot| slot.max(claimed)));
        }
        pauses.retain(|key, pause| {
            !(key.matches(provider, model) && pause.until <= now - chrono::TimeDelta::seconds(LAUNCH_RAMP_KEEP_SECONDS))
        });
        slot.filter(|slot| *slot > now)
    }

    /// The account and model a delegate will actually run on. An unpinned
    /// child follows the default or project account, which can differ from
    /// the account stored on its row (its parent's), so the launch pause
    /// keys on this, never the row alone: a limit on the account it will
    /// use holds it, and a limit on its parent's account does not. A target
    /// that cannot resolve falls back to the row.
    fn delegate_launch_target(&self, thread: &Thread) -> (ProviderInstance, Option<String>) {
        match self.thread_target(thread.id) {
            Ok(state) => (state.target.provider, state.target.model),
            Err(_) => (thread.provider.clone(), thread.model.clone()),
        }
    }

    /// Pause delegate launches for a key until `until` (tests only).
    #[cfg(test)]
    pub(crate) fn pause_delegate_launches_for_test(&self, provider: &ProviderInstance, model: Option<&str>, until: DateTime<Utc>) {
        self.pause_delegate_launches(provider, model, until);
    }

    /// Start a created delegate once its launch pause lifts. The child keeps
    /// its identity while it waits, so cancelling it (or stopping a thread
    /// above it) settles it as cancelled and this task never sends the
    /// brief. A pause extended by a newer signal pushes the start out.
    fn spawn_delayed_delegate_launch(&self, child_id: ThreadId, message_id: MessageId, message: UserMessage, launch_at: DateTime<Utc>) {
        let this = self.clone();
        tokio::spawn(async move {
            let mut launch_at = launch_at;
            loop {
                let Some(child) = this.inner.store.thread_get(child_id).ok().flatten() else { return };
                if child.delegation.as_ref().is_none_or(|info| info.status != DelegationStatus::Running)
                    || this.delegation_is_stopping(child_id)
                {
                    return;
                }
                let now = Utc::now();
                if launch_at <= now {
                    // A newer signal may have pushed the pause itself out
                    // while this delegate waited; claim a fresh slot then.
                    // The ramp slots of other delegates do not move this one:
                    // it already claimed its place in line.
                    let (provider, model) = this.delegate_launch_target(&child);
                    let pushed = this.launch_pause_until(&provider, model.as_deref());
                    match pushed {
                        Some(until) => {
                            launch_at = this.claim_delegate_launch(&provider, model.as_deref()).unwrap_or(until);
                            continue;
                        }
                        None => break,
                    }
                }
                let wait = (launch_at - now).to_std().unwrap_or_default().min(Duration::from_secs(30));
                // Wake early on a cancel or a cleared pause, not only on time.
                let changed = this.inner.delegation.changed.notified();
                tokio::pin!(changed);
                let _ = tokio::time::timeout(wait, &mut changed).await;
                if this.inner.store.thread_get(child_id).ok().flatten().is_some_and(|child| {
                    let (provider, model) = this.delegate_launch_target(&child);
                    !this.has_launch_pause(&provider, model.as_deref())
                }) {
                    launch_at = Utc::now();
                }
            }
            if let Err(error) = this.send_with_id(child_id, message_id, message, false, false, None).await {
                let reason = cap_error(format!("The agent could not start: {error}"));
                let kind = this.inner.store.thread_get(child_id).ok().flatten().map(|child| child.provider.kind);
                let _ = this.delegation_update(child_id, |info| {
                    if info.status != DelegationStatus::Running {
                        return false;
                    }
                    info.status = DelegationStatus::Failed;
                    info.error = Some(reason.clone());
                    info.terminal_reason = kind.and_then(|kind| koko_drivers::failure::terminal_reason(kind, &reason));
                    info.completed_at = Some(Utc::now());
                    true
                });
            }
        });
    }

    // ---- stopping and per-parent creation ----

    /// Flag `thread_id` as stopping: from now on it cannot delegate. The flag
    /// lifts when the guard drops.
    pub(super) fn delegation_flag_stopping(&self, thread_id: ThreadId) -> StopFlag {
        *self.inner.delegation.stopping.lock().unwrap_or_else(|error| error.into_inner()).entry(thread_id).or_insert(0) += 1;
        StopFlag { orchestrator: self.clone(), thread_id }
    }

    pub(super) fn delegation_is_stopping(&self, thread_id: ThreadId) -> bool {
        self.inner.delegation.stopping.lock().unwrap_or_else(|error| error.into_inner()).contains_key(&thread_id)
    }

    /// The lock that serializes `parent`'s limit check with its inserts.
    pub(super) fn delegation_create_lock(&self, parent: ThreadId) -> std::sync::Arc<tokio::sync::Mutex<()>> {
        let mut locks = self.inner.delegation.create.lock().unwrap_or_else(|error| error.into_inner());
        if locks.len() > 64 {
            locks.retain(|_, lock| std::sync::Arc::strong_count(lock) > 1);
        }
        locks.entry(parent).or_default().clone()
    }

    // ---- tool dispatch ----

    pub(super) async fn execute_agent_tool(
        &self,
        thread: &Thread,
        turn_id: TurnId,
        live: &Arc<LiveSession>,
        name: &str,
        arguments: Value,
    ) -> Result<Value> {
        match name {
            "koko_agent_capabilities" => {
                let _: EmptyArgs = crate::app_tools::parse(arguments)?;
                self.agent_capabilities(thread).await
            }
            "koko_agent_delegate" => self.agent_delegate(thread, turn_id, live, crate::app_tools::parse(arguments)?).await,
            "koko_agent_status" => self.agent_status(thread, crate::app_tools::parse(arguments)?),
            "koko_agent_wait" => self.agent_wait(thread, crate::app_tools::parse(arguments)?).await,
            "koko_agent_cancel" => {
                let args: CancelArgs = crate::app_tools::parse(arguments)?;
                if let Some(remote) = self.inner.store.remote_child_get(args.task_id)? {
                    return self.remote_cancel(thread, turn_id, live, remote).await;
                }
                let child = self
                    .inner
                    .store
                    .delegation_find_by_task(args.task_id)?
                    .ok_or_else(|| anyhow!("unknown task_id. Call koko_agent_status to list your agents."))?;
                self.agent_cancel_child(thread, turn_id, live, child).await
            }
            "koko_thread_interrupt" => {
                let args: InterruptArgs = crate::app_tools::parse(arguments)?;
                let child = self
                    .inner
                    .store
                    .thread_get(args.thread_id)?
                    .filter(|child| child.delegation.is_some())
                    .ok_or_else(|| anyhow!("koko_thread_interrupt only works on threads you delegated work to"))?;
                self.agent_cancel_child(thread, turn_id, live, child).await
            }
            _ => bail!("unknown Koko agent tool: {name}"),
        }
    }

    pub(super) async fn ensure_turn_active(live: &LiveSession, turn_id: TurnId) -> Result<()> {
        let guard = live.turn.lock().await;
        if guard.as_ref().is_none_or(|turn| turn.id != turn_id || turn.completed) {
            bail!("native tool caller turn ended before mutation reservation");
        }
        Ok(())
    }

    /// Active children one thread may have, and how deep delegation may go. A
    /// project's Coordinator has its own child limit.
    pub(super) fn orchestration_limits(&self, delegating: &Thread) -> (u32, u32) {
        let settings = self.inner.settings.get().orchestration;
        let children = if delegating.coordinator_project_id.is_some() {
            let project = self.inner.store.project_get(delegating.project_id).ok().flatten();
            settings.effective_for(project.as_ref().and_then(|project| project.coordinator.as_ref())).lead_max_children
        } else {
            settings.max_active_children
        };
        (children.clamp(1, 16), settings.max_depth.clamp(1, 4))
    }

    /// Whether `ancestor` sits above `child` in the parent chain.
    pub(super) fn is_descendant_of(&self, ancestor: ThreadId, child: &Thread) -> Result<bool> {
        let mut cursor = child.parent_thread_id;
        for _ in 0..16 {
            match cursor {
                Some(id) if id == ancestor => return Ok(true),
                Some(id) => cursor = self.inner.store.thread_get(id)?.and_then(|thread| thread.parent_thread_id),
                None => return Ok(false),
            }
        }
        Ok(false)
    }

    // ---- koko_agent_capabilities ----

    async fn agent_capabilities(&self, caller: &Thread) -> Result<Value> {
        let mut catalog_note: Option<String> = None;
        let cached = self.cached_provider_statuses(caller.project_id).await?;
        let (statuses, catalog_state) = match cached {
            Some(statuses) => (statuses, "cached"),
            None => {
                // The refresh keeps running in the background if it outlasts the
                // budget, so the next call finds it done.
                let this = self.clone();
                let project_id = caller.project_id;
                let refresh = tokio::spawn(async move { this.refresh_provider_statuses(project_id).await });
                let budget = Duration::from_millis(self.inner.delegation.catalog_budget_ms.load(std::sync::atomic::Ordering::Relaxed));
                match tokio::time::timeout(budget, refresh).await {
                    Ok(Ok(Ok(statuses))) => (statuses, "fresh"),
                    _ => match self.inner.provider_catalogs.last_known(&caller.project_id.to_string()) {
                        Some((statuses, saved_at)) => {
                            catalog_note = Some(format!(
                                "The fresh catalog is still loading, so this is the last one Koko saved ({}). Models may have changed; call koko_agent_capabilities again in a minute for the current list.",
                                saved_at.format("%Y-%m-%d %H:%M UTC")
                            ));
                            (statuses, "cached")
                        }
                        None => {
                            catalog_note = Some(
                                "No harness catalog has been loaded yet and the first one is still loading. Call koko_agent_capabilities again in a minute to see the models; until then delegate with the harness defaults.".into(),
                            );
                            (Vec::new(), "loading")
                        }
                    },
                }
            }
        };
        let settings = self.inner.settings.get();
        // Cursor is Grok Build now: one harness, listed once.
        let unified = statuses.iter().any(|status| status.kind == ProviderKind::GrokBuild && status.available);
        let mut harnesses: Vec<Value> = statuses
            .into_iter()
            .filter(|status| status.kind != ProviderKind::Cursor || !unified)
            .map(|status| {
                let configured = settings.providers.get(&status.kind).and_then(|provider| provider.model.clone());
                let default_model = status.models.iter().find(|model| model.is_default).map(|model| model.id.clone()).or(configured);
                let model_count = status.models.len();
                let models: Vec<Value> = status
                    .models
                    .into_iter()
                    .take(32)
                    .map(|model| {
                        json!({
                            "id": model.id,
                            "display_name": model.display_name,
                            "efforts": model.efforts.into_iter().take(20).collect::<Vec<_>>(),
                            "default_effort": model.default_effort,
                            "is_default": model.is_default,
                        })
                    })
                    .collect();
                json!({
                    "provider": status.kind,
                    "display_name": status.display_name,
                    "available": status.available,
                    "unavailable_reason": status.unavailable_reason,
                    "supports_steer": harness_supports_steer(status.kind),
                    "supported_permission_modes": status.supported_permission_modes,
                    "supported_efforts": status.supported_efforts,
                    "default_model": default_model,
                    "models": models,
                    "models_truncated": model_count.saturating_sub(32),
                })
            })
            .collect();
        if harnesses.is_empty() {
            harnesses = ProviderKind::ALL
                .into_iter()
                .filter(|kind| self.inner.drivers.get(*kind).is_some())
                .map(|kind| {
                    json!({
                        "provider": kind,
                        "available": null,
                        "unavailable_reason": "the harness catalog has not loaded yet",
                        "supports_steer": harness_supports_steer(kind),
                        "models": [],
                    })
                })
                .collect();
        }
        let (max_children, max_depth) = self.orchestration_limits(caller);
        let depth = caller.delegation.as_ref().map_or(0, |info| u32::from(info.depth));
        let active = self.inner.store.delegation_active_count(caller.id)? + self.inner.store.remote_children_active_count(caller.id)?;
        let coordinator_defaults = if caller.coordinator_project_id.is_some() {
            let project = self.inner.store.project_get(caller.project_id)?;
            let effective = settings.orchestration.effective_for(project.as_ref().and_then(|project| project.coordinator.as_ref()));
            Some(json!({
                "note": "Omit provider and model to use the default for the child's role. Pass another harness or model only with override_reason.",
                "role_defaults": effective.role_defaults,
                "workspace": effective.lead_workspace,
                "autonomy": effective.lead_autonomy,
                "push_without_asking": effective.lead_push_without_asking,
            }))
        } else {
            None
        };
        let mut capabilities = json!({
            "harnesses": harnesses,
            "catalog_state": catalog_state,
            "catalog_note": catalog_note,
            "you": {
                "provider": caller.provider.kind,
                "model": caller.model,
                "effort": caller.effort,
                "permission_mode": caller.permission_mode,
            },
            "limits": {
                "max_active_children": max_children,
                "max_depth": max_depth,
                "caller_depth": depth,
                "active_children": active,
                "can_delegate": depth < max_depth && active < max_children,
            },
        });
        if let Some(defaults) = coordinator_defaults {
            capabilities["coordinator"] = defaults;
        }
        // Signed-in accounts per harness here (`account` on koko_agent_delegate). No limits: the
        // parent picks only the account the user named, or the default.
        capabilities["accounts"] = json!(self.delegation_accounts().await);
        capabilities["accounts_note"] = json!(
            "Pass account only when the user named one; otherwise omit it for the default. Never rotate children across accounts to stretch usage limits."
        );
        // Other machines of the network that can run delegated agents (`machine` on koko_agent_delegate).
        if let Some(hub) = self.remote_hub().cloned() {
            let targets = hub.targets();
            let accounts = futures::future::join_all(targets.iter().map(|target| {
                let hub = hub.clone();
                async move {
                    if !target.online {
                        return None;
                    }
                    let answer = tokio::time::timeout(
                        Duration::from_secs(5),
                        hub.call(&target.id, <methods::PeerAccountsList as methods::Method>::NAME, json!({})),
                    )
                    .await;
                    answer
                        .ok()?
                        .ok()
                        .and_then(|value| serde_json::from_value::<methods::PeerAccountsListResult>(value).ok())
                        .map(|list| list.accounts)
                }
            }))
            .await;
            let machines: Vec<Value> = targets
                .into_iter()
                .zip(accounts)
                .map(|(target, accounts)| {
                    let supports =
                        target.features.as_ref().is_none_or(|features| features.iter().any(|f| f == features::DELEGATE_REMOTE_V1));
                    json!({
                        "id": target.id,
                        "name": target.name,
                        "status": if target.paused { "paused" } else if target.online { "online" } else { "offline" },
                        "can_delegate": supports,
                        "accounts": accounts,
                        "note": if target.online { None } else { Some("Offline: a task queues and starts when the machine returns.") },
                    })
                })
                .collect();
            if !machines.is_empty() {
                capabilities["machines"] = json!(machines);
            }
        }
        Ok(capabilities)
    }

    // ---- koko_agent_delegate ----

    async fn agent_delegate(&self, parent: &Thread, turn_id: TurnId, live: &Arc<LiveSession>, args: DelegateArgs) -> Result<Value> {
        let operation_id = args.operation_id.unwrap_or_else(Uuid::now_v7);
        let mode = args.mode.unwrap_or_default();
        let timeout = Duration::from_millis(args.timeout_ms.unwrap_or(DELEGATE_WAIT_DEFAULT_MS).clamp(1, DELEGATE_WAIT_MAX_MS));

        if let Some(existing) = self.inner.store.delegation_find_by_operation(operation_id)? {
            return self.delegate_response(existing, parent.id, mode, timeout).await;
        }
        if let Some(machine) = args.machine.as_deref().map(str::trim).filter(|machine| !machine.is_empty()) {
            let request = super::remote_delegation::RemoteRequest {
                operation_id,
                machine: machine.to_owned(),
                project: args.project.clone(),
                task: args.task.clone(),
                title: args.title.clone(),
                role: args.role.unwrap_or_default(),
                provider: args.provider,
                model: args.model.clone(),
                effort: args.effort.clone(),
                account: args.account.clone().filter(|account| !account.trim().is_empty()),
                permission_mode: args.permission_mode,
                workspace: args.workspace.unwrap_or_default(),
                owns: args.owns.clone().unwrap_or_default(),
                wait: mode == DelegateMode::Wait,
                timeout,
            };
            return self.remote_delegate(parent, turn_id, live, request).await;
        }
        ensure!(args.project.is_none(), "project only applies with machine.");
        let task = args.task.trim().to_owned();
        ensure!(!task.is_empty(), "task is required: write the full brief for the agent");
        let project = self.inner.store.project_get(parent.project_id)?.ok_or_else(|| anyhow!("project not found"))?;
        // A Coordinator's children follow its settings: workspace and models per role.
        let lead = parent
            .coordinator_project_id
            .is_some()
            .then(|| self.inner.settings.get().orchestration.effective_for(project.coordinator.as_ref()));
        let workspace = match (args.workspace, &lead) {
            (Some(workspace), _) => workspace,
            // The default worktree only applies where there is a repository to branch from.
            (None, Some(lead))
                if lead.lead_workspace == DelegationWorkspace::Worktree
                    && (super::group_git::is_group(parent) || Repo::is_repo(Path::new(&parent.cwd)).await) =>
            {
                DelegationWorkspace::Worktree
            }
            (None, _) => DelegationWorkspace::Shared,
        };
        let owns = args.owns.unwrap_or_default();
        ensure!(
            workspace == DelegationWorkspace::Shared || owns.is_empty(),
            "owns only applies to a shared workspace. A worktree agent has its own copy of the files."
        );
        validate_owns(&owns)?;
        Self::ensure_turn_active(live, turn_id).await?;

        // One delegation at a time per parent: the limit check, the worktree
        // snapshot and the insert are a single step. Other parents are unaffected.
        let create_lock = self.delegation_create_lock(parent.id);
        let _creating = create_lock.lock().await;
        // A retry that raced the first call finds the child created under the lock.
        if let Some(existing) = self.inner.store.delegation_find_by_operation(operation_id)? {
            drop(_creating);
            return self.delegate_response(existing, parent.id, mode, timeout).await;
        }
        ensure!(!self.delegation_is_stopping(parent.id), "This thread is being stopped, so it cannot delegate more work. End your turn.");

        // Limits.
        let (max_children, max_depth) = self.orchestration_limits(parent);
        let depth = parent.delegation.as_ref().map_or(0, |info| u32::from(info.depth)) + 1;
        ensure!(
            depth <= max_depth,
            "Delegation depth limit reached (max {max_depth}). Do this work yourself, or ask the user to raise \"Delegation depth\" in Settings."
        );
        let active = self.inner.store.delegation_active_count(parent.id)?;
        ensure!(
            active < max_children,
            "You already have {active} delegated agents running (max {max_children}). End your turn to be woken with their results, or cancel one with koko_agent_cancel."
        );

        // Harness, model, effort and permissions (all default to the parent's, or for a
        // Coordinator to the default set for the child's role).
        let role = args.role.unwrap_or_default();
        let role_default = lead
            .as_ref()
            .and_then(|lead| lead.role_defaults.get(&role))
            .filter(|default| default.provider.is_some() || default.model.is_some() || default.effort.is_some());
        let kind = args
            .provider
            .or_else(|| role_default.and_then(|default| default.provider.as_ref()).map(|provider| provider.kind))
            .unwrap_or(parent.provider.kind);
        ensure!(
            self.inner.drivers.get(kind).is_some(),
            "{kind} is not available in this build. Call koko_agent_capabilities to see the installed harnesses."
        );
        if let Some(statuses) = self.cached_provider_statuses(parent.project_id).await?
            && let Some(status) = statuses.iter().find(|status| status.kind == kind)
            && !status.available
        {
            bail!(
                "{kind} is not installed or usable: {}. Call koko_agent_capabilities to pick another harness.",
                status.unavailable_reason.as_deref().unwrap_or("it was not found")
            );
        }
        let same_kind = kind == parent.provider.kind;
        // The role default applies on its own harness only: a model id means nothing elsewhere.
        let default_here = role_default.filter(|default| default.provider.as_ref().is_none_or(|provider| provider.kind == kind));
        let provider = match default_here.and_then(|default| default.provider.clone()) {
            Some(provider) => provider,
            None if same_kind => parent.provider.clone(),
            None => ProviderInstance::default_for(kind),
        };
        // An account the parent names is pinned; without one the child follows the default account.
        let pinned = match args.account.as_deref().map(str::trim).filter(|account| !account.is_empty()) {
            Some(query) => match self.resolve_delegation_account(kind, query).await {
                Ok(account) => Some(account),
                Err(reason) => return Err(self.delegation_account_error(kind, query, reason).await),
            },
            None => None,
        };
        let provider = pinned.clone().unwrap_or(provider);
        let configured_model = self.inner.settings.get().providers.get(&kind).and_then(|provider| provider.model.clone());
        let asked_model = args.model.clone().filter(|model| !model.trim().is_empty());
        let default_model = default_here.and_then(|default| default.model.clone());
        let model_from_parent = asked_model.is_none() && default_model.is_none() && same_kind;
        let model = asked_model
            .clone()
            .or_else(|| default_model.clone())
            .or_else(|| same_kind.then(|| parent.model.clone()).flatten())
            .or(configured_model);
        if model.is_none() && self.pal_target(parent.id).is_some() {
            return Err(anyhow!("A Pal does not start work on a default model. Name a model, or omit provider to use your own."));
        }
        // A default effort goes with its model; the parent's goes with the parent's.
        let default_effort =
            default_here.and_then(|default| default.effort.clone()).filter(|_| asked_model.is_none() || asked_model == default_model);
        let effort = args
            .effort
            .clone()
            .filter(|effort| !effort.trim().is_empty())
            .or(default_effort)
            .or_else(|| (model_from_parent && args.model.is_none()).then(|| parent.effort.clone()).flatten());
        // Another harness or model than the role's default needs a reason the user can read.
        let default_override = match role_default {
            Some(default) => {
                let other_harness = default.provider.as_ref().is_some_and(|provider| provider.kind != kind);
                let other_model = default_here.is_some()
                    && default_model.is_some()
                    && asked_model.as_ref().is_some_and(|asked| Some(asked) != default_model.as_ref());
                if other_harness || other_model {
                    let reason = args.override_reason.as_deref().map(str::trim).filter(|reason| !reason.is_empty()).ok_or_else(|| {
                        anyhow!(
                            "The default for {role} children is {}. Pass override_reason to explain why you need {} instead, or omit provider and model to use the default.",
                            describe_choice(default.provider.as_ref().map(|provider| provider.kind), default.model.as_deref()),
                            describe_choice(Some(kind), model.as_deref()),
                        )
                    })?;
                    let mut reason = reason.to_owned();
                    truncate_utf8(&mut reason, OVERRIDE_REASON_CAP);
                    Some(DefaultOverride {
                        provider: default.provider.clone().unwrap_or_else(|| parent.provider.clone()),
                        model: default.model.clone(),
                        reason,
                    })
                } else {
                    None
                }
            }
            None => None,
        };
        self.validate_provider_selection(parent.project_id, &provider, model.as_deref(), effort.as_deref()).await?;
        let permission_mode = resolve_child_permission(parent.permission_mode, parent.provider.kind, kind, args.permission_mode)?;
        // Reject unsupported child harness modes before creating a child thread; never silently widen.
        self.validate_mode(&provider, None, permission_mode)?;

        // Workspace. The child and task ids derive from the operation, so a
        // retry after a cancellation mid-creation reuses the same identity
        // (and reclaims the same worktree) instead of starting a second
        // agent beside an orphan (#597).
        let child_id = derived_operation_id(operation_id, 0x7b);
        let task_id = derived_operation_id(operation_id, 0x7c);
        let (cwd, worktree, base_commit, branch, members, mut worktree_guard) = match workspace {
            // A shared child works in the parent's folder, with the parent's repositories.
            DelegationWorkspace::Shared => (parent.cwd.clone(), parent.worktree.clone(), None, None, parent.members.clone(), None),
            DelegationWorkspace::Worktree if super::group_git::is_group(parent) => {
                let template = super::group_git::child_members(parent);
                // Per member, as for one repository: a clean checkout branches from HEAD,
                // a dirty one from a snapshot of the parent's current changes.
                let mut starts = std::collections::BTreeMap::new();
                for target in super::group_git::targets(parent) {
                    if !template.iter().any(|m| m.included && m.path == target.repo_path()) {
                        continue;
                    }
                    let repo = target.git();
                    let clean = repo.status_porcelain(&target.exclude).await.is_ok_and(|lines| lines.is_empty());
                    let base = match repo.head().await {
                        Some(head) if clean => head,
                        _ => repo.snapshot_excluding("koko delegation base", &target.exclude).await?,
                    };
                    starts.insert(target.repo_path().to_string(), base);
                }
                let (worktree, members) = self.create_group_workspace(&project, child_id, template, &starts, None, None).await?;
                let base = members.iter().filter(|m| m.included).find_map(|m| m.base_commit.clone());
                let guard = self.guard_created_worktree(child_id, Path::new(&project.path), &worktree, &members).await;
                (worktree.path.clone(), Some(worktree.clone()), base, Some(worktree.branch), members, Some(guard))
            }
            DelegationWorkspace::Worktree => {
                ensure!(
                    Repo::is_repo(Path::new(&parent.cwd)).await,
                    "A worktree needs a git repository, and this project is not one. Use workspace \"shared\"."
                );
                let repo = Repo::new(&parent.cwd);
                // A clean checkout needs no snapshot: branch straight from HEAD, so
                // nothing synthetic ever reaches the user's history. A dirty one is
                // snapshotted so the child starts from the parent's current changes.
                let clean_head = match repo.head().await {
                    Some(head) if repo.is_clean().await.unwrap_or(false) => Some(head),
                    _ => None,
                };
                let base = match clean_head {
                    Some(head) => head,
                    None => repo.snapshot("koko delegation base").await?,
                };
                let branch = format!("koko/{child_id}");
                let dir = self.worktree_dir(&project, &child_id.to_string());
                if let Some(parent_dir) = dir.parent() {
                    std::fs::create_dir_all(parent_dir)?;
                }
                self.reclaim_unreferenced_worktree(child_id, Path::new(&parent.cwd), &dir, &branch).await;
                let guard = super::worktree_create::WorktreeCreateGuard::arm(
                    self,
                    child_id,
                    vec![(std::path::PathBuf::from(&parent.cwd), Some(dir.clone()), Some(branch.clone()), Some(base.clone()))],
                    None,
                );
                let progress = self.workspace_progress(child_id, 1);
                progress.announce(0, None, Some(project.name.clone()), "preparing");
                self.worktree_add_reported(&progress, &repo, &dir, &branch, Some(&base)).await?;
                progress.finish(1);
                let path = dir.to_string_lossy().into_owned();
                (path.clone(), Some(WorktreeInfo { path, branch: branch.clone() }), Some(base), Some(branch), Vec::new(), Some(guard))
            }
        };

        let now = Utc::now();
        let info = DelegationInfo {
            task_id,
            operation_id,
            parent_thread_id: parent.id,
            depth: depth as u8,
            role,
            workspace,
            default_override,
            owns: owns.clone(),
            status: DelegationStatus::Running,
            result: None,
            error: None,
            terminal_reason: None,
            files_touched: Vec::new(),
            conflicts: Vec::new(),
            base_commit,
            branch: branch.clone(),
            head_commit: None,
            diffstat: None,
            worktree_state: (workspace == DelegationWorkspace::Worktree).then_some(WorktreeState::Active),
            started_at: now,
            completed_at: None,
            parent_notified: true,
        };
        // A child never gets a folder, or access to one, that its parent lacks (#997).
        let parent_roots = super::thread_roots::effective(parent, &project);
        let mut roots = super::thread_roots::inherit(
            &parent_roots,
            super::thread_roots::snapshot(
                &project,
                None,
                if workspace == DelegationWorkspace::Worktree {
                    super::thread_roots::Isolation::ReadOnly
                } else {
                    super::thread_roots::Isolation::Shared
                },
                kind,
                permission_mode,
            )?,
            kind,
            permission_mode,
        );
        if workspace == DelegationWorkspace::Shared {
            // A child in its parent's checkout also works in its parent's worktrees of the folders.
            // It never owns them: their removal stays with the parent.
            for root in &mut roots {
                if let Some(from) = parent_roots.iter().find(|from| from.root_id == root.root_id) {
                    root.effective_path = from.effective_path.clone();
                }
            }
        }
        let thread = Thread {
            roots,
            id: child_id,
            project_id: parent.project_id,
            title: child_title(args.title.as_deref(), &task),
            provider,
            model,
            effort,
            permission_mode,
            status: ThreadStatus::Idle,
            worktree,
            cwd,
            provider_session_id: None,
            pinned: false,
            created_at: now,
            updated_at: now,
            last_seq: 0,
            parent_thread_id: Some(parent.id),
            coordinator_project_id: None,
            // Work another machine started stays that machine's, however deep it delegates here.
            origin: parent.origin.clone().filter(|origin| !matches!(origin.kind, OriginKind::Fork)),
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
            delegation: Some(info),
            members,
            forked_from: None,
        };
        let created = {
            let guard = live.turn.lock().await;
            if guard.as_ref().is_none_or(|turn| turn.id != turn_id || turn.completed) || self.delegation_is_stopping(parent.id) {
                None
            } else {
                self.inner.store.thread_upsert(&thread)?;
                let event = self.emit(thread.id, None, EventPayload::ThreadCreated { thread: thread.clone() })?;
                let thread = Thread { last_seq: event.seq, ..thread.clone() };
                self.inner.store.thread_upsert(&thread)?;
                Some(thread)
            }
        };
        let Some(thread) = created else {
            self.discard_unstarted_worktree(&parent.cwd, &thread).await;
            if let Some(guard) = &mut worktree_guard {
                guard.disarm();
            }
            bail!("native tool caller turn ended before the agent was created");
        };
        if let Some(guard) = &mut worktree_guard {
            guard.disarm();
        }
        if let Some(account) = &pinned {
            self.pin_account(thread.id, account)?;
        }

        // First turn: the brief, recorded as a delivered task message from the parent.
        let brief = delegation_brief(role, &parent.title, workspace, &owns, branch.as_deref(), &task);
        let message_id = derived_operation_id(operation_id, 0x7d);
        let record = ThreadMessageRecord {
            id: message_id,
            operation_id: derived_operation_id(operation_id, 0x7a),
            from_thread_id: Some(parent.id),
            to_thread_id: child_id,
            purpose: ThreadMessagePurpose::Task,
            reply_to: None,
            body: brief.clone(),
            delivery: ThreadMessageDelivery::Queue,
            state: ThreadMessageState::Delivered,
            held_reason: None,
            created_at: now,
            updated_at: now,
        };
        self.inner.store.thread_message_insert(&record)?;
        let message = UserMessage {
            parts: vec![ContentPart::ThreadMessage {
                message_id,
                from_thread_id: Some(parent.id),
                from_title: parent.title.clone(),
                purpose: ThreadMessagePurpose::Task,
                reply_to: None,
                body: brief,
            }],
        };
        // A provider limit pause holds this launch, not its identity: the
        // child exists, says why it waits in its own thread, and stays
        // cancellable until the pause lifts (#918).
        let (launch_provider, launch_model) = self.delegate_launch_target(&thread);
        if let Some(launch_at) = self.claim_delegate_launch(&launch_provider, launch_model.as_deref()) {
            let model = launch_model.as_deref().map(|model| format!(" on {model}")).unwrap_or_default();
            let _ = self.emit(
                child_id,
                None,
                EventPayload::ProviderNotice {
                    level: NoticeLevel::Warning,
                    text: format!(
                        "Waiting to start: {} reported a rate or usage limit{model}. This agent starts at {} UTC. Cancel it to stop waiting.",
                        launch_provider.kind,
                        launch_at.format("%Y-%m-%d %H:%M")
                    ),
                    data: None,
                    problem: None,
                },
            );
            self.spawn_delayed_delegate_launch(child_id, message_id, message, launch_at);
            let created = self.inner.store.thread_get(child_id)?.unwrap_or(thread);
            drop(_creating);
            return self.delegate_response(created, parent.id, mode, timeout).await;
        }
        if let Err(error) = self.send_with_id(child_id, message_id, message, false, false, None).await {
            let reason = cap_error(format!("The agent could not start: {error}"));
            let terminal_reason = koko_drivers::failure::terminal_reason(thread.provider.kind, &reason);
            let _ = self.delegation_update(child_id, |info| {
                info.status = DelegationStatus::Failed;
                info.error = Some(reason.clone());
                info.terminal_reason = terminal_reason;
                info.completed_at = Some(Utc::now());
                true
            });
            return Err(anyhow!("{reason}"));
        }
        let created = self.inner.store.thread_get(child_id)?.unwrap_or(thread);
        drop(_creating);
        self.delegate_response(created, parent.id, mode, timeout).await
    }

    /// Remove a worktree made for a delegation that never got a thread.
    async fn discard_unstarted_worktree(&self, source_cwd: &str, thread: &Thread) {
        let Some(info) = thread.worktree.as_ref() else { return };
        let repo = Repo::new(source_cwd);
        let _ = repo.worktree_remove(Path::new(&info.path), true).await;
        let _ = std::fs::remove_dir_all(&info.path);
        let _ = repo.worktree_forget_missing(Path::new(&info.path)).await;
        if let Some(base) = thread.delegation.as_ref().and_then(|delegation| delegation.base_commit.as_deref()) {
            repo.delete_created_branch(&info.branch, base, Some(Path::new(&info.path))).await;
        }
    }

    async fn delegate_response(&self, child: Thread, caller: ThreadId, mode: DelegateMode, timeout: Duration) -> Result<Value> {
        ensure!(
            child.parent_thread_id == Some(caller),
            "operation_id already belongs to another thread's delegation. Use a fresh request_key."
        );
        let mut thread = child;
        let mut timed_out = false;
        let mut questions = Vec::new();
        if mode == DelegateMode::Wait && thread.delegation.as_ref().is_some_and(|info| info.status == DelegationStatus::Running) {
            let task_id = thread.delegation.as_ref().map(|info| info.task_id).expect("checked above");
            let (mut threads, _, waited_out, asked) = self.wait_for_delegations(&[task_id], timeout).await?;
            timed_out = waited_out;
            questions = asked;
            if let Some(updated) = threads.pop() {
                thread = updated;
            }
            self.mark_inline_delivered(&[&thread]);
        }
        let info = thread.delegation.as_ref().ok_or_else(|| anyhow!("thread is not a delegation"))?;
        let mut response = json!({
            "task_id": info.task_id,
            "thread_id": thread.id,
            "title": thread.title,
            "provider": thread.provider.kind,
            "model": thread.model,
            "workspace": info.workspace,
            "status": info.status,
        });
        let object = response.as_object_mut().expect("response is an object");
        if let Some(branch) = &info.branch {
            object.insert("branch".into(), json!(branch));
        }
        if let Some(result) = &info.result {
            object.insert("result".into(), json!(truncate_with_marker(result, RESULT_CAP)));
        }
        if let Some(error) = &info.error {
            object.insert("error".into(), json!(error));
        }
        if let Some(reason) = info.terminal_reason {
            object.insert("terminal_reason".into(), json!(reason));
        }
        if !questions.is_empty() {
            object.insert("has_pending_question".into(), json!(true));
            object.insert("pending_questions".into(), json!(questions));
            object.insert("note".into(), json!(QUESTION_NOTE));
        } else if timed_out {
            object.insert("wait_timed_out".into(), json!(true));
            object.insert(
                "note".into(),
                json!("The agent is still running. End your turn: Koko wakes you with its result when it finishes."),
            );
        } else if info.status == DelegationStatus::Running {
            // A delegate held by a limit pause has not started yet; say so
            // instead of claiming it is working (#918).
            let waiting_until = (thread.status == ThreadStatus::Idle)
                .then(|| {
                    let (provider, model) = self.delegate_launch_target(&thread);
                    self.launch_pause_until(&provider, model.as_deref())
                })
                .flatten();
            if let Some(until) = waiting_until {
                object.insert("waiting_until".into(), json!(until.to_rfc3339()));
                object.insert(
                    "note".into(),
                    json!(
                        "The agent is waiting to start: its provider reported a rate or usage limit. It starts when the limit lifts and can be cancelled while it waits. End your turn instead of polling."
                    ),
                );
            } else {
                object.insert(
                    "note".into(),
                    json!("The agent is working. End your turn instead of polling; Koko wakes you with its result when it finishes."),
                );
            }
        }
        Ok(response)
    }

    // ---- koko_agent_status / koko_agent_wait ----

    /// When a delegate that has not started yet may launch, if a limit
    /// pause still holds it (#918). A delegate with a bound session has
    /// started, so a pause on its account is not its launch wait: a quota
    /// recovery wait or a question must not read as waiting to start. The
    /// pause keys on the account and model the delegate will run on, the
    /// same target its first send resolves; a target that cannot resolve
    /// falls back to the row.
    fn delegate_waiting_until(&self, thread: &Thread) -> Option<DateTime<Utc>> {
        let waiting = thread.status == ThreadStatus::Idle
            && thread.provider_session_id.is_none()
            && thread.delegation.as_ref().is_some_and(|info| info.status == DelegationStatus::Running);
        if !waiting {
            return None;
        }
        let (provider, model) = match self.thread_target(thread.id) {
            Ok(state) => (state.target.provider, state.target.model),
            Err(_) => (thread.provider.clone(), thread.model.clone()),
        };
        self.inner
            .delegation
            .launch_pauses
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .get(&LaunchPauseKey::new(&provider, model.as_deref()))
            .map(|pause| pause.until)
            .filter(|until| *until > Utc::now())
    }

    fn agent_status(&self, caller: &Thread, args: StatusArgs) -> Result<Value> {
        let (remote, local) = match &args.task_ids {
            Some(ids) => {
                let (remote, local) = self.remote_partition(ids)?;
                let remote = remote.into_iter().map(|child| self.remote_owned_by(caller, child)).collect::<Result<Vec<_>>>()?;
                (remote, Some(local))
            }
            None => (self.remote_children_of_caller(caller)?, None),
        };
        let threads = match &local {
            Some(ids) if ids.is_empty() => Vec::new(),
            Some(ids) => self.agent_threads(caller, Some(ids))?,
            None => self.agent_threads(caller, None)?,
        };
        let mut agents: Vec<Value> =
            threads.iter().map(|thread| delegation_view(thread, STATUS_RESULT_CAP, self.delegate_waiting_until(thread))).collect();
        agents.extend(remote.iter().take(STATUS_LIMIT).map(|child| self.remote_view(child, STATUS_RESULT_CAP)));
        Ok(json!({ "agents": agents }))
    }

    /// The caller's delegations: the listed ones, else its direct children newest first.
    fn agent_threads(&self, caller: &Thread, task_ids: Option<&[Uuid]>) -> Result<Vec<Thread>> {
        match task_ids {
            Some(ids) => ids
                .iter()
                .map(|task_id| {
                    let child = self
                        .inner
                        .store
                        .delegation_find_by_task(*task_id)?
                        .filter(|child| self.is_descendant_of(caller.id, child).unwrap_or(false))
                        .ok_or_else(|| {
                            anyhow!("unknown task_id {task_id}. Call koko_agent_status without task_ids to list your agents.")
                        })?;
                    Ok(child)
                })
                .collect(),
            None => {
                let mut children = self.inner.store.delegation_children(caller.id)?;
                children.reverse();
                children.truncate(STATUS_LIMIT);
                Ok(children)
            }
        }
    }

    async fn agent_wait(&self, caller: &Thread, args: WaitArgs) -> Result<Value> {
        let timeout = Duration::from_millis(args.timeout_ms.unwrap_or(WAIT_DEFAULT_MS).clamp(1, WAIT_MAX_MS));
        let task_ids: Vec<Uuid> = match args.task_ids {
            Some(ids) => {
                let (remote, local) = self.remote_partition(&ids)?;
                for child in remote {
                    self.remote_owned_by(caller, child)?;
                }
                if !local.is_empty() {
                    self.agent_threads(caller, Some(&local))?;
                }
                ids
            }
            None => {
                let mut running: Vec<Uuid> = self
                    .inner
                    .store
                    .delegation_children(caller.id)?
                    .into_iter()
                    .filter_map(|child| child.delegation.filter(|info| info.status == DelegationStatus::Running).map(|info| info.task_id))
                    .collect();
                running.extend(
                    self.remote_children_of_caller(caller)?
                        .into_iter()
                        .filter(|child| !child.state.is_terminal())
                        .map(|child| child.task_id),
                );
                running
            }
        };
        if task_ids.is_empty() {
            return Ok(json!({ "agents": [], "wait_timed_out": false, "note": "None of your agents is running." }));
        }
        let (threads, remote, timed_out, questions) = self.wait_for_delegations(&task_ids, timeout).await?;
        self.mark_inline_delivered(&threads.iter().collect::<Vec<_>>());
        self.mark_task_delivered(&remote.iter().collect::<Vec<_>>());
        let mut agents: Vec<Value> =
            threads.iter().map(|thread| delegation_view(thread, RESULT_CAP, self.delegate_waiting_until(thread))).collect();
        agents.extend(remote.iter().map(|child| self.remote_view(child, RESULT_CAP)));
        let mut response = json!({
            "agents": agents,
            "wait_timed_out": timed_out,
        });
        if !questions.is_empty() {
            response["has_pending_question"] = json!(true);
            response["pending_questions"] = json!(questions);
            response["note"] = json!(QUESTION_NOTE);
        } else if timed_out {
            response["note"] = json!("Some agents are still running. End your turn: Koko wakes you with their results.");
        }
        Ok(response)
    }

    /// Block until every listed delegation leaves `running`, one of them (or an agent below it)
    /// waits on a question the caller may answer, or the timeout. Returns the threads, whether
    /// the wait timed out, and the waiting questions.
    pub(super) async fn wait_for_delegations(
        &self,
        task_ids: &[Uuid],
        timeout: Duration,
    ) -> Result<(Vec<Thread>, Vec<RemoteChild>, bool, Vec<Value>)> {
        let deadline = tokio::time::Instant::now() + timeout;
        let (remote_known, local_ids) = self.remote_partition(task_ids)?;
        let remote_ids: Vec<Uuid> = remote_known.iter().map(|child| child.task_id).collect();
        let read = |this: &Self| -> Result<(Vec<Thread>, Vec<RemoteChild>)> {
            let threads = local_ids
                .iter()
                .map(|task_id| {
                    this.inner.store.delegation_find_by_task(*task_id)?.ok_or_else(|| anyhow!("delegation {task_id} no longer exists"))
                })
                .collect::<Result<Vec<_>>>()?;
            let remote = remote_ids
                .iter()
                .map(|task_id| this.inner.store.remote_child_get(*task_id)?.ok_or_else(|| anyhow!("delegation {task_id} no longer exists")))
                .collect::<Result<Vec<_>>>()?;
            Ok((threads, remote))
        };
        loop {
            let notified = self.inner.delegation.changed.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            let (threads, remote) = read(self)?;
            let running =
                threads.iter().any(|thread| thread.delegation.as_ref().is_some_and(|info| info.status == DelegationStatus::Running))
                    || remote.iter().any(|child| !child.state.is_terminal());
            if !running {
                return Ok((threads, remote, false, Vec::new()));
            }
            let questions = self.waiting_questions(&threads);
            if !questions.is_empty() {
                return Ok((threads, remote, false, questions));
            }
            if tokio::time::timeout_at(deadline, notified).await.is_err() {
                // Read once more so a result persisted at the boundary is not reported as a timeout.
                let (threads, remote) = read(self).unwrap_or_default();
                let still_running =
                    threads.iter().any(|thread| thread.delegation.as_ref().is_some_and(|info| info.status == DelegationStatus::Running))
                        || remote.iter().any(|child| !child.state.is_terminal());
                return Ok((threads, remote, still_running, Vec::new()));
            }
        }
    }

    /// Remember that these remote children's outcomes were returned to a blocked call.
    pub(super) fn mark_task_delivered(&self, children: &[&RemoteChild]) {
        let mut delivered = self.inner.delegation.inline_delivered.lock().unwrap_or_else(|error| error.into_inner());
        if delivered.len() > 1024 {
            delivered.clear();
        }
        let mut settled = Vec::new();
        for child in children.iter().filter(|child| child.state.is_terminal()) {
            delivered.insert(child.task_id);
            settled.push(child.task_id);
        }
        drop(delivered);
        self.delegation_mark_notified(&settled);
    }

    /// Remember outcomes a blocked call returned so the batch does not repeat them.
    fn mark_inline_delivered(&self, threads: &[&Thread]) {
        let mut delivered = self.inner.delegation.inline_delivered.lock().unwrap_or_else(|error| error.into_inner());
        if delivered.len() > 1024 {
            delivered.clear();
        }
        let mut settled = Vec::new();
        for thread in threads {
            if let Some(info) = thread.delegation.as_ref().filter(|info| info.status != DelegationStatus::Running) {
                delivered.insert(info.task_id);
                settled.push(info.task_id);
            }
        }
        drop(delivered);
        // The caller has the outcome, so a restart must not send it again.
        self.delegation_mark_notified(&settled);
    }

    // ---- koko_agent_cancel / koko_thread_interrupt ----

    async fn agent_cancel_child(&self, caller: &Thread, turn_id: TurnId, live: &LiveSession, child: Thread) -> Result<Value> {
        ensure!(
            self.is_descendant_of(caller.id, &child)?,
            "You can only stop agents you delegated work to. Call koko_agent_status to list them."
        );
        Self::ensure_turn_active(live, turn_id).await?;
        tracing::info!(caller = %caller.id, thread_id = %child.id, "an agent stopped a thread it delegated work to");
        if let Err(error) = self.delegation_stop(child.id, false).await {
            tracing::debug!(thread_id = %child.id, %error, "stopped agent had no live session to interrupt");
        }
        let child = self.inner.store.thread_get(child.id)?.unwrap_or(child);
        Ok(delegation_view(&child, STATUS_RESULT_CAP, self.delegate_waiting_until(&child)))
    }

    // ---- status changes ----

    /// Change a delegation under the thread-update lock. `change` returns
    /// whether it modified anything; `None` means nothing was written.
    pub(super) fn delegation_update(
        &self,
        thread_id: ThreadId,
        change: impl FnOnce(&mut DelegationInfo) -> bool,
    ) -> Result<Option<Thread>> {
        let updated = {
            let _updates = self.inner.thread_updates.lock().map_err(|_| anyhow!("thread update lock poisoned"))?;
            let Some(mut thread) = self.inner.store.thread_get(thread_id)? else { return Ok(None) };
            let Some(info) = thread.delegation.as_mut() else { return Ok(None) };
            if !change(info) {
                return Ok(None);
            }
            self.write_thread_update(thread, false)?
        };
        self.inner.delegation.changed.notify_waiters();
        Ok(Some(updated))
    }

    pub(super) fn delegation_allow_next_result(&self, task_id: Uuid) {
        self.inner.delegation.inline_delivered.lock().unwrap_or_else(|error| error.into_inner()).remove(&task_id);
    }

    /// A message from the delegating parent reopens a finished child: its
    /// delegation goes back to `running` (result and error cleared) so the next
    /// completion notifies the parent again. Returns the previous delegation to
    /// restore if delivery then fails, or `None` when nothing was reopened.
    pub(super) fn delegation_reopen(&self, child_id: ThreadId) -> Result<Option<DelegationInfo>> {
        let mut previous = None;
        // Reopening can take the parent past `max_active_children` (the limit
        // guards new delegations, not follow-ups it asked for). The message is
        // still delivered and this is not an error; the next delegate call is
        // refused until the count drops.
        if let Ok(Some(child)) = self.inner.store.thread_get(child_id)
            && let Some(info) = child.delegation.as_ref()
            && info.status != DelegationStatus::Running
        {
            let parent = self.inner.store.thread_get(info.parent_thread_id).ok().flatten();
            let (max_children, _) = parent.as_ref().map_or_else(|| (u32::MAX, 0), |parent| self.orchestration_limits(parent));
            if self.inner.store.delegation_active_count(info.parent_thread_id).unwrap_or(0) >= max_children {
                tracing::info!(thread_id = %child_id, max_children, "a follow-up reopened a delegation beyond the active agent limit");
            }
        }
        let updated = self.delegation_update(child_id, |info| {
            if info.status == DelegationStatus::Running {
                return false;
            }
            previous = Some(info.clone());
            info.status = DelegationStatus::Running;
            info.result = None;
            info.error = None;
            info.terminal_reason = None;
            info.completed_at = None;
            info.parent_notified = true;
            true
        })?;
        if let Some(updated) = updated
            && let Some(info) = updated.delegation.as_ref()
        {
            // A result a blocked call already returned must not hide the next one.
            self.inner.delegation.inline_delivered.lock().unwrap_or_else(|error| error.into_inner()).remove(&info.task_id);
        }
        Ok(previous)
    }

    /// Undo [`Orchestrator::delegation_reopen`] after a failed delivery.
    pub(super) fn delegation_restore(&self, child_id: ThreadId, previous: DelegationInfo) {
        if let Err(error) = self.delegation_update(child_id, |info| {
            *info = previous;
            true
        }) {
            tracing::warn!(thread_id = %child_id, %error, "could not restore a delegation after a failed message");
        }
    }

    /// Last root assistant text of `turn_id` (the terminal message when known).
    pub(super) fn last_assistant_text(&self, thread_id: ThreadId, turn_id: Option<TurnId>, terminal: Option<MessageId>) -> Option<String> {
        let events = self.inner.store.events_for_thread_recent(thread_id, 600).ok()?;
        let mut last = None;
        let mut terminal_text = None;
        for event in events {
            let EventPayload::AssistantMessageCompleted { message_id, origin, text, .. } = event.payload else { continue };
            if !origin.is_root() || text.trim().is_empty() || turn_id.is_some_and(|turn| event.turn_id != Some(turn)) {
                continue;
            }
            if Some(message_id) == terminal {
                terminal_text = Some(text.clone());
            }
            last = Some(text);
        }
        terminal_text.or(last).map(|text| truncate_with_marker(&text, RESULT_CAP))
    }

    /// Hook: a turn of `thread_id` just ended (its events and status are persisted).
    /// Cheap and non-blocking: the real work runs on its own task, after `emit` returned.
    pub(super) fn delegation_turn_finished(&self, thread_id: ThreadId, turn_id: TurnId, outcome: TurnOutcome) {
        let this = self.clone();
        tokio::spawn(async move {
            if let Err(error) = this.delegation_finish_turn(thread_id, turn_id, outcome).await {
                tracing::warn!(%thread_id, %error, "delegation bookkeeping after a turn failed");
            }
        });
    }

    async fn delegation_finish_turn(&self, thread_id: ThreadId, turn_id: TurnId, outcome: TurnOutcome) -> Result<()> {
        // A clean ending can still be restarted: a native subagent it launched
        // reports back as its own segment, a queued follow-up starts the next
        // turn, and an agent this child delegated to delivers its result into
        // a new turn. The delegation reports only when that later turn
        // settles, never with the holding text. A failed or interrupted turn
        // ends the delegation at once, whatever is still running.
        let clean = matches!(outcome, TurnOutcome::Completed { stop_reason: StopReason::Completed | StopReason::MaxTurns, .. });
        let agents_still_running = clean
            && self
                .inner
                .store
                .runtime_tasks_for_thread(thread_id)
                .map(|tasks| {
                    tasks
                        .iter()
                        .any(|task| task.origin_turn_id == turn_id && task.kind == RuntimeTaskKind::Agent && task.status.is_active())
                })
                .unwrap_or(false);
        if agents_still_running {
            return Ok(());
        }
        // Answer questions this turn consumed before the delegation settles, so a
        // child's reply to its parent can tell it apart from the batched result.
        self.messaging_turn_finished(thread_id, turn_id, &outcome).await;
        self.pal_group_turn_finished(thread_id, turn_id, &outcome);
        let Some(thread) = self.inner.store.thread_get(thread_id)? else { return Ok(()) };
        // A thread already running its next turn (a queued follow-up started
        // before this bookkeeping ran) reports when that turn ends instead.
        let next_turn_running = matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval);
        if !next_turn_running && thread.delegation.as_ref().is_some_and(|info| info.status == DelegationStatus::Running) {
            if clean && self.delegation_restart_pending(thread_id) {
                return Ok(());
            }
            self.delegation_complete_child(&thread, turn_id, outcome).await?;
        }
        // A finished parent turn is when merged child branches get cleaned up.
        self.delegation_cleanup_children(thread_id).await;
        Ok(())
    }

    /// Work already lined up that will start this thread again: a queued
    /// follow-up that has not started yet (a paused one will not start, so it
    /// never holds), or an agent this thread delegated to whose result has
    /// not reached it. A store error reads as nothing pending, so a broken
    /// read settles the delegation instead of holding it forever.
    fn delegation_restart_pending(&self, thread_id: ThreadId) -> bool {
        let queued =
            self.inner.store.queue_list(Some(thread_id)).map(|queued| queued.iter().any(|message| !message.paused)).unwrap_or(false);
        queued || self.inner.store.delegation_active_count(thread_id).unwrap_or(0) > 0
    }

    async fn delegation_complete_child(&self, child: &Thread, turn_id: TurnId, outcome: TurnOutcome) -> Result<()> {
        let info = child.delegation.clone().ok_or_else(|| anyhow!("not a delegation"))?;
        // A child out of limit waits for its own account's reset and continues (never another
        // account): it stays running, and its status says what it waits for.
        if matches!(outcome, TurnOutcome::Failed(_))
            && let Some(note) = self.limit_wait_note(child)?
        {
            // Hold the receipt: the child stays running and the quota
            // classification is recorded now, so cancelling the wait, a
            // failed resume, or a restart still delivers it exactly once
            // with the real reason. Re-run recovery now that the held
            // reason is stored, in case the first pass already decided
            // (and could not settle what was not recorded yet).
            let held = self.delegation_update(child.id, |info| {
                if info.status != DelegationStatus::Running {
                    return false;
                }
                info.error = Some(note);
                info.terminal_reason = Some(DelegationTerminalReason::QuotaExhausted);
                true
            })?;
            if held.is_some() {
                self.after_settled_turn(child.id);
            }
            return Ok(());
        }
        let (status, error, terminal, terminal_reason) = match outcome {
            TurnOutcome::Completed { stop_reason: StopReason::Completed | StopReason::MaxTurns, terminal_message_id } => {
                (DelegationStatus::Completed, None, terminal_message_id, None)
            }
            TurnOutcome::Completed { stop_reason: StopReason::Interrupted, terminal_message_id } => (
                DelegationStatus::Interrupted,
                Some("The agent was interrupted before it finished.".to_string()),
                terminal_message_id,
                None,
            ),
            TurnOutcome::Completed { stop_reason: StopReason::Error, terminal_message_id } => {
                // The generic line stays, but the classification is read
                // from the turn's own failure so it is not lost with it.
                let reason = self.turn_terminal_reason(child, turn_id).or_else(|| self.quota_reason(child));
                (DelegationStatus::Failed, Some("The agent stopped with an error.".to_string()), terminal_message_id, reason)
            }
            TurnOutcome::Failed(error) => {
                // The turn's recorded problem first: it can name a quota or
                // model ending the generic failure text never says.
                let reason = self
                    .turn_terminal_reason(child, turn_id)
                    .or_else(|| koko_drivers::failure::terminal_reason(child.provider.kind, &error))
                    .or_else(|| self.quota_reason(child));
                (DelegationStatus::Failed, Some(cap_error(error)), None, reason)
            }
        };
        let mut result = self.last_assistant_text(child.id, Some(turn_id), terminal);
        let (head_commit, diffstat) = self.worktree_outcome(child, &info).await;
        let dirty = if super::group_git::is_group(child) {
            let mut dirty = false;
            for target in super::group_git::targets(child) {
                dirty |= !target.git().status_porcelain(&target.exclude).await.map(|lines| lines.is_empty()).unwrap_or(true);
            }
            dirty
        } else {
            !Repo::new(&child.cwd).is_clean().await.unwrap_or(true)
        };
        if head_commit.is_some() && dirty {
            // The branch and diffstat only describe commits; say so when edits were left uncommitted.
            let note = "[Koko: this worktree still has uncommitted changes that are not on the branch. Ask the agent to commit them, or inspect the worktree before merging.]";
            result = Some(match result {
                Some(text) if !text.trim().is_empty() => format!("{text}\n\n{note}"),
                _ => note.to_string(),
            });
        }
        let updated = self.delegation_update(child.id, |info| {
            if info.status != DelegationStatus::Running {
                return false;
            }
            info.status = status;
            info.error = error.clone();
            info.terminal_reason = terminal_reason;
            info.result = result.clone();
            info.head_commit = head_commit.clone();
            info.diffstat = diffstat;
            info.completed_at = Some(Utc::now());
            info.parent_notified = false;
            true
        })?;
        if let Some(updated) = updated
            && let Some(item) = agent_result_item(&updated)
        {
            self.delegation_push_result(info.parent_thread_id, item);
        }
        Ok(())
    }

    /// Quota as the terminal reason when the child's own account is the
    /// limited one, even if its failure text never said so in words.
    fn quota_reason(&self, child: &Thread) -> Option<DelegationTerminalReason> {
        self.thread_quota_limited(child).ok().filter(|limited| *limited).map(|_| DelegationTerminalReason::QuotaExhausted)
    }

    /// The terminal reason the turn itself recorded: its classified problem
    /// first (structured harness codes can name what the text does not),
    /// then its failure text.
    fn turn_terminal_reason(&self, child: &Thread, turn_id: TurnId) -> Option<DelegationTerminalReason> {
        let events = self.inner.store.events_for_thread_recent(child.id, 600).ok()?;
        let (error, problem) = events.into_iter().rev().find_map(|event| match event.payload {
            EventPayload::TurnFailed { error, problem, .. } if event.turn_id == Some(turn_id) => Some((error, problem)),
            _ => None,
        })?;
        problem
            .as_ref()
            .and_then(koko_drivers::failure::terminal_reason_for_problem)
            .or_else(|| koko_drivers::failure::terminal_reason(child.provider.kind, &error))
    }

    /// Deliver a receipt a quota recovery wait was holding, exactly once:
    /// the wait was cancelled by a stop the caller already settled, or
    /// recovery resolved by failing (no reset to wait for, the resume
    /// could not start). Only a still-running child whose held reason is
    /// quota settles here, so a second call, a late timer, or a reconnect
    /// can never duplicate it. Returns whether this call settled it.
    pub(super) fn delegation_settle_recovery_failure(&self, thread_id: ThreadId, detail: &str) -> bool {
        // A turn is running again (a new message, a resume that did
        // start): that turn owns the ending, not this recovery.
        if self
            .inner
            .store
            .thread_get(thread_id)
            .ok()
            .flatten()
            .is_some_and(|thread| matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval))
        {
            return false;
        }
        // The latest turn completed (a resumed child finished): the
        // delegation bookkeeping for that turn owns the ending and may
        // not have run yet, so this recovery must not pre-empt it with
        // the held quota receipt. A held receipt's latest turn is the
        // quota failure itself.
        if let Ok(events) = self.inner.store.events_for_thread_recent(thread_id, 600)
            && events
                .iter()
                .rev()
                .any(|event| matches!(event.payload, EventPayload::TurnCompleted { .. } | EventPayload::TurnFailed { .. }))
            && events
                .iter()
                .rev()
                .find_map(|event| match &event.payload {
                    EventPayload::TurnCompleted { .. } => Some(true),
                    EventPayload::TurnFailed { .. } => Some(false),
                    _ => None,
                })
                .unwrap_or(false)
        {
            return false;
        }
        let updated = self.delegation_update(thread_id, |info| {
            if info.status != DelegationStatus::Running || info.terminal_reason != Some(DelegationTerminalReason::QuotaExhausted) {
                return false;
            }
            info.status = DelegationStatus::Failed;
            info.error = Some(cap_error(format!("Quota exhausted. {detail}")));
            info.completed_at = Some(Utc::now());
            info.parent_notified = false;
            true
        });
        match updated {
            Ok(Some(updated)) => {
                if let Some(item) = agent_result_item(&updated) {
                    self.delegation_push_result(updated.delegation.as_ref().map_or(thread_id, |info| info.parent_thread_id), item);
                }
                true
            }
            Ok(None) => false,
            Err(error) => {
                tracing::warn!(%thread_id, %error, "could not settle a held quota receipt");
                false
            }
        }
    }

    async fn worktree_outcome(&self, child: &Thread, info: &DelegationInfo) -> (Option<String>, Option<DiffStat>) {
        if info.workspace != DelegationWorkspace::Worktree || info.worktree_state == Some(WorktreeState::Removed) {
            return (None, None);
        }
        if super::group_git::is_group(child) {
            let mut total = DiffStat::default();
            let mut primary = None;
            for member in child.members.iter().filter(|m| m.included) {
                let (Some(tree), Some(base)) = (member.worktree.as_ref(), member.base_commit.as_deref()) else { continue };
                let repo = Repo::new(&tree.path);
                let Some(head) = repo.head().await else { continue };
                if let Ok(stat) = repo.diffstat(base, &head).await {
                    total.files += stat.files;
                    total.additions += stat.additions;
                    total.deletions += stat.deletions;
                }
                primary.get_or_insert(head);
            }
            return (primary, Some(total));
        }
        let repo = Repo::new(&child.cwd);
        let Some(head) = repo.head().await else { return (None, None) };
        let diffstat = match info.base_commit.as_deref() {
            Some(base) => repo.diffstat(base, &head).await.ok(),
            None => None,
        };
        (Some(head), diffstat)
    }

    // ---- batching results to the delegating thread ----

    /// Add an outcome to the parent's pending batch; one message goes out after the debounce window.
    /// An outcome already pending (a restart recovery re-push, a newer result
    /// from a reopened child) replaces the pending copy and keeps its failed
    /// delivery count, so it is still delivered exactly once.
    pub(super) fn delegation_push_result(&self, parent_id: ThreadId, item: AgentResultItem) {
        let schedule = {
            let mut pending = self.inner.delegation.pending.lock().unwrap_or_else(|error| error.into_inner());
            let batch = pending.entry(parent_id).or_default();
            match batch.items.iter_mut().find(|existing| existing.item.task_id == item.task_id) {
                Some(existing) => existing.item = item,
                None => batch.items.push(PendingResult { item, failures: 0 }),
            }
            if !batch.scheduled || batch.retrying {
                // No flush is coming, or only a retry waiting out its
                // backoff: this result goes out after the debounce instead,
                // carrying any retrying outcomes with it. The backoff timer
                // is superseded by generation and will not flush again.
                batch.scheduled = true;
                batch.retrying = false;
                batch.generation = self.inner.delegation.flush_generation.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
                Some(batch.generation)
            } else {
                None
            }
        };
        if let Some(generation) = schedule {
            let delay = Duration::from_millis(self.inner.delegation.debounce_ms.load(std::sync::atomic::Ordering::Relaxed));
            self.delegation_schedule_flush(parent_id, generation, delay);
        }
    }

    fn delegation_schedule_flush(&self, parent_id: ThreadId, generation: u64, delay: Duration) {
        let this = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            this.delegation_flush(parent_id, generation).await;
        });
    }

    async fn delegation_flush(&self, parent_id: ThreadId, generation: u64) {
        let mut items = {
            let mut pending = self.inner.delegation.pending.lock().unwrap_or_else(|error| error.into_inner());
            match pending.get(&parent_id) {
                Some(batch) if batch.generation == generation => pending.remove(&parent_id).map(|batch| batch.items).unwrap_or_default(),
                // Superseded by a newer schedule, or dropped with the parent.
                _ => return,
            }
        };
        // A blocked wait or delegate call may have returned some outcomes
        // inline while this batch waited; those never go out again.
        let mut already = Vec::new();
        {
            let mut delivered = self.inner.delegation.inline_delivered.lock().unwrap_or_else(|error| error.into_inner());
            items.retain(|pending| {
                let inline = delivered.remove(&pending.item.task_id);
                if inline {
                    already.push(pending.item.task_id);
                }
                !inline
            });
        }
        self.delegation_mark_notified(&already);
        if items.is_empty() {
            return;
        }
        // An archived or deleted parent ends delivery quietly: there is
        // nobody to wake, and retrying would only spin.
        match self.inner.store.thread_get(parent_id) {
            Ok(None) => {
                self.delegation_mark_notified(&items.iter().map(|pending| pending.item.task_id).collect::<Vec<_>>());
                return;
            }
            Ok(Some(parent)) if parent.status == ThreadStatus::Archived => {
                self.delegation_mark_notified(&items.iter().map(|pending| pending.item.task_id).collect::<Vec<_>>());
                return;
            }
            Ok(Some(_)) => {}
            Err(error) => {
                self.delegation_delivery_failed(parent_id, items, &error);
                return;
            }
        }
        // Outcomes already sitting in the parent's queued results message
        // landed on an earlier attempt (or before a restart that died
        // before recording it): they are delivered, never sent a second
        // time by steering or a duplicate queue entry.
        match self.inner.store.queue_list(Some(parent_id)) {
            Ok(queued) => {
                // Match the whole outcome, not just the task: a reopened
                // child finishes again under the same task id, and its new
                // outcome must replace the earlier one still sitting in the
                // queue (queue_agent_results merges by task) instead of
                // being dropped as already landed.
                let queued_items: Vec<&AgentResultItem> = queued
                    .iter()
                    .filter_map(|queued| match queued.message.parts.as_slice() {
                        [ContentPart::AgentResults { items }] => Some(items.iter()),
                        _ => None,
                    })
                    .flatten()
                    .collect();
                let mut landed = Vec::new();
                items.retain(|pending| {
                    let is_queued = queued_items.contains(&&pending.item);
                    if is_queued {
                        landed.push(pending.item.task_id);
                    }
                    !is_queued
                });
                self.delegation_mark_notified(&landed);
                if items.is_empty() {
                    return;
                }
            }
            Err(error) => {
                self.delegation_delivery_failed(parent_id, items, &error);
                return;
            }
        }
        let task_ids: Vec<Uuid> = items.iter().map(|pending| pending.item.task_id).collect();
        let batch: Vec<AgentResultItem> = items.iter().map(|pending| pending.item.clone()).collect();
        match self.deliver_agent_results(parent_id, batch).await {
            Ok(()) => self.delegation_mark_notified(&task_ids),
            Err(error) => self.delegation_delivery_failed(parent_id, items, &error),
        }
    }

    /// A delivery failed: outcomes that still have attempts left merge back
    /// into the parent's pending batch and retry after a bounded backoff,
    /// instead of waiting for a daemon restart. Outcomes out of attempts
    /// stay unnotified (a restart still recovers them) and the failure is
    /// said on the parent thread, not only in the log.
    fn delegation_delivery_failed(&self, parent_id: ThreadId, mut items: Vec<PendingResult>, error: &anyhow::Error) {
        for pending in &mut items {
            pending.failures += 1;
        }
        let (exhausted, retry): (Vec<PendingResult>, Vec<PendingResult>) =
            items.into_iter().partition(|pending| pending.failures >= DELIVERY_MAX_ATTEMPTS);
        if !retry.is_empty() {
            let failures = retry.iter().map(|pending| pending.failures).max().unwrap_or(1);
            tracing::warn!(
                %parent_id, %error, attempts = failures,
                "could not deliver delegated agent results; retrying with backoff"
            );
            let schedule = {
                let mut pending = self.inner.delegation.pending.lock().unwrap_or_else(|error| error.into_inner());
                let batch = pending.entry(parent_id).or_default();
                // Failed outcomes go first; anything newer that arrived
                // during the delivery keeps its place behind them, and a
                // newer copy of the same outcome wins.
                let mut merged: Vec<PendingResult> =
                    retry.into_iter().filter(|old| !batch.items.iter().any(|new| new.item.task_id == old.item.task_id)).collect();
                merged.append(&mut batch.items);
                batch.items = merged;
                if batch.scheduled {
                    // A flush is already coming (a newer result's debounce,
                    // or an earlier retry): the merged batch rides it.
                    None
                } else {
                    batch.scheduled = true;
                    batch.retrying = true;
                    batch.generation = self.inner.delegation.flush_generation.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
                    Some(batch.generation)
                }
            };
            if let Some(generation) = schedule {
                let base = Duration::from_millis(self.inner.delegation.retry_base_ms.load(std::sync::atomic::Ordering::Relaxed));
                self.delegation_schedule_flush(parent_id, generation, delivery_retry_delay(base, failures));
            }
        }
        if !exhausted.is_empty() {
            tracing::warn!(
                %parent_id, %error, attempts = DELIVERY_MAX_ATTEMPTS, outcomes = exhausted.len(),
                "giving up delivering delegated agent results for this run"
            );
            self.delegation_delivery_gave_up(parent_id, &exhausted);
        }
    }

    /// Say on the parent thread that delegated results could not be
    /// delivered, so the failure is visible where the work was waiting.
    /// Best effort: the store that failed delivery may fail this too.
    fn delegation_delivery_gave_up(&self, parent_id: ThreadId, exhausted: &[PendingResult]) {
        match self.inner.store.thread_get(parent_id) {
            Ok(Some(parent)) if parent.status != ThreadStatus::Archived => {}
            // Gone or archived in the meantime: end quietly.
            _ => return,
        }
        let mut titles: Vec<&str> = exhausted.iter().take(5).map(|pending| pending.item.title.as_str()).collect();
        if exhausted.len() > titles.len() {
            titles.push("and more");
        }
        let text = format!(
            "Koko could not deliver delegated agent results after {DELIVERY_MAX_ATTEMPTS} attempts: {}. \
             The results are still recorded on those agents. Restarting Koko tries delivery again.",
            titles.join(", ")
        );
        if let Err(error) =
            self.emit(parent_id, None, EventPayload::ProviderNotice { level: NoticeLevel::Warning, text, data: None, problem: None })
        {
            tracing::warn!(%parent_id, %error, "could not record the delegated delivery failure on the parent thread");
        }
    }

    /// Record that these delegations' outcomes reached their parent, so a restart
    /// does not send them again.
    fn delegation_mark_notified(&self, task_ids: &[Uuid]) {
        for task_id in task_ids {
            let Ok(Some(thread)) = self.inner.store.delegation_find_by_task(*task_id) else {
                self.remote_mark_notified(*task_id);
                continue;
            };
            if thread.delegation.as_ref().is_some_and(|info| info.parent_notified || info.status == DelegationStatus::Running) {
                continue;
            }
            if let Err(error) = self.delegation_update(thread.id, |info| {
                if info.parent_notified || info.status == DelegationStatus::Running {
                    return false;
                }
                info.parent_notified = true;
                true
            }) {
                tracing::debug!(%task_id, %error, "could not record that a parent was notified");
            }
        }
    }

    async fn deliver_agent_results(&self, parent_id: ThreadId, items: Vec<AgentResultItem>) -> Result<()> {
        #[cfg(test)]
        if self
            .inner
            .delegation
            .delivery_failures
            .try_update(std::sync::atomic::Ordering::Relaxed, std::sync::atomic::Ordering::Relaxed, |left| left.checked_sub(1))
            .is_ok()
        {
            bail!("injected delegated delivery failure");
        }
        let Some(parent) = self.inner.store.thread_get(parent_id)? else { return Ok(()) };
        if parent.status == ThreadStatus::Archived {
            return Ok(());
        }
        let mut items = items;
        cap_batch(&mut items);
        if matches!(parent.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval) && harness_supports_steer(parent.provider.kind) {
            let message = UserMessage { parts: vec![ContentPart::AgentResults { items: items.clone() }] };
            match self
                .steer_from(
                    methods::QueuedMessage { id: Uuid::now_v7(), thread_id: parent_id, message, paused: false },
                    SteerSource::Koko,
                    None,
                )
                .await
            {
                Ok(_) => return Ok(()),
                Err(error) => tracing::debug!(%parent_id, %error, "steering agent results failed; queueing them instead"),
            }
        }
        self.queue_agent_results(parent_id, items)
    }

    /// Queue the batch, merging into an undelivered queued `AgentResults` message.
    fn queue_agent_results(&self, parent_id: ThreadId, mut items: Vec<AgentResultItem>) -> Result<()> {
        let _command = self.inner.commands.lock().map_err(|_| anyhow!("command lock poisoned"))?;
        let queued = self.inner.store.queue_list(Some(parent_id))?;
        // A batch already joining a Pal's turn is left alone; folding into it would deliver its results twice.
        let joining = self.queue_joining(parent_id);
        let existing = queued
            .into_iter()
            .find(|queued| Some(queued.id) != joining && matches!(queued.message.parts.as_slice(), [ContentPart::AgentResults { .. }]));
        if let Some(existing) = existing {
            if let [ContentPart::AgentResults { items: earlier }] = existing.message.parts.as_slice() {
                let mut merged: Vec<AgentResultItem> =
                    earlier.iter().filter(|old| !items.iter().any(|new| new.task_id == old.task_id)).cloned().collect();
                merged.append(&mut items);
                items = merged;
            }
            cap_batch(&mut items);
            self.emit(parent_id, None, EventPayload::MessageRemoved { message_id: existing.id })?;
        }
        cap_batch(&mut items);
        let message = methods::QueuedMessage {
            id: Uuid::now_v7(),
            thread_id: parent_id,
            message: UserMessage { parts: vec![ContentPart::AgentResults { items }] },
            paused: false,
        };
        self.emit(parent_id, None, EventPayload::MessageQueued { message })?;
        Ok(())
    }

    // ---- stop / archive cascades ----

    /// Every delegated descendant of `root` (children first, then theirs).
    pub(super) fn delegation_descendants(&self, root: ThreadId) -> Result<Vec<Thread>> {
        let mut found = Vec::new();
        let mut frontier = vec![root];
        let mut seen = HashSet::from([root]);
        while let Some(parent) = frontier.pop() {
            for child in self.inner.store.delegation_children(parent)? {
                if seen.insert(child.id) {
                    frontier.push(child.id);
                    found.push(child);
                }
            }
        }
        Ok(found)
    }

    /// Stop `thread_id` (user Stop, `koko_agent_cancel`, `koko_thread_interrupt`).
    ///
    /// The order matters. The thread is flagged as stopping first, so a delegate
    /// call racing the stop is refused, and a barrier waits for one already
    /// creating a child. The thread itself is marked cancelled when it is a
    /// running delegation (and its parent told when `notify_parent`) before its
    /// turn is interrupted, so the interrupt is not recorded as a result. Then the
    /// thread's own turn and its descendants are interrupted concurrently, and
    /// the descendants are rescanned until none is running. Returns the result of
    /// interrupting the thread's own turn.
    pub(super) async fn delegation_stop(&self, thread_id: ThreadId, notify_parent: bool) -> Result<()> {
        let _stopping = self.delegation_flag_stopping(thread_id);
        self.delegation_creation_barrier(thread_id).await;
        // A child held by a quota recovery wait has no turn to interrupt,
        // and its timer must not resume it after this stop settles it.
        let _ = self.cancel_account_wait(thread_id, "Stopped waiting for the limit to reset.");
        self.delegation_mark_cancelled(thread_id, notify_parent)?;
        // One deadline for the root and every subagent, aborted concurrently:
        // a hung child cannot starve the root abort, and each session still
        // gets its acknowledgement wait or, past the deadline, a forced close
        // as its stop proof.
        let deadline = tokio::time::Instant::now() + STOP_GRACE;
        let (own, ()) =
            tokio::join!(self.interrupt_with_grace(thread_id, STOP_GRACE), self.delegation_stop_descendants_by(thread_id, deadline));
        own
    }

    /// Wait for a delegate call that is creating a child of `thread_id` right now.
    pub(super) async fn delegation_creation_barrier(&self, thread_id: ThreadId) {
        let lock = self.delegation_create_lock(thread_id);
        let _ = tokio::time::timeout(Duration::from_secs(10), lock.lock()).await;
    }

    /// Mark every running delegated descendant of `root` cancelled, drop what is
    /// queued for those, and interrupt them all at once. Rescans (bounded) so a
    /// child created while the others were stopping is stopped too. Failures on
    /// individual children are logged, never raised.
    pub(super) async fn delegation_stop_descendants(&self, root: ThreadId) {
        self.delegation_stop_descendants_by(root, tokio::time::Instant::now() + STOP_GRACE).await;
    }

    async fn delegation_stop_descendants_by(&self, root: ThreadId, deadline: tokio::time::Instant) {
        // Agents running on other machines stop too; the target is told as soon as it is reachable.
        self.remote_stop_tree(root, false);
        for _ in 0..STOP_PASSES {
            let cancelled = match self.delegation_cancel_pass(root) {
                Ok(cancelled) => cancelled,
                Err(error) => {
                    tracing::warn!(thread_id = %root, %error, "could not scan a stopped thread's delegated agents");
                    return;
                }
            };
            if cancelled.is_empty() {
                return;
            }
            // Every pass shares the one deadline: a child found late gets
            // whatever grace remains, then the forced close, never a fresh
            // full grace that pushes the stop out pass after pass.
            let grace = deadline.saturating_duration_since(tokio::time::Instant::now());
            futures::future::join_all(cancelled.into_iter().map(|id| async move {
                if let Err(error) = self.interrupt_with_grace(id, grace).await {
                    tracing::debug!(thread_id = %id, %error, "could not interrupt a cancelled agent");
                }
            }))
            .await;
        }
    }

    /// One scan: cancel the running descendants of `root`. Only a descendant that
    /// was running and got cancelled loses its queued messages; a finished one
    /// keeps its queue.
    fn delegation_cancel_pass(&self, root: ThreadId) -> Result<Vec<ThreadId>> {
        let mut cancelled = Vec::new();
        for descendant in self.delegation_descendants(root)? {
            if descendant.delegation.as_ref().is_some_and(|info| info.status == DelegationStatus::Running) {
                let _ = self.cancel_account_wait(descendant.id, "Stopped waiting for the limit to reset.");
            }
            if descendant.delegation.as_ref().is_some_and(|info| info.status == DelegationStatus::Running)
                && self.delegation_mark_cancelled(descendant.id, false)?
            {
                tracing::info!(thread_id = %descendant.id, stopped = %root, "cancelling a delegated agent because a thread above it stopped");
                self.delegation_drop_queued(descendant.id);
                cancelled.push(descendant.id);
            }
        }
        Ok(cancelled)
    }

    pub(super) fn delegation_mark_cancelled(&self, thread_id: ThreadId, notify_parent: bool) -> Result<bool> {
        let updated = self.delegation_update(thread_id, |info| {
            if info.status != DelegationStatus::Running {
                return false;
            }
            info.status = DelegationStatus::Cancelled;
            info.completed_at = Some(Utc::now());
            // Its parent only needs telling when a person (not the parent) stopped it.
            info.parent_notified = !notify_parent;
            true
        })?;
        let Some(updated) = updated else { return Ok(false) };
        if notify_parent
            && let Some(parent) = updated.parent_thread_id
            && let Some(mut item) = agent_result_item(&updated)
        {
            item.result = item.result.or_else(|| self.last_assistant_text(updated.id, None, None));
            self.delegation_push_result(parent, item);
        }
        Ok(true)
    }

    fn delegation_drop_queued(&self, thread_id: ThreadId) {
        self.inner.delegation.pending.lock().unwrap_or_else(|error| error.into_inner()).remove(&thread_id);
        if let Ok(queued) = self.inner.store.queue_list(Some(thread_id)) {
            for message in queued {
                if let Err(error) = self.remove_queued(thread_id, message.id) {
                    tracing::debug!(%thread_id, %error, "queued message already started or removed");
                }
            }
        }
    }

    // ---- restart recovery ----

    /// Mark every delegation that was running when the daemon stopped as
    /// interrupted, then re-send every outcome that never reached its parent
    /// (`parent_notified` false: it was still in the debounce window or queued
    /// nowhere when the daemon went down), all through the normal batch.
    pub(super) fn delegation_recover_after_restart(&self) -> Result<()> {
        let threads = self.inner.store.threads_list(None, true)?;
        for thread in &threads {
            if !thread.delegation.as_ref().is_some_and(|info| info.status == DelegationStatus::Running) {
                continue;
            }
            let result = self.last_assistant_text(thread.id, None, None);
            // Its quota wait does not resume it after this: the receipt
            // below is the one delivery, and no stale wait stays armed.
            let _ = self.cancel_account_wait(thread.id, "Stopped waiting for the limit to reset.");
            self.delegation_update(thread.id, |info| {
                if info.status != DelegationStatus::Running {
                    return false;
                }
                info.status = DelegationStatus::Interrupted;
                // A held quota receipt keeps its classification and its
                // note; the restart is not a generic failure.
                if info.terminal_reason.is_none() || info.error.is_none() {
                    info.error = Some("interrupted by a Koko restart".into());
                }
                info.result = result.clone();
                info.completed_at = Some(Utc::now());
                info.parent_notified = false;
                true
            })?;
        }
        for thread in self.inner.store.threads_list(None, true)? {
            let Some(info) = thread.delegation.as_ref() else { continue };
            if info.status == DelegationStatus::Running || info.parent_notified {
                continue;
            }
            if let Some(item) = agent_result_item(&thread) {
                self.delegation_push_result(info.parent_thread_id, item);
            }
        }
        Ok(())
    }

    // ---- delegated worktrees ----

    /// Whether the child's worktree can go without losing work: clean, and its
    /// branch merged into the parent's checkout or without commits of its own.
    ///
    /// When the worktree directory is gone, nothing can be said about its files,
    /// so the branch alone decides: it is judged against git (does it exist, is
    /// it an ancestor of the parent's HEAD, does it hold commits beyond
    /// `base_commit`), never assumed empty.
    async fn worktree_disposition(&self, child: &Thread, info: &DelegationInfo) -> Result<WorktreeDisposition> {
        if super::group_git::is_group(child) {
            return self.group_worktree_disposition(child, info).await;
        }
        let dir = child.worktree.as_ref().map(|worktree| worktree.path.clone()).unwrap_or_else(|| child.cwd.clone());
        let branch = info.branch.clone().ok_or_else(|| anyhow!("delegation has no branch"))?;
        let source = self.worktree_source_repo(child, info);
        let missing = !Path::new(&dir).exists();
        // A paused Git operation can report clean while its state, such as a
        // rebase autostash, lives only in the worktree registration. Removing
        // the worktree would discard it, so it is tracked beside `clean` and
        // named in the refusal, never folded into the source state.
        let clean = if missing { true } else { Repo::new(&dir).is_clean().await? };
        let paused = if missing { Vec::new() } else { crate::github::operation_in_progress(Path::new(&dir)).await.into_iter().collect() };
        if missing {
            // Drop the stale registration so git neither lists the dead worktree nor
            // refuses to touch the branch because it looks checked out there.
            if let Err(error) = source.worktree_forget_missing(Path::new(&dir)).await {
                tracing::debug!(%error, "forgetting the missing worktree failed");
            }
        }
        let branch_exists = source.rev_parse(&format!("refs/heads/{branch}")).await.is_ok();
        let (merged, no_work) = if branch_exists {
            let merged = source.branch_landing(&branch, "HEAD").await.map(|landing| landing.is_some()).unwrap_or(false);
            let no_work = match info.base_commit.as_deref() {
                Some(base) => source.is_ancestor(&branch, base).await.unwrap_or(false),
                None => false,
            };
            (merged, no_work)
        } else {
            // Nothing left to protect or to delete.
            (false, true)
        };
        Ok(WorktreeDisposition { dir, clean, paused, merged, no_work, missing, branch_exists })
    }

    /// A group child's member worktrees, each with the parent checkout of that
    /// member (the parent's folder joined with its path, else the original).
    fn group_child_members(&self, child: &Thread, info: &DelegationInfo) -> Vec<(ThreadMember, Repo)> {
        let parent = self.inner.store.thread_get(info.parent_thread_id).ok().flatten();
        child
            .members
            .iter()
            .filter(|m| m.included && m.worktree.is_some())
            .map(|m| {
                let dir = match &parent {
                    Some(parent) if super::group_git::is_group(parent) => super::group_git::member_dir(Path::new(&parent.cwd), &m.path),
                    _ => std::path::PathBuf::from(&m.source_path),
                };
                (m.clone(), Repo::new(dir))
            })
            .collect()
    }

    /// `worktree_disposition` over every member: clean, merged and empty only when each member is.
    async fn group_worktree_disposition(&self, child: &Thread, info: &DelegationInfo) -> Result<WorktreeDisposition> {
        let branch = info.branch.clone().ok_or_else(|| anyhow!("delegation has no branch"))?;
        let dir = child.cwd.clone();
        let missing = !Path::new(&dir).exists();
        let (mut clean, mut merged, mut no_work, mut branch_exists) = (true, true, true, false);
        let mut paused = Vec::new();
        let project = self.inner.store.project_get(child.project_id)?.ok_or_else(|| anyhow!("project not found"))?;
        let copied = super::group_git::copied_entries(&project);
        // Files beside the member worktrees and edited copies are in no repository.
        if !missing && !super::group_git::container_leftovers(child, &project).await?.is_empty() {
            clean = false;
        }
        for (member, source) in self.group_child_members(child, info) {
            let tree = &member.worktree.as_ref().unwrap().path;
            if Path::new(tree).exists() {
                clean &= super::group_git::member_status(&member, child, &copied).await?.is_empty();
                if let Some(operation) = crate::github::operation_in_progress(Path::new(tree)).await {
                    paused.push(format!("{operation} in {}", member.name));
                }
            } else if let Err(error) = source.worktree_forget_missing(Path::new(tree)).await {
                tracing::debug!(%error, "forgetting the missing worktree failed");
            }
            if source.rev_parse(&format!("refs/heads/{branch}")).await.is_ok() {
                branch_exists = true;
                merged &= source.branch_landing(&branch, "HEAD").await.map(|landing| landing.is_some()).unwrap_or(false);
                no_work &= match member.base_commit.as_deref() {
                    Some(base) => source.is_ancestor(&branch, base).await.unwrap_or(false),
                    None => false,
                };
            }
        }
        if !branch_exists {
            merged = false;
        }
        Ok(WorktreeDisposition { dir, clean, paused, merged, no_work, missing, branch_exists })
    }

    /// The parent's checkout, whose HEAD decides whether a child branch is merged.
    fn worktree_source_repo(&self, child: &Thread, info: &DelegationInfo) -> Repo {
        let cwd = self
            .inner
            .store
            .thread_get(info.parent_thread_id)
            .ok()
            .flatten()
            .map(|parent| parent.cwd)
            .or_else(|| self.inner.store.project_get(child.project_id).ok().flatten().map(|project| project.path))
            .unwrap_or_else(|| child.cwd.clone());
        Repo::new(cwd)
    }

    /// Remove the worktree (and the branch when merged or empty) and record `removed`.
    async fn remove_delegated_worktree(
        &self,
        child: &Thread,
        info: &DelegationInfo,
        state: &WorktreeDisposition,
        force: bool,
    ) -> Result<()> {
        // The child's last "after" snapshot may still be reading the worktree.
        let _checkpoint = self.checkpoint_lock(child.id).lock_owned().await;
        if super::group_git::is_group(child) {
            let project = self.inner.store.project_get(child.project_id)?.ok_or_else(|| anyhow!("project not found"))?;
            // Even a forced removal keeps what no repository holds.
            let leftovers = super::group_git::container_leftovers(child, &project).await?;
            self.preserve_leftovers(child.id, Path::new(&state.dir), &leftovers)?;
            let copied = super::group_git::copied_entries(&project);
            // Nested member worktrees go before the group folder's own.
            for (member, source) in self.group_child_members(child, info).into_iter().rev() {
                let tree = &member.worktree.as_ref().unwrap().path;
                if Path::new(tree).exists() {
                    if member.path == "." {
                        // Koko's untracked copies would make git refuse to remove it.
                        super::group_git::drop_copies(Path::new(tree), &copied).await;
                    }
                    source.worktree_remove(Path::new(tree), force).await?;
                } else if let Err(error) = source.worktree_forget_missing(Path::new(tree)).await {
                    tracing::debug!(%error, "forgetting the missing worktree failed");
                }
                if let Some(branch) = info.branch.as_deref().filter(|_| state.merged || state.no_work) {
                    // A merged member re-proves its landing per repository; a
                    // seed-only member keeps the verified-empty force delete.
                    let deleted = if state.merged {
                        source.delete_branch_landed(branch, "HEAD").await.map(|_| ())
                    } else {
                        source.delete_branch(branch, true).await
                    };
                    if let Err(error) = deleted {
                        tracing::debug!(%branch, %error, "delegation branch could not be deleted");
                    }
                }
            }
            if Path::new(&state.dir).exists() {
                std::fs::remove_dir_all(&state.dir)?;
            }
            self.delegation_update(child.id, |info| {
                info.worktree_state = Some(WorktreeState::Removed);
                true
            })?;
            return Ok(());
        }
        let source = self.worktree_source_repo(child, info);
        if !state.missing {
            source.worktree_remove(Path::new(&state.dir), force).await?;
        }
        if state.missing
            && let Err(error) = source.worktree_forget_missing(Path::new(&state.dir)).await
        {
            tracing::debug!(%error, "forgetting the missing worktree failed");
        }
        if let Some(branch) = info.branch.as_deref().filter(|_| state.branch_exists) {
            if state.merged {
                if let Err(error) = source.delete_branch_landed(branch, "HEAD").await {
                    tracing::debug!(%branch, %error, "merged delegation branch could not be deleted");
                }
            } else if state.no_work {
                // Verified above: the branch tip is reachable from base_commit, so it holds
                // nothing but the seed, which only copies the parent's own changes.
                if let Err(error) = source.delete_branch(branch, true).await {
                    tracing::debug!(%branch, %error, "empty delegation branch could not be deleted");
                }
            }
        }
        self.delegation_update(child.id, |info| {
            info.worktree_state = Some(WorktreeState::Removed);
            true
        })?;
        Ok(())
    }

    /// Archive trigger: remove the worktree when safe, else mark it kept.
    pub(super) async fn delegation_cleanup_on_archive(&self, thread_id: ThreadId) {
        if let Err(error) = self.cleanup_worktree(thread_id, true).await {
            tracing::warn!(%thread_id, %error, "delegated worktree cleanup failed");
        }
    }

    /// Parent-turn trigger: remove worktrees of finished children whose work is merged.
    async fn delegation_cleanup_children(&self, parent_id: ThreadId) {
        let Ok(children) = self.inner.store.delegation_children(parent_id) else { return };
        for child in children {
            let eligible = child.delegation.as_ref().is_some_and(|info| {
                info.workspace == DelegationWorkspace::Worktree
                    && info.status != DelegationStatus::Running
                    && info.worktree_state == Some(WorktreeState::Active)
            });
            if eligible && let Err(error) = self.cleanup_worktree(child.id, false).await {
                tracing::debug!(thread_id = %child.id, %error, "delegated worktree cleanup skipped");
            }
        }
    }

    async fn cleanup_worktree(&self, thread_id: ThreadId, mark_kept: bool) -> Result<()> {
        let Some(child) = self.inner.store.thread_get(thread_id)? else { return Ok(()) };
        let Some(info) = child.delegation.clone() else { return Ok(()) };
        if info.workspace != DelegationWorkspace::Worktree
            || !matches!(info.worktree_state, Some(WorktreeState::Active | WorktreeState::Kept))
        {
            return Ok(());
        }
        let state = self.worktree_disposition(&child, &info).await?;
        if state.clean && state.paused.is_empty() && (state.merged || state.no_work) {
            self.remove_delegated_worktree(&child, &info, &state, false).await
        } else {
            if mark_kept && info.worktree_state != Some(WorktreeState::Kept) {
                self.delegation_update(thread_id, |info| {
                    info.worktree_state = Some(WorktreeState::Kept);
                    true
                })?;
            }
            Ok(())
        }
    }

    /// `delegations.worktree_remove`: remove a delegated child's worktree.
    /// Without `force` it must be clean and merged (or empty); the branch is
    /// deleted only when merged.
    pub async fn delegation_worktree_remove(&self, thread_id: ThreadId, force: bool) -> Result<Thread> {
        let child = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread not found"))?;
        let info = child.delegation.clone().ok_or_else(|| anyhow!("This thread is not a delegated agent."))?;
        ensure!(info.workspace == DelegationWorkspace::Worktree, "This agent works in the shared checkout; it has no worktree to remove.");
        ensure!(info.status != DelegationStatus::Running, "This agent is still running. Stop it first, then remove its worktree.");
        if info.worktree_state == Some(WorktreeState::Removed) {
            return Ok(child);
        }
        let state = self.worktree_disposition(&child, &info).await?;
        if !force && !(state.clean && state.paused.is_empty() && (state.merged || state.no_work)) {
            let mut reasons = Vec::new();
            if !state.clean {
                reasons.push("uncommitted changes".to_string());
            }
            if !(state.merged || state.no_work) {
                reasons.push("commits that are not merged yet".to_string());
            }
            reasons.extend(state.paused.iter().map(|paused| format!("a paused {paused}")));
            if state.paused.is_empty() {
                bail!("This worktree has {}. Merge the branch, or remove it anyway to discard that work.", reasons.join(" or "));
            }
            bail!(
                "This worktree has {}. End the paused operation first, or remove it anyway to discard that work, including the paused state and any autostash it holds.",
                reasons.join(", ")
            );
        }
        self.remove_delegated_worktree(&child, &info, &state, force).await?;
        self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread not found"))
    }
}

struct WorktreeDisposition {
    dir: String,
    clean: bool,
    /// Paused Git operations keeping the worktree, named for the refusal:
    /// `rebase`, or `rebase in api` for a group member.
    paused: Vec<String>,
    merged: bool,
    no_work: bool,
    missing: bool,
    /// Whether the delegation's branch still exists in the parent's repository.
    branch_exists: bool,
}

/// The error a send gets when the child's worktree is already gone.
pub(super) fn worktree_removed_error() -> anyhow::Error {
    anyhow!("This agent's worktree was removed. Delegate the follow-up again with a full brief.")
}
