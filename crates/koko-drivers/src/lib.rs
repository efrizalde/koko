//! Native drivers for coding agents.
//!
//! Each provider gets its own module speaking that provider's own protocol.
//! The daemon only sees [`AgentDriver`] and [`AgentSession`]: it spawns a
//! session per thread, feeds it user messages, answers permission requests,
//! and turns [`DriverEvent`]s into persisted thread events.

pub mod account_auth;
mod acp;
pub mod acp_agent;
pub mod antigravity;
pub mod binary;
pub mod catastrophic;
pub mod coordinator_mcp;
#[cfg(test)]
mod test_process;
#[cfg(test)]
pub(crate) mod test_support {
    use koko_protocol::*;
    use uuid::Uuid;

    /// A user message holding one thread message and one results batch.
    pub fn orchestration_message() -> UserMessage {
        UserMessage {
            parts: vec![
                ContentPart::Text { text: "intro".into() },
                ContentPart::ThreadMessage {
                    message_id: Uuid::nil(),
                    from_thread_id: None,
                    from_title: "Koko".into(),
                    purpose: ThreadMessagePurpose::Warning,
                    reply_to: None,
                    body: "stop editing a.rs".into(),
                },
                ContentPart::AgentResults { items: Vec::new() },
            ],
        }
    }

    pub const MARKERS: [&str; 3] = ["Message from Koko · warning", "stop editing a.rs", "Results from 0 delegated agent(s):"];

    pub fn assert_flattened(text: &str) {
        for marker in MARKERS {
            assert!(text.contains(marker), "missing `{marker}` in `{text}`");
        }
    }
}
pub mod claude;
mod claude_catalog;
mod claude_config;
pub mod claude_context;
pub mod claude_integrations;
mod claude_plugin;
pub mod codex;
pub mod codex_integrations;
pub mod cursor;
pub mod diagnostics;
pub mod edit_paths;
pub mod failure;
pub mod grok;
pub mod latest;
pub mod login_lend;
pub mod login_recipes;
pub mod login_refresh;
pub mod mcp_apps;
pub mod models;
pub mod muse;
mod ndjson;
pub mod no_browser;
pub mod omp_profile;
pub mod opencode;
#[cfg(test)]
mod permission_matrix_tests;
pub mod pi;
pub mod process_tree;
pub mod registry;
pub mod sessions;
pub mod update;

use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::path::PathBuf;

use async_trait::async_trait;
use koko_protocol::*;
use serde_json::Value;
use tokio::sync::mpsc;

#[derive(Debug, thiserror::Error)]
pub enum DriverError {
    #[error("{0} isn’t installed or isn’t on PATH")]
    BinaryNotFound(String),
    #[error("provider version {found} is older than required {required}")]
    VersionTooOld { found: String, required: String },
    #[error("provider process exited: {0}")]
    ProcessExited(String),
    #[error("protocol error: {0}")]
    Protocol(String),
    /// The message was written to the provider process but no acknowledgement
    /// arrived (a timeout, or the process exited while Koko waited). It may
    /// already have run, so nothing may resend it automatically and clients
    /// offer no one-click retry. A definite rejection is never this.
    #[error("{0}")]
    OutcomeUnknown(String),
    #[error("unsupported: {0}")]
    Unsupported(String),
    /// The running turn could not accept this steering message; deliver it as a normal follow-up instead.
    #[error("steering was not accepted for the running turn; deliver as a follow-up instead")]
    SteerFallback,
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error(transparent)]
    Other(#[from] anyhow::Error),
    /// A failure the driver has already put into words: `problem` is what clients show, `detail` the
    /// technical text behind Show details.
    #[error("{detail}")]
    Problem { detail: String, problem: Box<koko_protocol::rpc::Problem> },
}

impl DriverError {
    /// Whether a failed start is worth retrying after a short backoff: the
    /// process died or the handshake broke before a session existed, so a
    /// fresh attempt can succeed. A missing or too-old binary, an unsupported
    /// request and a failure already explained to the person will fail the
    /// same way every time, so those surface at once.
    pub fn is_transient_start(&self) -> bool {
        match self {
            DriverError::ProcessExited(_) | DriverError::Protocol(_) => true,
            DriverError::Io(error) => !matches!(error.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::PermissionDenied),
            // A process that started on a broken or stale model catalog can
            // succeed when rebuilt; the caller's attempt bound still applies,
            // so a genuinely unknown model surfaces after it.
            DriverError::Unsupported(text) => failure::is_model_catalog_failure(text),
            DriverError::Problem { detail, .. } => failure::is_model_catalog_failure(detail),
            DriverError::Other(error) => failure::is_model_catalog_failure(&format!("{error:#}")),
            _ => false,
        }
    }

    /// A failure with its own `problem`; the error's text is the problem's detail.
    pub fn problem(problem: koko_protocol::rpc::Problem) -> Self {
        Self::Problem { detail: problem.detail.clone().unwrap_or_default(), problem: Box::new(problem) }
    }
}

impl From<koko_protocol::rpc::Problem> for DriverError {
    fn from(problem: koko_protocol::rpc::Problem) -> Self {
        Self::problem(problem)
    }
}

/// [`AgentSession::steer`]'s answer for a harness that takes no input during a turn.
pub(crate) const NO_STEERING: &str = "This harness does not support input during a turn. Queue your message or try again when it finishes.";
/// [`AgentSession::compact`]'s answer for a harness without manual compaction.
pub(crate) const NO_COMPACTION: &str = "This harness does not expose manual compaction. Automatic compaction remains available.";

pub type Result<T> = std::result::Result<T, DriverError>;

/// What a failed attempt still cost, when the harness reported it. Carried
/// with the failure so a recovery that continues the same turn settles it
/// exactly once, with the continuation's own usage.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct TurnAccounting {
    pub usage: Usage,
    pub cost_usd: Option<f64>,
    pub duration_ms: u64,
    /// The attempt ended early or was refused, so these figures are partial.
    pub partial: bool,
}

impl DriverEvent {
    /// A failed turn of `kind` with the harness's own `error` text, classified when Koko can name the cause.
    pub fn turn_failed(kind: ProviderKind, error: impl Into<String>) -> Self {
        let error = error.into();
        let problem = failure::classify(kind, &error);
        Self::TurnFailed { error, problem, accounting: None }
    }

    /// A failed turn whose attempt still reported usage and cost.
    pub fn turn_failed_with_accounting(kind: ProviderKind, error: impl Into<String>, accounting: TurnAccounting) -> Self {
        let error = error.into();
        let problem = failure::classify(kind, &error);
        Self::TurnFailed { error, problem, accounting: Some(Box::new(accounting)) }
    }
}

