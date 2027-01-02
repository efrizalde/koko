//! JSON-RPC 2.0 envelope types.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use unicode_segmentation::UnicodeSegmentation;

/// JSON-RPC request id. Clients may use numbers or strings.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum RpcId {
    Number(i64),
    String(String),
}

impl std::fmt::Display for RpcId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            RpcId::Number(n) => write!(f, "{n}"),
            RpcId::String(s) => write!(f, "{s}"),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct RpcRequest {
    pub jsonrpc: JsonRpcVersion,
    pub id: RpcId,
    pub method: String,
    #[serde(default, skip_serializing_if = "Value::is_null")]
    pub params: Value,
    /// Client-minted id for one mutating request, resent unchanged when its
    /// reply is lost. The daemon runs a given id at most once per caller and
    /// replays the original outcome instead of running it again. Absent on
    /// reads and on clients older than the ledger. See
    /// [`is_mutating_method`] and [`valid_command_id`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct RpcNotification {
    pub jsonrpc: JsonRpcVersion,
    pub method: String,
    #[serde(default, skip_serializing_if = "Value::is_null")]
    pub params: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct RpcResponse {
    pub jsonrpc: JsonRpcVersion,
    pub id: RpcId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<RpcError>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct RpcError {
    pub code: i32,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

/// Any frame a client may send.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum ClientFrame {
    Request(RpcRequest),
    Notification(RpcNotification),
}

/// Any frame the daemon may send.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum ServerFrame {
    Response(RpcResponse),
    Notification(RpcNotification),
}

/// The literal string "2.0".
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, JsonSchema)]
pub struct JsonRpcVersion;

impl Serialize for JsonRpcVersion {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str("2.0")
    }
}

impl<'de> Deserialize<'de> for JsonRpcVersion {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let v = String::deserialize(d)?;
        // Never echo the supplied value: a parse error must not carry frame
        // content back to the sender (see RESOURCE-BUDGETS.md).
        if v == "2.0" { Ok(JsonRpcVersion) } else { Err(serde::de::Error::custom("unsupported jsonrpc version")) }
    }
}

/// Error codes. Standard JSON-RPC codes plus koko's application range.
pub mod codes {
    pub const PARSE_ERROR: i32 = -32700;
    pub const INVALID_REQUEST: i32 = -32600;
    pub const METHOD_NOT_FOUND: i32 = -32601;
    pub const INVALID_PARAMS: i32 = -32602;
    pub const INTERNAL_ERROR: i32 = -32603;

    pub const UNAUTHORIZED: i32 = -32001;
    pub const FORBIDDEN: i32 = -32002;
    pub const NOT_FOUND: i32 = -32003;
    pub const CONFLICT: i32 = -32004;
    pub const PROVIDER_UNAVAILABLE: i32 = -32010;
    pub const PROVIDER_ERROR: i32 = -32011;
    pub const THREAD_BUSY: i32 = -32012;
    /// The method exists in the protocol but this build does not implement it yet.
    pub const NOT_AVAILABLE: i32 = -32013;
    /// The connection has too many calls in flight. The call was not started, so repeating it is always safe;
    /// the error's `data.retry_after_ms` says when to try.
    pub const CAPACITY_EXCEEDED: i32 = -32014;
    /// Remote non-bootstrap client attempted a privileged operation without recent step-up confirmation.
    pub const STEP_UP_REQUIRED: i32 = -32015;
    /// A resent mutating request may already have run, but its outcome is no
    /// longer recorded (evicted, or the handler died mid-flight). It is never
    /// run again under the same command id.
    pub const OUTCOME_UNKNOWN: i32 = -32016;
    /// An approval or question ticket was already answered by someone else.
    pub const ALREADY_RESOLVED: i32 = -32017;
}