/// Read-only context used while discovering a provider's installed
/// capabilities and effective defaults.
///
/// Provider catalogs are not always machine-global. Claude Code, for example,
/// layers user, project, local, managed, and environment settings. Keeping the
/// context here lets each native driver follow its own harness semantics.
#[derive(Debug, Clone, Default)]
pub struct ProbeContext {
    pub binary: Option<PathBuf>,
    pub cwd: Option<PathBuf>,
    pub env: BTreeMap<String, String>,
}

/// Everything a driver needs to start (or resume) a provider session.
#[derive(Debug, Clone)]
pub struct SessionConfig {
    pub cwd: PathBuf,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub permission_mode: PermissionMode,
    /// Optional daemon-owned tool bridge for this provider session.
    ///
    /// The bridge is deliberately session-scoped.  A driver may expose it
    /// through the provider's native MCP or dynamic-tool mechanism, but must
    /// never turn the opaque credential into a general daemon credential or
    /// interpolate it into a shell prompt.
    pub native_tool_bridge: Option<NativeToolBridge>,
    /// Resume this provider session instead of starting fresh.
    pub resume_session_id: Option<String>,
    /// The resumed conversation never received Koko's instructions block (it
    /// began with the guide off, under an older Koko, or outside Koko). A
    /// harness without a system channel (Cursor) sends the block once more.
    pub resume_lacks_instructions: bool,
    /// When resuming, fork into a new provider session (used by rewind).
    pub fork: bool,
    /// When forking, drop everything after this point in the provider conversation.
    pub rewind: Option<RewindPoint>,
    /// Absolute path to the provider binary; `None` means look up on PATH.
    pub binary: Option<PathBuf>,
    pub env: HashMap<String, String>,
    /// Koko's compaction settings for this session, mapped to the harness's own.
    pub compaction: CompactionLaunch,
    /// Folders outside `cwd` the session may use (#997). The daemon only sends these to a
    /// harness [`supports_additional_dirs`] names, and never a read-only one in Full access.
    pub additional_dirs: Vec<AdditionalDir>,
}

/// One additional folder of a session: readable always, writable only when `writable`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdditionalDir {
    pub path: PathBuf,
    pub writable: bool,
}

/// Whether a harness can be handed folders outside its working directory and keep a
/// read-only one read-only: Claude Code (`--add-dir` plus edit deny rules) and Codex
/// (extra sandbox writable roots; its sandbox reads anywhere). Every other harness
/// would either not see the folders or write to all of them.
pub fn supports_additional_dirs(kind: ProviderKind) -> bool {
    matches!(kind, ProviderKind::ClaudeCode | ProviderKind::Codex)
}

/// Compaction settings a driver applies at launch, through the harness's own
/// flag, environment or inline config; never by editing the user's config files.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CompactionLaunch {
    /// Context size at which the harness compacts on its own. `None` keeps its default.
    pub auto_compact_tokens: Option<u64>,
    /// Answer Claude Code's "compact when you return" offer with "Don't ask
    /// again" instead of asking the user ("Compact idle threads: Never").
    pub decline_resume_prompt: bool,
    /// Labs, "Compact in the background" is on for this harness. Codex and
    /// OpenCode 2.3.1+ then compact beside the turn by themselves; Claude Code
    /// stops writing its own background summary while Koko prepares one.
    pub background: bool,
}

/// Recent-history amount to keep verbatim when a harness's default would
/// starve a small window: at or below the compaction trigger line, keeping
/// the default leaves no room for a summary plus usable output, so the next
/// request dies on the output limit and dies again on retry. Half the
/// trigger line (floored, at least 1K once the trigger allows it) keeps the
/// latest tool result in the retained tail while older history summarizes.
/// `None` when the trigger clears the default: large windows are unchanged.
/// The explanation a model refusal block carries. A refusal is assistant
/// prose the person can act on, so every translation path delivers it
/// through the normal text channel, in source order, exactly like a text
/// block; the wording rides in `refusal`, or in `text` on paths that
/// normalize the field name. `None` for any other block.
pub(crate) fn refusal_block_text(block: &Value) -> Option<&str> {
    if block.get("type").and_then(Value::as_str) != Some("refusal") {
        return None;
    }
    block.get("refusal").and_then(Value::as_str).or_else(|| block.get("text").and_then(Value::as_str))
}

/// The prose an assistant content block carries: ordinary text, or a
/// refusal's explanation ([`refusal_block_text`]).
pub(crate) fn assistant_block_text(block: &Value) -> Option<&str> {
    match block.get("type").and_then(Value::as_str) {
        Some("text") => block.get("text").and_then(Value::as_str),
        _ => refusal_block_text(block),
    }
}

/// The identity a retry notice merges under when the harness reports a
/// reason but no attempt or wait: repeats of the same reason fold into one
/// row, a changed reason starts a new one. Nothing is guessed.
pub(crate) fn retry_notice_data(reason: &str) -> Value {
    let key: String = reason.lines().map(str::trim).find(|line| !line.is_empty()).unwrap_or(reason).chars().take(120).collect();
    serde_json::json!({ "kind": "provider_retry", "key": key })
}

pub(crate) fn scaled_keep_recent(trigger_tokens: u64, default_keep_tokens: u64) -> Option<u64> {
    if trigger_tokens == 0 || trigger_tokens > default_keep_tokens {
        return None;
    }
    let half = trigger_tokens / 2;
    Some(if trigger_tokens >= 4096 { half.max(1024) } else { half }.min(default_keep_tokens))
}

#[cfg(test)]
mod refusal_block_tests {
    use serde_json::json;

    #[test]
    fn a_refusal_block_carries_its_explanation_as_prose() {
        assert_eq!(
            super::assistant_block_text(&json!({ "type": "refusal", "refusal": "I can't help with that." })),
            Some("I can't help with that.")
        );
        assert_eq!(
            super::assistant_block_text(&json!({ "type": "refusal", "text": "Try asking another way." })),
            Some("Try asking another way.")
        );
        assert_eq!(super::assistant_block_text(&json!({ "type": "text", "text": "hello" })), Some("hello"));
        assert_eq!(super::assistant_block_text(&json!({ "type": "thinking", "thinking": "hm" })), None);
        assert_eq!(super::refusal_block_text(&json!({ "type": "text", "refusal": "no" })), None);
    }
}

#[cfg(test)]
mod scaled_keep_recent_tests {
    #[test]
    fn only_a_trigger_at_or_below_the_default_scales_keep_recent_down() {
        // Small window: trigger 16K, default keep 20K would starve output.
        assert_eq!(super::scaled_keep_recent(16_384, 20_000), Some(8192));
        assert_eq!(super::scaled_keep_recent(20_000, 20_000), Some(10_000));
        // Large windows keep the harness default untouched.
        assert_eq!(super::scaled_keep_recent(20_001, 20_000), None);
        assert_eq!(super::scaled_keep_recent(900_000, 20_000), None);
        assert_eq!(super::scaled_keep_recent(0, 20_000), None);
        // Bounded below so the latest tool result still fits the tail.
        assert_eq!(super::scaled_keep_recent(4096, 20_000), Some(2048));
        assert_eq!(super::scaled_keep_recent(2048, 20_000), Some(1024));
    }
}

/// Who prepares a compaction in the background for a live session.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum BackgroundCompaction {
    /// Koko prepares a compacted copy of the session and switches to it.
    #[default]
    Koko,
    /// The harness compacts beside the turn and swaps the result in itself
    /// (Codex's async compaction, OpenCode 2.3.1+), so Koko prepares no copy.
    Native,
    /// The user's own harness settings turn background summaries off
    /// (Claude Code's `precomputeCompactionEnabled: false`), so Koko prepares none.
    OptedOut,
}

/// A provider-neutral description of tools that the daemon is willing to
/// expose to one live provider session.
///
/// `endpoint` is optional because Codex app-server can carry the same tool
/// definitions as experimental dynamic tools over its existing JSON-RPC
/// transport.  MCP-capable providers use the endpoint and authorization
/// fields.  The authorization value must be an opaque, per-session capability
/// issued by the daemon; it must not be the daemon's normal client token.
#[derive(Clone, PartialEq)]
pub struct NativeToolBridge {
    pub server_name: String,
    pub endpoint: Option<String>,
    pub authorization: Option<String>,
    /// The `koko` CLI of the daemon's own build, for a stdio MCP server (`koko mcp-bridge`)
    /// a driver can offer when the agent cannot use the HTTP endpoint. `None` when the
    /// daemon could not locate its CLI; drivers then have no stdio fallback.
    pub stdio_command: Option<PathBuf>,
    /// Role and bounded project context: a project Coordinator's lead instructions
    /// and the project brief and notes index for threads that carry them. Threads
    /// without either leave this unset.
    pub coordinator_instructions: Option<String>,
    /// Koko's "Working in Koko" guide, rendered from this session's tools.
    /// Every thread may carry one; it is independent of the coordinator role.
    pub guide: Option<String>,
    pub tools: Vec<NativeToolDefinition>,
    pub restrictions: NativeToolRestrictions,
}