/// Whether `id` may name a mutating request in the ledger: 16 to 64
/// characters of letters, digits, `-` and `_`. A UUID fits. Anything else is
/// refused before dispatch and leaves no record, so a client cannot grow
/// the ledger with unbounded or colliding keys.
pub fn valid_command_id(id: &str) -> bool {
    (16..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Methods that only read. Clients mint no command id for them and the
/// daemon keeps no ledger row, so a resend always reads fresh state. A
/// method missing here is treated as mutating: the safe default for a new
/// method is exactly-once, not a silent second run.
pub const READ_METHODS: &[&str] = &[
    "access.exposure.get",
    "access.pairing.status",
    "access.tokens.list",
    "accounts.offers",
    "acp.agents.list",
    "acp.registry.icons",
    "acp.registry.list",
    "approvals.list",
    "browser.frame",
    "browser.status",
    "clipboard.get",
    "clipboard.status",
    "computer.frame",
    "computer.notes.list",
    "computer.status",
    "coordinator.get",
    "cursor.status",
    "daemon.activity",
    "daemon.info",
    "daemon_update.check",
    "daemon_update.status",
    "diagnostics.unrecognized",
    "events.range",
    "files.list",
    "files.read",
    "files.search",
    "git.branches",
    "git.log",
    "git.stash_list",
    "git.status",
    "github.actions.log",
    "github.actions.run",
    "github.actions.runs",
    "github.actions.workflow",
    "github.actions.workflows",
    "github.issue.detail",
    "github.issue.list",
    "github.pr.detail",
    "github.pr.guide.get",
    "github.pr.list",
    "github.pr.page",
    "github.starred",
    "harness_updates.list",
    "helper_models.health",
    "integrations.list",
    "login.broker.status",
    "machines.info",
    "machines.load",
    "mcp_gateway.found",
    "mcp_gateway.get",
    "network.cached_lists",
    "network.doctor",
    "network.routes",
    "network.status",
    "notes.get",
    "notes.list",
    "notes.search",
    "notes.tidy_offer",
    "outbox.list",
    "picker.refusals",
    "plugins.inventory",
    "plugins.network_view",
    "ports.list",
    "previews.probe",
    "previews.servers.list",
    "projects.browse",
    "projects.list",
    "projects.map",
    "projects.members.status",
    "projects.provision_plan",
    "projects.roots.preview",
    "projects.scan_repos",
    "providers.accounts.catalog",
    "providers.accounts.list",
    "providers.accounts.login.get",
    "providers.accounts.usage",
    "providers.list",
    "queue.list",
    "requests.progress",
    "schedules.get",
    "schedules.list",
    "schedules.preview",
    "screen.frame",
    "screen.status",
    "sessions.import_get",
    "sessions.list",
    "sessions.scan_get",
    "settings.get",
    "settings.network_view",
    "skills.inventory",
    "skills.list",
    "skills.network_view",
    "skills.read",
    "spaces.list",
    "storage.stats",
    "subagents.messages",
    "tasks.items.get",
    "tasks.items.list",
    "tasks.list",
    "terminals.list",
    "threads.artifacts.list",
    "threads.artifacts.preview",
    "threads.artifacts.read",
    "threads.checkpoints",
    "threads.diff",
    "threads.files.read",
    "threads.files.resolve",
    "threads.find",
    "threads.get",
    "threads.list",
    "threads.mcp_apps.context",
    "threads.mcp_apps.frame",
    "threads.mcp_apps.read",
    "threads.messages.list",
    "threads.notes.get",
    "threads.pdfs.get",
    "threads.read",
    "threads.recap.get",
    "threads.search",
    "threads.target.get",
    "threads.tool_output",
    "threads.unread.list",
    "threads.videos.get",
    "threads.visuals.frame",
    "threads.visuals.preview",
    "threads.visuals.read",
    "threads.visuals.snapshot",
    "threads.worktree.inspect",
    "threads.worktree.merge_preview",
    "usage.limits",
    "usage.quota_sources.get",
    "usage.summary",
];

/// Mutating methods the ledger deliberately does not cover: session-local
/// state whose replay would be stale or wrong (a preview ticket, a terminal
/// keystroke, shutting down the daemon that just restarted), and step-up
/// confirmation, which must be answered fresh every time.
pub const NON_LEDGERED_METHODS: &[&str] = &[
    "access.step_up.confirm",
    "access.step_up.request",
    "app_updater.attach",
    "app_updater.report",
    "browser.command",
    "browser.input",
    "clipboard.set",
    "daemon.drain",
    "daemon.drain_cancel",
    "daemon.shutdown",
    "daemon_update.run",
    "events.subscribe",
    "events.unsubscribe",
    "git.push_cancel",
    "network.relay_page.close",
    "ports.forward",
    "ports.keep",
    "ports.stop",
    "previews.close",
    "previews.open",
    "previews.server.open",
    "screen.answer",
    "screen.clipboard",
    "screen.grant",
    "screen.input",
    "screen.start",
    "screen.stop",
    "terminals.activity.set",
    "terminals.input",
    "terminals.resize",
    "terminals.subscribe",
    "terminals.unsubscribe",
    "terminals.visibility",
];

/// Whether a client should mint a command id for `method` and the daemon
/// should ledger it. Machine-to-machine `peer.*` calls carry their own
/// operation ids and are never ledgered here.
pub fn is_mutating_method(method: &str) -> bool {
    !method.starts_with("peer.") && !READ_METHODS.contains(&method) && !NON_LEDGERED_METHODS.contains(&method)
}

/// What went wrong in terms a person can act on, sent as an RPC error's `data.problem` (and in
/// results that report per-item failures). Additive: `message` stays the readable fallback, and
/// clients that don't know a `kind` show `message`. Clients prefer their own copy keyed by
/// `kind` and `subject`; `title` and `hint` are the daemon's fallback copy.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct Problem {
    pub kind: ProblemKind,
    /// What the problem is about, e.g. `gh` for the GitHub CLI.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
    /// The one action that fixes it, when there is one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<ProblemAction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secondary: Option<ProblemAction>,
    /// The full technical error, for a Details disclosure; never the headline.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// Trying the same call again can succeed once the cause is fixed.
    #[serde(default)]
    pub retryable: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ProblemKind {
    /// A program Koko needs isn't installed or can't be found.
    ToolMissing,
    /// Nobody is signed in where the call needs an account.
    SignedOut,
    /// The account is signed in but not allowed to do this.
    Permission,
    /// A machine or service can't be reached.
    Offline,
    Conflict,
    InvalidInput,
    NotFound,
    UpdateNeeded,
    Internal,
}

/// A button a client can offer. `id` is what the client does (`install_tool`, `sign_in`,
/// `retry`, ...); `params` carry what it needs, e.g. `{ "tool": "gh" }`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ProblemAction {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
}

/// The longest `Problem::detail` Koko sends. A failed command's text can quote all of its
/// arguments (a pull request's whole body); the start says what failed.
pub const PROBLEM_DETAIL_MAX: usize = 4000;

/// The last grapheme boundary at or before byte offset `at` in `text`, so a
/// byte-capped cut never lands inside a cluster (a flag's second regional
/// indicator, a ZWJ sequence, a combining mark). Segments only up to `at`
/// plus the one cluster straddling it.
fn grapheme_floor(text: &str, at: usize) -> usize {
    if at >= text.len() {
        return text.len();
    }
    text.grapheme_indices(true).map(|(index, _)| index).take_while(|&index| index <= at).last().unwrap_or(0)
}

impl Problem {
    /// A problem of `kind` with `detail` (the full technical text) and nothing else.
    pub fn new(kind: ProblemKind, detail: impl Into<String>) -> Self {
        let mut detail: String = detail.into();
        if detail.len() > PROBLEM_DETAIL_MAX {
            detail.truncate(grapheme_floor(&detail, PROBLEM_DETAIL_MAX));
            detail.push('…');
        }
        Self {
            kind,
            subject: None,
            title: None,
            hint: None,
            action: None,
            secondary: None,
            detail: Some(detail),
            retryable: kind.retryable(),
        }
    }
    pub fn with_subject(self, subject: impl Into<String>) -> Self {
        Self { subject: Some(subject.into()), ..self }
    }
    /// The daemon's fallback headline and sentence; clients prefer their own copy.
    pub fn with_copy(self, title: impl Into<String>, hint: impl Into<String>) -> Self {
        Self { title: Some(title.into()), hint: Some(hint.into()), ..self }
    }
    pub fn with_action(self, action: ProblemAction) -> Self {
        Self { action: Some(action), ..self }
    }
    pub fn with_secondary(self, action: ProblemAction) -> Self {
        Self { secondary: Some(action), ..self }
    }
}

impl ProblemKind {
    /// Whether the same call can work later without the user changing what they asked for.
    pub fn retryable(self) -> bool {
        matches!(self, Self::ToolMissing | Self::SignedOut | Self::Permission | Self::Offline | Self::Conflict | Self::Internal)
    }

    /// The kind an error with only a JSON-RPC `code` most likely is. Codes that several
    /// failures share (`PROVIDER_UNAVAILABLE`, `NOT_AVAILABLE`) are `Internal`: the daemon
    /// attaches a typed problem where it knows better.
    pub fn for_code(code: i32) -> Self {
        match code {
            codes::PARSE_ERROR | codes::INVALID_REQUEST | codes::INVALID_PARAMS => Self::InvalidInput,
            codes::METHOD_NOT_FOUND => Self::UpdateNeeded,
            codes::UNAUTHORIZED | codes::FORBIDDEN | codes::STEP_UP_REQUIRED => Self::Permission,
            codes::NOT_FOUND => Self::NotFound,
            codes::CONFLICT | codes::THREAD_BUSY | codes::CAPACITY_EXCEEDED | codes::OUTCOME_UNKNOWN | codes::ALREADY_RESOLVED => {
                Self::Conflict
            }
            _ => Self::Internal,
        }
    }
}

impl ProblemAction {
    pub fn new(id: impl Into<String>, label: impl Into<String>) -> Self {
        Self { id: id.into(), label: label.into(), params: None }
    }
    pub fn with_params(self, params: Value) -> Self {
        Self { params: Some(params), ..self }
    }
    /// "Check again" / "Try again": the client repeats what failed.
    pub fn retry(label: impl Into<String>) -> Self {
        Self::new("retry", label)
    }
}

impl RpcError {
    pub fn new(code: i32, message: impl Into<String>) -> Self {
        Self { code, message: message.into(), data: None }
    }
    /// The `data.problem` this error carries, if any.
    pub fn problem(&self) -> Option<Problem> {
        self.data.as_ref()?.get("problem").and_then(|value| serde_json::from_value(value.clone()).ok())
    }
    /// This error with a `data.problem`: the one it has, or one read from its `code` with the
    /// message as the detail. Every error the daemon answers with goes through this.
    pub fn ensure_problem(self) -> Self {
        if self.data.as_ref().and_then(|data| data.get("problem")).is_some() {
            return self;
        }
        let problem = Problem::new(ProblemKind::for_code(self.code), self.message.clone());
        self.with_problem(&problem)
    }
    /// Attach `problem` as `data.problem`, keeping any other `data` fields.
    pub fn with_problem(mut self, problem: &Problem) -> Self {
        let mut data = match self.data.take() {
            Some(Value::Object(map)) => map,
            _ => serde_json::Map::new(),
        };
        data.insert("problem".into(), serde_json::to_value(problem).unwrap_or(Value::Null));
        self.data = Some(Value::Object(data));
        self
    }
    pub fn with_data(mut self, data: Value) -> Self {
        self.data = Some(data);
        self
    }
    pub fn method_not_found(method: &str) -> Self {
        Self::new(codes::METHOD_NOT_FOUND, format!("method not found: {method}"))
    }
    pub fn invalid_params(msg: impl std::fmt::Display) -> Self {
        Self::new(codes::INVALID_PARAMS, format!("invalid params: {msg}"))
    }
    pub fn internal(msg: impl std::fmt::Display) -> Self {
        Self::new(codes::INTERNAL_ERROR, msg.to_string())
    }
    pub fn unauthorized() -> Self {
        Self::new(codes::UNAUTHORIZED, "unauthorized")
    }
    pub fn forbidden(scope: &str) -> Self {
        Self::new(codes::FORBIDDEN, format!("missing scope: {scope}"))
    }
    pub fn not_found(what: impl std::fmt::Display) -> Self {
        Self::new(codes::NOT_FOUND, format!("not found: {what}"))
    }
}

impl RpcResponse {
    pub fn ok(id: RpcId, result: Value) -> Self {
        Self { jsonrpc: JsonRpcVersion, id, result: Some(result), error: None }
    }
    pub fn err(id: RpcId, error: RpcError) -> Self {
        Self { jsonrpc: JsonRpcVersion, id, result: None, error: Some(error) }
    }
}

impl RpcNotification {
    pub fn new(method: impl Into<String>, params: Value) -> Self {
        Self { jsonrpc: JsonRpcVersion, method: method.into(), params }
    }
}

impl RpcRequest {
    pub fn new(id: RpcId, method: impl Into<String>, params: Value) -> Self {
        Self { jsonrpc: JsonRpcVersion, id, method: method.into(), params, command_id: None }
    }
    pub fn with_command_id(mut self, command_id: Option<String>) -> Self {
        self.command_id = command_id;
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Clusters a byte cut must never split: flag, ZWJ family, skin tone,
    /// and a decomposed accent.
    const CLUSTERS: &[&str] = &[
        "\u{1F1EF}\u{1F1F5}",                                           // flag: JP
        "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}", // ZWJ family
        "\u{1F44D}\u{1F3FD}",                                           // skin tone
        "e\u{0301}",                                                    // combining mark
    ];

    #[test]
    fn problem_detail_cut_never_splits_a_cluster() {
        for cluster in CLUSTERS {
            // Pad so the cluster straddles the byte cap: it starts one byte
            // before the cap, so a char-boundary cut would keep part of it.
            let pad = "a".repeat(PROBLEM_DETAIL_MAX - 1);
            let detail = format!("{pad}{cluster}tail");
            let problem = Problem::new(ProblemKind::NotFound, detail);
            let kept = problem.detail.as_deref().unwrap();
            assert!(kept.ends_with('…'), "cut detail keeps its ellipsis: {kept:?}");
            let kept = kept.strip_suffix('…').unwrap();
            assert!(kept.len() <= PROBLEM_DETAIL_MAX, "byte budget holds");
            assert_eq!(kept, pad, "cluster {cluster:?} must be dropped whole, not split");
        }
    }

    #[test]
    fn problem_detail_keeps_a_cluster_that_fits() {
        for cluster in CLUSTERS {
            let pad = "a".repeat(PROBLEM_DETAIL_MAX - cluster.len());
            let detail = format!("{pad}{cluster}tail");
            let problem = Problem::new(ProblemKind::NotFound, detail);
            let kept = problem.detail.as_deref().unwrap().strip_suffix('…').unwrap();
            assert_eq!(kept, format!("{pad}{cluster}"), "cluster {cluster:?} fits whole");
        }
    }

    #[test]
    fn problem_detail_under_the_cap_is_untouched() {
        let problem = Problem::new(ProblemKind::NotFound, "short \u{1F1EF}\u{1F1F5}");
        assert_eq!(problem.detail.as_deref(), Some("short \u{1F1EF}\u{1F1F5}"));
    }

    #[test]
    fn command_ids_are_bounded_and_plain() {
        assert!(valid_command_id("123e4567-e89b-42d3-a456-426614174000"));
        assert!(valid_command_id("abcdefghijklmnop"));
        assert!(!valid_command_id("short"));
        assert!(!valid_command_id(&"a".repeat(65)));
        assert!(!valid_command_id("has space in the middle"));
        assert!(!valid_command_id("slash/es/are/not/allowed"));
    }

    #[test]
    fn reads_and_session_methods_are_not_ledgered() {
        assert!(is_mutating_method("threads.create"));
        assert!(is_mutating_method("approvals.respond"));
        assert!(is_mutating_method("some.future.method"), "unknown methods default to mutating");
        assert!(!is_mutating_method("threads.get"));
        assert!(!is_mutating_method("terminals.input"));
        assert!(!is_mutating_method("daemon.shutdown"));
        assert!(!is_mutating_method("peer.delegate"));
    }

    #[test]
    fn a_request_without_a_command_id_still_parses() {
        let old: RpcRequest = serde_json::from_str(r#"{"jsonrpc":"2.0","id":1,"method":"threads.create","params":{}}"#).unwrap();
        assert_eq!(old.command_id, None);
        let new = RpcRequest::new(RpcId::Number(2), "threads.create", serde_json::json!({}))
            .with_command_id(Some("123e4567-e89b-42d3-a456-426614174000".into()));
        let wire = serde_json::to_string(&new).unwrap();
        assert!(wire.contains(r#""command_id":"123e4567-e89b-42d3-a456-426614174000""#), "{wire}");
    }
}