impl fmt::Debug for NativeToolBridge {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("NativeToolBridge")
            .field("server_name", &self.server_name)
            .field("endpoint", &self.endpoint)
            .field("authorization", &self.authorization.as_ref().map(|_| "<redacted>"))
            .field("stdio_command", &self.stdio_command)
            .field("coordinator_instructions", &self.coordinator_instructions.as_ref().map(|_| "<coordinator-scoped>"))
            .field("guide", &self.guide.as_ref().map(String::len))
            .field("tools", &self.tools)
            .field("restrictions", &self.restrictions)
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct NativeToolDefinition {
    pub name: String,
    pub description: String,
    /// JSON Schema object accepted by the provider's native tool protocol.
    pub input_schema: Value,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NativeToolRestrictions {
    /// Explicitly allowed third-party MCP server configurations. Never applied to regular threads.
    pub allowed_mcp_servers: BTreeMap<String, Value>,
    /// If non-empty, only these bridge tool names may be exposed.
    pub allowed_tools: Vec<String>,
    /// Bridge tool names to omit even when present in `allowed_tools` or in
    /// the bridge's tool list. Provider-specific built-in names are handled
    /// by each driver's native restriction mechanism.
    pub denied_tools: Vec<String>,
    /// The coordinator policy requires the provider to enforce the restriction
    /// at the native tool boundary.  Drivers return an explicit unsupported
    /// error when their harness cannot do that.
    pub require_enforcement: bool,
    /// With `require_enforcement`, keep the harness's read-only built-in tools
    /// (reading, searching and listing files, and web lookups where the harness
    /// has them) instead of switching every built-in tool off. Never a shell or
    /// an editor. Ignored without `require_enforcement`.
    pub allow_read_only_builtins: bool,
}

impl NativeToolRestrictions {
    /// Whether a bridge tool of this name may be exposed under these restrictions.
    pub fn permits(&self, name: &str) -> bool {
        (self.allowed_tools.is_empty() || self.allowed_tools.iter().any(|allowed| allowed == name))
            && !self.denied_tools.iter().any(|denied| denied == name)
    }
}

impl NativeToolBridge {
    /// The system or developer text a provider receives: the guide, then a
    /// coordinator's role. Deterministic, so the provider's prefix stays cacheable.
    pub fn provider_instructions(&self) -> Option<String> {
        match (self.guide.as_deref(), self.coordinator_instructions.as_deref()) {
            (Some(guide), Some(role)) => Some(format!("{guide}\n{role}")),
            (Some(text), None) | (None, Some(text)) => Some(text.to_owned()),
            (None, None) => None,
        }
    }

    /// The guide for the first prompt of a harness that has no system channel.
    pub fn guide(&self) -> Option<&str> {
        self.guide.as_deref()
    }

    pub fn tools(&self) -> impl Iterator<Item = &NativeToolDefinition> {
        self.tools.iter().filter(|tool| self.restrictions.permits(&tool.name))
    }

    pub fn has_tool(&self, name: &str) -> bool {
        self.tools().any(|tool| tool.name == name)
    }

    pub fn validate(&self) -> Result<()> {
        if self.restrictions.allowed_mcp_servers.keys().any(|name| !coordinator_mcp::valid_server_name(name) || name == &self.server_name) {
            return Err(DriverError::Unsupported("Choose MCP server names without wildcards or the reserved Koko server name.".into()));
        }
        if self.server_name.is_empty() || self.server_name.len() > 64 {
            return Err(DriverError::Unsupported("native tool bridge has an invalid server name".into()));
        }
        if self.tools.len() > 64 {
            return Err(DriverError::Unsupported("native tool bridge exposes too many tools".into()));
        }
        if self.coordinator_instructions.as_ref().is_some_and(|instructions| instructions.is_empty() || instructions.len() > 64 * 1024) {
            return Err(DriverError::Unsupported("native tool bridge has invalid coordinator instructions".into()));
        }
        if self.guide.as_ref().is_some_and(|guide| guide.is_empty() || guide.len() > 16 * 1024) {
            return Err(DriverError::Unsupported("native tool bridge has an invalid guide".into()));
        }
        for tool in &self.tools {
            if tool.name.is_empty()
                || tool.name.len() > 128
                || !tool.name.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
                || !tool.input_schema.is_object()
            {
                return Err(DriverError::Unsupported(format!("native tool bridge has invalid tool `{}`", tool.name)));
            }
        }
        if self.endpoint.is_some() != self.authorization.is_some() {
            return Err(DriverError::Unsupported("native tool bridge endpoint and authorization must be provided together".into()));
        }
        Ok(())
    }
}

/// Provider-side identifiers of a turn boundary, recorded when the turn completed.
#[derive(Debug, Clone, Default)]
pub struct TurnAnchors {
    /// Provider id of the turn being dropped (Codex turn id, OpenCode user message id, Claude user uuid).
    pub turn_id: Option<String>,
    /// Provider id of the last entry of the previous turn (Claude: last assistant uuid).
    pub previous_end: Option<String>,
}

/// Where to cut the conversation when forking for a rewind.
#[derive(Debug, Clone)]
pub struct RewindPoint {
    /// Anchors of the first turn to drop.
    pub drop_from: TurnAnchors,
    /// Anchors of the last turn to keep, if any.
    pub keep_through: Option<TurnAnchors>,
}

/// Provider-normalized task metadata. The daemon adds Koko thread/turn ids
/// and durable timestamps before publishing it.
#[derive(Debug, Clone)]
pub struct DriverRuntimeTask {
    pub id: String,
    pub kind: RuntimeTaskKind,
    pub status: RuntimeTaskStatus,
    pub title: String,
    pub detail: Option<String>,
    pub provider_type: Option<String>,
    pub parent_id: Option<String>,
    pub tool_call_id: Option<String>,
    pub provider_thread_id: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub backgrounded: bool,
    pub last_tool_name: Option<String>,
    pub usage: Option<Usage>,
    pub stats: RuntimeTaskStats,
    pub capabilities: RuntimeTaskCapabilities,
}

pub(crate) fn background_command_label(command: &str) -> &str {
    let mut lines = command.lines();
    let first = lines.next().unwrap_or_default();
    let delimiter = match first.trim() {
        "@'" => "'@",
        "@\"" => "\"@",
        _ => return first,
    };
    lines
        .find_map(|line| line.strip_prefix(delimiter))
        .and_then(|tail| tail.trim_start().strip_prefix('|'))
        .map(str::trim)
        .filter(|label| !label.is_empty())
        .unwrap_or("PowerShell here-string")
}

#[derive(Debug, Clone, Default)]
pub struct DriverRuntimeTaskUpdate {
    pub title: Option<String>,
    pub id: String,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub status: Option<RuntimeTaskStatus>,
    pub detail: Option<String>,
    pub backgrounded: Option<bool>,
    pub last_tool_name: Option<String>,
    pub usage: Option<Usage>,
    pub stats: Option<RuntimeTaskStats>,
    pub capabilities: Option<RuntimeTaskCapabilities>,
}

impl DriverRuntimeTaskUpdate {
    pub fn status(id: impl Into<String>, status: RuntimeTaskStatus) -> Self {
        Self { id: id.into(), status: Some(status), ..Self::default() }
    }
}

/// Final outcome of an asynchronous mid-turn steering message.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SteerOutcome {
    Delivered,
    RevertToFollowup,
}

/// The model-facing sentence for an approval that ended without the user, from
/// the fixed reason the daemon records for it. `None` for the user's own
/// decline (their note, or no note): that is a decline, and reads as one.
/// Internal review text never passes through here; only the conclusion does.
pub fn approval_end_message(reason: Option<&str>) -> Option<&'static str> {
    Some(match reason?.trim() {
        "timed out" => "The approval timed out with nobody confirming. The tool did not run. Do not retry automatically.",
        "turn ended" | "the turn ended" => "The turn ended before the user answered. The tool did not run.",
        "daemon restarted" => "Koko restarted before the user answered. The tool did not run.",
        "withdrawn by provider" => "The approval was withdrawn before the user answered. The tool did not run.",
        "no active turn" => "No confirmation surface was available for this approval. The tool did not run.",
        "forked before it was answered" => "The approval ended when the chat was forked before the user answered. The tool did not run.",
        "command exited" => "The command exited before the user answered. The tool did not run.",
        "auto-blocked" | "blocked by automatic review" => {
            "Automatic review blocked this call. The user did not decline it. The tool did not run. Do not retry automatically."
        }
        "host released" | "thread archived" => {
            "Koko released this approval before the user answered. The tool did not run. Do not retry automatically."
        }
        "system abort" | "system-aborted" | "aborted by the system" => {
            "The system aborted this approval before the user answered. The tool did not run. Do not retry automatically."
        }
        // The daemon's unattended schedule refusal is already the model-facing
        // sentence; keep it verbatim instead of reading it as a user note.
        "Nobody is available to grant permission in this unattended scheduled run. Do not retry this, ask again, or work around it; stop and report that permission is needed." => {
            "Nobody is available to grant permission in this unattended scheduled run. Do not retry this, ask again, or work around it; stop and report that permission is needed."
        }
        "Koko is collecting a handoff; tools are not available." => {
            "Koko is collecting a handoff; tools are not available. The tool did not run."
        }
        _ => return None,
    })
}

/// The tool-result status for a denied approval, keeping its true cause: a
/// timeout is `timed_out`, any other ending nobody answered is `cancelled`,
/// and only the user's own decline (their note, or no note) is `declined`.
/// Card tools report this instead of reading every denial as a refusal.
pub fn approval_deny_status(reason: Option<&str>) -> &'static str {
    match reason.map(str::trim) {
        Some("timed out") => "timed_out",
        _ if approval_end_message(reason).is_some() => "cancelled",
        _ => "declined",
    }
}

/// Normalized stream of what a provider is doing. Ordered per session.
#[derive(Debug, Clone)]
pub enum DriverEvent {
    /// A native child's PreToolUse callback accepted exactly this queued input.
    SubagentMessageDelivered {
        task_id: String,
        message_id: String,
    },
    /// A steering message that returned pending has now either been injected
    /// into the running turn or reverted to a follow-up.
    SteerSettled {
        steer_id: String,
        outcome: SteerOutcome,
    },
    /// Root provider inference began, possibly after a background notification
    /// with no new user message. Repeated signals within a turn are harmless.
    ResponseStarted,
    /// A provider response ended while explicit input remains queued. Keep the
    /// turn active, but start a new logical root message for the next response.
    ResponseBoundary,
    /// Provider reported its session id and effective model.
    SessionBound {
        session_id: String,
        model: Option<String>,
    },
    /// Text of an assistant message. A non-root `origin` (its `task_id` may be
    /// the runtime task id, the provider thread id or the launching tool call
    /// id) marks a subagent's own prose: the daemon routes it to that
    /// subagent's thread and never to the parent transcript.
    TextDelta {
        message_id: String,
        origin: EventOrigin,
        delta: String,
    },
    ImageReceived {
        id: String,
        origin: EventOrigin,
        source: String,
    },
    ThinkingDelta {
        message_id: String,
        origin: EventOrigin,
        delta: String,
    },
    /// The provider closed a reasoning block. Text or tool calls may follow in
    /// the same message; without this the reasoning looks live until they do.
    ThinkingCompleted {
        message_id: String,
        origin: EventOrigin,
    },
    /// Full text of an assistant message once the provider finalizes it.
    AsyncQuestions(koko_protocol::AsyncQuestionRequest),
    MessageCompleted {
        message_id: String,
        origin: EventOrigin,
        text: String,
        thinking: Option<String>,
    },
    ToolStarted(ToolCall),
    /// Incremental output from a running tool (command stdout, patch progress).
    ToolOutputDelta {
        tool_call_id: String,
        delta: String,
    },
    ToolCompleted {
        tool_call_id: String,
        output: Value,
        is_error: bool,
    },
    /// The completed MCP tool call opened an MCP App (SEP-1865). The daemon reads `resource_uri`
    /// through `AgentSession::mcp_app_read` and snapshots the document with the thread.
    McpAppFound {
        tool_call_id: String,
        server: String,
        tool: String,
        resource_uri: String,
    },
    /// The prompt a native subagent was launched with. Sent before or right
    /// after its `RuntimeTaskStarted`; it becomes the first message of the
    /// subagent's own thread. `task_id` is the runtime task id.
    SubagentPrompt {
        task_id: String,
        prompt: String,
    },
    /// An item that belongs only to a subagent's own conversation: the daemon
    /// records it in the subagent's thread and nowhere in the parent's log.
    /// `task_id` is the runtime task id, the provider thread id, or the
    /// launching tool call id. The inner event is a `TextDelta`,
    /// `ThinkingDelta`, `ThinkingCompleted`, `MessageCompleted`, `ToolStarted`,
    /// `ToolOutputDelta` or `ToolCompleted`; its origin and tool `parent_id`
    /// are ignored. Drivers use it for harnesses whose child tool calls were
    /// never part of the parent transcript (Codex, OpenCode). Harnesses whose
    /// child tool calls already nest under the launch row (Claude, Cursor)
    /// keep sending `ToolStarted` with `parent_id` and origin-tagged text
    /// instead, and the daemon mirrors those into the subagent's thread.
    SubagentOnly {
        task_id: String,
        event: Box<DriverEvent>,
    },
    RuntimeTaskStarted(DriverRuntimeTask),
    /// A provider-stable task began another unit of work after previously
    /// reaching a terminal state. Unlike a late progress update, this may
    /// deliberately reactivate the existing runtime-task row.
    RuntimeTaskResumed(DriverRuntimeTaskUpdate),
    RuntimeTaskUpdated(DriverRuntimeTaskUpdate),
    RuntimeTaskCompleted(DriverRuntimeTaskUpdate),
    /// The provider is blocked waiting for `respond_permission`.
    PermissionRequest {
        request_id: String,
        tool_call_id: Option<String>,
        tool_name: String,
        input: Value,
        summary: String,
        suggestions: Vec<Value>,
    },
    /// The provider withdrew a pending permission request (tool was cancelled).
    /// `cause` is the fixed reason it ended without the user (e.g. "timed out"
    /// when nobody confirmed in time), when the driver knows it; the recorded
    /// decision keeps it, so the card never reads as the user declining.
    PermissionWithdrawn {
        request_id: String,
        cause: Option<String>,
    },
    /// The provider is waiting for a result from one of Koko's internal,
    /// read-only app tools. The daemon binds the request to the live session's
    /// owning thread; no client-visible RPC or credential is involved.
    AppToolRequest {
        request_id: String,
        name: String,
        arguments: Value,
    },
    TurnCompleted {
        stop_reason: StopReason,
        usage: Usage,
        cost_usd: Option<f64>,
        duration_ms: u64,
        anchors: TurnAnchors,
        /// The turn ended early or a model refused it: `usage` is partial.
        partial: bool,
    },
    TurnFailed {
        error: String,
        /// What the failure means (signed out, rate limited, offline, ...), when the driver could tell.
        problem: Option<koko_protocol::rpc::Problem>,
        /// Usage and cost the failed attempt reported, when it reported any.
        accounting: Option<Box<TurnAccounting>>,
    },
    SessionMetadata {
        title: Option<String>,
        effort: Option<String>,
    },
    CommandsUpdated(Vec<koko_protocol::ProviderCommand>),
    UsageUpdated(koko_protocol::ProviderUsage),
    Notice {
        level: NoticeLevel,
        text: String,
        data: Option<Value>,
    },
    /// The provider process ended. No further events follow.
    Exited {
        code: Option<i32>,
        error: Option<String>,
    },
}

/// Admission counters for a session whose driver admits provider events
/// synchronously into a bounded queue before the daemon's event pump
/// (#149). Drivers that hand events over an awaited channel return `None`
/// from [`AgentSession::event_ingress`]: their backpressure blocks the
/// producer instead of shedding, so there is nothing to count.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct EventIngressSnapshot {
    pub queued: usize,
    pub queued_bytes: usize,
    pub accepted: u64,
    pub coalesced: u64,
    pub dropped: u64,
    pub evicted: u64,
    pub terminal_overflow: u64,
}

impl EventIngressSnapshot {
    /// Events that never reached the pump: shed normal events, normal
    /// events evicted for a terminal one, and terminal events that could
    /// not be queued at all.
    pub fn lost(&self) -> u64 {
        self.dropped + self.evicted + self.terminal_overflow
    }
}

#[async_trait]
pub trait AgentSession: Send + Sync {
    /// Queue input for this exact active native child. Never write it to root stdin.
    async fn send_subagent_message(&self, _task_id: &str, _message_id: &str, _message: &UserMessage) -> Result<()> {
        Err(DriverError::Unsupported("This harness does not support native subagent messages.".into()))
    }
    /// Queue a user turn. `message_id` is koko's id for the message; drivers that
    /// accept a client-chosen id use it so rewinds can reference the turn.
    async fn send_message(&self, message_id: &str, message: &UserMessage) -> Result<()>;
    /// The ACP idle-progress bound for turns sent after this call (the user's
    /// `acp_idle_limit` setting). The daemon sets it before each turn, so a change
    /// never shortens or removes the bound of a turn already running. Harnesses
    /// that are not ACP keep their own stall handling and ignore it.
    fn set_acp_idle_limit(&self, _limit: AcpIdleLimit) {}
    /// Deliver explicit user input to the current turn without interrupting it.
    async fn steer(&self, _message_id: &str, _message: &UserMessage) -> Result<()> {
        Err(DriverError::Unsupported(NO_STEERING.into()))
    }
    /// Who prepares this session's background compaction.
    fn background_compaction(&self) -> BackgroundCompaction {
        BackgroundCompaction::Koko
    }
    /// Initiate native compaction; report completion through the usual turn events.
    async fn compact(&self) -> Result<()> {
        Err(DriverError::Unsupported(NO_COMPACTION.into()))
    }
    async fn interrupt(&self) -> Result<()>;
    async fn set_permission_mode(&self, mode: PermissionMode) -> Result<()>;
    /// Run the next turn in this interaction mode where the harness has a
    /// native one (its plan mode for `Plan`). The daemon calls it before
    /// each turn and after an approved plan leaves Plan. Harnesses without
    /// a native mode keep Koko's instruction and gate and ignore it; a
    /// native plan the person selected independently is preserved.
    async fn set_interaction_mode(&self, _mode: InteractionMode) -> Result<()> {
        Ok(())
    }
    async fn set_model(&self, model: &str) -> Result<()>;
    async fn set_effort(&self, effort: &str) -> Result<()>;
    async fn respond_permission(&self, request_id: &str, decision: &ApprovalDecision) -> Result<()>;
    /// Return the result of an internal Koko app tool request.
    async fn respond_app_tool(&self, _request_id: &str, _result: std::result::Result<Value, String>) -> Result<()> {
        Err(DriverError::Unsupported("Koko app tools".into()))
    }
    /// MCP Apps: the tools the session's connected `server` lists, in MCP's shape (`name`, `_meta`, `annotations`).
    async fn mcp_app_tools(&self, _server: &str) -> Result<Vec<Value>> {
        Err(DriverError::Unsupported(mcp_apps::NO_MCP_APPS.into()))
    }
    /// MCP Apps: call `tool` on `server` for an app. The result (an MCP `CallToolResult`) stays out of the
    /// model's context. The caller has already asked the user when the tool is not read-only.
    async fn mcp_app_call(&self, _server: &str, _tool: &str, _arguments: Value) -> Result<Value> {
        Err(DriverError::Unsupported(mcp_apps::NO_MCP_APPS.into()))
    }
    /// MCP Apps: read a resource from `server` (an MCP `ReadResourceResult`, `{contents}`).
    async fn mcp_app_read(&self, _server: &str, _uri: &str) -> Result<Value> {
        Err(DriverError::Unsupported(mcp_apps::NO_MCP_APPS.into()))
    }
    /// Stop one provider-owned subagent or background process without
    /// interrupting unrelated work in the parent thread.
    async fn stop_runtime_task(&self, _task: &RuntimeTask) -> Result<()> {
        Err(DriverError::Unsupported("targeted task stop".into()))
    }
    /// Detach a foreground provider task so the parent can continue.
    async fn background_runtime_task(&self, _task: &RuntimeTask) -> Result<()> {
        Err(DriverError::Unsupported("task backgrounding".into()))
    }
    /// Graceful shutdown. The event stream ends with `Exited`.
    async fn close(&self) -> Result<()>;
    /// Whether a driver that tracks checkpoint-level delivery (Cursor SDK) has confirmed
    /// that Koko's in-conversation instructions reached the provider's history.
    /// Returns `None` when the daemon should infer delivery from turn completion.
    fn instructions_delivered(&self) -> Option<bool> {
        None
    }
    /// Whether `steer` may wait asynchronously on the provider or return a
    /// pending steer that settles later via `DriverEvent::SteerSettled`.
    /// Sessions returning `false` execute `steer` while the orchestrator holds
    /// the turn lock so turn completion cannot race the write.
    fn steer_may_pend(&self) -> bool {
        false
    }
    /// Returns whether a steering call with `message_id` that just returned `Ok(())`
    /// is still awaiting provider confirmation and will report its final outcome via
    /// `DriverEvent::SteerSettled`. Consumes the pending marker for `message_id`.
    fn take_pending_steer(&self, _message_id: &str) -> bool {
        false
    }
    /// The outcome a pending steer settled with, once the driver has produced its
    /// `DriverEvent::SteerSettled` (which may still be buffered for the event
    /// consumer). Lets a session torn down mid-turn resolve its pending steers
    /// without waiting for the event stream. Consumes the record.
    fn take_settled_steer(&self, _message_id: &str) -> Option<SteerOutcome> {
        None
    }
    /// The harness process this session owns alone, while it runs. `None` for a host shared by several sessions
    /// (Cursor's per-account host) or a process started per turn. Koko keeps this process and its process group out
    /// of "what a thread started": they stop with the session.
    fn pid(&self) -> Option<u32> {
        None
    }
    /// Bounded-ingress admission counters, for sessions whose driver
    /// admits events synchronously into a budgeted queue (#149).
    fn event_ingress(&self) -> Option<EventIngressSnapshot> {
        None
    }
}

pub struct SpawnedSession {
    pub session: Box<dyn AgentSession>,
    pub events: mpsc::Receiver<DriverEvent>,
}

#[async_trait]
pub trait AgentDriver: Send + Sync {
    fn kind(&self) -> ProviderKind;
    /// Look for the binary, read its version, report capabilities.
    async fn probe(&self, binary: Option<&PathBuf>) -> ProviderStatus;
    /// Probe with the same project and environment that a new session would
    /// inherit. Drivers whose catalog is machine-global can use `probe`.
    async fn probe_with_context(&self, context: &ProbeContext) -> ProviderStatus {
        self.probe(context.binary.as_ref()).await
    }
    /// Explicit model reload; drivers with another catalog cache bypass it.
    async fn probe_fresh_with_context(&self, context: &ProbeContext) -> ProviderStatus {
        self.probe_with_context(context).await
    }
    /// Discover saved conversations without starting a model turn.
    async fn list_sessions(
        &self,
        _context: &ProbeContext,
        _cursor: Option<&str>,
        _query: &str,
    ) -> Result<koko_protocol::methods::SessionsListResult> {
        Err(DriverError::Unsupported("saved sessions are unavailable for this harness".into()))
    }
    fn uses_session_picker_cache(&self) -> bool {
        false
    }
    /// Read the native conversation before importing it into Koko.
    async fn read_session(&self, _context: &ProbeContext, _id: &str) -> Result<sessions::SessionHistory> {
        Err(DriverError::Unsupported("session history is unavailable for this harness".into()))
    }
    /// A reader that keeps one helper process (when the harness needs one) across many
    /// `list_page` and `read` calls. Used by the first-run scan and bulk import.
    async fn open_session_reader(&self, _context: &ProbeContext) -> Result<Box<dyn sessions::SessionReader>> {
        Err(DriverError::Unsupported("saved sessions are unavailable for this harness".into()))
    }
    /// Whether the transcript of the saved native session `session_id` is still where the harness keeps it,
    /// for the account `context` describes. Checked before a session resumes; harnesses that keep no
    /// transcript files, or that Koko cannot read without starting them, answer `Unknown`.
    async fn native_transcript(&self, _context: &ProbeContext, _session_id: &str) -> sessions::NativeTranscript {
        sessions::NativeTranscript::Unknown
    }
    /// Whether `spawn` with `fork: true` can drop turns from the conversation.
    fn supports_fork(&self) -> bool {
        true
    }
    /// Why a session can't run in (or switch to) `mode` on this machine now, or `None` when it can.
    /// Every harness takes every mode the daemon offers it, except Antigravity: only its ACP
    /// transport (agy 1.5.0 or later) can ask before acting, so without it Antigravity takes Full
    /// access alone. The error carries the problem people see (update, try again, Full access).
    fn permission_mode_refusal(&self, mode: PermissionMode) -> Option<DriverError> {
        (self.kind() == ProviderKind::Antigravity && mode != PermissionMode::FullAccess)
            .then(|| DriverError::problem(antigravity::full_access_only_problem()))
    }
    /// Whether a session can run in (or switch to) `mode` on this machine now.
    fn accepts_permission_mode(&self, mode: PermissionMode) -> bool {
        self.permission_mode_refusal(mode).is_none()
    }
    /// Run a single tool-free prompt and return the model's text. Used for thread titles.
    /// `env` is the account environment of whoever the prompt is for (a named account's
    /// `CODEX_HOME` / `CLAUDE_CONFIG_DIR`); without it the CLI would use this machine's own login.
    async fn one_shot(
        &self,
        _cwd: &std::path::Path,
        _prompt: &str,
        _binary: Option<&PathBuf>,
        _env: &std::collections::BTreeMap<String, String>,
    ) -> Result<String> {
        Err(DriverError::Unsupported("one-shot prompts".into()))
    }
    /// A one-shot pinned to a model. Unsupported drivers must not substitute another model.
    async fn one_shot_model(
        &self,
        _cwd: &std::path::Path,
        _prompt: &str,
        _binary: Option<&PathBuf>,
        _env: &std::collections::BTreeMap<String, String>,
        _model: Option<&str>,
    ) -> Result<String> {
        Err(DriverError::Unsupported("model-specific one-shot prompts".into()))
    }
    async fn spawn(&self, config: SessionConfig) -> Result<SpawnedSession>;
}

/// One-line human summary of a tool call, for approval cards and notifications.
pub fn summarize_tool_call(name: &str, input: &Value) -> String {
    let short =
        |key: &str| input.get(key).and_then(|v| v.as_str()).map(|s| s.lines().next().unwrap_or("").chars().take(120).collect::<String>());
    match name {
        "Bash" | "bash" | "shell" | "execute" => short("command").map(|c| format!("run: {c}")).unwrap_or_else(|| name.to_string()),
        "Edit" | "Write" | "MultiEdit" | "edit" | "write" | "apply_patch" => short("file_path")
            .or_else(|| short("path"))
            .map(|p| format!("{}: {p}", name.to_lowercase()))
            .unwrap_or_else(|| name.to_string()),
        "Read" | "read" => short("file_path").or_else(|| short("path")).map(|p| format!("read: {p}")).unwrap_or_else(|| name.to_string()),
        "WebFetch" | "webfetch" => short("url").map(|u| format!("fetch: {u}")).unwrap_or_else(|| name.to_string()),
        _ => name.to_string(),
    }
}

#[cfg(all(test, unix))]
mod lifecycle_tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn native_bridge_debug_redacts_session_capability() {
        let bridge = NativeToolBridge {
            stdio_command: None,
            server_name: "koko".into(),
            endpoint: Some("http://127.0.0.1/native-tools/mcp".into()),
            authorization: Some("secret-capability".into()),
            coordinator_instructions: Some("secret-coordinator-context".into()),
            guide: None,
            tools: Vec::new(),
            restrictions: NativeToolRestrictions::default(),
        };
        let debug = format!("{bridge:?}");
        assert!(!debug.contains("secret-capability"));
        assert!(!debug.contains("secret-coordinator-context"));
        assert!(debug.contains("<redacted>"));
        assert!(debug.contains("<coordinator-scoped>"));
    }

    #[test]
    fn provider_instructions_put_the_guide_before_the_coordinator_role() {
        let mut bridge = NativeToolBridge {
            stdio_command: None,
            server_name: "koko".into(),
            endpoint: None,
            authorization: None,
            coordinator_instructions: None,
            guide: None,
            tools: Vec::new(),
            restrictions: NativeToolRestrictions::default(),
        };
        assert_eq!(bridge.provider_instructions(), None);
        bridge.coordinator_instructions = Some("ROLE".into());
        assert_eq!(bridge.provider_instructions().as_deref(), Some("ROLE"));
        bridge.guide = Some("GUIDE".into());
        assert_eq!(bridge.provider_instructions().as_deref(), Some("GUIDE\nROLE"));
        assert_eq!(bridge.guide(), Some("GUIDE"));
        bridge.coordinator_instructions = None;
        assert_eq!(bridge.provider_instructions().as_deref(), Some("GUIDE"));
        assert!(bridge.validate().is_ok());
        bridge.guide = Some(String::new());
        assert!(bridge.validate().is_err());
    }

    #[tokio::test]
    async fn every_driver_cleans_up_cancelled_startup_or_dropped_handle() {
        let registry = registry::DriverRegistry::with_defaults();
        for kind in ProviderKind::ALL {
            let root = tempfile::tempdir().unwrap();
            let binary = root.path().join("harness-fixture");
            // A live descendant announces readiness and cannot expire during
            // the assertion. Cleanup is tested directly, not against a touch
            // racing an 80 ms startup timeout on a loaded CI runner.
            koko_protocol::process::write_executable(&binary, "#!/bin/sh\nif [ \"$1\" = --version ]; then echo 0.80.5; exit 0; fi\nsleep 300 &\nchild=$!\nprintf '%s %s' \"$$\" \"$child\" > ready.tmp\nmv ready.tmp ready\ncat >/dev/null\nwait\n").unwrap();
            let config = SessionConfig {
                cwd: root.path().into(),
                model: None,
                effort: None,
                permission_mode: match kind {
                    // Cursor runs in Auto; Grok Build works in any mode.
                    ProviderKind::Cursor | ProviderKind::GrokBuild => PermissionMode::Auto,
                    ProviderKind::Antigravity => PermissionMode::FullAccess,
                    ProviderKind::Muse => PermissionMode::AcceptEdits,
                    _ => PermissionMode::Supervised,
                },
                native_tool_bridge: None,
                resume_session_id: None,
                resume_lacks_instructions: false,
                fork: false,
                rewind: None,
                binary: Some(binary.clone()),
                env: if kind == ProviderKind::Cursor {
                    // A scratch SDK folder holding the pinned version, so the test never reads
                    // (or starts an update of) the SDK in the real home folder.
                    let sdk = root.path().join("cursor-sdk");
                    let package = sdk.join("node_modules/@cursor/sdk");
                    std::fs::create_dir_all(&package).unwrap();
                    std::fs::write(package.join("package.json"), format!(r#"{{"version":"{}"}}"#, crate::cursor::SDK_VERSION)).unwrap();
                    std::collections::HashMap::from([
                        ("KOKO_CURSOR_NODE".into(), binary.display().to_string()),
                        ("KOKO_CURSOR_SDK_DIR".into(), sdk.display().to_string()),
                    ])
                } else {
                    std::collections::HashMap::new()
                },
                compaction: Default::default(),
                additional_dirs: Vec::new(),
            };
            let driver = registry.get(kind).unwrap();
            let mut startup = Box::pin(driver.spawn(config.clone()));
            let mut session = None;
            let ready = root.path().join("ready");
            // Linux refuses to run a file that another test's freshly forked child still holds open
            // for writing (ETXTBSY) until that child execs, so a busy fixture starts again.
            let mut busy_retries = 0;
            tokio::time::timeout(Duration::from_secs(10), async {
                while !ready.exists() {
                    let mut busy = false;
                    tokio::select! {
                        result = &mut startup, if session.is_none() => {
                            let spawned = match result {
                                Err(DriverError::Io(error)) if error.kind() == std::io::ErrorKind::ExecutableFileBusy && busy_retries < 50 => {
                                    busy = true;
                                    None
                                }
                                result => Some(result.unwrap_or_else(|error| panic!("{kind} fixture startup failed: {error}"))),
                            };
                            if let Some(spawned) = spawned {
                                // Antigravity starts one process per turn, so its session is
                                // lazy: a message starts the process this test then drops.
                                if kind == ProviderKind::Antigravity {
                                    spawned.session.send_message("fixture", &UserMessage::text("hello")).await.unwrap();
                                }
                                session = Some(spawned);
                            }
                        }
                        _ = tokio::time::sleep(Duration::from_millis(10)) => {}
                    }
                    if busy {
                        busy_retries += 1;
                        tokio::time::sleep(Duration::from_millis(20)).await;
                        startup = Box::pin(driver.spawn(config.clone()));
                    }
                }
            })
            .await
            .unwrap_or_else(|_| panic!("{kind} fixture did not announce its descendant"));
            let pids = std::fs::read_to_string(ready).unwrap();
            let pids: Vec<u32> = pids.split_whitespace().map(|pid| pid.parse().unwrap()).collect();
            // Also clean up if an assertion fails; only this fixture's isolated
            // group is owned by the guard.
            let _cleanup = crate::process_tree::ProcessTree::new(pids[0]);
            assert!(process_is_running(pids[1]).await, "{kind} descendant was not live before cancellation");
            // Claude can finish its non-blocking startup; the others wait for
            // a protocol handshake. Both ownership paths must close descendants.
            drop(startup);
            drop(session);
            tokio::time::timeout(Duration::from_secs(10), async {
                while process_is_running(pids[1]).await {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            })
            .await
            .unwrap_or_else(|_| panic!("{kind} left startup descendant {} running", pids[1]));
        }
    }

    async fn process_is_running(pid: u32) -> bool {
        let output = tokio::process::Command::new("ps").args(["-o", "stat=", "-p", &pid.to_string()]).output().await.unwrap();
        // An exited child can briefly remain a zombie until reaped by init.
        let state = String::from_utf8_lossy(&output.stdout);
        !state.trim().is_empty() && !state.trim_start().starts_with('Z')
    }
}

/// Preserve only usable advertised command names; never manufacture terminal commands.
pub(crate) fn provider_commands(value: &Value) -> Vec<koko_protocol::ProviderCommand> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|command| {
            let name = command.as_str().or_else(|| command.get("name").and_then(Value::as_str))?.trim_start_matches('/');
            if name.is_empty() || name.chars().any(char::is_whitespace) {
                return None;
            }
            Some(koko_protocol::ProviderCommand {
                name: name.to_string(),
                aliases: command
                    .get("aliases")
                    .and_then(Value::as_array)
                    .map(|a| a.iter().filter_map(Value::as_str).map(str::to_owned).collect())
                    .unwrap_or_default(),
                source: command.get("source").and_then(Value::as_str).map(str::to_owned),
                input_hint: command.pointer("/input/hint").or_else(|| command.get("usage")).and_then(Value::as_str).map(str::to_owned),
                subcommands: provider_commands(&command["subcommands"]),
                description: command.get("description").and_then(Value::as_str).unwrap_or("Run harness command").to_string(),
            })
        })
        .collect()
}
